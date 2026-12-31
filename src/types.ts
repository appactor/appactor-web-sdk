export type AppActorEnvironment = 'production' | 'sandbox'
export type AppActorSessionMode = 'backend' | 'direct' | 'guest'
export type CheckoutAttemptStatus = 'pending_payment' | 'claimable' | 'claimed' | 'failed' | 'expired'
export type AccessStatus = 'active' | 'inactive' | 'unknown'

export type AppActorErrorCode =
  | 'INVALID_API_KEY'
  | 'INVALID_IDENTITY_TOKEN'
  | 'INVALID_GUEST_SECRET'
  | 'AUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | 'NETWORK_ERROR'
  | 'IDENTITY_AUTH_DISABLED'
  | 'GUEST_CHECKOUT_DISABLED'
  | 'GUEST_RECOVERY_DISABLED'
  | 'ANONYMOUS_IDENTITY_NOT_ALLOWED'
  | 'OFFER_CHANGED'
  | 'ALREADY_ENTITLED'
  | 'OWNERSHIP_CONFLICT'
  | 'AMBIGUOUS_SUBSCRIPTION'
  | 'INVALID_ENVIRONMENT'
  | 'LINK_EXPIRED'
  | 'PAYMENT_NOT_CONFIRMED'
  | 'SIGNATURE_INVALID'
  | 'ABORTED'
  | 'MISSING_WEB_OFFERING'
  | 'VALIDATION_ERROR'

export interface AppActorErrorShape {
  code: AppActorErrorCode
  message: string
  retryable: boolean
  /** Server request ID, or null if none was provided. */
  requestId: string | null
  status?: number
  retryAfterMs?: number
  details?: Record<string, unknown>
}

export interface WebUtmParams {
  source?: string
  medium?: string
  campaign?: string
  content?: string
  term?: string
}

export interface WebPackage {
  offeringKey: string
  lookupKey: string
  packageType: string
  displayName: string
  position: number
  amountMicros: number
  currency: string
  billingPeriodUnit: 'day' | 'week' | 'month' | 'year' | null
  billingPeriodCount: number | null
  entitlementKeys: string[]
  readonly productType: 'subscription' | 'non_consumable'
  readonly trialPeriodDays: number | null
  readonly allowPromotionCodes: boolean
  readonly revision: string
}

export interface WebOffering {
  lookupKey: string
  displayName: string | null
  revision: string
  packages: WebPackage[]
}

export interface WebOfferingsResult {
  environment: AppActorEnvironment
  currentOffering: WebOffering | null
  offerings: WebOffering[]
}

export interface CheckoutAttempt {
  attemptId: string
  environment: AppActorEnvironment
  offeringKey: string
  packageKey: string
  status: CheckoutAttemptStatus
  redemptionEligible: boolean
  /** Suggested delay in milliseconds for caller-driven follow-up polling if `resumeCheckout()` returns `pending_payment`. */
  retryAfterMs: number
  closedReason?: string
  claimExpiresAt?: string
  /** Permanent per-environment Stripe Customer Portal login URL (guest status reads when configured). */
  portalUrl?: string | null
}

export interface CustomerEntitlement {
  key: string
  isActive: boolean
  status: string
  store: 'stripe' | 'apple' | 'google' | (string & {})
  productId: string | null
  expiresAt: string | null
  willRenew: boolean
}

export interface CustomerSubscription {
  subscriptionId: string | null
  stripeCustomerId: string | null
  store: 'stripe' | 'apple' | 'google' | (string & {})
  canManage: boolean
  expiresAt: string | null
  willRenew: boolean
}

export interface CustomerInfo {
  environment: AppActorEnvironment
  accessStatus: AccessStatus
  fetchedAt: string
  entitlements: CustomerEntitlement[]
  subscriptions: CustomerSubscription[]
}

interface BaseAppActorClientConfig {
  publicKey: string
  environment: AppActorEnvironment
  apiBaseUrl?: string
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Per-request HTTP timeout in milliseconds covering fetch and body read (default 15000, range 100..300000). */
  timeoutMs?: number
  initialOfferings?: WebOfferingsResult | null
}

export interface BackendAppActorConfig extends BaseAppActorClientConfig {
  session: 'backend'
  basePath?: string
  initialCustomerInfo?: CustomerInfo | null
}

export interface DirectAppActorConfig extends BaseAppActorClientConfig {
  session: 'direct'
  /** Returns the current user's provider JWT (Firebase, Supabase, Clerk, or Custom OIDC). */
  getToken: (context: { forceRefresh: boolean }) => Promise<string | null> | string | null
  initialCustomerInfo?: CustomerInfo | null
}

export interface GuestAppActorConfig extends BaseAppActorClientConfig {
  session: 'guest'
}

export type AppActorClientConfig =
  | BackendAppActorConfig
  | DirectAppActorConfig
  | GuestAppActorConfig

export interface RequestOptions {
  signal?: AbortSignal
}

export interface GetOfferingsOptions extends RequestOptions {
  /** Bypasses and clears the one-shot `initialOfferings` seed; there is no client-side catalog cache. */
  forceRefresh?: boolean
}

interface BaseCheckoutOptions extends RequestOptions {
  idempotencyKey?: string
  customerEmail?: string
  locale?: string
  utm?: WebUtmParams | undefined
}

export interface BackendCheckoutOptions extends BaseCheckoutOptions {
  mode?: 'account' | 'guest'
}

