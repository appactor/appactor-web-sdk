import { AppActorError, isAppActorError } from '../errors.js'
import type { ClientCore } from './core.js'
import { redactErrorShape } from './error-redaction.js'

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function monotonicMs(): number {
  if (typeof globalThis.performance?.now === 'function') {
    const ms = globalThis.performance.now()
    if (Number.isFinite(ms) && ms >= 0) {
      return ms
    }
  }
  return Date.now()
}

// Match credentials literally and email addresses case-insensitively.
export function redactSecretFromError(err: unknown, secret: string): unknown {
  if (!isAppActorError(err)) return err
  return redactError(err, secret)
}

export function redactEmailFromError(err: unknown, email: string): unknown {
  if (!email || !isAppActorError(err)) return err
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return redactError(err, new RegExp(escaped, 'gi'))
}

function redactError(err: AppActorError, pattern: string | RegExp): AppActorError {
  const safe = redactErrorShape(err, pattern)
  // A fetch error's cause may contain the original request, even when the message is safe.
  if (safe === err && !('cause' in err)) return err
  return new AppActorError(safe)
}

export function createAbortedError(
  requestId: string | null = null,
  message = 'Request was aborted.',
): AppActorError {
  return new AppActorError({
    code: 'ABORTED',
    message,
    retryable: false,
    requestId,
  })
}

export function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  return (err as { name?: unknown }).name === 'AbortError'
}

type RequestContext = Pick<ClientCore, 'isDestroyed' | 'getEpoch'>

// Catalog requests are independent of the customer's session and omit the epoch.
export function isCancelled(core: RequestContext, epoch?: number, signal?: AbortSignal): boolean {
  return core.isDestroyed() || (epoch !== undefined && epoch !== core.getEpoch()) || !!signal?.aborted
}

export function assertStillActive(
  core: RequestContext,
  epoch?: number,
  signal?: AbortSignal,
  requestId?: string | null,
): void {
  if (isCancelled(core, epoch, signal)) {
    throw createAbortedError(requestId)
  }
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? createAbortedError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {})
      reject(signal.reason ?? createAbortedError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

interface CombinedAbortSignal {
  signal: AbortSignal
  cleanup: () => void
}

export function combineAbortSignals(signals: ReadonlyArray<AbortSignal | undefined>): CombinedAbortSignal {
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  if (active.length === 1) {
    return { signal: active[0], cleanup: () => {} }
  }
  for (const s of active) {
    if (s.aborted) {
      return { signal: s, cleanup: () => {} }
    }
  }
  if (active.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => {} }
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(active), cleanup: () => {} }
  }

  const controller = new AbortController()
  const listeners: Array<{ target: AbortSignal; handler: () => void }> = []
  const cleanup = () => {
    for (const { target, handler } of listeners) {
      target.removeEventListener('abort', handler)
    }
    listeners.length = 0
  }
  for (const target of active) {
    const handler = () => {
      cleanup()
      controller.abort(target.reason)
    }
    listeners.push({ target, handler })
    target.addEventListener('abort', handler, { once: true })
  }
  return { signal: controller.signal, cleanup }
}
