import type {
  BackendCheckoutOptions,
  BrowserCheckoutOptions,
  CheckoutOptions,
  CheckoutResult,
  WebPackage,
  WebUtmParams,
} from '../types.js'
import type { ClientCore } from './core.js'
import { requestBackendJson, type HttpResponse } from './http.js'
import { isPendingAttemptId } from './session-storage.js'
import { assertStillActive, isPlainObject, redactEmailFromError } from './shared.js'
import {
  assertSessionAllowed,
  normalizeUtmParams,
  requireNonEmptyString,
  requireValidUrl,
  resolveIdempotencyKey,
  resolveRedirectUrl,
  validateEmail,
  validationError,
} from './validation.js'

type AnyCheckoutOptions = BackendCheckoutOptions & BrowserCheckoutOptions

function finishCheckout(
  core: ClientCore,
  { data, requestId }: Pick<HttpResponse<unknown>, 'data' | 'requestId'>,
): CheckoutResult {
  if (!isPlainObject(data) || !isPendingAttemptId(data.attemptId)) {
    throw validationError('Invalid checkout response or attemptId.', requestId)
  }
  if (data.reused !== undefined && typeof data.reused !== 'boolean') {
    throw validationError('Invalid reused flag in checkout response.', requestId)
  }
  const url = requireValidUrl(data.url, 'url', requestId, core.config.environment)
  core.pendingCheckout.set(data.attemptId)
  if (data.reused !== true) {
    core.checkoutEvents.started(data.attemptId, data.checkoutSessionId ?? data.sessionId)
  }
  return { attemptId: data.attemptId, url, reused: data.reused ?? false }
}

export async function startCheckout(
  core: ClientCore,
  pkg: WebPackage,
  opts?: CheckoutOptions,
): Promise<CheckoutResult> {
  const rawOpts = opts as AnyCheckoutOptions | undefined
  core.assertActive(rawOpts?.signal)
  assertSessionAllowed(core, 'checkout()', ['backend', 'direct', 'guest'])
  if (!isPlainObject(pkg)) {
    throw validationError('checkout() requires a valid WebPackage object.')
  }
  const requestEpoch = core.getEpoch()
  const offeringKey = requireNonEmptyString(pkg.offeringKey, 'pkg.offeringKey')
  const packageKey = requireNonEmptyString(pkg.lookupKey, 'pkg.lookupKey')
  const revision = requireNonEmptyString(pkg.revision, 'pkg.revision')
  const idempotencyKey = resolveIdempotencyKey(rawOpts?.idempotencyKey)
  const customerEmail =
    rawOpts?.customerEmail !== undefined
      ? validateEmail(rawOpts.customerEmail, 'customerEmail')
      : undefined
  const locale =
    rawOpts?.locale !== undefined
      ? requireNonEmptyString(rawOpts.locale, 'locale')
      : undefined
  const override = rawOpts?.utm
  let utm: WebUtmParams | undefined
  if (override === undefined) {
    utm = core.utm.get()
  } else if (override !== null && core.utm.canSend()) {
    utm = normalizeUtmParams(override)
  }

  if (core.config.session === 'backend') {
    if (rawOpts?.mode !== undefined && rawOpts.mode !== 'account' && rawOpts.mode !== 'guest') {
      throw validationError("mode must be 'account' or 'guest'.")
    }
    const requestSeq = rawOpts?.mode === 'guest' ? 0 : core.nextCustomerInfoSeq()
    let res: HttpResponse<unknown>
    try {
      res = await requestBackendJson<unknown>(
        core,
        requestEpoch,
        requestSeq,
        {
          url: `${core.config.basePath}/checkout`,
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: {
            offeringKey,
            packageKey,
            revision,
            ...(rawOpts?.mode !== undefined ? { mode: rawOpts.mode } : {}),
            ...(customerEmail !== undefined ? { customerEmail } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(utm !== undefined ? { utm } : {}),
          },
          signal: rawOpts?.signal,
        },
        rawOpts?.mode !== 'guest',
      )
    } catch (err) {
      throw customerEmail ? redactEmailFromError(err, customerEmail) : err
    }
    assertStillActive(core, requestEpoch, rawOpts?.signal, res.requestId)
    return finishCheckout(core, res)
  }

  if (rawOpts?.mode !== undefined) {
    throw validationError("mode is only supported in session: 'backend'.")
  }
  const successUrl = resolveRedirectUrl(rawOpts?.successUrl, 'successUrl', core.config.environment)
  const cancelUrl = resolveRedirectUrl(rawOpts?.cancelUrl, 'cancelUrl', core.config.environment)
  const path =
    core.config.session === 'direct'
      ? '/v1/billing/me/checkout/sessions'
      : '/v1/billing/guest/checkout/sessions'

  let res
  try {
    res = await core.billing.request({
      path,
      method: 'POST',
      idempotencyKey,
      body: {
        environment: core.config.environment,
        offeringKey,
        packageKey,
        revision,
        successUrl,
        cancelUrl,
        ...(customerEmail !== undefined ? { customerEmail } : {}),
        ...(locale !== undefined ? { locale } : {}),
        ...(utm !== undefined ? { utm } : {}),
      },
      signal: rawOpts?.signal,
    })
  } catch (err) {
    throw customerEmail ? redactEmailFromError(err, customerEmail) : err
  }
  assertStillActive(core, res.epoch, rawOpts?.signal, res.requestId)
  return finishCheckout(core, res)
}
