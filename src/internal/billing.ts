import { AppActorError, isAppActorError } from '../errors.js'
import {
  createAbortedError,
  errorSource,
  extractRequestId,
  isAbortError,
  normalizeErrorResponse,
} from './error-utils.js'
import type { ClientCore } from './core.js'
import { combineAbortSignals, isJsonResponse, parseJsonErrorBody, raceAbort, safeParseJson } from './http.js'
import {
  MAX_CLOCK_OFFSET_SECONDS,
  MAX_PLAUSIBLE_TIMESTAMP,
  MIN_PLAUSIBLE_TIMESTAMP,
  randomHexBytes,
  requireSubtle,
  sha256Hex,
  verifyNonceResponse,
} from './signature.js'

const BILLING_AUTH_CODES = new Set([
  'AUTH_ERROR',
  'INVALID_API_KEY',
  'INVALID_GUEST_SECRET',
  'INVALID_IDENTITY_TOKEN',
  'AUTH_REQUIRED',
])
const GUEST_SECRET_RE = /^[0-9a-f]{64}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function authRequiredError(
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

function isIdentityFailure(error: AppActorError): boolean {
  return error.code === 'INVALID_IDENTITY_TOKEN' || error.code === 'AUTH_REQUIRED'
}

function isTransientTokenError(err: unknown): boolean {
  if (err instanceof TypeError) {
    return true
  }
  if (typeof err === 'object' && err !== null) {
    return (err as { code?: unknown }).code === 'auth/network-request-failed'
  }
  return false
}

function redactText(text: string, secret: string): string {
  return secret.length > 0 && text.includes(secret) ? text.split(secret).join('[redacted]') : text
}

function redactValue(value: unknown, secret: string): unknown {
  if (typeof value === 'string') return redactText(value, secret)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secret))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, secret)
    }
    return out
  }
  return value
}

export function redactSecretFromError(err: unknown, secret: string): unknown {
  if (!isAppActorError(err)) {
    return err
  }
  const hasCause = 'cause' in err || err.cause !== undefined
  const requestId = secret && err.requestId?.includes(secret) ? null : err.requestId
  const message = secret ? redactText(err.message, secret) : err.message
  const details =
    err.details !== undefined
      ? secret
        ? (redactValue(err.details, secret) as Record<string, unknown>)
        : err.details
      : undefined
  if (
    !hasCause &&
    requestId === err.requestId &&
    message === err.message &&
    JSON.stringify(details) === JSON.stringify(err.details)
  ) {
    return err
  }
  return new AppActorError({
    code: err.code,
    message,
    retryable: err.retryable,
    requestId,
    ...(err.status !== undefined ? { status: err.status } : {}),
    ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    ...(details !== undefined ? { details } : {}),
  })
}

function decodeBase64UrlText(segment: string): string | null {
  if (segment.length === 0 || !BASE64URL_RE.test(segment)) {
    return null
  }
  const unpadded = segment.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) {
    return null
  }
  const base64 = unpadded.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

async function computeTokenIdentity(token: string): Promise<string> {
  const parts = token.split('.')
  if (parts.length === 3) {
    const decoded = decodeBase64UrlText(parts[1])
    if (decoded !== null) {
      const parsed = safeParseJson(decoded)
      if (parsed.ok && isPlainObject(parsed.value)) {
        const sub = parsed.value.sub
        if (typeof sub === 'string' && sub.length > 0) {
          const iss = typeof parsed.value.iss === 'string' ? parsed.value.iss : ''
          const fb = isPlainObject(parsed.value.firebase) ? parsed.value.firebase : undefined
          const tenant =
            typeof fb?.tenant === 'string'
              ? fb.tenant
              : typeof parsed.value.tenant === 'string'
                ? parsed.value.tenant
                : ''
          return `jwt:${await sha256Hex(JSON.stringify([iss, tenant, sub]))}`
        }
      }
    }
  }
  return `raw:${await sha256Hex(token)}`
}

