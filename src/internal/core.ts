import type { NormalizedConfig } from '../config.js'
import type { CustomerInfo, CustomerInfoListener } from '../types.js'
import { createBillingRuntime, type BillingRuntime } from './billing.js'
import { createCheckoutEvents } from './checkout-events.js'
import { createHttpTransport, type HttpTransport } from './http.js'
import { createPendingCheckout } from './session-storage.js'
import { assertStillActive, createAbortedError, isPlainObject, monotonicMs } from './shared.js'
import {
  MAX_CLOCK_OFFSET_SECONDS,
  MAX_PLAUSIBLE_TIMESTAMP,
  MIN_PLAUSIBLE_TIMESTAMP,
} from './signature.js'

const MAX_SLEEP_DRIFT_MS = 30_000
const CLOCK_RECALIBRATION_DRIFT_SECONDS = 15

function createCustomerInfoSnapshot(info: CustomerInfo): CustomerInfo {
  return Object.freeze({
    ...info,
    entitlements: Object.freeze(info.entitlements.map((ent) => Object.freeze({ ...ent }))),
    subscriptions: Object.freeze(info.subscriptions.map((sub) => Object.freeze({ ...sub }))),
  })
}

function areArraysEqual<T>(
  a: ReadonlyArray<T>,
  b: ReadonlyArray<T>,
  equal: (left: T, right: T) => boolean,
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!equal(a[i], b[i])) return false
  }
  return true
}

function isCustomerInfoEqual(prev: CustomerInfo, next: CustomerInfo): boolean {
  if (prev === next) return true
  if (prev.environment !== next.environment || prev.accessStatus !== next.accessStatus) {
    return false
  }
  return (
    areArraysEqual(
      prev.entitlements,
      next.entitlements,
      (a, b) =>
        a.key === b.key &&
        a.isActive === b.isActive &&
        a.status === b.status &&
        a.store === b.store &&
        a.productId === b.productId &&
        a.expiresAt === b.expiresAt &&
        a.willRenew === b.willRenew,
    ) &&
    areArraysEqual(
      prev.subscriptions,
      next.subscriptions,
      (a, b) =>
        a.subscriptionId === b.subscriptionId &&
        a.stripeCustomerId === b.stripeCustomerId &&
        a.store === b.store &&
        a.canManage === b.canManage &&
        a.expiresAt === b.expiresAt &&
        a.willRenew === b.willRenew,
    )
  )
}

export interface ClientCore {
  readonly config: NormalizedConfig
  readonly http: HttpTransport
  readonly billing: BillingRuntime
  readonly pendingCheckout: ReturnType<typeof createPendingCheckout>
  readonly checkoutEvents: ReturnType<typeof createCheckoutEvents>
  getEpoch(): number
  getBackendAccountRevision(): number
  assertBackendAccount(revision: number, data: unknown, requestId: string | null): void
  isDestroyed(): boolean
  isClockCalibrated(): boolean
  getCalibratedNowSeconds(): number
  calibrateClock(serverTimestampSec: number): boolean
  assertActive(signal?: AbortSignal, expectedEpoch?: number, requestId?: string | null): void
  getCustomerInfoSnapshot(): CustomerInfo | null
  nextCustomerInfoSeq(): number
  commitCustomerInfo(info: CustomerInfo, requestEpoch: number, seq: number): boolean
  clearCustomerInfo(requestEpoch: number, seq: number, notify?: boolean, failingCheckout?: AbortSignal): boolean
  onCustomerInfoChanged(listener: CustomerInfoListener): () => void
  advanceEpoch(): number
  trackAbortController(controller: AbortController): () => void
  trackCheckoutController(controller: AbortController, mode: 'account' | 'guest'): () => void
  destroy(): void
}

