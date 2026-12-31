import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
  createAppActor,
  readUtmParams,
  type AppActorClientConfig,
  type BackendAppActorClient,
  type BackendCheckoutOptions,
  type BackendPortalOptions,
  type BackendRedemptionLinkOptions,
  type BrowserCheckoutOptions,
  type CheckoutEvent,
  type CheckoutEventListener,
  type CheckoutOptions,
  type CheckoutStatusResult,
  type CustomerInfo,
  type DirectAppActorClient,
  type DirectPortalOptions,
  type GuestAppActorClient,
  type GuestRedemptionLinkOptions,
  type ResumeCheckoutOptions,
  type WebPackage,
  type WebUtmParams,
} from '../src/index.js'

function checkCompileTimeTypes(pkg: WebPackage) {
  // Verify overload return-type inference without explicit annotations
  const backend = createAppActor({
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'backend',
    basePath: '/api/billing',
  })

  const direct = createAppActor({
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'direct',
    getToken: () => 'jwt_token',
  })

  const guest = createAppActor({
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'guest',
  })

  const _backendCheck: BackendAppActorClient = backend
  const _directCheck: DirectAppActorClient = direct
  const _guestCheck: GuestAppActorClient = guest
  const _backendSession: 'backend' = backend.session
  const _directSession: 'direct' = direct.session
  const _guestSession: 'guest' = guest.session
  void _backendCheck
  void _directCheck
  void _guestCheck
  void _backendSession
  void _directSession
  void _guestSession

  const listener: CheckoutEventListener = (event: CheckoutEvent) => {
    // @ts-expect-error checkout events are readonly
    event.attemptId = 'changed'
    // @ts-expect-error credentials are not event metadata
    void event.guestSecret
    if (event.type === 'checkout.started') {
      expectTypeOf(event.reused).toEqualTypeOf<false | undefined>()
      // @ts-expect-error started events do not carry a poll result
      void event.status
    } else {
      expectTypeOf(event.status).toEqualTypeOf<CheckoutStatusResult>()
      if (event.type === 'checkout.completed') {
        expectTypeOf(event.customerInfo).toEqualTypeOf<CustomerInfo | undefined>()
      }
    }
  }
  expectTypeOf<keyof ResumeCheckoutOptions>().toEqualTypeOf<'signal'>()
  for (const client of [backend, direct, guest]) {
    expectTypeOf(client.onCheckoutEvent(listener)).toEqualTypeOf<() => void>()
  }

  // Plain fetch wrapper without Bun/Node `.preconnect` properties compiles cleanly
  const _wrappedFetchClient = createAppActor({
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'guest',
    fetch: (url, init) => globalThis.fetch(url, init),
  })
  void _wrappedFetchClient

  // Guest omits personal/entitlement/portal methods and removed UTM storage methods
  // @ts-expect-error captureUtm was removed
  void guest.captureUtm
  // @ts-expect-error getUtm was removed
  void guest.getUtm
  // @ts-expect-error clearUtm was removed
  void guest.clearUtm
  // @ts-expect-error utm only accepts boolean
  const _badUtmConfig: AppActorClientConfig = { publicKey: 'pk_sandbox_types', environment: 'sandbox', session: 'guest', utm: {} }
  void _badUtmConfig
  // @ts-expect-error guest client does not expose getCustomerInfo
  void guest.getCustomerInfo
  // @ts-expect-error guest client does not expose getCustomerInfoSnapshot
  void guest.getCustomerInfoSnapshot
  // @ts-expect-error guest client does not expose onCustomerInfoChanged
  void guest.onCustomerInfoChanged
  // @ts-expect-error guest client does not expose hasEntitlement
  void guest.hasEntitlement
  // @ts-expect-error guest client does not expose createPortalSession
  void guest.createPortalSession

  // Direct omits createRedemptionLink and requestRedemptionEmail
  if (false as boolean) {
    // @ts-expect-error direct client does not expose createRedemptionLink
    void direct.createRedemptionLink
    // @ts-expect-error direct client does not expose requestRedemptionEmail
    void direct.requestRedemptionEmail('a@b.com')

    void backend.requestRedemptionEmail('a@b.com')
    // @ts-expect-error entitlement checks are standalone
    void backend.hasEntitlement
    // @ts-expect-error entitlement checks are standalone
    void direct.hasEntitlement
    // @ts-expect-error portal has no legacy alias
    void direct.openCustomerPortal

    // Session-discriminated method options
    // @ts-expect-error direct checkout does not accept mode
    void direct.checkout(pkg, { mode: 'guest' })
    // @ts-expect-error guest checkout does not accept mode
    void guest.checkout(pkg, { mode: 'account' })
    // @ts-expect-error backend checkout does not accept successUrl
    void backend.checkout(pkg, { successUrl: 'https://x.com' })
    // @ts-expect-error backend portal does not accept returnUrl
    void backend.createPortalSession({ returnUrl: 'https://x.com' })
    // @ts-expect-error backend redemption link does not accept bounceBaseUrl
    void backend.createRedemptionLink('id', { bounceBaseUrl: 'https://x.com' })
  }

  const utm: WebUtmParams | undefined = readUtmParams('?utm_source=test')
  const _backendCheckoutOpts: BackendCheckoutOptions = { mode: 'guest', utm }
  const browserOpts: BrowserCheckoutOptions = { successUrl: 'https://x.com', cancelUrl: 'https://x.com', utm }
  if (false as boolean) {
    void direct.checkout(pkg, browserOpts)
    void guest.checkout(pkg, browserOpts)
  }
  const _backendPortalOpts: BackendPortalOptions = { subscriptionId: 'sub_1', locale: 'en-US' }
  const _directPortalOpts: DirectPortalOptions = { returnUrl: 'https://x.com/account' }
  const _backendRedeemOpts: BackendRedemptionLinkOptions = { regenerate: true }
  const _guestRedeemOpts: GuestRedemptionLinkOptions = { bounceBaseUrl: 'https://x.com/redeem' }
  void _backendCheckoutOpts
  void _backendPortalOpts
  void _directPortalOpts
  void _backendRedeemOpts
  void _guestRedeemOpts

  // Direct config requires getToken
  // @ts-expect-error direct config requires getToken
  const _missingToken: AppActorClientConfig = {
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'direct',
  }
  void _missingToken

  // Public AppActorClientConfig rejects signingKeys / signingPublicKey
  const _badSigningKeys: AppActorClientConfig = {
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'backend',
    // @ts-expect-error signingKeys is internal-only
    signingKeys: {},
  }
  void _badSigningKeys

  const _badSigningPubKey: AppActorClientConfig = {
    publicKey: 'pk_sandbox_types',
    environment: 'sandbox',
    session: 'guest',
    // @ts-expect-error signingPublicKey is internal-only
    signingPublicKey: 'abc',
  }
  void _badSigningPubKey

  // CheckoutOptions accepts customerEmail/locale/utm and rejects offeringKey
  const _badCheckoutOpts: CheckoutOptions = {
    // @ts-expect-error offeringKey is not a valid CheckoutOptions property
    offeringKey: 'override',
  }
  void _badCheckoutOpts

  const _validCheckoutOpts: CheckoutOptions = {
    customerEmail: 'buyer@example.com',
    locale: 'en-US',
    utm,
  }
  void _validCheckoutOpts

  // WebPackage immutable metadata fields
  // @ts-expect-error revision is readonly
  pkg.revision = 'rev_other'
  // @ts-expect-error productType is readonly
  pkg.productType = 'non_consumable'
  // @ts-expect-error trialPeriodDays is readonly
  pkg.trialPeriodDays = 7
  // @ts-expect-error allowPromotionCodes is readonly
  pkg.allowPromotionCodes = true

  return { backend, direct, guest }
}

