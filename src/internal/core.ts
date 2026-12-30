import type { NormalizedConfig } from '../config.js'
import { createAbortedError } from './error-utils.js'
import type { CustomerInfo, CustomerInfoListener } from '../types.js'
import { createBillingRuntime, type BillingRuntime } from './billing.js'
import { createHttpTransport, type HttpTransport } from './http.js'
import {
  MAX_CLOCK_OFFSET_SECONDS,
  MAX_PLAUSIBLE_TIMESTAMP,
  MIN_PLAUSIBLE_TIMESTAMP,
} from './signature.js'

const MAX_SLEEP_DRIFT_MS = 30_000
const CLOCK_RECALIBRATION_DRIFT_SECONDS = 15

function monotonicMs(): number {
  if (typeof globalThis.performance?.now === 'function') {
    const ms = globalThis.performance.now()
    if (Number.isFinite(ms) && ms >= 0) {
      return ms
    }
  }
  return Date.now()
}

function parseFiniteIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export function hasEntitlementValue(
  key: string,
  info: CustomerInfo | null | undefined,
  nowMs?: number,
): boolean {
  if (!key || !info || info.accessStatus !== 'active') {
    return false
  }
  return info.entitlements.some((ent) => {
    if (ent.key !== key || ent.isActive !== true) {
      return false
    }
    if (nowMs !== undefined && Number.isFinite(nowMs) && ent.willRenew === false) {
      const expiresAtMs = parseFiniteIsoMs(ent.expiresAt)
      if (expiresAtMs !== null && nowMs >= expiresAtMs) {
        return false
      }
    }
    return true
  })
}

