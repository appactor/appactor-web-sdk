import { AppActorError, isAppActorError } from '../errors.js'
import type { AppActorErrorCode } from '../types.js'
import { createAbortedError, isAbortError, isPlainObject } from './shared.js'

const DEFAULT_RETRYABLE: Record<AppActorErrorCode, boolean> = {
  INVALID_API_KEY: false,
  INVALID_IDENTITY_TOKEN: false,
  INVALID_GUEST_SECRET: false,
  AUTH_REQUIRED: false,
  FORBIDDEN: false,
  NOT_FOUND: false,
  CONFLICT: false,
  RATE_LIMITED: true,
  SERVER_ERROR: true,
  NETWORK_ERROR: true,
  IDENTITY_AUTH_DISABLED: false,
  GUEST_CHECKOUT_DISABLED: false,
  GUEST_RECOVERY_DISABLED: false,
  ANONYMOUS_IDENTITY_NOT_ALLOWED: false,
  OFFER_CHANGED: false,
  ALREADY_ENTITLED: false,
  OWNERSHIP_CONFLICT: false,
  AMBIGUOUS_SUBSCRIPTION: false,
  INVALID_ENVIRONMENT: false,
  LINK_EXPIRED: false,
  PAYMENT_NOT_CONFIRMED: true,
  SIGNATURE_INVALID: false,
  ABORTED: false,
  MISSING_WEB_OFFERING: false,
  VALIDATION_ERROR: false,
}

const KNOWN_ERROR_CODES = new Set<string>(Object.keys(DEFAULT_RETRYABLE))

function isErrorCode(value: unknown): value is AppActorErrorCode {
  return typeof value === 'string' && KNOWN_ERROR_CODES.has(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const NUMERIC_RETRY_AFTER_RE = /^-?\d+(?:\.\d+)?$/
const HTTP_DATE_SHAPE_RE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:\d{2}| \d) \d{2}:\d{2}:\d{2} \d{4})$/i

export function parseErrorDetails(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (isPlainObject(raw)) {
    return { ...raw }
  }
  if (Array.isArray(raw)) {
    return { value: raw }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isPlainObject(parsed)) return parsed
        return { value: parsed }
      } catch {
        return { raw: trimmed }
      }
    }
    return { raw: trimmed }
  }
  return { value: raw }
}

export function parseRetryAfterSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.ceil(value) : undefined
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (NUMERIC_RETRY_AFTER_RE.test(trimmed)) {
    if (trimmed.startsWith('-')) return undefined
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined
  }
  if (!HTTP_DATE_SHAPE_RE.test(trimmed)) {
    return undefined
  }
  const timestampMs = Date.parse(trimmed)
  if (!Number.isNaN(timestampMs)) {
    return Math.max(0, Math.ceil((timestampMs - Date.now()) / 1000))
  }
  return undefined
}

export function extractRequestId(headers?: Headers | null, body?: unknown): string | null {
  const bodyId = isPlainObject(body) ? nonEmptyString(body.requestId) : undefined
  return bodyId ?? nonEmptyString(headers?.get('x-request-id')) ?? null
}

export function errorSource(body: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(body)) return undefined
  return isPlainObject(body.error) ? body.error : body
}

function fallbackCodeForStatus(status: number): AppActorErrorCode {
  if (status === 401) return 'AUTH_REQUIRED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 408) return 'NETWORK_ERROR'
  if (status === 409) return 'CONFLICT'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500) return 'SERVER_ERROR'
  return 'VALIDATION_ERROR'
}

function mapErrorCode(status: number, code: string | undefined): AppActorErrorCode {
  // authPublicKey() reports bad pk_ credentials as AUTH_ERROR.
  if (status === 401 && code === 'AUTH_ERROR') return 'INVALID_API_KEY'
  if (code === 'REQUEST_TIMEOUT') return 'NETWORK_ERROR'
  return isErrorCode(code) ? code : fallbackCodeForStatus(status)
}

