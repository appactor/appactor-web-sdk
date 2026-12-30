import { describe, expect, spyOn, test } from 'bun:test'
import {
  AppActorError,
  createAppActor,
  formatPackagePrice,
  isAppActorError,
  readUtmParams,
  type AppActorClient,
  type CustomerInfo,
  type WebOfferingsResult,
} from '../src/index.js'
import { validateConfig } from '../src/config.js'
import { createClientCore } from '../src/internal/core.js'

function makeOfferingsSeed(
  env: 'production' | 'sandbox' = 'sandbox',
): WebOfferingsResult {
  const pkg = {
    offeringKey: 'default',
    lookupKey: 'yearly',
    packageType: 'annual',
    displayName: 'Yearly',
    position: 0,
    amountMicros: 49990000,
    currency: 'USD',
    billingPeriodUnit: 'year' as const,
    billingPeriodCount: 1,
    entitlementKeys: ['premium'],
    productType: 'subscription' as const,
    trialPeriodDays: 7,
    allowPromotionCodes: true,
    revision: 'rev_seed_1',
  }
  const offering = {
    lookupKey: 'default',
    displayName: 'Default',
    revision: 'rev_seed_1',
    packages: [pkg],
  }
  return {
    environment: env,
    currentOffering: offering,
    offerings: [offering],
  }
}

function makeCustomerInfo(overrides: Partial<CustomerInfo> = {}): CustomerInfo {
  return {
    environment: 'sandbox',
    accessStatus: 'active',
    fetchedAt: '2026-12-30T18:00:00.000Z',
    entitlements: [
      {
        key: 'premium',
        isActive: true,
        status: 'active',
        store: 'stripe',
        productId: 'prod_yearly',
        expiresAt: '2026-12-30T18:00:10.000Z',
        willRenew: false,
      },
    ],
    subscriptions: [
      {
        subscriptionId: 'sub_123',
        stripeCustomerId: 'cus_123',
        store: 'stripe',
        canManage: true,
        expiresAt: '2026-12-30T18:00:10.000Z',
        willRenew: false,
      },
    ],
    ...overrides,
  }
}

describe('sound discriminated client surface', () => {
  test('exposes exact session literal and only session-allowed methods at runtime', () => {
    const backend = createAppActor({
      publicKey: 'pk_sandbox_1',
      environment: 'sandbox',
      session: 'backend',
    })
    const direct = createAppActor({
      publicKey: 'pk_sandbox_2',
      environment: 'sandbox',
      session: 'direct',
      getToken: () => 'jwt_1',
    })
    const guest = createAppActor({
      publicKey: 'pk_sandbox_3',
      environment: 'sandbox',
      session: 'guest',
    })

    const unionNarrowing = (c: AppActorClient) => {
      if (c.session === 'guest') {
        return typeof c.requestRedemptionEmail
      }
      return typeof c.getCustomerInfo
    }

    expect(backend.session).toBe('backend')
    expect('createRedemptionLink' in backend).toBe(true)
    expect('getCustomerInfo' in backend).toBe(true)
    expect('getCustomerInfoSnapshot' in backend).toBe(true)
    expect('onCustomerInfoChanged' in backend).toBe(true)
    expect('hasEntitlement' in backend).toBe(true)
    expect('openCustomerPortal' in backend).toBe(true)
    expect('requestRedemptionEmail' in backend).toBe(false)
    expect(unionNarrowing(backend)).toBe('function')

    expect(direct.session).toBe('direct')
    expect('getCustomerInfo' in direct).toBe(true)
    expect('getCustomerInfoSnapshot' in direct).toBe(true)
    expect('onCustomerInfoChanged' in direct).toBe(true)
    expect('hasEntitlement' in direct).toBe(true)
    expect('openCustomerPortal' in direct).toBe(true)
    expect('createRedemptionLink' in direct).toBe(false)
    expect('requestRedemptionEmail' in direct).toBe(false)
    expect(unionNarrowing(direct)).toBe('function')

    expect(guest.session).toBe('guest')
    expect('createRedemptionLink' in guest).toBe(true)
    expect('requestRedemptionEmail' in guest).toBe(true)
    expect('getCustomerInfo' in guest).toBe(false)
    expect('getCustomerInfoSnapshot' in guest).toBe(false)
    expect('onCustomerInfoChanged' in guest).toBe(false)
    expect('hasEntitlement' in guest).toBe(false)
    expect('openCustomerPortal' in guest).toBe(false)
    expect(unionNarrowing(guest)).toBe('function')
  })
})

