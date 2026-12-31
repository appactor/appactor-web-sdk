import { isLoopbackHost } from '../config.js'
import { AppActorError, isAppActorError } from '../errors.js'
import { createAbortedError } from './error-utils.js'
import type {
  AppActorEnvironment,
  BackendCheckoutOptions,
  BrowserCheckoutOptions,
  CheckoutAttempt,
  CheckoutAttemptStatus,
  CheckoutOptions,
  CheckoutResult,
  CheckoutStatusResult,
  CustomerEntitlement,
  CustomerInfo,
  CustomerSubscription,
  DirectPortalOptions,
  GuestRedemptionLinkOptions,
  PortalOptions,
  RedemptionLinkOptions,
  RequestOptions,
  ResumeCheckoutOptions,
  WebPackage,
  WebUtmParams,
} from '../types.js'
import { type ClientCore } from './core.js'
import { isPendingAttemptId } from './session-storage.js'
import { combineAbortSignals, isAuthRequiredResponse, type HttpResponse } from './http.js'

const MAX_UTM_VALUE_LENGTH = 200
const MAX_EMAIL_LENGTH = 254
const MAX_REDIRECT_URL_LENGTH = 2048
const VALID_UTM_KEYS = new Set<string>(['source', 'medium', 'campaign', 'content', 'term'])
const EMAIL_RE =
  /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+(?:[A-Z]{2,}|xn--[A-Z0-9-]{1,58}[A-Z0-9])$/i
const INVALID_ATTEMPT_ID_RE = /[/\\?%#\s\x00-\x1f\x7f]/
const EXPLICIT_HTTP_SCHEME_RE = /^https?:\/\/[^/?#\s\\]/i
const AUTHORITY_USERINFO_RE = /^https?:\/\/[^/?#]*@/i

type AnyCheckoutOptions = BackendCheckoutOptions & BrowserCheckoutOptions
type AnyRedemptionLinkOptions = Partial<GuestRedemptionLinkOptions>
type AnyPortalOptions = Partial<DirectPortalOptions>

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
const IDEMPOTENCY_KEY_RE = /^[\x20-\x7e]{1,200}$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validationError(message: string, requestId: string | null = null): AppActorError {
  return new AppActorError({
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    requestId,
  })
}

function assertSessionAllowed(
  core: ClientCore,
  method: string,
  allowed: ReadonlyArray<ClientCore['config']['session']>,
): void {
  if (!allowed.includes(core.config.session)) {
    const hint =
      method === 'createPortalSession()' && core.config.session === 'guest'
        ? ' Use portalUrl from resumeCheckout() instead.'
        : ''
    throw validationError(`${method} is not available in session: '${core.config.session}'.${hint}`)
  }
}

function assertStillActive(
  core: ClientCore,
  requestEpoch: number,
  signal?: AbortSignal,
  requestId?: string | null,
): void {
  if (core.isDestroyed() || requestEpoch !== core.getEpoch() || signal?.aborted) {
    throw createAbortedError(requestId)
  }
}

async function requestBackendJson<T>(
  core: ClientCore,
  requestEpoch: number,
  requestSeq: number,
  options: {
    url: string
    method: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: unknown
    signal?: AbortSignal
  },
  clearOnAuthRequired = true,
): Promise<HttpResponse<T>> {
  try {
    return await core.http.requestJson<T>({
      ...options,
      credentials: 'same-origin',
      csrf: true,
    })
  } catch (err) {
    if (clearOnAuthRequired && isAppActorError(err) && isAuthRequiredResponse(err)) {
      core.clearCustomerInfo(requestEpoch, requestSeq, true)
    }
    throw err
  }
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  requestId: string | null = null,
): string {
  if (typeof value !== 'string') {
    throw validationError(`${field} must be a non-empty string.`, requestId)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw validationError(`${field} must be a non-empty string.`, requestId)
  }
  return trimmed
}

function validateAttemptId(value: unknown, requestId: string | null = null): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    INVALID_ATTEMPT_ID_RE.test(value)
  ) {
    throw validationError('attemptId must be a valid identifier.', requestId)
  }
  return value
}

const UNSAFE_URL_CHARS_RE = /[\x00-\x1f\x7f\\]/

function requireValidUrl(
  value: unknown,
  field: string,
  requestId: string | null,
  environment: AppActorEnvironment,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value !== value.trim() ||
    UNSAFE_URL_CHARS_RE.test(value) ||
    !EXPLICIT_HTTP_SCHEME_RE.test(value)
  ) {
    throw validationError(`Invalid ${field} in response.`, requestId)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw validationError(`Invalid ${field} URL in response.`, requestId)
  }
  if (parsed.username || parsed.password || AUTHORITY_USERINFO_RE.test(value)) {
    throw validationError(`Invalid ${field} URL in response.`, requestId)
  }
  const isHttps = parsed.protocol === 'https:'
  const isSandboxLoopbackHttp =
    environment === 'sandbox' && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (!isHttps && !isSandboxLoopbackHttp) {
    throw validationError(`Unsupported ${field} protocol in response.`, requestId)
  }
  if (environment === 'production' && isLoopbackHost(parsed.hostname)) {
    throw validationError(`Unsupported ${field} host in response.`, requestId)
  }
  return parsed.href
}

