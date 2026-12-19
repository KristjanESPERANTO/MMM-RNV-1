declare const module: { exports: unknown }
import NodeHelper from 'node_helper'
import * as Log from 'logger'
import { Color, Departure, RnvError } from '../types/Departure'
import { Config } from '../types/Config'
import { ApiDeparture, mapApiDepartures } from './DepartureMapper'
import { GET_DEPARTURES_QUERY } from './GetDeparturesQuery'
import { RetryAwareError, getErrorStatus, parseRetryAfterHeader, withRetry } from './Retry'

interface ColorCode {
  id: string
  primary: Color['primary']
  secondary: Color['secondary']
  contrast: Color['contrast']
}

const MAX_CONSECUTIVE_FAILURES = 5

interface RnvNodeHelper {
  accessToken: string | null
  schedule: unknown[]
  colorCodesMap: Map<string, Departure['color']>
  failedRequests: number
  getColorCodes: () => Promise<void>
  getData: (config: Config) => Promise<void>
  createAccessToken: (config: Config) => Promise<string>
  fetchGraphql: (
    uri: string,
    query: string,
    token: string,
    variables?: Record<string, unknown>
  ) => Promise<{ data: { station: { journeys: { elements: ApiDeparture[] } } } }>
}

module.exports = NodeHelper.create<RnvNodeHelper>({
  start() {
    this.accessToken = null
    this.schedule = []
    this.colorCodesMap = new Map()
    this.failedRequests = 0
    this.getColorCodes()
  },

  async getColorCodes() {
    try {
      const results = await fetch(
        'https://rnvopendataportalpublic.blob.core.windows.net/public/openDataPortal/liniengruppen-farben.json'
      )
      const json = (await results.json()) as { lineGroups: ColorCode[] }
      this.colorCodesMap = new Map(json.lineGroups.map((code) => [code.id, code]))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      Log.warn(`Could not request color codes: ${message}`)
    }
  },

  async socketNotificationReceived(notification: string, payload: Config) {
    if (notification === 'RNV_DEPARTURE_REQUEST') {
      const config = payload
      // Retrieve data from RNV-Server
      this.getData(config)
    }
  },

  async getData(config: Config) {
    try {
      // Create client (with retry for transient failures)
      if (!this.accessToken) {
        try {
          this.accessToken = await withRetry(
            () => this.createAccessToken(config),
            'Access token request',
            (message) => Log.warn(message)
          )
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          ;(Log.error ?? Log.warn)(`Error generating the client: ${message}`)
          const error: RnvError = {
            type: 'ERROR',
            message: 'Error with API authentication.'
          }
          this.sendSocketNotification('RNV_ERROR_RESPONSE', error)

          return
        }
      }

      const departures: Departure[] = await withRetry(
        async () => {
          // A rejected token is dropped below, so re-acquire it before retrying.
          if (!this.accessToken) {
            this.accessToken = await this.createAccessToken(config)
          }

          const journeyStart = new Date(Date.now() + config.walkingTimeMs)
          Log.info(`Request departures for station '${config.stationId}'`)

          try {
            const apiResponse = await this.fetchGraphql(config.clientApiUrl, GET_DEPARTURES_QUERY, this.accessToken, {
              stationId: config.stationId,
              startTime: journeyStart.toISOString()
            })

            return mapApiDepartures(apiResponse.data.station.journeys.elements, {
              excludeLines: config.excludeLines,
              excludePlatforms: config.excludePlatforms,
              highlightLines: config.highlightLines,
              maxResults: config.maxResults,
              colorCodesMap: this.colorCodesMap,
              warn: (message) => Log.warn(message)
            })
          } catch (err) {
            const status = getErrorStatus(err)
            // Drop an expired/rejected token so the next attempt requests a fresh one.
            if (status === 401 || status === 403) {
              this.accessToken = null
            }
            throw err
          }
        },
        'Departure request',
        (message) => Log.warn(message),
        new Set([401, 403, 429])
      )

      this.failedRequests = 0

      // Send data to front-end
      this.sendSocketNotification(`RNV_DATA_RESPONSE_${config.stationId}`, departures)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)

      Log.warn(`Error fetching the data from the API: ${message}`)
      this.failedRequests += 1

      if (this.failedRequests > MAX_CONSECUTIVE_FAILURES) {
        const error: RnvError = {
          type: 'ERROR',
          message: 'Error fetching data.'
        }
        this.sendSocketNotification('RNV_ERROR_RESPONSE', error)
        this.failedRequests = 0
      }
    }
  },

  async createAccessToken(config: Config): Promise<string> {
    const { clientId, clientSecret, resourceId, tenantId } = config.credentials

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      resource: resourceId
    })

    const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })

    if (!response.ok) {
      const error: RetryAwareError = new Error(
        `Could not fetch the access token (${response.status} ${response.statusText})`
      )
      error.status = response.status
      if (response.status === 429) {
        error.retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'))
      }
      throw error
    }

    const { access_token } = (await response.json()) as { access_token: string }
    Log.log('Created new RNV API access token')
    return access_token
  },

  async fetchGraphql(
    uri: string,
    query: string,
    token: string,
    variables?: Record<string, unknown>
  ): Promise<{
    data: { station: { journeys: { elements: ApiDeparture[] } } }
  }> {
    const response = await fetch(uri, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: token ? `Bearer ${token}` : ''
      },
      body: JSON.stringify({ query, variables })
    })

    if (!response.ok) {
      const error: RetryAwareError = new Error(`GraphQL request failed (${response.status} ${response.statusText})`)
      error.status = response.status
      if (response.status === 429) {
        error.retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'))
      }
      throw error
    }

    const body = (await response.json()) as {
      data: { station: { journeys: { elements: ApiDeparture[] } } }
      errors?: { message: string }[]
    }
    if (body.errors?.length) {
      throw Error(body.errors.map((e) => e.message).join('; '))
    }
    return body
  }
})