export function cloneCustomerInfo(info: CustomerInfo): CustomerInfo {
  return {
    ...info,
    entitlements: info.entitlements.map((ent) => ({ ...ent })),
    subscriptions: info.subscriptions.map((sub) => ({ ...sub })),
  }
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
  getEpoch(): number
  isDestroyed(): boolean
  isClockCalibrated(): boolean
  getCalibratedNowSeconds(): number
  calibrateClock(serverTimestampSec: number): boolean
  assertActive(signal?: AbortSignal): void
  getCustomerInfoSnapshot(): CustomerInfo | null
  hasEntitlement(key: string): boolean
  nextCustomerInfoSeq(): number
  commitCustomerInfo(info: CustomerInfo, requestEpoch: number, seq: number): boolean
  clearCustomerInfo(requestEpoch: number, seq: number, notify?: boolean): boolean
  onCustomerInfoChanged(listener: CustomerInfoListener): () => void
  advanceEpoch(): number
  trackAbortController(controller: AbortController): () => void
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
    ? cloneCustomerInfo(config.initialCustomerInfo)
    : null
  let customerInfoFetchedAtMs: number | null = null
  let customerInfoCommittedMonoMs: number | null = null
  let customerInfoCommittedWallMs: number | null = null
  const getCustomerInfoElapsedMs = (monoNow: number, wallNow: number): number | null => {
    if (customerInfoCommittedMonoMs === null || !Number.isFinite(monoNow)) {
      return null
    }
    const monoDelta = Math.max(0, monoNow - customerInfoCommittedMonoMs)
    if (customerInfoCommittedWallMs !== null && Number.isFinite(wallNow)) {
      const wallDelta = Math.max(0, wallNow - customerInfoCommittedWallMs)
      if (wallDelta - monoDelta > MAX_SLEEP_DRIFT_MS) {
        return Math.max(monoDelta, wallDelta)
      }
    }
    return monoDelta
  }
  const setCustomerInfoAnchor = (info: CustomerInfo | null) => {
    if (!info) {
      customerInfoFetchedAtMs = null
      customerInfoCommittedMonoMs = null
      customerInfoCommittedWallMs = null
      return
    }
    const fetchedAtMs = parseFiniteIsoMs(info.fetchedAt)
    const monoNow = monotonicMs()
    const wallNow = Date.now()
    if (customerInfoFetchedAtMs !== null && fetchedAtMs !== null) {
      const currentElapsedMs = getCustomerInfoElapsedMs(monoNow, wallNow)
      const currentEffectiveMs =
        currentElapsedMs !== null ? customerInfoFetchedAtMs + currentElapsedMs : customerInfoFetchedAtMs
      if (fetchedAtMs <= currentEffectiveMs) {
        return
      }
    }
    customerInfoFetchedAtMs = fetchedAtMs
    const hasValidAnchor = fetchedAtMs !== null && Number.isFinite(monoNow)
    customerInfoCommittedMonoMs = hasValidAnchor ? monoNow : null
    customerInfoCommittedWallMs = hasValidAnchor && Number.isFinite(wallNow) ? wallNow : null
  }
  setCustomerInfoAnchor(customerInfo)
  const activeControllers = new Set<AbortController>()
  const epochAgnosticControllers = new Set<AbortController>()
  const listeners = new Set<CustomerInfoListener>()

  const abortControllers = (set: Set<AbortController>, reason: string) => {
    const controllers = Array.from(set)
    set.clear()
    const abortError = createAbortedError(reason)
    for (const controller of controllers) {
      controller.abort(abortError)
    }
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
    billing: undefined as unknown as BillingRuntime,

    getEpoch(): number {
      return epoch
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

    assertActive(signal?: AbortSignal): void {
      if (destroyed) {
        throw createAbortedError('client_destroyed', 'AppActor client has been destroyed.')
      }
      if (signal?.aborted) {
        throw createAbortedError()
      }
    },

    getCustomerInfoSnapshot(): CustomerInfo | null {
      return customerInfo ? cloneCustomerInfo(customerInfo) : null
    },

    hasEntitlement(key: string): boolean {
      if (!customerInfo) {
        return false
      }
      let effectiveNowMs: number | undefined
      if (customerInfoFetchedAtMs !== null) {
        const elapsedMs = getCustomerInfoElapsedMs(monotonicMs(), Date.now())
        if (elapsedMs !== null) {
          effectiveNowMs = customerInfoFetchedAtMs + elapsedMs
        }
      }
      return hasEntitlementValue(key, customerInfo, effectiveNowMs)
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
      const snapshot = cloneCustomerInfo(next)
      const changed = customerInfo === null || !isCustomerInfoEqual(customerInfo, snapshot)
      customerInfo = snapshot
      setCustomerInfoAnchor(snapshot)
      if (!changed) {
        return true
      }
      for (const listener of Array.from(listeners)) {
        if (destroyed || requestEpoch !== epoch || seq !== latestCommittedInfoSeq) {
          break
        }
        if (!listeners.has(listener)) {
          continue
        }
        try {
          listener(cloneCustomerInfo(snapshot))
        } catch {
          // Isolate subscriber errors so remaining listeners and callers proceed.
        }
      }
      return true
    },

    clearCustomerInfo(requestEpoch: number, seq: number, notify = false): boolean {
      if (destroyed || requestEpoch !== epoch || seq <= latestCommittedInfoSeq) {
        return false
      }
      latestCommittedInfoSeq = seq
      const hadSnapshot = customerInfo !== null
      customerInfo = null
      setCustomerInfoAnchor(null)
      if (notify && hadSnapshot) {
        for (const listener of Array.from(listeners)) {
          if (destroyed || requestEpoch !== epoch || seq !== latestCommittedInfoSeq) {
            break
          }
          if (!listeners.has(listener)) {
            continue
          }
          try {
            listener(null)
          } catch {
            // Isolate subscriber errors so remaining listeners and callers proceed.
          }
        }
      }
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
      abortControllers(activeControllers, 'client_epoch_changed')
      return epoch
    },

    trackAbortController(controller: AbortController): () => void {
      activeControllers.add(controller)
      return () => {
        activeControllers.delete(controller)
      }
    },

    destroy(): void {
      if (destroyed) {
        return
      }
      destroyed = true
      epoch += 1
      customerInfo = null
      setCustomerInfoAnchor(null)
      abortControllers(activeControllers, 'client_destroyed')
      abortControllers(epochAgnosticControllers, 'client_destroyed')
      listeners.clear()
    },
  }

  ;(core as { billing: BillingRuntime }).billing = createBillingRuntime(core)
  return core
}
