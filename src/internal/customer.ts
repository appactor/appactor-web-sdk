import { AppActorError } from '../errors.js'
import type {
  AppActorEnvironment,
  CustomerEntitlement,
  CustomerInfo,
  CustomerSubscription,
  DirectPortalOptions,
  PortalOptions,
  RequestOptions,
} from '../types.js'
import type { ClientCore } from './core.js'
import { requestBackendJson } from './http.js'
import { assertStillActive, createAbortedError, isPlainObject } from './shared.js'
import {
  assertSessionAllowed,
  requireNonEmptyString,
  requireValidUrl,
  resolveRedirectUrl,
  validationError,
} from './validation.js'

type AnyPortalOptions = Partial<DirectPortalOptions>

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
  const { appUserId, environment, accessStatus, fetchedAt, entitlements, subscriptions } = raw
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
    ...(typeof appUserId === 'string' ? { appUserId } : {}),
    environment: expectedEnv,
    accessStatus,
    fetchedAt: requireNonEmptyString(fetchedAt, 'fetchedAt', requestId),
    entitlements: entitlements.map((entry) => parseEntitlement(entry, requestId)),
    subscriptions: subscriptions.map((entry) => parseSubscription(entry, requestId)),
  }
}

export async function fetchCustomerInfo(
  core: ClientCore,
  opts?: RequestOptions,
  expectedEpoch?: number,
): Promise<CustomerInfo> {
  core.assertActive(opts?.signal, expectedEpoch)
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
      expectedEpoch,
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

  let res
  if (core.config.session === 'backend') {
    const accountRevision = core.getBackendAccountRevision()
    const requestSeq = core.nextCustomerInfoSeq()
    res = await requestBackendJson<unknown>(core, requestEpoch, requestSeq, {
      url: `${core.config.basePath}/portal`,
      method: 'POST',
      body: {
        ...(subscriptionId !== undefined ? { subscriptionId } : {}),
        ...(locale !== undefined ? { locale } : {}),
      },
      signal: rawOpts?.signal,
    })
    assertStillActive(core, requestEpoch, rawOpts?.signal, res.requestId)
    core.assertBackendAccount(accountRevision, res.data, res.requestId)
  } else {
    const returnUrl = resolveRedirectUrl(rawOpts?.returnUrl, 'returnUrl', core.config.environment)
    res = await core.billing.request({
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
  }
  if (!isPlainObject(res.data)) {
    throw validationError('Invalid customer portal response.', res.requestId)
  }
  return {
    url: requireValidUrl(res.data.url, 'url', res.requestId, core.config.environment),
  }
}