describe('discriminated session types', () => {
  test('exposes readonly results and the server access and store enums', () => {
    type UrlResult = Promise<{ readonly url: string }>
    expectTypeOf<ReturnType<BackendAppActorClient['createPortalSession']>>().toEqualTypeOf<UrlResult>()
    expectTypeOf<ReturnType<DirectAppActorClient['createPortalSession']>>().toEqualTypeOf<UrlResult>()
    expectTypeOf<ReturnType<BackendAppActorClient['createRedemptionLink']>>().toEqualTypeOf<UrlResult>()
    expectTypeOf<ReturnType<GuestAppActorClient['createRedemptionLink']>>().toEqualTypeOf<UrlResult>()
    expectTypeOf<CustomerInfo['accessStatus']>().toEqualTypeOf<'active' | 'inactive'>()
    type Store = 'stripe' | 'apple' | 'google' | 'promotional'
    expectTypeOf<CustomerInfo['entitlements'][number]['store']>().toEqualTypeOf<Store>()
    expectTypeOf<CustomerInfo['subscriptions'][number]['store']>().toEqualTypeOf<Store>()
    expectTypeOf<CustomerInfo>().toEqualTypeOf<Readonly<CustomerInfo>>()
    expectTypeOf<WebPackage>().toEqualTypeOf<Readonly<WebPackage>>()
    expectTypeOf<WebPackage['entitlementKeys']>().toEqualTypeOf<readonly string[]>()
  })

  test('narrows client return types by session mode', () => {
    const samplePkg: WebPackage = {
      offeringKey: 'default',
      lookupKey: 'yearly',
      packageType: 'annual',
      displayName: 'Yearly',
      position: 0,
      amountMicros: 49990000,
      currency: 'USD',
      billingPeriodUnit: 'year',
      billingPeriodCount: 1,
      entitlementKeys: ['premium'],
      productType: 'subscription',
      trialPeriodDays: 7,
      allowPromotionCodes: true,
      revision: 'rev_1',
    }
    const { backend, direct, guest } = checkCompileTimeTypes(samplePkg)
    expect(typeof backend.createRedemptionLink).toBe('function')
    expect(typeof backend.getCustomerInfo).toBe('function')
    expect(typeof direct.getCustomerInfo).toBe('function')
    expect(typeof guest.createRedemptionLink).toBe('function')
    expect(typeof guest.requestRedemptionEmail).toBe('function')
    backend.destroy()
    direct.destroy()
    guest.destroy()
  })
})
