import { AppActorError, isAppActorError } from '../errors.js'
import type { ClientCore } from './core.js'
import { randomHexBytes } from './crypto.js'
import {
  authRequiredError,
  errorSource,
  extractRequestId,
  isIdentityFailure,
  markIfConfirmedNotFound,
  normalizeErrorResponse,
} from './error-utils.js'
import { isJsonResponse, parseJsonErrorBody, safeParseJson } from './http.js'
import { isPlainObject, redactSecretFromError } from './shared.js'
import {
  MAX_CLOCK_OFFSET_SECONDS,
  MAX_PLAUSIBLE_TIMESTAMP,
  MIN_PLAUSIBLE_TIMESTAMP,
  verifyNonceResponse,
} from './signature.js'

const BILLING_AUTH_CODES = new Set([
  'AUTH_ERROR',
  'INVALID_API_KEY',
  'INVALID_GUEST_SECRET',
  'INVALID_IDENTITY_TOKEN',
  'AUTH_REQUIRED',
])
const CLOCK_RECALIBRATION_DRIFT_SECONDS = 15
const NON_NEG_INT_RE = /^\d+$/
const SKEW_RETRY_REASONS = new Set<string>([
  'timestamp_out_of_range',
  'intermediate_cert_invalid',
])

function parsePlausibleSigTimestamp(headers: Headers): number | null {
  const raw = headers.get('X-AppActor-Signature-Timestamp')
  if (!raw || !NON_NEG_INT_RE.test(raw)) {
    return null
  }
  const ts = Number(raw)
  return Number.isSafeInteger(ts) ? ts : null
}

export interface BillingRequestOptions {
  path: string
  method: 'GET' | 'POST'
  body?: unknown
  idempotencyKey?: string
  signal?: AbortSignal
  anonymous?: boolean
  expectedEpoch?: number
  onAttemptStart?: (epoch: number) => void
}

export interface BillingResponse {
  data: unknown
  requestId: string | null
  epoch: number
}

type BillingAttempt =
  | ({ kind: 'ok' } & BillingResponse)
  | { kind: 'unauthorized'; error: AppActorError; verified: boolean }

