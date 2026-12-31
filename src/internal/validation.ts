import { AppActorError } from '../errors.js'
import type { AppActorEnvironment, WebUtmParams } from '../types.js'
import type { ClientCore } from './core.js'
import { bytesToHex } from './crypto.js'
import { isPlainObject } from './shared.js'
import { MAX_UTM_VALUE_LENGTH, UTM_KEYS } from './utm-parse.js'

const MAX_EMAIL_LENGTH = 254
const MAX_REDIRECT_URL_LENGTH = 2048
const VALID_UTM_KEYS = new Set<string>(UTM_KEYS)
const UTM_KEY_LIST = `${UTM_KEYS.slice(0, -1).join(', ')}, and ${UTM_KEYS.at(-1)}`
const EMAIL_RE =
  /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+(?:[A-Z]{2,}|xn--[A-Z0-9-]{1,58}[A-Z0-9])$/i
const INVALID_ATTEMPT_ID_RE = /[/\\?%#\s\x00-\x1f\x7f]/
const EXPLICIT_HTTP_SCHEME_RE = /^https?:\/\/[^/?#\s\\]/i
const AUTHORITY_USERINFO_RE = /^https?:\/\/[^/?#]*@/i
const UNSAFE_URL_CHARS_RE = /[\x00-\x1f\x7f\\]/
const IDEMPOTENCY_KEY_RE = /^[\x20-\x7e]{1,200}$/

export function validationError(message: string, requestId: string | null = null): AppActorError {
  return new AppActorError({
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    requestId,
  })
}

export function assertSessionAllowed(
  core: ClientCore,
  method: string,
  allowed: ReadonlyArray<ClientCore['config']['session']>,
): void {
  if (!allowed.includes(core.config.session)) {
    const hint =
      method === 'createPortalSession()' && core.config.session === 'guest'
        ? ' Use portalUrl from resumeCheckout() instead.'
        : ''
    throw validationError(`${method} is not available in session: '${core.config.session}'.${hint}`)
  }
}

export function requireNonEmptyString(
  value: unknown,
  field: string,
  requestId: string | null = null,
): string {
  if (typeof value !== 'string') {
    throw validationError(`${field} must be a non-empty string.`, requestId)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw validationError(`${field} must be a non-empty string.`, requestId)
  }
  return trimmed
}

export function validateAttemptId(value: unknown, requestId: string | null = null): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    INVALID_ATTEMPT_ID_RE.test(value)
  ) {
    throw validationError('attemptId must be a valid identifier.', requestId)
  }
  return value
}

const IPV4_LOOPBACK_RE = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6_MAPPED_HEX_LOOPBACK_RE = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/

function isIpv4Loopback(value: string): boolean {
  const match = IPV4_LOOPBACK_RE.exec(value)
  if (!match) return false
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/\.$/, '').toLowerCase()
  if (
    normalized === 'localhost' ||
    (normalized.endsWith('.localhost') && normalized.length > '.localhost'.length) ||
    isIpv4Loopback(normalized)
  ) {
    return true
  }
  const ipv6 =
    normalized.startsWith('[') && normalized.endsWith(']')
      ? normalized.slice(1, -1)
      : normalized
  if (ipv6 === '::1') {
    return true
  }
  if (ipv6.startsWith('::ffff:')) {
    const tail = ipv6.slice('::ffff:'.length)
    return isIpv4Loopback(tail) || IPV6_MAPPED_HEX_LOOPBACK_RE.test(ipv6)
  }
  return false
}

export function requireValidUrl(
  value: unknown,
  field: string,
  requestId: string | null,
  environment: AppActorEnvironment,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value !== value.trim() ||
    UNSAFE_URL_CHARS_RE.test(value) ||
    !EXPLICIT_HTTP_SCHEME_RE.test(value)
  ) {
    throw validationError(`Invalid ${field} in response.`, requestId)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw validationError(`Invalid ${field} URL in response.`, requestId)
  }
  if (parsed.username || parsed.password || AUTHORITY_USERINFO_RE.test(value)) {
    throw validationError(`Invalid ${field} URL in response.`, requestId)
  }
  const isHttps = parsed.protocol === 'https:'
  const isSandboxLoopbackHttp =
    environment === 'sandbox' && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (!isHttps && !isSandboxLoopbackHttp) {
    throw validationError(`Unsupported ${field} protocol in response.`, requestId)
  }
  if (environment === 'production' && isLoopbackHost(parsed.hostname)) {
    throw validationError(`Unsupported ${field} host in response.`, requestId)
  }
  return parsed.href
}