export interface DirectCheckoutOptions extends BaseCheckoutOptions {
  /** Optional override; defaults to a safe same-origin callback URL. */
  successUrl?: string
  /** Optional override; defaults to a safe same-origin callback URL. */
  cancelUrl?: string
}

export interface GuestCheckoutOptions extends BaseCheckoutOptions {
  /** Optional override; defaults to a safe same-origin callback URL. */
  successUrl?: string
  /** Optional override; defaults to a safe same-origin callback URL. */
  cancelUrl?: string
}

export type CheckoutOptions =
  | BackendCheckoutOptions
  | DirectCheckoutOptions
  | GuestCheckoutOptions

export interface ResumeCheckoutOptions extends RequestOptions {
  onUpdate?: (attempt: CheckoutAttempt) => void
}

export interface BackendRedemptionLinkOptions extends RequestOptions {
  regenerate?: boolean
}

export interface GuestRedemptionLinkOptions extends RequestOptions {
  regenerate?: boolean
  /** Optional override; defaults to a safe same-origin callback URL. */
  bounceBaseUrl?: string
}

export type RedemptionLinkOptions =
  | BackendRedemptionLinkOptions
  | GuestRedemptionLinkOptions

export interface BackendPortalOptions extends RequestOptions {
  subscriptionId?: string
  locale?: string
}

export interface DirectPortalOptions extends RequestOptions {
  subscriptionId?: string
  locale?: string
  /** Optional override; defaults to a safe same-origin callback URL. */
  returnUrl?: string
}

export type PortalOptions = BackendPortalOptions | DirectPortalOptions

export type CustomerInfoListener = (info: CustomerInfo | null) => void

interface BaseAppActorClient {
  /** Fetches and verifies the signed web offerings catalog for the configured environment. */
  getOfferings(opts?: GetOfferingsOptions): Promise<WebOfferingsResult>
  /** Polls a checkout attempt until it leaves `pending_payment` or polling finishes. */
  resumeCheckout(attemptId: string, opts?: ResumeCheckoutOptions): Promise<CheckoutAttempt>
  /** Aborts in-flight requests and releases listeners for this client instance. */
  destroy(): void
}

export interface BackendAppActorClient extends BaseAppActorClient {
  readonly session: 'backend'
  /** Creates a Stripe Checkout session for the given package and returns its attempt ID and URL. */
  checkout(pkg: WebPackage, opts?: BackendCheckoutOptions): Promise<{ attemptId: string; url: string }>
  /** Creates a redemption link for a claimable guest checkout attempt (call only on user action). */
  createRedemptionLink(attemptId: string, opts?: BackendRedemptionLinkOptions): Promise<{ redemptionUrl: string }>
  /** Fetches the current customer's entitlements and subscriptions and updates the snapshot. */
  getCustomerInfo(opts?: RequestOptions): Promise<CustomerInfo>
  /** Returns a cloned copy of the latest cached customer info, or `null` if unavailable. */
  getCustomerInfoSnapshot(): CustomerInfo | null
  /** Subscribes to customer info updates (including `null` when cleared) and returns an unsubscribe function. */
  onCustomerInfoChanged(listener: CustomerInfoListener): () => void
  /** Returns whether the given entitlement key is active in the provided or cached customer info. */
  hasEntitlement(key: string, info?: CustomerInfo | null): boolean
  /** Creates a Stripe Customer Portal session URL for managing the customer's subscription. */
  openCustomerPortal(opts?: BackendPortalOptions): Promise<{ url: string }>
}

export interface DirectAppActorClient extends BaseAppActorClient {
  readonly session: 'direct'
  /** Creates a Stripe Checkout session for the given package and returns its attempt ID and URL. */
  checkout(pkg: WebPackage, opts?: DirectCheckoutOptions): Promise<{ attemptId: string; url: string }>
  /** Fetches the current customer's entitlements and subscriptions and updates the snapshot. */
  getCustomerInfo(opts?: RequestOptions): Promise<CustomerInfo>
  /** Returns a cloned copy of the latest cached customer info, or `null` if unavailable. */
  getCustomerInfoSnapshot(): CustomerInfo | null
  /** Subscribes to customer info updates (including `null` when cleared) and returns an unsubscribe function. */
  onCustomerInfoChanged(listener: CustomerInfoListener): () => void
  /** Returns whether the given entitlement key is active in the provided or cached customer info. */
  hasEntitlement(key: string, info?: CustomerInfo | null): boolean
  /** Creates a Stripe Customer Portal session URL for managing the customer's subscription. */
  openCustomerPortal(opts?: DirectPortalOptions): Promise<{ url: string }>
}

export interface GuestAppActorClient extends BaseAppActorClient {
  readonly session: 'guest'
  /** Creates a Stripe Checkout session for the given package and returns its attempt ID and URL. */
  checkout(pkg: WebPackage, opts?: GuestCheckoutOptions): Promise<{ attemptId: string; url: string }>
  /** Creates a redemption link for a claimable guest checkout attempt (call only on user action). */
  createRedemptionLink(attemptId: string, opts?: GuestRedemptionLinkOptions): Promise<{ redemptionUrl: string }>
  /** Requests a guest purchase activation email without requiring or creating a guest session. */
  requestRedemptionEmail(email: string, opts?: RequestOptions): Promise<{ accepted: true }>
}

export type AppActorClient =
  | BackendAppActorClient
  | DirectAppActorClient
  | GuestAppActorClient
