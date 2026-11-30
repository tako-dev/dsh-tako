/**
 * Upstream call hygiene shared by every Tako endpoint the console proxies:
 * classifying authentication failures (401/403, which never heal on their own
 * and must stop the polling) and rate-limit answers (429, whose `Retry-After`
 * the client must honor instead of hammering through).
 *
 * Two upstream behaviors the probes against tako.shiroha.tech confirm, kept
 * here so the request paths never pay for them twice:
 *
 * - `GET /api/usage/token` without the trailing slash answers 301 to
 *   `/api/usage/token/`, doubling the rate-limit cost of every read. Always
 *   request the slashed form.
 * - `GET /api/log/token` is canonical *without* a slash; the slashed form is
 *   the one that 301s back. Do not "fix" it symmetrically.
 * @module dsh-tako/upstream
 */

/** An upstream HTTP failure that carries enough to classify the retry policy. */
export class UpstreamHttpError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryAfterMs: number | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'UpstreamHttpError'
  }
}

/** `Retry-After` is seconds or an HTTP date; both collapse into milliseconds, capped at ten minutes. */
export function parseRetryAfter(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds * 1000), 10 * 60_000)
  const date = Date.parse(header)
  if (Number.isNaN(date)) return undefined
  return Math.min(Math.max(0, date - Date.now()), 10 * 60_000)
}

/** The HTTP status any upstream-shaped error carries, if one does. */
export function upstreamStatus(error: unknown): number | undefined {
  if (error instanceof UpstreamHttpError) return error.status
  const status = (error as { status?: unknown } | null | undefined)?.status
  return typeof status === 'number' ? status : undefined
}

/** The `Retry-After` an upstream answer asked for, when the error kept it. */
export function upstreamRetryAfterMs(error: unknown): number | undefined {
  if (error instanceof UpstreamHttpError) return error.retryAfterMs
  const value = (error as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 401/403 means the stored key is dead or the session is gone: no amount of
 * polling fixes it, only a fresh login or key does. Pollers must stop until
 * the credential changes.
 */
export function isAuthFailure(error: unknown): boolean {
  const status = upstreamStatus(error)
  return status === 401 || status === 403
}

/** 429 asks for a cooldown; a `Retry-After` on the answer overrides any local policy. */
export function isRateLimited(error: unknown): boolean {
  return upstreamStatus(error) === 429
}

/**
 * Successive 429s without a `Retry-After` back off exponentially: 30s, 60s,
 * 120s, … capped at five minutes. The count resets on the first success.
 */
export function rateLimitDelayMs(consecutiveHits: number): number {
  const exponent = Math.min(Math.max(consecutiveHits - 1, 0), 4)
  return Math.min(30_000 * 2 ** exponent, 5 * 60_000)
}
