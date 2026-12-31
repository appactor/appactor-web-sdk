import { AppActorError } from './errors.js'
import { parseOfferingsResult } from './internal/catalog.js'
import { parseCustomerInfo } from './internal/checkout.js'
import { decodeBase64 } from './internal/signature.js'
import type {
  AppActorClientConfig,
  AppActorEnvironment,
  AppActorSessionMode,
  CustomerInfo,
  DirectAppActorConfig,
  WebOfferingsResult,
  WebUtmConfig,
} from './types.js'

export const DEFAULT_BASE_PATH = '/api/billing'
export const DEFAULT_API_BASE_URL = 'https://api.appactor.com'
export const DEFAULT_TIMEOUT_MS = 15_000
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 300_000

const VALID_ENVIRONMENTS = new Set<string>(['production', 'sandbox'])
const VALID_SESSION_MODES = new Set<string>(['backend', 'direct', 'guest'])
const KEY_ID_RE = /^[0-9a-f]{16}$/

export interface SigningKeyOverrides {
  readonly signingKeys?: Readonly<Record<string, string>>
  readonly signingPublicKey?: string
  readonly signingRootPublicKey?: string
}

export interface NormalizedConfig {
  readonly publicKey: string
  readonly environment: AppActorEnvironment
  readonly session: AppActorSessionMode
  readonly basePath: string
  readonly apiBaseUrl: string
  readonly timeoutMs: number
  readonly utm: false | {
    readonly storage: 'session' | 'local'
    readonly ttlDays: number
    readonly canCollect?: () => boolean
  }
  readonly customFetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly getToken?: DirectAppActorConfig['getToken']
  readonly initialOfferings: WebOfferingsResult | null
  readonly initialCustomerInfo: CustomerInfo | null
  readonly signingKeys?: Readonly<Record<string, string>>
  readonly signingPublicKey?: string
  readonly signingRootPublicKey?: string
}

function configError(
  code: 'VALIDATION_ERROR' | 'INVALID_ENVIRONMENT',
  message: string,
): AppActorError {
  return new AppActorError({
    code,
    message,
    retryable: false,
    requestId: null,
  })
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

function normalizeBasePath(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_BASE_PATH
  if (typeof raw !== 'string') {
    throw configError('VALIDATION_ERROR', 'basePath must be a string starting with "/".')
  }
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    throw configError('VALIDATION_ERROR', 'basePath must be a relative path starting with a single "/".')
  }
  if (trimmed.includes('?') || trimmed.includes('#') || /[\x00-\x1f\x7f\\]/.test(trimmed)) {
    throw configError('VALIDATION_ERROR', 'basePath must not contain query parameters, fragments, control characters, or backslashes.')
  }
  return trimmed.replace(/\/+$/, '')
}

function normalizeApiBaseUrl(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_API_BASE_URL
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw configError('VALIDATION_ERROR', 'apiBaseUrl must be a valid HTTPS URL.')
  }
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw configError('VALIDATION_ERROR', 'apiBaseUrl must be a valid absolute URL.')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw configError('VALIDATION_ERROR', 'apiBaseUrl must not contain credentials, query parameters, or fragments.')
  }
  const isHttps = parsed.protocol === 'https:'
  const isDevHttp = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (!isHttps && !isDevHttp) {
    throw configError('VALIDATION_ERROR', 'apiBaseUrl must use HTTPS (HTTP is only allowed for loopback development hosts).')
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

function normalizeSigningKeys(
  raw: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw configError('VALIDATION_ERROR', 'signingKeys must be an object mapping 16-hex key IDs to base64 Ed25519 keys.')
  }
  const copy: Record<string, string> = {}
  for (const [keyId, keyBase64] of Object.entries(raw)) {
    if (!KEY_ID_RE.test(keyId)) {
      throw configError('VALIDATION_ERROR', `Invalid signingKeys key ID '${keyId}'.`)
    }
    if (typeof keyBase64 !== 'string' || !decodeBase64(keyBase64, 32)) {
      throw configError('VALIDATION_ERROR', `signingKeys['${keyId}'] must be a base64-encoded 32-byte Ed25519 public key.`)
    }
    copy[keyId] = keyBase64
  }
  return Object.freeze(copy)
}

function normalizeEd25519PublicKey(
  raw: string | undefined,
  fieldName: string,
): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !decodeBase64(raw, 32)) {
    throw configError('VALIDATION_ERROR', `${fieldName} must be a base64-encoded 32-byte Ed25519 public key.`)
  }
  return raw
}

function normalizeTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_TIMEOUT_MS ||
    raw > MAX_TIMEOUT_MS
  ) {
    throw configError('VALIDATION_ERROR', `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`)
  }
  return raw
}

function normalizeUtm(raw: AppActorClientConfig['utm']): NormalizedConfig['utm'] {
  if (raw === undefined || raw === false) return false
  if (raw !== true && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw configError('VALIDATION_ERROR', 'utm must be a boolean or a configuration object.')
  }
  const options: WebUtmConfig = raw === true ? {} : raw
  const { storage = 'session', ttlDays = 7, canCollect } = options
  if (storage !== 'session' && storage !== 'local') {
    throw configError('VALIDATION_ERROR', "utm.storage must be 'session' or 'local'.")
  }
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 30) {
    throw configError('VALIDATION_ERROR', 'utm.ttlDays must be an integer between 1 and 30.')
  }
  if (canCollect !== undefined && typeof canCollect !== 'function') {
    throw configError('VALIDATION_ERROR', 'utm.canCollect must be a function.')
  }
  return { storage, ttlDays, canCollect }
}

export function validateConfig(
  config: AppActorClientConfig,
  signingOverrides?: SigningKeyOverrides,
): NormalizedConfig {
  if (typeof config !== 'object' || config === null) {
    throw configError('VALIDATION_ERROR', 'createAppActor(config) requires a configuration object.')
  }

  if (typeof config.publicKey !== 'string') {
    throw configError('VALIDATION_ERROR', 'publicKey must be a non-empty string starting with "pk_".')
  }
  const publicKey = config.publicKey.trim()
  if (!publicKey.startsWith('pk_') || publicKey.length <= 3 || !/^[\x21-\x7e]+$/.test(publicKey)) {
    throw configError('VALIDATION_ERROR', 'publicKey must be a non-empty printable ASCII string starting with "pk_".')
  }

  if (typeof config.environment !== 'string' || !VALID_ENVIRONMENTS.has(config.environment)) {
    throw configError('INVALID_ENVIRONMENT', "environment must be 'production' or 'sandbox'.")
  }
  const environment = config.environment as AppActorEnvironment

  if (typeof config.session !== 'string' || !VALID_SESSION_MODES.has(config.session)) {
    throw configError('VALIDATION_ERROR', "session must be 'backend', 'direct', or 'guest'.")
  }
  const session = config.session as AppActorSessionMode

  if (config.fetch !== undefined && typeof config.fetch !== 'function') {
    throw configError('VALIDATION_ERROR', 'fetch must be a function when provided.')
  }

  const getToken = config.session === 'direct' ? config.getToken : undefined
  if (session === 'direct' && typeof getToken !== 'function') {
    throw configError('VALIDATION_ERROR', "getToken callback is required when session is 'direct'.")
  }
  const basePath = session === 'backend' ? (config as { basePath?: string }).basePath : undefined

  const rawOfferings = config.initialOfferings ?? null
  const initialOfferings =
    rawOfferings !== null ? parseOfferingsResult(rawOfferings, environment, null) : null

  const rawCustomerInfo =
    session === 'guest' ? null : ((config as { initialCustomerInfo?: CustomerInfo | null }).initialCustomerInfo ?? null)
  const initialCustomerInfo =
    rawCustomerInfo !== null ? parseCustomerInfo(rawCustomerInfo, environment, null) : null

  const signingKeys = normalizeSigningKeys(signingOverrides?.signingKeys)
  const signingPublicKey = normalizeEd25519PublicKey(signingOverrides?.signingPublicKey, 'signingPublicKey')
  const signingRootPublicKey = normalizeEd25519PublicKey(
    signingOverrides?.signingRootPublicKey,
    'signingRootPublicKey',
  )

  return {
    publicKey,
    environment,
    session,
    basePath: normalizeBasePath(basePath),
    apiBaseUrl: normalizeApiBaseUrl(config.apiBaseUrl),
    timeoutMs: normalizeTimeoutMs(config.timeoutMs),
    utm: normalizeUtm(config.utm),
    ...(config.fetch !== undefined ? { customFetch: config.fetch } : {}),
    ...(getToken !== undefined ? { getToken } : {}),
    ...(signingKeys !== undefined ? { signingKeys } : {}),
    ...(signingPublicKey !== undefined ? { signingPublicKey } : {}),
    ...(signingRootPublicKey !== undefined ? { signingRootPublicKey } : {}),
    initialOfferings,
    initialCustomerInfo,
  }
}