export function normalizeErrorResponse(
  status: number,
  body: unknown,
  headers?: Headers | null,
  requestId = extractRequestId(headers, body),
): AppActorError {
  const envelope = isPlainObject(body) ? body : undefined
  const source = errorSource(envelope)
  const isBff = source === envelope
  const rawCode = nonEmptyString(source?.code)
  const rawMessage = nonEmptyString(source?.message)
  const mappedCode = mapErrorCode(status, rawCode)
  const details = parseErrorDetails(source?.details)
  const mergedDetails: Record<string, unknown> = details ? { ...details } : {}

  if (rawCode && rawCode !== mappedCode) {
    mergedDetails.upstreamCode = rawCode
  }
  if (!isErrorCode(rawCode) && status >= 400 && status < 500 && mergedDetails.status === undefined) {
    mergedDetails.status = status
  }
  let retryAfterMs: number | undefined
  if (status === 429 || status === 503 || status === 408 || mappedCode === 'RATE_LIMITED') {
    const hasValidDetail =
      typeof mergedDetails.retryAfterSeconds === 'number' &&
      Number.isFinite(mergedDetails.retryAfterSeconds) &&
      mergedDetails.retryAfterSeconds >= 0
    const retryAfterSeconds = hasValidDetail
      ? (mergedDetails.retryAfterSeconds as number)
      : (parseRetryAfterSeconds(mergedDetails.retryAfterSeconds) ??
          parseRetryAfterSeconds(source?.retryAfterSeconds) ??
          parseRetryAfterSeconds(envelope?.retryAfterSeconds) ??
          parseRetryAfterSeconds(headers?.get('retry-after')))
    if (retryAfterSeconds !== undefined) {
      if (!hasValidDetail) {
        mergedDetails.retryAfterSeconds = retryAfterSeconds
      }
      retryAfterMs = Math.round(retryAfterSeconds * 1000)
    }
  }

  const isTransientUnknownBff =
    isBff && envelope?.retryable === true && (status === 408 || status === 409)
  const hasExplicitRetryable =
    (isBff && typeof envelope?.retryable === 'boolean' && isErrorCode(rawCode)) ||
    isTransientUnknownBff
  const retryable = hasExplicitRetryable
    ? (envelope!.retryable as boolean)
    : DEFAULT_RETRYABLE[mappedCode]

  return new AppActorError({
    code: mappedCode,
    message: rawMessage ?? `Request failed with status ${status}.`,
    retryable,
    requestId,
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(Object.keys(mergedDetails).length > 0 ? { details: mergedDetails } : {}),
  })
}

export function normalizeThrownError(err: unknown, requestId: string | null = null): AppActorError {
  if (isAppActorError(err)) {
    return err
  }
  if (isAbortError(err)) {
    return createAbortedError(requestId)
  }
  const message =
    err instanceof Error && err.message ? err.message : 'Network request failed.'
  return new AppActorError(
    {
      code: 'NETWORK_ERROR',
      message,
      retryable: true,
      requestId,
    },
    { cause: err },
  )
}

export function authRequiredError(
  message = 'Authentication is required.',
  requestId: string | null = null,
  status?: number,
): AppActorError {
  return new AppActorError({
    code: 'AUTH_REQUIRED',
    message,
    retryable: false,
    requestId,
    ...(status !== undefined ? { status } : {}),
  })
}

export function isIdentityFailure(error: AppActorError): boolean {
  return error.code === 'INVALID_IDENTITY_TOKEN' || error.code === 'AUTH_REQUIRED'
}

const CONFIRMED_NOT_FOUND_CODES = new Set<string>(['NOT_FOUND', 'RESOURCE_NOT_FOUND'])
const confirmedNotFoundResponses = new WeakSet<AppActorError>()

export function markIfConfirmedNotFound(error: AppActorError, body: unknown): void {
  if (error.status !== 404 || error.code !== 'NOT_FOUND') return
  const code = errorSource(body)?.code
  if (typeof code === 'string' && CONFIRMED_NOT_FOUND_CODES.has(code)) {
    confirmedNotFoundResponses.add(error)
  }
}

export function isConfirmedNotFoundError(error: AppActorError): boolean {
  return (
    error.status === 404 &&
    error.code === 'NOT_FOUND' &&
    confirmedNotFoundResponses.has(error)
  )
}
