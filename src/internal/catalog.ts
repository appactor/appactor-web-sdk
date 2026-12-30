import { AppActorError } from '../errors.js'
import { createAbortedError, normalizeErrorResponse } from './error-utils.js'
import type {
  AppActorEnvironment,
  RequestOptions,
  WebOffering,
  WebOfferingsResult,
  WebPackage,
} from '../types.js'
import type { ClientCore } from './core.js'
import { extractRequestId, safeParseJson } from './http.js'
import { sha256Hex, verifyCatalogResponse } from './signature.js'

const VALID_BILLING_UNITS = new Set<string>(['day', 'week', 'month', 'year'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidCatalogError(requestId: string, message: string): AppActorError {
  return new AppActorError({
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    requestId,
  })
}

function normalizePackageMetadata(raw: {
  productType?: unknown
  trialPeriodDays?: unknown
  allowPromotionCodes?: unknown
}): Pick<WebPackage, 'productType' | 'trialPeriodDays' | 'allowPromotionCodes'> {
  const productType: WebPackage['productType'] =
    raw.productType === 'non_consumable' ? 'non_consumable' : 'subscription'
  const trialPeriodDays =
    productType === 'subscription' &&
    typeof raw.trialPeriodDays === 'number' &&
    Number.isInteger(raw.trialPeriodDays) &&
    raw.trialPeriodDays > 0
      ? raw.trialPeriodDays
      : null
  const allowPromotionCodes = raw.allowPromotionCodes === true
  return { productType, trialPeriodDays, allowPromotionCodes }
}

function normalizeOfferingDefaults(offering: WebOffering): WebOffering {
  return {
    ...offering,
    packages: offering.packages.map((pkg) => ({
      ...pkg,
      entitlementKeys: [...pkg.entitlementKeys],
      ...normalizePackageMetadata(pkg),
    })),
  }
}

export function normalizeInitialOfferings(seed: WebOfferingsResult): WebOfferingsResult {
  return {
    environment: seed.environment,
    currentOffering: seed.currentOffering === null ? null : normalizeOfferingDefaults(seed.currentOffering),
    offerings: seed.offerings.map(normalizeOfferingDefaults),
  }
}

function parsePackage(raw: unknown, requestId: string): WebPackage {
  if (!isPlainObject(raw)) {
    throw invalidCatalogError(requestId, 'Invalid package entry in catalog response.')
  }
  const {
    offeringKey,
    lookupKey,
    packageType,
    displayName,
    position,
    amountMicros,
    currency,
    billingPeriodUnit,
    billingPeriodCount,
    entitlementKeys,
    revision,
  } = raw

  if (
    typeof offeringKey !== 'string' || offeringKey.length === 0 ||
    typeof lookupKey !== 'string' || lookupKey.length === 0 ||
    typeof packageType !== 'string' || packageType.length === 0 ||
    typeof displayName !== 'string' ||
    typeof position !== 'number' || !Number.isFinite(position) ||
    typeof amountMicros !== 'number' || !Number.isSafeInteger(amountMicros) || amountMicros < 0 ||
    typeof currency !== 'string' || currency.length === 0 ||
    typeof revision !== 'string' || revision.length === 0 ||
    !Array.isArray(entitlementKeys) || !entitlementKeys.every((k) => typeof k === 'string' && k.length > 0)
  ) {
    throw invalidCatalogError(requestId, 'Malformed package fields in catalog response.')
  }

  if (billingPeriodUnit !== null && (typeof billingPeriodUnit !== 'string' || !VALID_BILLING_UNITS.has(billingPeriodUnit))) {
    throw invalidCatalogError(requestId, 'Invalid billingPeriodUnit in catalog response.')
  }
  if (
    billingPeriodCount !== null &&
    (typeof billingPeriodCount !== 'number' || !Number.isSafeInteger(billingPeriodCount) || billingPeriodCount <= 0)
  ) {
    throw invalidCatalogError(requestId, 'Invalid billingPeriodCount in catalog response.')
  }

  return {
    offeringKey,
    lookupKey,
    packageType,
    displayName,
    position,
    amountMicros,
    currency,
    billingPeriodUnit: billingPeriodUnit as WebPackage['billingPeriodUnit'],
    billingPeriodCount,
    entitlementKeys: [...entitlementKeys],
    ...normalizePackageMetadata(raw),
    revision,
  }
}

function parseOffering(raw: unknown, requestId: string): WebOffering {
  if (!isPlainObject(raw)) {
    throw invalidCatalogError(requestId, 'Invalid offering entry in catalog response.')
  }
  const { lookupKey, displayName, revision, packages } = raw
  if (
    typeof lookupKey !== 'string' || lookupKey.length === 0 ||
    (displayName !== null && typeof displayName !== 'string') ||
    typeof revision !== 'string' || revision.length === 0 ||
    !Array.isArray(packages)
  ) {
    throw invalidCatalogError(requestId, 'Malformed offering fields in catalog response.')
  }
  return {
    lookupKey,
    displayName,
    revision,
    packages: packages.map((pkg) => parsePackage(pkg, requestId)),
  }
}

export function parseOfferingsResult(
  raw: unknown,
  expectedEnv: AppActorEnvironment,
  requestId: string,
): WebOfferingsResult {
  if (!isPlainObject(raw)) {
    throw invalidCatalogError(requestId, 'Invalid catalog offerings payload.')
  }
  const { environment, currentOffering, offerings } = raw
  if (environment !== expectedEnv) {
    throw new AppActorError({
      code: 'INVALID_ENVIRONMENT',
      message: `Catalog environment '${String(environment)}' does not match client environment '${expectedEnv}'.`,
      retryable: false,
      requestId,
    })
  }
  if (!Array.isArray(offerings)) {
    throw invalidCatalogError(requestId, 'Catalog offerings must be an array.')
  }
  return {
    environment: expectedEnv,
    currentOffering: currentOffering === null ? null : parseOffering(currentOffering, requestId),
    offerings: offerings.map((offering) => parseOffering(offering, requestId)),
  }
}

function parseOfferingsEnvelope(
  envelope: unknown,
  expectedEnv: AppActorEnvironment,
  requestId: string,
): WebOfferingsResult {
  if (!isPlainObject(envelope) || !isPlainObject(envelope.data)) {
    throw invalidCatalogError(requestId, 'Invalid catalog offerings envelope.')
  }
  return parseOfferingsResult(envelope.data, expectedEnv, requestId)
}

export async function fetchWebOfferings(core: ClientCore, opts?: RequestOptions): Promise<WebOfferingsResult> {
  core.assertActive(opts?.signal)
  const isCancelled = () => core.isDestroyed() || Boolean(opts?.signal?.aborted)
  const assertStillCurrent = (requestId?: string) => {
    if (isCancelled()) {
      throw createAbortedError(requestId)
    }
  }

  const pkHash = await sha256Hex(core.config.publicKey)
  assertStillCurrent()

  const canonicalTarget = `/v1/public/catalog/${pkHash}/web/${core.config.environment}/offerings`
  const raw = await core.http.requestRaw({
    url: `${core.config.apiBaseUrl}${canonicalTarget}`,
    method: 'GET',
    headers: { 'X-API-Key': core.config.publicKey },
    credentials: 'omit',
    signal: opts?.signal,
    allowNonOk: true,
    ignoreEpoch: true,
  })

  assertStillCurrent(raw.requestId)
  if (raw.status < 200 || raw.status >= 300) {
    const headerRequestId = extractRequestId(raw.headers)
    const contentType = (raw.headers.get('content-type') ?? '').toLowerCase()
    if (raw.status === 404 && contentType.includes('application/json')) {
      let parsedBody: unknown
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes)
        const parsed = text.length > 0 ? safeParseJson(text) : undefined
        if (parsed?.ok) {
          parsedBody = parsed.value
        }
      } catch {
      }
      const envelope = isPlainObject(parsedBody) ? parsedBody : undefined
      const apiError = envelope && isPlainObject(envelope.error) ? envelope.error : undefined
      const source = apiError ?? envelope
      if (source?.code === 'MISSING_WEB_OFFERING') {
        const message =
          typeof source.message === 'string' && source.message.length > 0
            ? source.message
            : undefined
        const bodyRequestId =
          typeof envelope?.requestId === 'string' && envelope.requestId.length > 0
            ? envelope.requestId
            : undefined
        const safeRequestId = headerRequestId !== 'unknown' ? headerRequestId : bodyRequestId
        throw normalizeErrorResponse(
          raw.status,
          {
            code: 'MISSING_WEB_OFFERING',
            ...(message !== undefined ? { message } : {}),
            ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
          },
          raw.headers,
          headerRequestId,
        )
      }
    }
    throw normalizeErrorResponse(raw.status, undefined, raw.headers, headerRequestId)
  }

  try {
    await verifyCatalogResponse({
      status: raw.status,
      headers: raw.headers,
      body: raw.bytes,
      pkHash,
      canonicalTarget,
      requestId: raw.requestId,
      signingKeys: core.config.signingKeys,
      signingPublicKey: core.config.signingPublicKey,
      signingRootPublicKey: core.config.signingRootPublicKey,
      nowSeconds: core.getCalibratedNowSeconds(),
    })
  } catch (err) {
    assertStillCurrent(raw.requestId)
    throw err
  }
  assertStillCurrent(raw.requestId)

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes)
  } catch {
    throw invalidCatalogError(raw.requestId, 'Catalog response is not valid UTF-8.')
  }
  const parsed = safeParseJson(text)
  if (!parsed.ok) {
    throw invalidCatalogError(raw.requestId, 'Catalog response is not valid JSON.')
  }
  const requestId = extractRequestId(raw.headers, parsed.value)
  return parseOfferingsEnvelope(parsed.value, core.config.environment, requestId)
}
