import { describe, expect, it } from 'vitest'
import {
  isAuthFailure,
  isRateLimited,
  parseRetryAfter,
  rateLimitDelayMs,
  UpstreamHttpError,
  upstreamRetryAfterMs,
  upstreamStatus,
} from '../src/upstream.ts'
import { TakoLoginError } from '../src/login.ts'

describe('upstream retry classification', () => {
  it('reads Retry-After in seconds, capped at ten minutes', () => {
    expect(parseRetryAfter(new Response('x', { headers: { 'retry-after': '90' } }))).toBe(90_000)
    expect(parseRetryAfter(new Response('x', { headers: { 'retry-after': '99999' } }))).toBe(600_000)
    expect(parseRetryAfter(new Response('x'))).toBeUndefined()
    expect(parseRetryAfter(new Response('x', { headers: { 'retry-after': 'not-a-number' } }))).toBeUndefined()
  })

  it('classifies auth failures and rate limits from error-carried statuses', () => {
    const auth = new UpstreamHttpError('HTTP 401', 401, undefined)
    const limited = new UpstreamHttpError('HTTP 429', 429, 45_000)
    const other = new UpstreamHttpError('HTTP 500', 500, undefined)
    expect(isAuthFailure(auth)).toBe(true)
    expect(isAuthFailure(limited)).toBe(false)
    expect(isAuthFailure(new UpstreamHttpError('HTTP 403', 403, undefined))).toBe(true)
    expect(isRateLimited(limited)).toBe(true)
    expect(isRateLimited(auth)).toBe(false)
    expect(isAuthFailure(other)).toBe(false)
    expect(isRateLimited(other)).toBe(false)
    expect(isAuthFailure(new Error('boom'))).toBe(false)
    expect(upstreamStatus(limited)).toBe(429)
    expect(upstreamRetryAfterMs(limited)).toBe(45_000)
  })

  it('sees through TakoLoginError the same way, since login.ts carries the status there', () => {
    const error = new TakoLoginError('request-failed', 'whoami failed: invalid_token', { status: 401, retryAfterMs: undefined })
    expect(isAuthFailure(error)).toBe(true)
    const throttled = new TakoLoginError('request-failed', 'user-quota failed: HTTP 429', { status: 429, retryAfterMs: 5_000 })
    expect(isRateLimited(throttled)).toBe(true)
    expect(upstreamRetryAfterMs(throttled)).toBe(5_000)
  })

  it('backs off exponentially from 30s, doubling to the five-minute cap', () => {
    expect(rateLimitDelayMs(1)).toBe(30_000)
    expect(rateLimitDelayMs(2)).toBe(60_000)
    expect(rateLimitDelayMs(3)).toBe(120_000)
    expect(rateLimitDelayMs(4)).toBe(240_000)
    expect(rateLimitDelayMs(5)).toBe(300_000)
    expect(rateLimitDelayMs(20)).toBe(300_000)
  })
})
