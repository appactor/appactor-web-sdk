export type AppActorEnvironment = 'production' | 'sandbox'
export type AppActorSessionMode = 'backend' | 'direct' | 'guest'
export type CheckoutAttemptStatus = 'pending_payment' | 'claimable' | 'claimed' | 'failed' | 'expired'
export type AccessStatus = 'active' | 'inactive'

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
  readonly code: AppActorErrorCode
  readonly message: string
  readonly retryable: boolean
  /** Server request ID, or null if none was provided. */
  readonly requestId: string | null
  readonly status?: number
  readonly retryAfterMs?: number
  readonly details?: Readonly<Record<string, unknown>>
}

export interface WebUtmParams {
  readonly source?: string
  readonly medium?: string
  readonly campaign?: string
  readonly content?: string
  readonly term?: string
}

export interface WebUtmConfig {
  /** Defaults to session storage. Both modes fall back to per-client memory. */
  storage?: 'session' | 'local'
  /** Local storage lifetime in whole days (1..30, default 7). */
  ttlDays?: number
  /** Checked on capture, read and checkout, including explicit UTM overrides. */
  canCollect?: () => boolean
}

export interface WebPackage {
  readonly offeringKey: string
  readonly lookupKey: string
  readonly packageType: string
  readonly displayName: string
  readonly position: number
  readonly amountMicros: number
  readonly currency: string
  readonly billingPeriodUnit: 'day' | 'week' | 'month' | 'year' | null
  readonly billingPeriodCount: number | null
  readonly entitlementKeys: readonly string[]
  readonly productType: 'subscription' | 'non_consumable'
  readonly trialPeriodDays: number | null
  readonly allowPromotionCodes: boolean
  readonly revision: string
}

export interface WebOffering {
  readonly lookupKey: string
  readonly displayName: string | null
  readonly revision: string
  readonly packages: readonly WebPackage[]
}

export interface WebOfferingsResult {
  readonly environment: AppActorEnvironment
  readonly currentOffering: WebOffering | null
  readonly offerings: readonly WebOffering[]
}

export interface CheckoutResult {
  readonly attemptId: string
  readonly url: string
  /** True when the server returned an existing checkout session. */
  readonly reused: boolean
}

export interface CheckoutAttempt {
  readonly attemptId: string
  readonly environment: AppActorEnvironment
  readonly offeringKey: string
  readonly packageKey: string
  readonly status: CheckoutAttemptStatus
  readonly redemptionEligible: boolean
  /** Suggested delay in milliseconds for caller-driven follow-up polling if `resumeCheckout()` returns `pending_payment`. */
  readonly retryAfterMs: number
  readonly closedReason?: string
  readonly claimExpiresAt?: string
  /** Permanent per-environment Stripe Customer Portal login URL (guest status reads when configured). */
  readonly portalUrl?: string | null
}

export interface CheckoutStatusResult extends CheckoutAttempt {
  /** Frozen snapshot from a successful customer refresh after a claimed checkout. */
  readonly customerInfo?: CustomerInfo
}

/** Event snapshots omit portal URLs and mask customer and subscription identifiers. */
export type CheckoutEvent =
  | {
      readonly type: 'checkout.started'
      readonly attemptId: string
      readonly sessionMode: AppActorSessionMode
      readonly reused?: false
      readonly checkoutSessionId?: string
    }
  | { readonly type: 'checkout.pending'; readonly attemptId: string; readonly status: CheckoutStatusResult }
  | {
      readonly type: 'checkout.completed'
      readonly attemptId: string
      readonly status: CheckoutStatusResult
      readonly customerInfo?: CustomerInfo
    }
  | { readonly type: 'checkout.failed'; readonly attemptId: string; readonly status: CheckoutStatusResult }
  | { readonly type: 'checkout.expired'; readonly attemptId: string; readonly status: CheckoutStatusResult }

export type CheckoutEventListener = (event: CheckoutEvent) => void

type CustomerStore = 'stripe' | 'apple' | 'google' | 'promotional'

export interface CustomerEntitlement {
  readonly key: string
  readonly isActive: boolean
  readonly status: string
  readonly store: CustomerStore
  readonly productId: string | null
  readonly expiresAt: string | null
  readonly willRenew: boolean
}

export interface CustomerSubscription {
  readonly subscriptionId: string | null
  readonly stripeCustomerId: string | null
  readonly store: CustomerStore
  readonly canManage: boolean
  readonly expiresAt: string | null
  readonly willRenew: boolean
}