// Per-instance runtime core; all mutable state stays inside the factory closure.
export function createClientCore(config: NormalizedConfig): ClientCore {
  let epoch = 0
  let destroyed = false
  let calibratedServerSec: number | null = null
  let calibratedMonoMs: number | null = null
  let calibratedWallMs: number | null = null
  let customerInfoSeq = 0
  let latestCommittedInfoSeq = 0
  let customerInfo: CustomerInfo | null = config.initialCustomerInfo
    ? createCustomerInfoSnapshot(config.initialCustomerInfo)
    : null
  // Backend cookies can change independently of the guest session and catalog.
  let backendAccountRevision = 0
  let backendAccountId = config.session === 'backend' ? customerInfo?.appUserId : undefined
  const activeControllers = new Set<AbortController>()
  const accountCheckoutControllers = new Set<AbortController>()
  const epochAgnosticControllers = new Set<AbortController>()
  const listeners = new Set<CustomerInfoListener>()

  const abortControllers = (set: Set<AbortController>, except?: AbortSignal) => {
    const controllers = Array.from(set)
    const abortError = createAbortedError()
    for (const controller of controllers) {
      if (controller.signal === except) continue
      set.delete(controller)
      controller.abort(abortError)
    }
  }

  function notifyCustomerInfo(snapshot: CustomerInfo | null, requestEpoch: number, seq: number) {
    for (const listener of Array.from(listeners)) {
      if (destroyed || requestEpoch !== epoch || seq !== latestCommittedInfoSeq) break
      if (!listeners.has(listener)) continue
      try {
        listener(snapshot)
      } catch {
        // Isolate subscriber errors so remaining listeners and callers proceed.
      }
    }
  }

  const resetAccountCheckouts = (failingCheckout?: AbortSignal) => {
    backendAccountRevision += 1
    backendAccountId = undefined
    core.pendingCheckout.clearAccount()
    // Let the failing setup reject ready with its own server error and clean itself up.
    abortControllers(accountCheckoutControllers, failingCheckout)
  }

  const http = createHttpTransport({
    customFetch: config.customFetch,
    timeoutMs: config.timeoutMs,
    activeControllers,
    epochAgnosticControllers,
    getEpoch: () => epoch,
    isDestroyed: () => destroyed,
  })

  const core: ClientCore = {
    config,
    http,
    get billing() { return billing },
    pendingCheckout: createPendingCheckout(config),
    checkoutEvents: createCheckoutEvents(config),

    getEpoch(): number {
      return epoch
    },

    getBackendAccountRevision() {
      return backendAccountRevision
    },

    assertBackendAccount(revision, data, requestId) {
      // The BFF may supply the authenticated owner before the first customer snapshot.
      const owner = isPlainObject(data) && typeof data.appUserId === 'string' ? data.appUserId : undefined
      if (revision !== backendAccountRevision ||
          (owner !== undefined && backendAccountId !== undefined && owner !== backendAccountId)) {
        throw createAbortedError(requestId)
      }
      backendAccountId ??= owner
    },

    isDestroyed(): boolean {
      return destroyed
    },

    isClockCalibrated(): boolean {
      return calibratedServerSec !== null && calibratedMonoMs !== null && calibratedWallMs !== null
    },

    getCalibratedNowSeconds(): number {
      const nowWallMs = Date.now()
      if (calibratedServerSec === null || calibratedMonoMs === null || calibratedWallMs === null) {
        return nowWallMs / 1000
      }
      const nowMonoMs = monotonicMs()
      if (
        !Number.isFinite(nowMonoMs) ||
        !Number.isFinite(nowWallMs) ||
        Math.abs((nowWallMs - calibratedWallMs) - (nowMonoMs - calibratedMonoMs)) > MAX_SLEEP_DRIFT_MS
      ) {
        calibratedServerSec = null
        calibratedMonoMs = null
        calibratedWallMs = null
        return Math.floor(nowWallMs / 1000)
      }
      const elapsedSec = Math.max(0, (nowMonoMs - calibratedMonoMs) / 1000)
      return calibratedServerSec + elapsedSec
    },

    calibrateClock(serverTimestampSec: number): boolean {
      const nowWallMs = Date.now()
      const nowMonoMs = monotonicMs()
      const deviceNowSec = nowWallMs / 1000
      if (
        !Number.isFinite(serverTimestampSec) ||
        !Number.isFinite(deviceNowSec) ||
        !Number.isFinite(nowMonoMs) ||
        nowMonoMs < 0 ||
        serverTimestampSec < MIN_PLAUSIBLE_TIMESTAMP ||
        serverTimestampSec > MAX_PLAUSIBLE_TIMESTAMP ||
        Math.abs(serverTimestampSec - deviceNowSec) > MAX_CLOCK_OFFSET_SECONDS
      ) {
        return false
      }
      if (core.isClockCalibrated()) {
        const currentCalibratedSec = core.getCalibratedNowSeconds()
        if (
          core.isClockCalibrated() &&
          serverTimestampSec < currentCalibratedSec - CLOCK_RECALIBRATION_DRIFT_SECONDS
        ) {
          return false
        }
      }
      calibratedServerSec = serverTimestampSec
      calibratedMonoMs = nowMonoMs
      calibratedWallMs = nowWallMs
      return true
    },

    assertActive(signal, expectedEpoch, requestId): void {
      if (destroyed) {
        throw createAbortedError(requestId, 'AppActor client has been destroyed.')
      }
      assertStillActive(core, expectedEpoch, signal, requestId)
    },

    getCustomerInfoSnapshot(): CustomerInfo | null {
      return customerInfo
    },

    nextCustomerInfoSeq(): number {
      customerInfoSeq += 1
      return customerInfoSeq
    },

    commitCustomerInfo(next: CustomerInfo, requestEpoch: number, seq: number): boolean {
      if (destroyed || requestEpoch !== epoch) {
        return false
      }
      if (seq <= latestCommittedInfoSeq) {
        return true
      }
      latestCommittedInfoSeq = seq
      const switchedAccount = backendAccountId !== undefined
        ? backendAccountId !== next.appUserId
        : customerInfo !== null && customerInfo.appUserId !== next.appUserId
      if (switchedAccount) {
        if (config.session === 'backend') resetAccountCheckouts()
        else core.pendingCheckout.clear()
      }
      if (config.session === 'backend') backendAccountId = next.appUserId
      const changed = customerInfo === null || switchedAccount || !isCustomerInfoEqual(customerInfo, next)
      if (!changed && customerInfo?.fetchedAt === next.fetchedAt) {
        return true
      }
      const snapshot = createCustomerInfoSnapshot(next)
      customerInfo = snapshot
      if (!changed) {
        return true
      }
      notifyCustomerInfo(snapshot, requestEpoch, seq)
      return true
    },

    clearCustomerInfo(requestEpoch: number, seq: number, notify = false, failingCheckout?: AbortSignal): boolean {
      if (destroyed || requestEpoch !== epoch || seq <= latestCommittedInfoSeq) {
        return false
      }
      latestCommittedInfoSeq = seq
      const hadSnapshot = customerInfo !== null
      if (config.session === 'backend') resetAccountCheckouts(failingCheckout)
      customerInfo = null
      if (notify && hadSnapshot) notifyCustomerInfo(null, requestEpoch, seq)
      return true
    },

    onCustomerInfoChanged(listener: CustomerInfoListener): () => void {
      if (destroyed) {
        return () => {}
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    advanceEpoch(): number {
      epoch += 1
      core.pendingCheckout.clear()
      abortControllers(accountCheckoutControllers)
      abortControllers(activeControllers)
      return epoch
    },

    trackAbortController(controller: AbortController): () => void {
      activeControllers.add(controller)
      return () => {
        activeControllers.delete(controller)
      }
    },

    trackCheckoutController(controller, mode): () => void {
      // Guests follow the client lifetime, independent of backend account changes.
      if (mode === 'guest') return core.trackAbortController(controller)
      accountCheckoutControllers.add(controller)
      return () => {
        accountCheckoutControllers.delete(controller)
      }
    },

    destroy(): void {
      if (destroyed) {
        return
      }
      destroyed = true
      backendAccountId = undefined
      core.checkoutEvents.destroy()
      core.pendingCheckout.destroy()
      epoch += 1
      customerInfo = null
      abortControllers(accountCheckoutControllers)
      abortControllers(activeControllers)
      abortControllers(epochAgnosticControllers)
      listeners.clear()
    },
  }

  const billing = createBillingRuntime(core)
  return core
}
