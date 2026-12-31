import { AppActorError, isAppActorError } from '../errors.js'
import type {
  AppActorEnvironment,
  CheckoutAttempt,
  CheckoutAttemptStatus,
  CheckoutStatusResult,
  CustomerInfo,
  ResumeCheckoutOptions,
} from '../types.js'
import type { ClientCore } from './core.js'
import { fetchCustomerInfo } from './customer.js'
import { isConfirmedNotFoundError } from './error-utils.js'
import { requestBackendJson } from './http.js'
import { isPendingAttemptId } from './session-storage.js'
import {
  assertStillActive,
  combineAbortSignals,
  createAbortedError,
  isCancelled,
  isPlainObject,
  monotonicMs,
} from './shared.js'
import {
  assertSessionAllowed,
  requireNonEmptyString,
  requireValidUrl,
  validationError,
} from './validation.js'

// Elapsed checkpoints: 0s, 1s, 3s, 7s, 15s
const CHECKOUT_POLL_DELAYS_MS = [0, 1000, 2000, 4000, 8000] as const
const MAX_TRANSIENT_RETRY_DELAY_MS = CHECKOUT_POLL_DELAYS_MS[CHECKOUT_POLL_DELAYS_MS.length - 1]
const VALID_ATTEMPT_STATUSES = new Set<string>([
  'pending_payment',
  'claimable',
  'claimed',
  'failed',
  'expired',
])

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function waitForVisibleDelay(
  core: ClientCore,
  requestEpoch: number,
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  assertStillActive(core, requestEpoch, signal)
  const doc = typeof document !== 'undefined' ? document : undefined
  const hasVisibilityListener =
    doc !== undefined &&
    typeof doc.addEventListener === 'function' &&
    typeof doc.removeEventListener === 'function'
  const isPausedByVisibility = () => hasVisibilityListener && isDocumentHidden()

  if (delayMs <= 0 && !isPausedByVisibility()) {
    return Promise.resolve()
  }

  return new Promise<void>((resolve, reject) => {
    const controller = new AbortController()
    const untrack = core.trackAbortController(controller)

    let timerId: ReturnType<typeof setTimeout> | undefined
    let remainingMs = Math.max(0, delayMs)
    let startedAt = 0
    let settled = false

    const clearTimer = () => {
      if (timerId !== undefined) {
        clearTimeout(timerId)
        timerId = undefined
      }
    }

    const cleanup = () => {
      if (settled) return
      settled = true
      clearTimer()
      if (hasVisibilityListener) {
        doc.removeEventListener('visibilitychange', onVisibilityChange)
      }
      signal?.removeEventListener('abort', onAbort)
      controller.signal.removeEventListener('abort', onAbort)
      untrack()
    }

    const onAbort = () => {
      if (settled) return
      cleanup()
      reject(createAbortedError())
    }

    const startTimer = () => {
      if (settled || timerId !== undefined || isPausedByVisibility()) {
        return
      }
      if (remainingMs <= 0) {
        cleanup()
        resolve()
        return
      }
      startedAt = monotonicMs()
      timerId = setTimeout(() => {
        timerId = undefined
        if (settled) return
        if (isCancelled(core, requestEpoch, signal)) {
          onAbort()
          return
        }
        if (isPausedByVisibility()) {
          remainingMs = 0
          return
        }
        cleanup()
        resolve()
      }, remainingMs)
    }

    const onVisibilityChange = () => {
      if (settled) return
      if (isCancelled(core, requestEpoch, signal)) {
        onAbort()
        return
      }
      if (isPausedByVisibility()) {
        if (timerId !== undefined) {
          clearTimer()
          remainingMs = Math.max(0, remainingMs - Math.max(0, monotonicMs() - startedAt))
        }
      } else {
        startTimer()
      }
    }

    try {
      signal?.addEventListener('abort', onAbort, { once: true })
      controller.signal.addEventListener('abort', onAbort, { once: true })
      if (hasVisibilityListener) {
        doc.addEventListener('visibilitychange', onVisibilityChange)
      }
      if (isCancelled(core, requestEpoch, signal)) {
        onAbort()
        return
      }
      if (!isPausedByVisibility()) {
        startTimer()
      }
    } catch (err) {
      cleanup()
      reject(err)
    }
  })
}

