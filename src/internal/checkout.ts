import type {
  BackendCheckoutOptions,
  BrowserCheckoutOptions,
  CheckoutOptions,
  CheckoutResult,
  EmbeddedCheckoutReadyResult,
  MountCheckoutOptions,
  WebPackage,
  WebUtmParams,
} from '../types.js'
import { readUtmParams } from '../utm.js'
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

type SessionResponse = Pick<HttpResponse<unknown>, 'data' | 'requestId' | 'epoch'> & {
  mode?: 'account' | 'guest'
  accountRevision?: number
}

async function requestCheckout(
  core: ClientCore,
  pkg: WebPackage,
  opts: BackendCheckoutOptions & BrowserCheckoutOptions,
  embedded?: { uiMode: 'embedded'; returnUrl: string; redirectOnCompletion: 'always' | 'if_required' },
): Promise<SessionResponse> {
  core.assertActive(opts.signal)
  assertSessionAllowed(core, 'checkout()', ['backend', 'direct', 'guest'])
  if (!isPlainObject(pkg)) {
    throw validationError('checkout() requires a valid WebPackage object.')
  }
  const requestEpoch = core.getEpoch()
  const offeringKey = requireNonEmptyString(pkg.offeringKey, 'pkg.offeringKey')
  const packageKey = requireNonEmptyString(pkg.lookupKey, 'pkg.lookupKey')
  const revision = requireNonEmptyString(pkg.revision, 'pkg.revision')
  const idempotencyKey = resolveIdempotencyKey(opts.idempotencyKey)
  const customerEmail = opts.customerEmail !== undefined
    ? validateEmail(opts.customerEmail, 'customerEmail')
    : undefined
  const locale = opts.locale !== undefined ? requireNonEmptyString(opts.locale, 'locale') : undefined
  const override = opts.utm
  let utm: WebUtmParams | undefined
  if (override === undefined) {
    utm = core.config.utm ? readUtmParams() : undefined
  } else if (override !== null) {
    utm = normalizeUtmParams(override)
  }

  const body = { offeringKey, packageKey, revision, customerEmail, locale, utm }
  const { session, environment } = core.config
  try {
    if (session === 'backend') {
      const { mode } = opts
      if (mode !== undefined && mode !== 'account' && mode !== 'guest') {
        throw validationError("mode must be 'account' or 'guest'.")
      }
      const accountRevision = mode === 'guest' ? undefined : core.getBackendAccountRevision()
      const response = await requestBackendJson(
        core,
        requestEpoch,
        mode === 'guest' ? null : core.nextCustomerInfoSeq(),
        {
          url: `${core.config.basePath}/checkout`,
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: { ...body, mode, ...embedded },
          signal: opts.signal,
        },
        embedded ? opts.signal : undefined,
      )
      return { ...response, mode: mode ?? 'account', accountRevision }
    }
    if (opts.mode !== undefined) {
      throw validationError("mode is only supported in session: 'backend'.")
    }
    const redirects = embedded ?? {
      successUrl: resolveRedirectUrl(opts.successUrl, 'successUrl', environment),
      cancelUrl: resolveRedirectUrl(opts.cancelUrl, 'cancelUrl', environment),
    }
    return await core.billing.request({
      path: session === 'direct' ? '/v1/billing/me/checkout/sessions' : '/v1/billing/guest/checkout/sessions',
      method: 'POST',
      idempotencyKey,
      body: { environment, ...body, ...redirects },
      signal: opts.signal,
    })
  } catch (err) {
    throw customerEmail ? redactEmailFromError(err, customerEmail) : err
  }
}

function readSession(core: ClientCore, res: SessionResponse, signal?: AbortSignal) {
  const { data, requestId } = res
  assertStillActive(core, res.epoch, signal, requestId)
  if (!isPlainObject(data) || !isPendingAttemptId(data.attemptId)) {
    throw validationError('Invalid checkout response or attemptId.', requestId)
  }
  if (data.reused !== undefined && typeof data.reused !== 'boolean') {
    throw validationError('Invalid reused flag in checkout response.', requestId)
  }
  if (res.accountRevision !== undefined) core.assertBackendAccount(res.accountRevision, data, requestId)
  const { attemptId, reused = false } = data
  const sessionId = data.checkoutSessionId ?? data.sessionId
  function record() {
    core.pendingCheckout.set(attemptId, res.mode)
    if (!reused) core.checkoutEvents.started(attemptId, sessionId)
  }
  return { data, requestId, attemptId, reused, sessionId, record }
}

export async function startCheckout(
  core: ClientCore,
  pkg: WebPackage,
  opts?: CheckoutOptions,
): Promise<CheckoutResult> {
  const res = await requestCheckout(core, pkg, opts ?? {})
  const { data, requestId, attemptId, reused, record } = readSession(core, res, opts?.signal)
  const url = requireValidUrl(data.url, 'url', requestId, core.config.environment)
  record()
  return { attemptId, url, reused }
}

export async function startEmbeddedCheckout(core: ClientCore, pkg: WebPackage, opts: MountCheckoutOptions) {
  const { redirectOnCompletion = 'if_required' } = opts
  if (redirectOnCompletion !== 'if_required' && redirectOnCompletion !== 'always') {
    throw validationError("redirectOnCompletion must be 'if_required' or 'always'.")
  }
  const returnUrl = resolveRedirectUrl(
    requireNonEmptyString(opts.returnUrl, 'returnUrl'), 'returnUrl', core.config.environment,
  )
  const res = await requestCheckout(core, pkg, opts, { uiMode: 'embedded', returnUrl, redirectOnCompletion })
  const { data, requestId, attemptId, sessionId, reused, record } = readSession(core, res, opts.signal)
  const { clientSecret } = data
  if (
    data.uiMode !== 'embedded' || typeof clientSecret !== 'string' || !clientSecret.trim() ||
    typeof sessionId !== 'string' || !/^cs_[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.includes('_secret_') ||
    attemptId.includes(clientSecret) || sessionId.includes(clientSecret)
  ) {
    throw validationError('Invalid embedded checkout response.', requestId)
  }
  const publishableKey = opts.stripe ? undefined : requireNonEmptyString(
    opts.publishableKey ?? data.stripePublishableKey, 'Stripe publishable key', requestId,
  )
  const result: EmbeddedCheckoutReadyResult = {
    attemptId, checkoutSessionId: sessionId, reused,
    ...(core.config.session === 'guest' && { storagePersisted: core.billing.isGuestSecretPersisted() }),
  }
  record()
  return { result, clientSecret, publishableKey }
}