describe('seed deep-cloning and structural validation', () => {
  test('deep-clones initialOfferings including entitlementKeys across caller mutations and sibling clients', async () => {
    const sharedSeed = makeOfferingsSeed('sandbox')
    const clientA = createAppActor({
      publicKey: 'pk_sandbox_a',
      environment: 'sandbox',
      session: 'backend',
      initialOfferings: sharedSeed,
    })
    const clientB = createAppActor({
      publicKey: 'pk_sandbox_b',
      environment: 'sandbox',
      session: 'backend',
      initialOfferings: sharedSeed,
    })

    // Mutate caller seed after createAppActor()
    sharedSeed.currentOffering!.packages[0].entitlementKeys.push('mutated_after_create')
    sharedSeed.offerings[0].packages[0].displayName = 'Mutated'

    const resA = await clientA.getOfferings()
    expect(resA.currentOffering?.packages[0].entitlementKeys).toEqual(['premium'])
    expect(resA.offerings[0].packages[0].displayName).toBe('Yearly')

    // Mutate returned snapshot from clientA
    resA.currentOffering!.packages[0].entitlementKeys.push('mutated_after_get')
    const resB = await clientB.getOfferings()
    expect(resB.currentOffering?.packages[0].entitlementKeys).toEqual(['premium'])
    expect(resB.offerings[0].packages[0].displayName).toBe('Yearly')
  })

  test('rejects malformed initialOfferings and initialCustomerInfo with VALIDATION_ERROR or INVALID_ENVIRONMENT', () => {
    const badOfferings: unknown[] = [
      'not-an-object',
      { environment: 'sandbox', currentOffering: null, offerings: 'bad' },
      {
        environment: 'sandbox',
        currentOffering: null,
        offerings: [{ lookupKey: 'default', displayName: null, revision: 'rev_1', packages: [null] }],
      },
      {
        environment: 'sandbox',
        currentOffering: null,
        offerings: [
          {
            lookupKey: 'default',
            displayName: null,
            revision: 'rev_1',
            packages: [
              {
                ...makeOfferingsSeed('sandbox').offerings[0].packages[0],
                entitlementKeys: [''],
              },
            ],
          },
        ],
      },
    ]

    for (const seed of badOfferings) {
      expect(() =>
        createAppActor({
          publicKey: 'pk_sandbox_bad_off',
          environment: 'sandbox',
          session: 'backend',
          initialOfferings: seed as WebOfferingsResult,
        }),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
    }

    expect(() =>
      createAppActor({
        publicKey: 'pk_sandbox_bad_env',
        environment: 'production',
        session: 'backend',
        initialOfferings: makeOfferingsSeed('sandbox'),
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_ENVIRONMENT' }))

    const badCustomerInfos: unknown[] = [
      'not-an-object',
      { environment: 'sandbox', accessStatus: 'bogus', fetchedAt: '2026-12-30T18:00:00.000Z', entitlements: [], subscriptions: [] },
      { environment: 'sandbox', accessStatus: 'active', fetchedAt: '', entitlements: [], subscriptions: [] },
      { environment: 'sandbox', accessStatus: 'active', fetchedAt: '2026-12-30T18:00:00.000Z', entitlements: [null], subscriptions: [] },
    ]

    for (const info of badCustomerInfos) {
      expect(() =>
        createAppActor({
          publicKey: 'pk_sandbox_bad_ci',
          environment: 'sandbox',
          session: 'backend',
          initialCustomerInfo: info as CustomerInfo,
        }),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
    }
  })
})

describe('destroy(), listener safety & monotonic hasEntitlement()', () => {
  test('destroy() clears cached snapshot and re-entrant destroy() in listener rejects getCustomerInfo() with ABORTED', async () => {
    const info = makeCustomerInfo()
    const client = createAppActor({
      publicKey: 'pk_sandbox_destroy',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: makeCustomerInfo({ accessStatus: 'inactive', entitlements: [] }),
      fetch: async () =>
        new Response(JSON.stringify(info), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    })

    client.onCustomerInfoChanged(() => {
      client.destroy()
    })

    await expect(client.getCustomerInfo()).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
    })
    expect(client.getCustomerInfoSnapshot()).toBeNull()
    expect(client.hasEntitlement('premium')).toBe(false)
  })

  test('mid-emission unsubscribe() prevents the removed listener from firing in the same tick', () => {
    const core = createClientCore(
      validateConfig({
        publicKey: 'pk_sandbox_unsub',
        environment: 'sandbox',
        session: 'backend',
      }),
    )

    const calls: string[] = []
    let unsubSecond = () => {}
    core.onCustomerInfoChanged(() => {
      calls.push('first')
      unsubSecond()
    })
    unsubSecond = core.onCustomerInfoChanged(() => {
      calls.push('second')
    })

    core.commitCustomerInfo(makeCustomerInfo(), core.getEpoch(), core.nextCustomerInfoSeq())
    expect(calls).toEqual(['first'])

    calls.length = 0
    let unsubClearSecond = () => {}
    core.onCustomerInfoChanged(() => {
      calls.push('clear_first')
      unsubClearSecond()
    })
    unsubClearSecond = core.onCustomerInfoChanged(() => {
      calls.push('clear_second')
    })
    core.clearCustomerInfo(core.getEpoch(), core.nextCustomerInfoSeq(), true)
    expect(calls).toEqual(['first', 'clear_first'])
  })

  test('hasEntitlement() expires cached willRenew:false entitlements monotonically while keeping willRenew:true active', () => {
    let monoMs = 1_000
    const perfSpy = spyOn(globalThis.performance, 'now').mockImplementation(() => monoMs)
    // Skew wall clock far into the future to prove monotonic anchor ignores bad device clocks.
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => Date.parse('2099-01-01T00:00:00.000Z'))

    try {
      const seed = makeCustomerInfo({
        fetchedAt: '2026-12-30T18:00:00.000Z',
        entitlements: [
          {
            key: 'cancelled_pro',
            isActive: true,
            status: 'active',
            store: 'stripe',
            productId: 'prod_1',
            expiresAt: '2026-12-30T18:00:10.000Z',
            willRenew: false,
          },
          {
            key: 'renewing_pro',
            isActive: true,
            status: 'active',
            store: 'stripe',
            productId: 'prod_2',
            expiresAt: '2026-12-30T18:00:10.000Z',
            willRenew: true,
          },
        ],
      })
      const client = createAppActor({
        publicKey: 'pk_sandbox_ent_exp',
        environment: 'sandbox',
        session: 'backend',
        initialCustomerInfo: seed,
      })

      expect(client.hasEntitlement('cancelled_pro')).toBe(true)
      expect(client.hasEntitlement('renewing_pro')).toBe(true)

      monoMs = 10_999
      expect(client.hasEntitlement('cancelled_pro')).toBe(true)

      monoMs = 11_000
      expect(client.hasEntitlement('cancelled_pro')).toBe(false)
      expect(client.hasEntitlement('renewing_pro')).toBe(true)

      // Caller-supplied snapshot remains strictly server-authoritative
      expect(client.hasEntitlement('cancelled_pro', seed)).toBe(true)
    } finally {
      perfSpy.mockRestore()
      dateSpy.mockRestore()
    }
  })

  test('re-committing a snapshot with same or older fetchedAt does not reset monotonic expiry anchor', () => {
    let monoMs = 1_000
    const perfSpy = spyOn(globalThis.performance, 'now').mockImplementation(() => monoMs)
    try {
      const core = createClientCore(
        validateConfig({
          publicKey: 'pk_sandbox_replay',
          environment: 'sandbox',
          session: 'backend',
          initialCustomerInfo: makeCustomerInfo({
            fetchedAt: '2026-12-30T18:00:00.000Z',
            entitlements: [
              {
                key: 'cancelled_pro',
                isActive: true,
                status: 'active',
                store: 'stripe',
                productId: 'prod_1',
                expiresAt: '2026-12-30T18:00:10.000Z',
                willRenew: false,
              },
            ],
          }),
        }),
      )

      monoMs = 11_000
      expect(core.hasEntitlement('cancelled_pro')).toBe(false)

      // Same fetchedAt replay
      core.commitCustomerInfo(
        makeCustomerInfo({
          fetchedAt: '2026-12-30T18:00:00.000Z',
          entitlements: [
            {
              key: 'cancelled_pro',
              isActive: true,
              status: 'active',
              store: 'stripe',
              productId: 'prod_1',
              expiresAt: '2026-12-30T18:00:10.000Z',
              willRenew: false,
            },
          ],
        }),
        core.getEpoch(),
        core.nextCustomerInfoSeq(),
      )
      expect(core.hasEntitlement('cancelled_pro')).toBe(false)

      // Older fetchedAt replay
      core.commitCustomerInfo(
        makeCustomerInfo({
          fetchedAt: '2026-12-30T17:59:55.000Z',
          entitlements: [
            {
              key: 'cancelled_pro',
              isActive: true,
              status: 'active',
              store: 'stripe',
              productId: 'prod_1',
              expiresAt: '2026-12-30T18:00:10.000Z',
              willRenew: false,
            },
          ],
        }),
        core.getEpoch(),
        core.nextCustomerInfoSeq(),
      )
      expect(core.hasEntitlement('cancelled_pro')).toBe(false)
    } finally {
      perfSpy.mockRestore()
    }
  })

  test('hasEntitlement() expires willRenew:false across OS sleep drift and prevents delayed older fetchedAt from resurrecting expiry', () => {
    let monoMs = 1_000
    let wallMs = Date.parse('2026-12-30T18:00:00.000Z')
    const perfSpy = spyOn(globalThis.performance, 'now').mockImplementation(() => monoMs)
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => wallMs)
    try {
      const expiringEnt = {
        key: 'cancelled_pro',
        isActive: true,
        status: 'active',
        store: 'stripe',
        productId: 'prod_1',
        expiresAt: '2026-12-30T18:00:10.000Z',
        willRenew: false,
      }
      const core = createClientCore(
        validateConfig({
          publicKey: 'pk_sandbox_sleep',
          environment: 'sandbox',
          session: 'backend',
          initialCustomerInfo: makeCustomerInfo({
            fetchedAt: '2026-12-30T18:00:00.000Z',
            entitlements: [expiringEnt],
          }),
        }),
      )

      expect(core.hasEntitlement('cancelled_pro')).toBe(true)

      // Advance monotonic elapsed time past expiry
      monoMs = 13_000
      wallMs += 12_000
      expect(core.hasEntitlement('cancelled_pro')).toBe(false)

      // Delayed response with fetchedAt newer than initial fetchedAt (18:00:05)
      // but older than effective time (18:00:12) must not resurrect the entitlement
      core.commitCustomerInfo(
        makeCustomerInfo({
          fetchedAt: '2026-12-30T18:00:05.000Z',
          entitlements: [expiringEnt],
        }),
        core.getEpoch(),
        core.nextCustomerInfoSeq(),
      )
      expect(core.hasEntitlement('cancelled_pro')).toBe(false)

      // OS sleep drift: monotonic freezes while wall clock advances 60s
      const sleepCore = createClientCore(
        validateConfig({
          publicKey: 'pk_sandbox_sleep_drift',
          environment: 'sandbox',
          session: 'backend',
          initialCustomerInfo: makeCustomerInfo({
            fetchedAt: '2026-12-30T18:00:00.000Z',
            entitlements: [expiringEnt],
          }),
        }),
      )
      expect(sleepCore.hasEntitlement('cancelled_pro')).toBe(true)
      wallMs += 60_000
      expect(sleepCore.hasEntitlement('cancelled_pro')).toBe(false)

      // Backwards wall-clock jump does not revive an entitlement expired monotonically
      const tamperCore = createClientCore(
        validateConfig({
          publicKey: 'pk_sandbox_backwards_wall',
          environment: 'sandbox',
          session: 'backend',
          initialCustomerInfo: makeCustomerInfo({
            fetchedAt: '2026-12-30T18:00:00.000Z',
            entitlements: [expiringEnt],
          }),
        }),
      )
      monoMs += 11_000
      wallMs -= 3_600_000
      expect(tamperCore.hasEntitlement('cancelled_pro')).toBe(false)
    } finally {
      perfSpy.mockRestore()
      dateSpy.mockRestore()
    }
  })

  test('rejects ASCII control characters in basePath with VALIDATION_ERROR', () => {
    expect(() =>
      validateConfig({
        publicKey: 'pk_sandbox_ctrl',
        environment: 'sandbox',
        session: 'backend',
        basePath: '/\t/example.org/billing',
      }),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR', retryable: false }))
  })
})

describe('readUtmParams() and formatPackagePrice() edge cases', () => {
  test('readUtmParams() handles full URLs, paths, hashes, empty-first duplicates, and post-truncate trim', () => {
    expect(readUtmParams('https://example.com/pricing?utm_source=google&utm_medium=cpc#top')).toEqual({
      source: 'google',
      medium: 'cpc',
    })
    expect(readUtmParams('/pricing?utm_source=google#section')).toEqual({
      source: 'google',
    })
    expect(readUtmParams('utm_source=bare&utm_term=watch#frag')).toEqual({
      source: 'bare',
      term: 'watch',
    })
    expect(readUtmParams('utm_source=mail&next=/sale?utm_source=partner')).toEqual({
      source: 'mail',
    })
    expect(readUtmParams('https://example.com/pricing#utm_source=hash_only')).toBeUndefined()
    expect(readUtmParams('/pricing#utm_source=hash_only')).toBeUndefined()
    expect(readUtmParams('?utm_source=&utm_source=%20%20&utm_source=google')).toEqual({
      source: 'google',
    })
    expect(readUtmParams(`?utm_campaign=${encodeURIComponent(`${'a'.repeat(199)} b`)}`)).toEqual({
      campaign: 'a'.repeat(199),
    })
  })

  test('formatPackagePrice() normalizes empty locale, underscore locale, -0, and guards null pkg', () => {
    expect(formatPackagePrice({ amountMicros: 4990000, currency: 'USD' }, 'en_US')).toBe('$4.99')
    expect(formatPackagePrice({ amountMicros: 4990000, currency: 'USD' }, '')).toBe(
      formatPackagePrice({ amountMicros: 4990000, currency: 'USD' }),
    )
    expect(formatPackagePrice({ amountMicros: 4990000, currency: 'USD' }, '   ')).toBe(
      formatPackagePrice({ amountMicros: 4990000, currency: 'USD' }),
    )
    expect(formatPackagePrice({ amountMicros: -0, currency: 'USD' }, 'en-US')).toBe('$0.00')

    try {
      formatPackagePrice(null as unknown as { amountMicros: number; currency: string }, 'en-US')
      throw new Error('Expected VALIDATION_ERROR')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      expect((err as AppActorError).code).toBe('VALIDATION_ERROR')
      expect((err as AppActorError).retryable).toBe(false)
    }
  })
})
