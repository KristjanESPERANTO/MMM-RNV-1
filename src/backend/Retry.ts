export const MAX_RETRY_AFTER_DELAY_MS = 5 * 60 * 1000

export interface RetryAwareError extends Error {
  status?: number
  retryAfterMs?: number
}

/**
 * Parse an HTTP Retry-After value as a bounded delay.
 * @param value Retry-After header value
 * @returns Delay in milliseconds when the value is valid
 */
export function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) {
    return undefined
  }

  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_DELAY_MS)
  }

  const retryDateMs = Date.parse(value)
  if (Number.isNaN(retryDateMs)) {
    return undefined
  }

  return Math.min(Math.max(retryDateMs - Date.now(), 0), MAX_RETRY_AFTER_DELAY_MS)
}

/**
 * Read an HTTP status from a retry-aware Error.
 * @param error Caught value
 * @returns HTTP status when present
 */
export function getErrorStatus(error: unknown): number | undefined {
  return error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : undefined
}

const isRetryableStatus = (status: number | undefined, retryableStatuses: ReadonlySet<number>): boolean =>
  status === undefined || retryableStatuses.has(status) || (status >= 500 && status <= 599)

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Retry a transient API operation with bounded exponential backoff.
 * @param operation Operation to attempt
 * @param label Operation label used in warning messages
 * @param warn Warning sink
 * @param retryableStatuses Additional HTTP statuses to retry
 * @returns Operation result
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  label: string,
  warn: (message: string) => void,
  retryableStatuses: ReadonlySet<number> = new Set([429])
): Promise<T> {
  const maxAttempts = 3
  const retryBaseDelayMs = 1000

  for (let attempt = 1; ; attempt++) {
    try {
      return await operation()
    } catch (err) {
      const status = getErrorStatus(err)
      if (!isRetryableStatus(status, retryableStatuses) || attempt >= maxAttempts) {
        throw err
      }

      const retryAfterMs =
        err instanceof Error && 'retryAfterMs' in err && typeof err.retryAfterMs === 'number'
          ? err.retryAfterMs
          : undefined
      const delayMs =
        status === 429 && retryAfterMs !== undefined ? retryAfterMs : retryBaseDelayMs * 2 ** (attempt - 1)
      const message = err instanceof Error ? err.message : String(err)
      warn(`${label} failed (${message}). Retrying in ${delayMs} ms (attempt ${attempt}/${maxAttempts - 1})...`)
      await sleep(delayMs)
    }
  }
}