export async function sendSignedBillingRequest(
  core: ClientCore,
  credential: string | null,
  options: BillingRequestOptions,
  rawBody: string | undefined,
  reqBodyBytes: Uint8Array,
  runEpoch: number,
): Promise<BillingAttempt> {
  const url = `${core.config.apiBaseUrl}${options.path}`
  const nonce = randomHexBytes(16)
  const headers: Record<string, string> = {
    'X-API-Key': core.config.publicKey,
    'X-AppActor-Nonce': nonce,
    'X-AppActor-Signature-Binding': 'request',
    'X-AppActor-Signature-Status': 'include',
    'X-AppActor-Signature-Api-Key': 'include',
  }
  if (credential !== null) {
    headers.Authorization = `Bearer ${credential}`
  }
  if (options.idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = options.idempotencyKey
  }

  options.onAttemptStart?.(runEpoch)
  let raw
  try {
    raw = await core.http.requestRaw({
      url,
      method: options.method,
      headers,
      rawBody,
      credentials: 'omit',
      signal: options.signal,
      allowNonOk: true,
    })
  } catch (err) {
    throw redactSecretFromError(err, credential ?? '')
  }

  core.assertActive(options.signal, runEpoch, raw.requestId)

  const hasSignatureHeaders =
    raw.headers.has('X-AppActor-Signature') ||
    raw.headers.has('X-AppActor-Request-Nonce') ||
    raw.headers.has('X-AppActor-Signature-Timestamp')
  if (
    (raw.status === 408 ||
      raw.status === 429 ||
      raw.status === 502 ||
      raw.status === 503 ||
      raw.status === 504) &&
    !hasSignatureHeaders
  ) {
    const normalized = normalizeErrorResponse(raw.status, undefined, raw.headers)
    throw redactSecretFromError(normalized, credential ?? '')
  }

  const ok = raw.status >= 200 && raw.status < 300
  // The API omits signatures on 401. If signature headers are present, verify them.
  const unsigned401 = raw.status === 401 && !hasSignatureHeaders
  const shouldVerify = ok || (!unsigned401 && (isJsonResponse(raw.headers) || hasSignatureHeaders))
  if (shouldVerify) {
    const canCalibrate =
      options.path.startsWith('/v1/billing/') &&
      raw.headers.get('X-AppActor-Signature-Mode')?.toLowerCase() !== 'catalog-v1'
    const deviceNowSec = Date.now() / 1000
    const calibratedNowSec = core.getCalibratedNowSeconds()
    const sigTimestamp = canCalibrate ? parsePlausibleSigTimestamp(raw.headers) : null
    const verifyBase = {
      status: raw.status,
      headers: raw.headers,
      body: raw.bytes,
      expectedNonce: nonce,
      requestId: raw.requestId,
      apiKey: core.config.publicKey,
      method: options.method,
      targetPath: options.path,
      requestBody: reqBodyBytes,
      includeStatus: true,
      includeApiKey: true,
      signingKeys: core.config.signingKeys,
      signingPublicKey: core.config.signingPublicKey,
      signingRootPublicKey: core.config.signingRootPublicKey,
    }
    try {
      await verifyNonceResponse({ ...verifyBase, nowSeconds: calibratedNowSec })
      if (
        sigTimestamp !== null &&
        (!core.isClockCalibrated() || Math.abs(sigTimestamp - calibratedNowSec) > CLOCK_RECALIBRATION_DRIFT_SECONDS)
      ) {
        core.calibrateClock(sigTimestamp)
      }
    } catch (err) {
      core.assertActive(options.signal, runEpoch, raw.requestId)
      const reason = isAppActorError(err) && err.code === 'SIGNATURE_INVALID'
        ? err.details?.reason
        : undefined
      const canRetryAtServerTime =
        !core.isClockCalibrated() &&
        sigTimestamp !== null &&
        typeof reason === 'string' &&
        SKEW_RETRY_REASONS.has(reason) &&
        sigTimestamp >= MIN_PLAUSIBLE_TIMESTAMP &&
        sigTimestamp <= MAX_PLAUSIBLE_TIMESTAMP &&
        Math.abs(sigTimestamp - deviceNowSec) <= MAX_CLOCK_OFFSET_SECONDS
      if (!canRetryAtServerTime) {
        throw redactSecretFromError(err, credential ?? '')
      }
      try {
        await verifyNonceResponse({
          ...verifyBase,
          nowSeconds: sigTimestamp,
          certExpiryFloorSeconds: deviceNowSec,
        })
      } catch {
        core.assertActive(options.signal, runEpoch, raw.requestId)
        throw redactSecretFromError(err, credential ?? '')
      }
      core.assertActive(options.signal, runEpoch, raw.requestId)
      core.calibrateClock(sigTimestamp)
    }
    core.assertActive(options.signal, runEpoch, raw.requestId)
  }

  if (!ok) {
    const body = parseJsonErrorBody(raw.headers, raw.bytes)
    if (raw.status === 401) {
      const source = errorSource(body)
      const code = source?.code
      // Only explicit auth diagnostics may prompt a token refresh. Never take
      // retry policy, customer data or arbitrary details from an unsigned 401.
      if (typeof code !== 'string' || !BILLING_AUTH_CODES.has(code)) {
        const fallback = authRequiredError('Authentication is required.', raw.requestId, 401)
        throw redactSecretFromError(fallback, credential ?? '')
      }
      const normalized = normalizeErrorResponse(
        401,
        { error: { code, message: source?.message } },
        raw.headers,
        raw.requestId ?? extractRequestId(null, body),
      )
      const error = redactSecretFromError(normalized, credential ?? '') as AppActorError
      if (!isIdentityFailure(error)) throw error
      return { kind: 'unauthorized', error, verified: !unsigned401 }
    }
    const err = redactSecretFromError(normalizeErrorResponse(raw.status, body, raw.headers), credential ?? '')
    if (isAppActorError(err)) {
      markIfConfirmedNotFound(err, body)
    }
    throw err
  }

  // Successful responses have already passed strict UTF-8 and signature verification.
  const parsed = safeParseJson(new TextDecoder().decode(raw.bytes))
  const parsedBody = parsed.ok ? parsed.value : undefined
  const requestId = extractRequestId(raw.headers, parsedBody)
  if (!isPlainObject(parsedBody) || !Object.hasOwn(parsedBody, 'data')) {
    throw new AppActorError({
      code: 'VALIDATION_ERROR',
      message: 'Invalid billing response envelope.',
      retryable: false,
      requestId,
    })
  }

  return {
    kind: 'ok',
    data: parsedBody.data,
    requestId,
    epoch: runEpoch,
  }
}
