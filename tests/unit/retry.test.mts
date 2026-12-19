import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { RetryAwareError, getErrorStatus, parseRetryAfterHeader, withRetry } from '../../src/backend/Retry.ts'

describe('parseRetryAfterHeader', () => {
  it('parses delay seconds', () => {
    assert.equal(parseRetryAfterHeader('2'), 2000)
  })

  it('caps excessive delays', () => {
    assert.equal(parseRetryAfterHeader('9999'), 5 * 60 * 1000)
  })

  it('rejects invalid values', () => {
    assert.equal(parseRetryAfterHeader('invalid'), undefined)
  })
})

describe('getErrorStatus', () => {
  it('reads status from an Error', () => {
    const error = new Error('failed') as RetryAwareError
    error.status = 503

    assert.equal(getErrorStatus(error), 503)
  })

  it('ignores unknown thrown values', () => {
    assert.equal(getErrorStatus({ status: 503 }), undefined)
  })
})

describe('withRetry', () => {
  it('retries rate-limited operations', async () => {
    let attempts = 0
    const warnings: string[] = []
    const result = await withRetry(
      async () => {
        attempts += 1
        if (attempts === 1) {
          const error = new Error('rate limited') as RetryAwareError
          error.status = 429
          error.retryAfterMs = 0
          throw error
        }
        return 'success'
      },
      'Request',
      (message) => warnings.push(message)
    )

    assert.equal(result, 'success')
    assert.equal(attempts, 2)
    assert.equal(warnings.length, 1)
  })

  it('does not retry authentication failures by default', async () => {
    let attempts = 0
    const error = new Error('unauthorized') as RetryAwareError
    error.status = 401

    await assert.rejects(
      withRetry(
        async () => {
          attempts += 1
          throw error
        },
        'Token request',
        () => undefined
      ),
      error
    )

    assert.equal(attempts, 1)
  })
})