export interface CustomerInfo {
  readonly appUserId?: string
  readonly environment: AppActorEnvironment
  readonly accessStatus: AccessStatus
  readonly fetchedAt: string
  readonly entitlements: readonly CustomerEntitlement[]
  readonly subscriptions: readonly CustomerSubscription[]
}

interface BaseAppActorClientConfig {
  publicKey: string
  environment: AppActorEnvironment
  /** Opt in to last non-direct UTM capture on creation and automatic checkout attribution. */
  utm?: boolean | WebUtmConfig
  apiBaseUrl?: string
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Per-request HTTP timeout in milliseconds covering fetch and body read (default 15000, range 100..300000). */
  timeoutMs?: number
  /** Trusted catalog for the first getOfferings() call only. Later calls fetch the signed catalog. */
  initialOfferings?: WebOfferingsResult | null
}

export interface BackendAppActorConfig extends BaseAppActorClientConfig {
  session: 'backend'
  basePath?: string
  initialCustomerInfo?: CustomerInfo | null
}

export interface DirectAppActorConfig extends BaseAppActorClientConfig {
  session: 'direct'
  /** Returns the current provider JWT, or null or undefined when signed out. */
  getToken: (context: { readonly forceRefresh: boolean }) =>
    string | null | undefined | Promise<string | null | undefined>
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
  /** Discards unused `initialOfferings` and fetches immediately. Has no effect after the seed is consumed. */
  forceRefresh?: boolean
}

interface BaseCheckoutOptions extends RequestOptions {
  idempotencyKey?: string
  customerEmail?: string
  locale?: string
  /** Replaces captured UTM for this checkout. Pass null to omit attribution. */
  utm?: WebUtmParams | null | undefined
}

export interface BackendCheckoutOptions extends BaseCheckoutOptions {
  mode?: 'account' | 'guest'
}

/** Redirect options shared by direct and guest checkout. */
export interface BrowserCheckoutOptions extends BaseCheckoutOptions {
  /** Optional override; defaults to a safe same-origin callback URL. */
  successUrl?: string
  /** Optional override; defaults to a safe same-origin callback URL. */
  cancelUrl?: string
}

export type CheckoutOptions = BackendCheckoutOptions | BrowserCheckoutOptions

/** The subset of Stripe.js needed for Embedded Checkout, across Stripe.js versions. */
export interface StripeLike {
  createEmbeddedCheckoutPage?(options: {
    fetchClientSecret: () => Promise<string>
    onComplete: () => void
  }): Promise<{
    mount(target: string | HTMLElement): void
    unmount(): void
    destroy(): void
  }>
  initEmbeddedCheckout?: StripeLike['createEmbeddedCheckoutPage']
}

export interface MountCheckoutOptions extends BaseCheckoutOptions {
  /** Absolute callback URL for payment methods that redirect away from the page. */
  returnUrl: string
  /** Defaults to if_required. */
  redirectOnCompletion?: 'if_required' | 'always'
  /** Omit to mount later with handle.mount(). */
  container?: string | HTMLElement
  /** Overrides the Stripe publishable key supplied by the server. */
  publishableKey?: string
  /** Supply an initialized Stripe instance to skip script injection. */
  stripe?: StripeLike
  scriptNonce?: string
  /** Only supported in backend sessions. */
  mode?: 'account' | 'guest'
  /** Called after inline completion. Use checkout events for server-confirmed status. */
  onComplete?: () => void
}

export interface EmbeddedCheckoutReadyResult {
  readonly attemptId: string
  readonly checkoutSessionId: string
  readonly reused: boolean
  /** Guest sessions only. False if the guest secret is held only in memory. */
  readonly storagePersisted?: boolean
}

export interface EmbeddedCheckoutHandle {
  /** Resolves after Stripe initializes and the optional container is mounted. */
  readonly ready: Promise<EmbeddedCheckoutReadyResult>
  mount(target: string | HTMLElement): Promise<void>
  unmount(): Promise<void>
  /** Aborts setup and releases this instance. Safe to call repeatedly. */
  destroy(): Promise<void>
}

export type ResumeCheckoutOptions = RequestOptions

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