function validateRedirectUrl(
  raw: string,
  field: string,
  environment: AppActorEnvironment,
): string {
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REDIRECT_URL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    /\s/.test(trimmed) ||
    !EXPLICIT_HTTP_SCHEME_RE.test(trimmed)
  ) {
    throw validationError(`${field} must be a valid URL.`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw validationError(`${field} must be a valid absolute URL.`)
  }
  if (
    parsed.username ||
    parsed.password ||
    AUTHORITY_USERINFO_RE.test(trimmed) ||
    parsed.hash ||
    trimmed.includes('#') ||
    trimmed.includes('*')
  ) {
    throw validationError(`${field} must not contain credentials, fragments, or wildcards.`)
  }
  const isHttps = parsed.protocol === 'https:'
  const isSandboxLoopbackHttp =
    environment === 'sandbox' && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (!isHttps && !isSandboxLoopbackHttp) {
    throw validationError(
      environment === 'production'
        ? `${field} must use HTTPS.`
        : `${field} must use HTTPS (or loopback HTTP in sandbox).`,
    )
  }
  if (environment === 'production' && isLoopbackHost(parsed.hostname)) {
    throw validationError(`${field} must not use a loopback host in production.`)
  }
  return trimmed
}

function resolveRedirectUrl(
  raw: string | undefined,
  field: string,
  environment: AppActorEnvironment,
): string {
  if (raw !== undefined) {
    if (typeof raw !== 'string') {
      throw validationError(`${field} must be a string URL when provided.`)
    }
    return validateRedirectUrl(raw, field, environment)
  }
  const loc = (globalThis as { location?: { origin?: unknown; pathname?: unknown } }).location
  const origin = typeof loc?.origin === 'string' ? loc.origin : ''
  if (!origin || origin === 'null') {
    throw validationError(`${field} is required when global location is unavailable.`)
  }
  const pathname = typeof loc?.pathname === 'string' && loc.pathname.startsWith('/') ? loc.pathname : '/'
  return validateRedirectUrl(`${origin}${pathname}`, field, environment)
}

function generateIdempotencyKey(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID()
  }
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = c.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    let hex = ''
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0')
    }
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `idemp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`
}

function resolveIdempotencyKey(raw: string | undefined): string {
  if (raw === undefined) {
    return generateIdempotencyKey()
  }
  if (typeof raw !== 'string') {
    throw validationError('idempotencyKey must be a string between 1 and 200 printable ASCII characters.')
  }
  const trimmed = raw.trim()
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw validationError('idempotencyKey must be between 1 and 200 printable ASCII characters.')
  }
  return trimmed
}

function normalizeUtmParams(raw: unknown): WebUtmParams | undefined {
  if (raw === null) {
    return undefined
  }
  if (!isPlainObject(raw)) {
    throw validationError('utm must be an object containing optional source, medium, campaign, content, and term strings.')
  }
  const out: Partial<Record<keyof WebUtmParams, string>> = {}
  let found = false
  for (const [key, value] of Object.entries(raw)) {
    if (!VALID_UTM_KEYS.has(key)) {
      throw validationError('utm only supports source, medium, campaign, content, and term.')
    }
    if (value === undefined) {
      continue
    }
    if (typeof value !== 'string') {
      throw validationError(`utm.${key} must be a string.`)
    }
    const trimmed = value.trim()
    if (trimmed.length === 0) {
      continue
    }
    if (trimmed.length > MAX_UTM_VALUE_LENGTH) {
      throw validationError(`utm.${key} must be at most ${MAX_UTM_VALUE_LENGTH} characters.`)
    }
    out[key as keyof WebUtmParams] = trimmed
    found = true
  }
  return found ? out : undefined
}