function parseCheckoutAttempt(
  raw: unknown,
  expectedEnv: AppActorEnvironment,
  requestId: string | null,
): CheckoutAttempt {
  if (!isPlainObject(raw)) {
    throw validationError('Invalid checkout attempt response.', requestId)
  }
  const {
    attemptId,
    environment,
    offeringKey,
    packageKey,
    status,
    redemptionEligible,
    retryAfterMs,
    mode,
    stripeSessionStatus,
    closedReason,
    claimExpiresAt,
    portalUrl,
  } = raw

  if (environment !== expectedEnv) {
    throw new AppActorError({
      code: 'INVALID_ENVIRONMENT',
      message: `Checkout attempt environment '${String(environment)}' does not match client environment '${expectedEnv}'.`,
      retryable: false,
      requestId,
    })
  }
  if (typeof status !== 'string' || !VALID_ATTEMPT_STATUSES.has(status)) {
    throw validationError('Invalid status in checkout attempt response.', requestId)
  }
  if (typeof redemptionEligible !== 'boolean') {
    throw validationError('Invalid redemptionEligible in checkout attempt response.', requestId)
  }
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    throw validationError('Invalid retryAfterMs in checkout attempt response.', requestId)
  }
  const validatedMode = mode === 'account' || mode === 'guest' ? mode : undefined
  const validatedStripeSessionStatus =
    stripeSessionStatus === 'open' ||
    stripeSessionStatus === 'complete' ||
    stripeSessionStatus === 'expired'
      ? stripeSessionStatus
      : undefined
  if (closedReason !== undefined && typeof closedReason !== 'string') {
    throw validationError('Invalid closedReason in checkout attempt response.', requestId)
  }
  if (claimExpiresAt !== undefined && typeof claimExpiresAt !== 'string') {
    throw validationError('Invalid claimExpiresAt in checkout attempt response.', requestId)
  }
  let validatedPortalUrl: string | null | undefined
  if (portalUrl !== undefined) {
    if (portalUrl === null) {
      validatedPortalUrl = null
    } else {
      validatedPortalUrl = requireValidUrl(portalUrl, 'portalUrl', requestId, expectedEnv)
    }
  }

  return {
    attemptId: requireNonEmptyString(attemptId, 'attemptId', requestId),
    environment: expectedEnv,
    offeringKey: requireNonEmptyString(offeringKey, 'offeringKey', requestId),
    packageKey: requireNonEmptyString(packageKey, 'packageKey', requestId),
    status: status as CheckoutAttemptStatus,
    redemptionEligible,
    retryAfterMs,
    ...(validatedMode !== undefined ? { mode: validatedMode } : {}),
    ...(validatedStripeSessionStatus !== undefined
      ? { stripeSessionStatus: validatedStripeSessionStatus }
      : {}),
    ...(closedReason !== undefined ? { closedReason } : {}),
    ...(claimExpiresAt !== undefined ? { claimExpiresAt } : {}),
    ...(validatedPortalUrl !== undefined ? { portalUrl: validatedPortalUrl } : {}),
  }
}