interface BaseAppActorClient<MountOptions = Omit<MountCheckoutOptions, 'mode'>> {
  /** Captures a new campaign when enabled. Defaults to the current URL and preserves direct visits. */
  captureUtm(input?: string | URL | URLSearchParams): WebUtmParams | undefined
  /** Returns the unexpired campaign when collection is allowed. */
  getUtm(): WebUtmParams | undefined
  /** Clears the captured campaign from memory and storage even after consent is revoked. */
  clearUtm(): void
  /** Listens for checkout activity on this client and returns an unsubscribe function. */
  onCheckoutEvent(listener: CheckoutEventListener): () => void
  /** Uses initialOfferings once unless forceRefresh is true. Otherwise fetches and verifies the signed catalog on each call. */
  getOfferings(opts?: GetOfferingsOptions): Promise<WebOfferingsResult>
  /** Starts Embedded Checkout and immediately returns a handle for setup and cleanup. */
  mountCheckout(pkg: WebPackage, opts: MountOptions): EmbeddedCheckoutHandle
  /** Returns this tab's pending checkout ID, or null if none is available. */
  getPendingCheckoutAttemptId(): string | null
  /** Polls this tab's pending checkout. Rejects with VALIDATION_ERROR if there is none. */
  resumeCheckout(opts?: ResumeCheckoutOptions): Promise<CheckoutStatusResult>
  /** Polls an explicit attempt, defaulting to this tab's pending checkout if omitted. */
  resumeCheckout(attemptId?: string, opts?: ResumeCheckoutOptions): Promise<CheckoutStatusResult>
  /** Aborts in-flight requests and releases listeners for this client instance. */
  destroy(): void
}

interface RedemptionEmailClient {
  /** Requests a guest purchase activation email without requiring or creating a guest session. */
  requestRedemptionEmail(email: string, opts?: RequestOptions): Promise<{ readonly accepted: true }>
}

export interface BackendAppActorClient extends BaseAppActorClient<MountCheckoutOptions>, RedemptionEmailClient {
  readonly session: 'backend'
  /** Creates a Stripe Checkout session for the given package and returns its attempt ID and URL. */
  checkout(pkg: WebPackage, opts?: BackendCheckoutOptions): Promise<CheckoutResult>
  /** Creates a redemption link for a claimable guest checkout attempt (call only on user action). */
  createRedemptionLink(attemptId: string, opts?: BackendRedemptionLinkOptions): Promise<{ readonly url: string }>
  /** Fetches the current customer's entitlements and subscriptions and updates the snapshot. */
  getCustomerInfo(opts?: RequestOptions): Promise<CustomerInfo>
  /** Returns the same frozen snapshot until refreshed or cleared, or `null` if unavailable. */
  getCustomerInfoSnapshot(): CustomerInfo | null
  /** Subscribes to customer info updates (including `null` when cleared) and returns an unsubscribe function. */
  onCustomerInfoChanged(listener: CustomerInfoListener): () => void
  /** Creates a Stripe Customer Portal session URL for managing the customer's subscription. */
  createPortalSession(opts?: BackendPortalOptions): Promise<{ readonly url: string }>
}

export interface DirectAppActorClient extends BaseAppActorClient {
  readonly session: 'direct'
  /** Creates a Stripe Checkout session for the given package and returns its attempt ID and URL. */
  checkout(pkg: WebPackage, opts?: BrowserCheckoutOptions): Promise<CheckoutResult>
  /** Fetches the current customer's entitlements and subscriptions and updates the snapshot. */
  getCustomerInfo(opts?: RequestOptions): Promise<CustomerInfo>
  /** Returns the same frozen snapshot until refreshed or cleared, or `null` if unavailable. */
  getCustomerInfoSnapshot(): CustomerInfo | null
  /** Subscribes to customer info updates (including `null` when cleared) and returns an unsubscribe function. */
  onCustomerInfoChanged(listener: CustomerInfoListener): () => void
  /** Creates a Stripe Customer Portal session URL for managing the customer's subscription. */
  createPortalSession(opts?: DirectPortalOptions): Promise<{ readonly url: string }>
}

export interface GuestAppActorClient extends BaseAppActorClient, RedemptionEmailClient {
  readonly session: 'guest'
  /** Creates a Stripe Checkout session and reports whether this tab can recover the guest session. */
  checkout(pkg: WebPackage, opts?: BrowserCheckoutOptions): Promise<CheckoutResult & {
    /** False when the guest secret is only in memory and will be lost on redirect. */
    readonly storagePersisted: boolean
  }>
  /** Creates a redemption link for a claimable guest checkout attempt (call only on user action). */
  createRedemptionLink(attemptId: string, opts?: GuestRedemptionLinkOptions): Promise<{ readonly url: string }>
}

export type AppActorClient =
  | BackendAppActorClient
  | DirectAppActorClient
  | GuestAppActorClient