function validateEmail(raw: unknown, field = 'email'): string {
  if (typeof raw !== 'string') {
    throw validationError(`${field} must be a valid email address.`)
  }
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_EMAIL_LENGTH ||
    UNSAFE_URL_CHARS_RE.test(trimmed) ||
    !EMAIL_RE.test(trimmed)
  ) {
    throw validationError(`${field} must be a valid email address.`)
  }
  return trimmed
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function redactEmailValue(value: unknown, re: RegExp, state: { changed: boolean }): unknown {
  if (typeof value === 'string') {
    const next = value.replace(re, '[redacted]')
    if (next !== value) state.changed = true
    return next
  }
  if (Array.isArray(value)) return value.map((item) => redactEmailValue(item, re, state))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactEmailValue(v, re, state)
    }
    return out
  }
  return value
}

function redactEmailFromError(err: unknown, email: string): unknown {
  if (!isAppActorError(err) || email.length === 0) {
    return err
  }
  const re = new RegExp(escapeRegExp(email), 'gi')
  const state = { changed: false }
  const message = err.message.replace(re, '[redacted]')
  if (message !== err.message) state.changed = true
  const details =
    err.details !== undefined
      ? (redactEmailValue(err.details, re, state) as Record<string, unknown>)
      : undefined
  const hasCause = 'cause' in err || err.cause !== undefined
  if (!hasCause && !state.changed) {
    return err
  }
  return new AppActorError({
    code: err.code,
    message,
    retryable: err.retryable,
    requestId: err.requestId,
    ...(err.status !== undefined ? { status: err.status } : {}),
    ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    ...(details !== undefined ? { details } : {}),
  })
}