export async function resumeCheckoutAttempt(
  core: ClientCore,
  attemptIdOrOpts?: string | ResumeCheckoutOptions,
  options?: ResumeCheckoutOptions,
): Promise<CheckoutStatusResult> {
  const optionsOnly = isPlainObject(attemptIdOrOpts)
  const opts: ResumeCheckoutOptions | undefined = optionsOnly ? attemptIdOrOpts : options
  core.assertActive(opts?.signal)
  assertSessionAllowed(core, 'resumeCheckout()', ['backend', 'direct', 'guest'])
  let pollEpoch = core.getEpoch()
  const implicit = optionsOnly || attemptIdOrOpts === undefined
  const id = implicit ? core.pendingCheckout.get() : attemptIdOrOpts
  if (id === null) {
    throw validationError('No pending checkout attemptId was found. Pass an explicit attemptId to resumeCheckout().')
  }
  if (!isPendingAttemptId(id)) {
    throw validationError('attemptId must be a valid identifier.')
  }
  const encodedId = encodeURIComponent(id)
  const env = core.config.environment
  const storedMode = core.pendingCheckout.getMode(id)
  const accountRevision = core.getBackendAccountRevision()
  let guestCheckout = storedMode === 'guest'
  const accountChanged = () => core.config.session === 'backend' && !guestCheckout &&
    core.getBackendAccountRevision() !== accountRevision

  let latest!: CheckoutAttempt
  let nextDelayMs: number = CHECKOUT_POLL_DELAYS_MS[0]
  for (let i = 0; i < CHECKOUT_POLL_DELAYS_MS.length; i += 1) {
    await waitForVisibleDelay(core, pollEpoch, nextDelayMs, opts?.signal)
    if (accountChanged()) throw createAbortedError()
    let data: unknown
    let requestId: string | null
    try {
      if (core.config.session === 'backend') {
        const res = await requestBackendJson<unknown>(
          core,
          pollEpoch,
          guestCheckout ? null : core.nextCustomerInfoSeq(),
          {
            url: `${core.config.basePath}/checkout/${encodedId}`,
            method: 'GET',
            signal: opts?.signal,
          },
        )
        assertStillActive(core, pollEpoch, opts?.signal, res.requestId)
        data = res.data
        requestId = res.requestId
      } else {
        const prefix =
          core.config.session === 'direct'
            ? '/v1/billing/me/checkout/sessions'
            : '/v1/billing/guest/checkout/sessions'
        const res = await core.billing.request({
          path: `${prefix}/${encodedId}?environment=${encodeURIComponent(env)}`,
          method: 'GET',
          signal: opts?.signal,
          // Never send an implicitly selected ID under a newly acquired identity.
          ...(implicit || i > 0 ? { expectedEpoch: pollEpoch } : {}),
          onAttemptStart(attemptEpoch) {
            if (i === 0) {
              pollEpoch = attemptEpoch
            }
          },
        })
        pollEpoch = res.epoch
        assertStillActive(core, pollEpoch, opts?.signal, res.requestId)
        data = res.data
        requestId = res.requestId
      }
    } catch (err) {
      const canRetry =
        i < CHECKOUT_POLL_DELAYS_MS.length - 1 &&
        isAppActorError(err) &&
        !accountChanged() &&
        err.retryable &&
        err.code !== 'ABORTED' &&
        err.status !== 401 &&
        err.code !== 'AUTH_REQUIRED' &&
        !isCancelled(core, pollEpoch, opts?.signal)
      if (!canRetry) {
        if (
          isAppActorError(err) &&
          isConfirmedNotFoundError(err) &&
          !accountChanged() &&
          !isCancelled(core, pollEpoch, opts?.signal) &&
          core.pendingCheckout.get() === id
        ) {
          core.pendingCheckout.clear(id)
        }
        throw err
      }
      nextDelayMs =
        typeof err.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs)
          ? Math.min(MAX_TRANSIENT_RETRY_DELAY_MS, Math.max(0, err.retryAfterMs))
          : CHECKOUT_POLL_DELAYS_MS[i + 1]
      continue
    }
    latest = parseCheckoutAttempt(data, env, requestId)
    if (latest.attemptId !== id) {
      throw validationError('Checkout attempt ID in response does not match requested attemptId.', requestId)
    }
    if (latest.mode !== undefined) guestCheckout = latest.mode === 'guest'
    if (core.config.session === 'backend' && !guestCheckout) {
      core.assertBackendAccount(accountRevision, data, requestId)
    }
    if (latest.status !== 'pending_payment') {
      if (latest.status !== 'claimable' || !latest.redemptionEligible) {
        core.pendingCheckout.clear(id)
      }
      let customerInfo: CustomerInfo | undefined
      if (
        latest.status === 'claimed' &&
        (core.config.session === 'direct' ||
          (core.config.session === 'backend' && !guestCheckout)) &&
        !isCancelled(core, pollEpoch, opts?.signal)
      ) {
        const refreshTimeoutMs = Math.min(core.config.timeoutMs, 5_000)
        const refreshController = new AbortController()
        const combined = combineAbortSignals([opts?.signal, refreshController.signal])
        const timerId = setTimeout(() => {
          refreshController.abort(createAbortedError(null, 'Customer info refresh timed out.'))
        }, refreshTimeoutMs)
        try {
          customerInfo = await fetchCustomerInfo(core, { signal: combined.signal }, pollEpoch).catch(() => undefined)
        } finally {
          clearTimeout(timerId)
          combined.cleanup()
        }
      }
      // Preserve the confirmed status, but never attach another account's snapshot.
      if (isCancelled(core, pollEpoch, opts?.signal) || accountChanged()) return latest
      core.checkoutEvents.status(latest, customerInfo)
      return customerInfo ? { ...latest, customerInfo } : latest
    }
    core.checkoutEvents.status(latest)
    assertStillActive(core, pollEpoch, opts?.signal, requestId)
    if (i < CHECKOUT_POLL_DELAYS_MS.length - 1) {
      nextDelayMs = CHECKOUT_POLL_DELAYS_MS[i + 1]
    }
  }
  return latest
}
