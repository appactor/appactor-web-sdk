import { AppActorError, isAppActorError } from '../errors.js'
import type { ClientCore } from './core.js'
import { randomHexBytes, requireSubtle, sha256Hex } from './crypto.js'
import { authRequiredError, isIdentityFailure } from './error-utils.js'
import { safeParseJson } from './http.js'
import { getSessionStorageSafe } from './session-storage.js'
import { combineAbortSignals, createAbortedError, isAbortError, isPlainObject, raceAbort } from './shared.js'
import { sendSignedBillingRequest, type BillingRequestOptions, type BillingResponse } from './signed-billing.js'

const GUEST_SECRET_RE = /^[0-9a-f]{64}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/

function isTransientTokenError(err: unknown): boolean {
  if (err instanceof TypeError) {
    return true
  }
  if (typeof err === 'object' && err !== null) {
    return (err as { code?: unknown }).code === 'auth/network-request-failed'
  }
  return false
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

  const clearTokenSlots = () => {
    inFlightTokenSlot = null
    inFlightForcedTokenSlot = null
  }

  const clearDirectSessionState = () => {
    const hasSession = lastTokenIdentity !== null || core.getCustomerInfoSnapshot() !== null
    lastTokenIdentity = null
    clearTokenSlots()
    if (!hasSession) {
      core.pendingCheckout.clear()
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
    core.assertActive(opts.signal)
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
    core.assertActive(signal, expectedEpoch)
    return secret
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
      core.assertActive(options.signal, options.expectedEpoch)
      requireSubtle()
      const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined
      const reqBodyBytes =
        rawBody !== undefined ? new TextEncoder().encode(rawBody) : new Uint8Array(0)

      // Bind every attempt, including the refresh retry, to the same serialized body.
      const send = (credential: string | null, epoch: number) =>
        sendSignedBillingRequest(core, credential, options, rawBody, reqBodyBytes, epoch)

      if (options.anonymous || core.config.session === 'guest') {
        const credential = options.anonymous
          ? null
          : await resolveGuestSecret(options.signal, options.expectedEpoch)
        const result = await send(credential, core.getEpoch())
        if (result.kind === 'unauthorized') throw result.error
        return result
      }

      let acquired: { token: string | null; epoch: number }
      try {
        acquired = await acquireDirectToken({ forceRefresh: false, signal: options.signal })
      } catch (err) {
        core.assertActive(options.signal, options.expectedEpoch)
        if (isAppActorError(err) && isIdentityFailure(err)) {
          clearDirectSessionState()
        }
        throw err
      }
      core.assertActive(options.signal, options.expectedEpoch)
      if (core.getEpoch() !== acquired.epoch) {
        throw createAbortedError()
      }

      const token = acquired.token
      if (token === null) {
        clearDirectSessionState()
        throw authRequiredError('Authentication token is missing.')
      }

      const identity = await computeTokenIdentity(token)
      core.assertActive(options.signal, options.expectedEpoch)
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
      const first = await send(token, runEpoch)
      if (first.kind === 'ok') {
        return first
      }

      // An unsigned challenge can prompt one refresh, but cannot invalidate
      // the session. A normal provider lookup still handles sign-out/switches.
      let refreshedToken: string | null
      try {
        refreshedToken = (await acquireDirectToken({ forceRefresh: true, signal: options.signal })).token
      } catch (err) {
        core.assertActive(options.signal, runEpoch, first.error.requestId)
        if (!isAppActorError(err) || !isIdentityFailure(err)) throw err
        if (first.verified) clearDirectSessionState()
        throw first.error
      }
      core.assertActive(options.signal, runEpoch, first.error.requestId)

      if (refreshedToken === null || refreshedToken === token) {
        if (first.verified) clearDirectSessionState()
        throw first.error
      }

      const refreshedIdentity = await computeTokenIdentity(refreshedToken)
      core.assertActive(options.signal, runEpoch, first.error.requestId)
      if (identity.startsWith('jwt:') && refreshedIdentity.startsWith('jwt:') && identity !== refreshedIdentity) {
        if (first.verified) clearDirectSessionState()
        throw first.error
      }

      // Reserve the invalidation before onAttemptStart assigns the retry's commit sequence.
      const clearSeq = refreshedIdentity !== identity ? core.nextCustomerInfoSeq() : null
      const retry = await send(refreshedToken, runEpoch)
      core.assertActive(options.signal, runEpoch, retry.kind === 'ok' ? retry.requestId : retry.error.requestId)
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