function monotonicNowMs(): number {
  if (typeof globalThis.performance?.now === 'function') {
    const ms = globalThis.performance.now()
    if (Number.isFinite(ms) && ms >= 0) {
      return ms
    }
  }
  return Date.now()
}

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

    const abort = () => {
      if (settled) return
      cleanup()
      reject(createAbortedError())
    }

    const onAbort = () => abort()

    const startTimer = () => {
      if (settled || timerId !== undefined || isPausedByVisibility()) {
        return
      }
      if (remainingMs <= 0) {
        cleanup()
        resolve()
        return
      }
      startedAt = monotonicNowMs()
      timerId = setTimeout(() => {
        timerId = undefined
        if (settled) return
        if (core.isDestroyed() || requestEpoch !== core.getEpoch() || signal?.aborted) {
          abort()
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
      if (core.isDestroyed() || requestEpoch !== core.getEpoch() || signal?.aborted) {
        abort()
        return
      }
      if (isPausedByVisibility()) {
        if (timerId !== undefined) {
          clearTimer()
          remainingMs = Math.max(0, remainingMs - Math.max(0, monotonicNowMs() - startedAt))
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
      if (core.isDestroyed() || requestEpoch !== core.getEpoch() || signal?.aborted) {
        abort()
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
    ...(closedReason !== undefined ? { closedReason } : {}),
    ...(claimExpiresAt !== undefined ? { claimExpiresAt } : {}),
    ...(validatedPortalUrl !== undefined ? { portalUrl: validatedPortalUrl } : {}),
  }
}

function isCustomerStore(value: unknown): value is CustomerEntitlement['store'] {
  return value === 'stripe' || value === 'apple' || value === 'google' || value === 'promotional'
}

function parseEntitlement(raw: unknown, requestId: string | null): CustomerEntitlement {
  if (!isPlainObject(raw)) {
    throw validationError('Invalid entitlement entry in response.', requestId)
  }
  const { key, isActive, status, store, productId, expiresAt, willRenew } = raw
  if (
    typeof key !== 'string' || key.length === 0 ||
    typeof isActive !== 'boolean' ||
    typeof status !== 'string' ||
    !isCustomerStore(store) ||
    (productId !== null && typeof productId !== 'string') ||
    (expiresAt !== null && typeof expiresAt !== 'string') ||
    typeof willRenew !== 'boolean'
  ) {
    throw validationError('Malformed entitlement fields in response.', requestId)
  }
  return { key, isActive, status, store, productId, expiresAt, willRenew }
}

function parseSubscription(raw: unknown, requestId: string | null): CustomerSubscription {
  if (!isPlainObject(raw)) {
    throw validationError('Invalid subscription entry in response.', requestId)
  }
  const { subscriptionId, stripeCustomerId, store, canManage, expiresAt, willRenew } = raw
  if (
    (subscriptionId !== null && typeof subscriptionId !== 'string') ||
    (stripeCustomerId !== null && typeof stripeCustomerId !== 'string') ||
    !isCustomerStore(store) ||
    typeof canManage !== 'boolean' ||
    (expiresAt !== null && typeof expiresAt !== 'string') ||
    typeof willRenew !== 'boolean'
  ) {
    throw validationError('Malformed subscription fields in response.', requestId)
  }
  return { subscriptionId, stripeCustomerId, store, canManage, expiresAt, willRenew }
}

export function parseCustomerInfo(
  raw: unknown,
  expectedEnv: AppActorEnvironment,
  requestId: string | null,
): CustomerInfo {
  if (!isPlainObject(raw)) {
    throw validationError('Invalid entitlements response.', requestId)
  }
  const { environment, accessStatus, fetchedAt, entitlements, subscriptions } = raw
  if (environment !== expectedEnv) {
    throw new AppActorError({
      code: 'INVALID_ENVIRONMENT',
      message: `CustomerInfo environment '${String(environment)}' does not match client environment '${expectedEnv}'.`,
      retryable: false,
      requestId,
    })
  }
  if (accessStatus !== 'active' && accessStatus !== 'inactive') {
    throw validationError('Invalid accessStatus in entitlements response.', requestId)
  }
  if (!Array.isArray(entitlements) || !Array.isArray(subscriptions)) {
    throw validationError('Invalid entitlements or subscriptions array in response.', requestId)
  }
  return {
    environment: expectedEnv,
    accessStatus,
    fetchedAt: requireNonEmptyString(fetchedAt, 'fetchedAt', requestId),
    entitlements: entitlements.map((entry) => parseEntitlement(entry, requestId)),
    subscriptions: subscriptions.map((entry) => parseSubscription(entry, requestId)),
  }
}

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
  const utm = override === undefined ? core.utm.get() : normalizeUtmParams(override)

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

export async function resumeCheckoutAttempt(
  core: ClientCore,
  attemptIdOrOpts?: string | ResumeCheckoutOptions,
  options?: ResumeCheckoutOptions,
): Promise<CheckoutStatusResult> {
  const optionsOnly =
    typeof attemptIdOrOpts === 'object' && attemptIdOrOpts !== null && !Array.isArray(attemptIdOrOpts)
  const opts = optionsOnly ? attemptIdOrOpts : options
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

  let latest!: CheckoutAttempt
  let nextDelayMs: number = CHECKOUT_POLL_DELAYS_MS[0]
  for (let i = 0; i < CHECKOUT_POLL_DELAYS_MS.length; i += 1) {
    await waitForVisibleDelay(core, pollEpoch, nextDelayMs, opts?.signal)
    let data: unknown
    let requestId: string | null
    try {
      if (core.config.session === 'backend') {
        const res = await requestBackendJson<unknown>(core, pollEpoch, core.nextCustomerInfoSeq(), {
          url: `${core.config.basePath}/checkout/${encodedId}`,
          method: 'GET',
          signal: opts?.signal,
        })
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
        err.retryable &&
        err.code !== 'ABORTED' &&
        err.status !== 401 &&
        err.code !== 'AUTH_REQUIRED' &&
        !core.isDestroyed() &&
        pollEpoch === core.getEpoch() &&
        !opts?.signal?.aborted
      if (!canRetry) {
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
    if (latest.status !== 'pending_payment') {
      core.pendingCheckout.clear(id)
      let customerInfo: CustomerInfo | undefined
      if (
        latest.status === 'claimed' &&
        (core.config.session === 'backend' || core.config.session === 'direct') &&
        !core.isDestroyed() &&
        !opts?.signal?.aborted &&
        pollEpoch === core.getEpoch()
      ) {
        const refreshTimeoutMs = Math.min(core.config.timeoutMs, 5_000)
        const refreshController = new AbortController()
        const combined = combineAbortSignals([opts?.signal, refreshController.signal])
        const timerId = setTimeout(() => {
          refreshController.abort(createAbortedError(null, 'Customer info refresh timed out.'))
        }, refreshTimeoutMs)
        try {
          customerInfo = await fetchCustomerInfo(core, { signal: combined.signal }).catch(() => undefined)
        } finally {
          clearTimeout(timerId)
          combined.cleanup()
        }
      }
      if (!core.isDestroyed() && !opts?.signal?.aborted && pollEpoch === core.getEpoch()) {
        core.checkoutEvents.status(latest, customerInfo)
      }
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

export async function requestRedemptionLink(
  core: ClientCore,
  attemptId: string,
  opts?: RedemptionLinkOptions,
): Promise<{ readonly url: string }> {
  const rawOpts = opts as AnyRedemptionLinkOptions | undefined
  core.assertActive(rawOpts?.signal)
  assertSessionAllowed(core, 'createRedemptionLink()', ['backend', 'guest'])
  const requestEpoch = core.getEpoch()
  const id = validateAttemptId(attemptId)
  if (rawOpts?.regenerate !== undefined && typeof rawOpts.regenerate !== 'boolean') {
    throw validationError('regenerate must be a boolean when provided.')
  }

  if (core.config.session === 'backend') {
    const res = await core.http.requestJson<unknown>({
      url: `${core.config.basePath}/checkout/${encodeURIComponent(id)}/redemption-link`,
      method: 'POST',
      credentials: 'same-origin',
      csrf: true,
      body: rawOpts?.regenerate !== undefined ? { regenerate: rawOpts.regenerate } : {},
      signal: rawOpts?.signal,
    })
    assertStillActive(core, requestEpoch, rawOpts?.signal, res.requestId)
    if (!isPlainObject(res.data)) {
      throw validationError('Invalid redemption link response.', res.requestId)
    }
    return {
      url: requireValidUrl(res.data.redemptionUrl, 'redemptionUrl', res.requestId, core.config.environment),
    }
  }

  const bounceBaseUrl = resolveRedirectUrl(rawOpts?.bounceBaseUrl, 'bounceBaseUrl', core.config.environment)
  const res = await core.billing.request({
    path: '/v1/billing/guest/redemption-links',
    method: 'POST',
    body: {
      environment: core.config.environment,
      attemptId: id,
      bounceBaseUrl,
      ...(rawOpts?.regenerate !== undefined ? { regenerate: rawOpts.regenerate } : {}),
    },
    signal: rawOpts?.signal,
  })
  assertStillActive(core, res.epoch, rawOpts?.signal, res.requestId)
  if (!isPlainObject(res.data)) {
    throw validationError('Invalid redemption link response.', res.requestId)
  }
  return {
    url: requireValidUrl(res.data.redemptionUrl, 'redemptionUrl', res.requestId, core.config.environment),
  }
}

export async function requestGuestRedemptionEmail(
  core: ClientCore,
  email: string,
  opts?: RequestOptions,
): Promise<{ readonly accepted: true }> {
  core.assertActive(opts?.signal)
  assertSessionAllowed(core, 'requestRedemptionEmail()', ['backend', 'guest'])
  const trimmedEmail = validateEmail(email)
  const requestEpoch = core.getEpoch()

  let res
  try {
    res = core.config.session === 'backend'
      ? await core.http.requestJson<unknown>({
          url: `${core.config.basePath}/redemption-links/recover`,
          method: 'POST',
          credentials: 'same-origin',
          csrf: true,
          body: { email: trimmedEmail },
          signal: opts?.signal,
        })
      : await core.billing.request({
          path: '/v1/billing/guest/redemption-links/recover',
          method: 'POST',
          anonymous: true,
          body: { environment: core.config.environment, email: trimmedEmail },
          signal: opts?.signal,
        })
  } catch (err) {
    throw redactEmailFromError(err, trimmedEmail)
  }
  assertStillActive(core, requestEpoch, opts?.signal, res.requestId)
  if (!isPlainObject(res.data) || res.data.accepted !== true) {
    throw validationError('Invalid redemption email recovery response.', res.requestId)
  }
  return { accepted: true }
}

export async function fetchCustomerInfo(
  core: ClientCore,
  opts?: RequestOptions,
): Promise<CustomerInfo> {
  core.assertActive(opts?.signal)
  assertSessionAllowed(core, 'getCustomerInfo()', ['backend', 'direct'])

  let data: unknown
  let requestId: string | null
  let commitEpoch: number
  let commitSeq: number

  if (core.config.session === 'backend') {
    const requestEpoch = core.getEpoch()
    const requestSeq = core.nextCustomerInfoSeq()
    const res = await requestBackendJson<unknown>(core, requestEpoch, requestSeq, {
      url: `${core.config.basePath}/entitlements`,
      method: 'GET',
      signal: opts?.signal,
    })
    assertStillActive(core, requestEpoch, opts?.signal, res.requestId)
    data = res.data
    requestId = res.requestId
    commitEpoch = requestEpoch
    commitSeq = requestSeq
  } else {
    let attemptEpoch = core.getEpoch()
    let attemptSeq = 0
    const res = await core.billing.request({
      path: `/v1/billing/me/entitlements?environment=${encodeURIComponent(core.config.environment)}`,
      method: 'GET',
      signal: opts?.signal,
      onAttemptStart(epoch) {
        attemptEpoch = epoch
        attemptSeq = core.nextCustomerInfoSeq()
      },
    })
    assertStillActive(core, res.epoch, opts?.signal, res.requestId)
    data = res.data
    requestId = res.requestId
    commitEpoch = attemptEpoch
    commitSeq = attemptSeq
  }

  const info = parseCustomerInfo(data, core.config.environment, requestId)
  if (!core.commitCustomerInfo(info, commitEpoch, commitSeq)) {
    throw createAbortedError(requestId)
  }
  if (core.isDestroyed()) {
    throw createAbortedError(requestId)
  }
  const snapshot = core.getCustomerInfoSnapshot()
  if (!snapshot) {
    throw createAbortedError(requestId)
  }
  return snapshot
}

export async function requestCustomerPortal(
  core: ClientCore,
  opts?: PortalOptions,
): Promise<{ readonly url: string }> {
  const rawOpts = opts as AnyPortalOptions | undefined
  core.assertActive(rawOpts?.signal)
  assertSessionAllowed(core, 'createPortalSession()', ['backend', 'direct'])
  const requestEpoch = core.getEpoch()
  const subscriptionId =
    rawOpts?.subscriptionId !== undefined
      ? requireNonEmptyString(rawOpts.subscriptionId, 'subscriptionId')
      : undefined
  const locale =
    rawOpts?.locale !== undefined
      ? requireNonEmptyString(rawOpts.locale, 'locale')
      : undefined

  if (core.config.session === 'backend') {
    const requestSeq = core.nextCustomerInfoSeq()
    const res = await requestBackendJson<unknown>(core, requestEpoch, requestSeq, {
      url: `${core.config.basePath}/portal`,
      method: 'POST',
      body: {
        ...(subscriptionId !== undefined ? { subscriptionId } : {}),
        ...(locale !== undefined ? { locale } : {}),
      },
      signal: rawOpts?.signal,
    })
    assertStillActive(core, requestEpoch, rawOpts?.signal, res.requestId)
    if (!isPlainObject(res.data)) {
      throw validationError('Invalid customer portal response.', res.requestId)
    }
    return {
      url: requireValidUrl(res.data.url, 'url', res.requestId, core.config.environment),
    }
  }

  const returnUrl = resolveRedirectUrl(rawOpts?.returnUrl, 'returnUrl', core.config.environment)
  const res = await core.billing.request({
    path: '/v1/billing/me/portal/sessions',
    method: 'POST',
    body: {
      environment: core.config.environment,
      returnUrl,
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
      ...(locale !== undefined ? { locale } : {}),
    },
    signal: rawOpts?.signal,
  })
  assertStillActive(core, res.epoch, rawOpts?.signal, res.requestId)
  if (!isPlainObject(res.data)) {
    throw validationError('Invalid customer portal response.', res.requestId)
  }
  return {
    url: requireValidUrl(res.data.url, 'url', res.requestId, core.config.environment),
  }
}