function validateRedirectUrl(
  raw: string,
  field: string,
  environment: AppActorEnvironment,
): string {
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REDIRECT_URL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    /\s/.test(trimmed) ||
    !EXPLICIT_HTTP_SCHEME_RE.test(trimmed)
  ) {
    throw validationError(`${field} must be a valid URL.`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw validationError(`${field} must be a valid absolute URL.`)
  }
  if (
    parsed.username ||
    parsed.password ||
    AUTHORITY_USERINFO_RE.test(trimmed) ||
    parsed.hash ||
    trimmed.includes('#') ||
    trimmed.includes('*')
  ) {
    throw validationError(`${field} must not contain credentials, fragments, or wildcards.`)
  }
  const isHttps = parsed.protocol === 'https:'
  const isSandboxLoopbackHttp =
    environment === 'sandbox' && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (!isHttps && !isSandboxLoopbackHttp) {
    throw validationError(
      environment === 'production'
        ? `${field} must use HTTPS.`
        : `${field} must use HTTPS (or loopback HTTP in sandbox).`,
    )
  }
  if (environment === 'production' && isLoopbackHost(parsed.hostname)) {
    throw validationError(`${field} must not use a loopback host in production.`)
  }
  return trimmed
}

export function resolveRedirectUrl(
  raw: string | undefined,
  field: string,
  environment: AppActorEnvironment,
): string {
  if (raw !== undefined) {
    if (typeof raw !== 'string') {
      throw validationError(`${field} must be a string URL when provided.`)
    }
    return validateRedirectUrl(raw, field, environment)
  }
  const loc = (globalThis as { location?: { origin?: unknown; pathname?: unknown } }).location
  const origin = typeof loc?.origin === 'string' ? loc.origin : ''
  if (!origin || origin === 'null') {
    throw validationError(`${field} is required when global location is unavailable.`)
  }
  const pathname = typeof loc?.pathname === 'string' && loc.pathname.startsWith('/') ? loc.pathname : '/'
  return validateRedirectUrl(`${origin}${pathname}`, field, environment)
}

function generateIdempotencyKey(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID()
  }
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = c.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = bytesToHex(bytes)
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `idemp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`
}

export function resolveIdempotencyKey(raw: string | undefined): string {
  if (raw === undefined) {
    return generateIdempotencyKey()
  }
  if (typeof raw !== 'string') {
    throw validationError('idempotencyKey must be a string between 1 and 200 printable ASCII characters.')
  }
  const trimmed = raw.trim()
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw validationError('idempotencyKey must be between 1 and 200 printable ASCII characters.')
  }
  return trimmed
}

export function normalizeUtmParams(raw: unknown): WebUtmParams | undefined {
  if (raw === null) {
    return undefined
  }
  if (!isPlainObject(raw)) {
    throw validationError(`utm must be an object containing optional ${UTM_KEY_LIST} strings.`)
  }
  const out: Partial<Record<keyof WebUtmParams, string>> = {}
  let found = false
  for (const [key, value] of Object.entries(raw)) {
    if (!VALID_UTM_KEYS.has(key)) {
      throw validationError(`utm only supports ${UTM_KEY_LIST}.`)
    }
    if (value === undefined) {
      continue
    }
    if (typeof value !== 'string') {
      throw validationError(`utm.${key} must be a string.`)
    }
    const trimmed = value.trim()
    if (trimmed.length === 0) {
      continue
    }
    if (trimmed.length > MAX_UTM_VALUE_LENGTH) {
      throw validationError(`utm.${key} must be at most ${MAX_UTM_VALUE_LENGTH} characters.`)
    }
    out[key as keyof WebUtmParams] = trimmed
    found = true
  }
  return found ? out : undefined
}

export function validateEmail(raw: unknown, field = 'email'): string {
  if (typeof raw !== 'string') {
    throw validationError(`${field} must be a valid email address.`)
  }
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_EMAIL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    !EMAIL_RE.test(trimmed)
  ) {
    throw validationError(`${field} must be a valid email address.`)
  }
  return trimmed
}