function getSessionStorageSafe(): Storage | null {
  if (typeof globalThis.window === 'undefined' || typeof globalThis.document === 'undefined') {
    return null
  }
  try {
    const storage = globalThis.sessionStorage
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage
    }
  } catch {
  }
  return null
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

export interface BillingRuntime {
  request(options: BillingRequestOptions): Promise<BillingResponse>
  isGuestSecretPersisted(): boolean
}

export function createBillingRuntime(core: ClientCore): BillingRuntime {
  type TokenSlot = {
    epoch: number
    promise: Promise<string | null>
    waiters: number
    settled: boolean
  }
  let inFlightTokenSlot: TokenSlot | null = null
  let inFlightForcedTokenSlot: TokenSlot | null = null
  let lastTokenIdentity: string | null = null
  let guestSession: { storageKey: string; secret: string } | null = null
  let inFlightGuestSecretPromise: Promise<string> | null = null

  const assertRequestActive = (signal?: AbortSignal, expectedEpoch?: number, requestId?: string | null) => {
    if (core.isDestroyed()) {
      throw createAbortedError(requestId, 'AppActor client has been destroyed.')
    }
    if (signal?.aborted) {
      throw createAbortedError(requestId)
    }
    if (expectedEpoch !== undefined && core.getEpoch() !== expectedEpoch) {
      throw createAbortedError(requestId)
    }
  }

  const clearTokenSlots = () => {
    inFlightTokenSlot = null
    inFlightForcedTokenSlot = null
  }

  const clearDirectSessionState = () => {
    const hasSession = lastTokenIdentity !== null || core.getCustomerInfoSnapshot() !== null
    lastTokenIdentity = null
    clearTokenSlots()
    if (!hasSession) {
      return
    }
    const newEpoch = core.advanceEpoch()
    core.clearCustomerInfo(newEpoch, core.nextCustomerInfoSeq(), true)
  }

  const clearTokenSlotIfMatch = (forceRefresh: boolean, promise: Promise<string | null>) => {
    if (forceRefresh) {
      if (inFlightForcedTokenSlot?.promise === promise) {
        inFlightForcedTokenSlot = null
      }
    } else if (inFlightTokenSlot?.promise === promise) {
      inFlightTokenSlot = null
    }
  }

  const startTokenAcquire = (requestEpoch: number, forceRefresh: boolean): TokenSlot => {
    const getToken = core.config.getToken!
    let slot!: TokenSlot
    const promise = (async () => {
      try {
        const raw = await getToken({ forceRefresh })
        if (typeof raw !== 'string') return null
        const trimmed = raw.trim()
        return trimmed.length > 0 ? trimmed : null
      } catch (err) {
        if (isAppActorError(err)) throw err
        if (isAbortError(err)) throw createAbortedError()
        if (isTransientTokenError(err)) {
          throw new AppActorError({
            code: 'NETWORK_ERROR',
            message: 'Network error while acquiring authentication token.',
            retryable: true,
            requestId: null,
          })
        }
        throw authRequiredError('Failed to acquire authentication token.')
      }
    })().finally(() => {
      slot.settled = true
      clearTokenSlotIfMatch(forceRefresh, promise)
    })
    slot = { epoch: requestEpoch, promise, waiters: 0, settled: false }
    if (forceRefresh) {
      inFlightForcedTokenSlot = slot
    } else {
      inFlightTokenSlot = slot
    }
    return slot
  }

  const acquireDirectToken = async (opts: {
    forceRefresh: boolean
    signal?: AbortSignal
  }): Promise<{ token: string | null; epoch: number }> => {
    assertRequestActive(opts.signal)
    if (typeof core.config.getToken !== 'function') {
      throw authRequiredError("getToken callback is required when session is 'direct'.")
    }
    const controller = new AbortController()
    const untrack = core.trackAbortController(controller)
    const combined = combineAbortSignals([controller.signal, opts.signal])
    let slot: TokenSlot | null = null
    let aborted = false
    let onAbortRelease: (() => void) | undefined
    try {
      const currentEpoch = core.getEpoch()
      const existing = opts.forceRefresh ? inFlightForcedTokenSlot : inFlightTokenSlot
      slot =
        existing !== null && existing.epoch === currentEpoch
          ? existing
          : startTokenAcquire(currentEpoch, opts.forceRefresh)
      slot.waiters += 1
      const activeSlot = slot
      onAbortRelease = () => {
        if (!activeSlot.settled && activeSlot.waiters === 1) {
          clearTokenSlotIfMatch(opts.forceRefresh, activeSlot.promise)
        }
      }
      if (combined.signal.aborted) {
        onAbortRelease()
      } else {
        combined.signal.addEventListener('abort', onAbortRelease, { once: true })
      }
      const token = await raceAbort(activeSlot.promise, combined.signal)
      return { token, epoch: activeSlot.epoch }
    } catch (err) {
      aborted = combined.signal.aborted || isAbortError(err)
      if (isAppActorError(err)) {
        throw err
      }
      if (aborted) {
        throw createAbortedError()
      }
      throw err
    } finally {
      if (onAbortRelease !== undefined) {
        combined.signal.removeEventListener('abort', onAbortRelease)
      }
      if (slot !== null) {
        slot.waiters -= 1
        if (aborted && !slot.settled && slot.waiters === 0) {
          clearTokenSlotIfMatch(opts.forceRefresh, slot.promise)
        }
      }
      combined.cleanup()
      untrack()
    }
  }

  const resolveGuestSecret = async (signal?: AbortSignal, expectedEpoch?: number): Promise<string> => {
    if (guestSession !== null) {
      return guestSession.secret
    }
    if (inFlightGuestSecretPromise === null) {
      const promise = (async () => {
        const pkHash = await sha256Hex(core.config.publicKey)
        const storageKey = `appactor:guest:${pkHash.slice(0, 16)}:${core.config.environment}`
        const storage = getSessionStorageSafe()
        if (storage !== null) {
          try {
            const existing = storage.getItem(storageKey)
            if (existing !== null && GUEST_SECRET_RE.test(existing)) {
              guestSession = { storageKey, secret: existing }
              return existing
            }
          } catch {
          }
        }
        const generated = randomHexBytes(32)
        guestSession = { storageKey, secret: generated }
        if (storage !== null) {
          try {
            storage.setItem(storageKey, generated)
          } catch {
          }
        }
        return generated
      })().finally(() => {
        if (inFlightGuestSecretPromise === promise) {
          inFlightGuestSecretPromise = null
        }
      })
      inFlightGuestSecretPromise = promise
    }
    const secret = await inFlightGuestSecretPromise
    assertRequestActive(signal, expectedEpoch)
    return secret
  }

  const sendSignedBillingRequest = async (
    credential: string | null,
    options: BillingRequestOptions,
    rawBody: string | undefined,
    reqBodyBytes: Uint8Array,
    runEpoch: number,
  ): Promise<BillingAttempt> => {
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

    assertRequestActive(options.signal, runEpoch, raw.requestId)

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
        assertRequestActive(options.signal, runEpoch, raw.requestId)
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
          assertRequestActive(options.signal, runEpoch, raw.requestId)
          throw redactSecretFromError(err, credential ?? '')
        }
        assertRequestActive(options.signal, runEpoch, raw.requestId)
        core.calibrateClock(sigTimestamp)
      }
      assertRequestActive(options.signal, runEpoch, raw.requestId)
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
      throw redactSecretFromError(normalizeErrorResponse(raw.status, body, raw.headers), credential ?? '')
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

  return {
    isGuestSecretPersisted(): boolean {
      // Read back at checkout completion in case the write silently failed or storage changed.
      if (!guestSession) return false
      try {
        return getSessionStorageSafe()?.getItem(guestSession.storageKey) === guestSession.secret
      } catch {
        return false
      }
    },

    async request(options: BillingRequestOptions): Promise<BillingResponse> {
      assertRequestActive(options.signal, options.expectedEpoch)
      requireSubtle()
      const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined
      const reqBodyBytes =
        rawBody !== undefined ? new TextEncoder().encode(rawBody) : new Uint8Array(0)

      if (options.anonymous) {
        const runEpoch = core.getEpoch()
        const result = await sendSignedBillingRequest(null, options, rawBody, reqBodyBytes, runEpoch)
        if (result.kind === 'unauthorized') {
          throw result.error
        }
        return result
      }

      if (core.config.session === 'guest') {
        const guestSecret = await resolveGuestSecret(options.signal, options.expectedEpoch)
        const runEpoch = core.getEpoch()
        const result = await sendSignedBillingRequest(guestSecret, options, rawBody, reqBodyBytes, runEpoch)
        if (result.kind === 'unauthorized') {
          throw result.error
        }
        return result
      }

      let acquired: { token: string | null; epoch: number }
      try {
        acquired = await acquireDirectToken({ forceRefresh: false, signal: options.signal })
      } catch (err) {
        assertRequestActive(options.signal, options.expectedEpoch)
        if (isAppActorError(err) && isIdentityFailure(err)) {
          clearDirectSessionState()
        }
        throw err
      }
      assertRequestActive(options.signal, options.expectedEpoch)
      if (core.getEpoch() !== acquired.epoch) {
        throw createAbortedError()
      }

      const token = acquired.token
      if (token === null) {
        clearDirectSessionState()
        throw authRequiredError('Authentication token is missing.')
      }

      const identity = await computeTokenIdentity(token)
      assertRequestActive(options.signal, options.expectedEpoch)
      if (core.getEpoch() !== acquired.epoch && lastTokenIdentity !== identity) {
        throw createAbortedError()
      }

      if (lastTokenIdentity !== null && lastTokenIdentity !== identity) {
        const newEpoch = core.advanceEpoch()
        lastTokenIdentity = identity
        clearTokenSlots()
        core.clearCustomerInfo(newEpoch, core.nextCustomerInfoSeq(), true)
        if (options.expectedEpoch !== undefined) {
          throw createAbortedError()
        }
      } else {
        lastTokenIdentity = identity
      }

      const runEpoch = core.getEpoch()
      const first = await sendSignedBillingRequest(token, options, rawBody, reqBodyBytes, runEpoch)
      if (first.kind === 'ok') {
        return first
      }

      // An unsigned challenge can prompt one refresh, but cannot invalidate
      // the session. A normal provider lookup still handles sign-out/switches.
      let refreshedToken: string | null
      try {
        refreshedToken = (await acquireDirectToken({ forceRefresh: true, signal: options.signal })).token
      } catch (err) {
        assertRequestActive(options.signal, runEpoch, first.error.requestId)
        if (!isAppActorError(err) || !isIdentityFailure(err)) throw err
        if (first.verified) clearDirectSessionState()
        throw first.error
      }
      assertRequestActive(options.signal, runEpoch, first.error.requestId)

      if (refreshedToken === null || refreshedToken === token) {
        if (first.verified) clearDirectSessionState()
        throw first.error
      }

      const refreshedIdentity = await computeTokenIdentity(refreshedToken)
      assertRequestActive(options.signal, runEpoch, first.error.requestId)
      if (identity.startsWith('jwt:') && refreshedIdentity.startsWith('jwt:') && identity !== refreshedIdentity) {
        if (first.verified) clearDirectSessionState()
        throw first.error
      }

      // Reserve the invalidation before onAttemptStart assigns the retry's commit sequence.
      const clearSeq = refreshedIdentity !== identity ? core.nextCustomerInfoSeq() : null
      const retry = await sendSignedBillingRequest(refreshedToken, options, rawBody, reqBodyBytes, runEpoch)
      assertRequestActive(options.signal, runEpoch, retry.kind === 'ok' ? retry.requestId : retry.error.requestId)
      if (retry.kind === 'unauthorized') {
        if (retry.verified) clearDirectSessionState()
        throw retry.error
      }
      if (clearSeq !== null) {
        lastTokenIdentity = refreshedIdentity
        core.clearCustomerInfo(runEpoch, clearSeq, true)
      }
      return retry
    },
  }
}
