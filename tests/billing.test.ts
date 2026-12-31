import { describe, expect, spyOn, test } from 'bun:test'
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto'
import {
  AppActorError,
  createAppActor,
  hasActiveEntitlement,
  isAppActorError,
  type BackendAppActorClient,
  type CheckoutEvent,
  type CustomerInfo,
  type DirectAppActorConfig,
  type WebPackage,
} from '../src/index.js'
import { DEFAULT_TIMEOUT_MS } from '../src/config.js'
import { createInternalAppActor } from '../src/internal/client.js'
import { redactSecretFromError } from '../src/internal/shared.js'

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const API_BASE = 'https://api.sandbox.appactor.test'
const PK = 'pk_sandbox_billing_123'

const SAMPLE_PKG: WebPackage = {
  offeringKey: 'example_web_sandbox',
  lookupKey: 'yearly',
  packageType: 'annual',
  displayName: 'Yearly',
  position: 1,
  amountMicros: 49990000,
  currency: 'USD',
  billingPeriodUnit: 'year',
  billingPeriodCount: 1,
  entitlementKeys: ['premium'],
  productType: 'subscription',
  trialPeriodDays: 7,
  allowPromotionCodes: true,
  revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
}

interface TestKeyPair {
  privateKey: KeyObject
  publicKeyBase64: string
  keyId: string
}

function makeEd25519KeyPair(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  const raw = spki.subarray(SPKI_PREFIX.length)
  const keyId = createHash('sha256').update(spki).digest('hex').slice(0, 16)
  return { privateKey, publicKeyBase64: raw.toString('base64'), keyId }
}

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.sig_test`
}

function makeCustomerInfo(overrides: Partial<CustomerInfo> = {}): CustomerInfo {
  return {
    environment: 'sandbox',
    accessStatus: 'active',
    fetchedAt: '2026-12-28T10:00:00.000Z',
    entitlements: [
      {
        key: 'premium',
        isActive: true,
        status: 'active',
        store: 'stripe',
        productId: 'prod_SbYearly',
        expiresAt: '2027-12-28T10:00:00.000Z',
        willRenew: true,
      },
    ],
    subscriptions: [
      {
        subscriptionId: 'sub_123',
        stripeCustomerId: 'cus_123',
        store: 'stripe',
        canManage: true,
        expiresAt: '2027-12-28T10:00:00.000Z',
        willRenew: true,
      },
    ],
    ...overrides,
  }
}

function signedJsonResponse(
  kp: TestKeyPair,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  bodyObj: unknown,
  opts: {
    status?: number
    requestId?: string
    timestampOverride?: number
    nonceOverride?: string
    includeKeyId?: boolean
    bodyTextOverride?: string
    omitHeaders?: string[]
    statusPayloadOverride?: number
    apiKeyPayloadOverride?: string
    signatureOverride?: string
    contentType?: string
  } = {},
): Response {
  const status = opts.status ?? 200
  const headersIn = new Headers(init?.headers)
  const nonce = headersIn.get('X-AppActor-Nonce') ?? ''
  const echoedNonce = opts.nonceOverride ?? nonce
  const method = (init?.method ?? 'GET').toUpperCase()
  const parsedUrl = new URL(String(input))
  const reqBody = typeof init?.body === 'string' ? init.body : ''
  const reqHash = createHash('sha256').update(reqBody, 'utf8').digest('hex')
  const signedBodyText = JSON.stringify(bodyObj)
  const responseBodyText = opts.bodyTextOverride ?? signedBodyText
  const ts = String(opts.timestampOverride ?? Math.floor(Date.now() / 1000))

  const statusPart =
    headersIn.get('X-AppActor-Signature-Status') === 'include'
      ? `${opts.statusPayloadOverride ?? status}\n`
      : ''
  const apiKeyPart =
    headersIn.get('X-AppActor-Signature-Api-Key') === 'include'
      ? `${opts.apiKeyPayloadOverride ?? headersIn.get('X-API-Key') ?? ''}\n`
      : ''
  const bindingPart =
    headersIn.get('X-AppActor-Signature-Binding') === 'request'
      ? `${method}\n${parsedUrl.pathname}${parsedUrl.search}\n${reqHash}\n`
      : ''

  const payload = `${nonce}\n${ts}\n${statusPart}${apiKeyPart}${bindingPart}${signedBodyText}`
  const sig =
    opts.signatureOverride ??
    cryptoSign(null, Buffer.from(payload, 'utf8'), kp.privateKey).toString('base64')

  const headers = new Headers({
    'Content-Type': opts.contentType ?? 'application/json',
    'Cache-Control': 'private, no-store',
    'X-Request-Id': opts.requestId ?? 'req_signed_1',
    'X-AppActor-Request-Nonce': echoedNonce,
    'X-AppActor-Signature': sig,
    'X-AppActor-Signature-Timestamp': ts,
  })
  if (opts.includeKeyId) {
    headers.set('X-AppActor-Key-Id', kp.keyId)
  }
  for (const name of opts.omitHeaders ?? []) {
    headers.delete(name)
  }
  return new Response(responseBodyText, { status, headers })
}

function installFakeLocation(origin: string, pathname: string) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    writable: true,
    value: { origin, pathname, search: '?secret=ignore', hash: '#ignore' },
  })
  return () => {
    if (prev) {
      Object.defineProperty(globalThis, 'location', prev)
    } else {
      delete (globalThis as { location?: unknown }).location
    }
  }
}

function installFakeBrowserGlobals() {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: globalThis,
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { hidden: false },
  })
  return () => {
    if (prevWindow) {
      Object.defineProperty(globalThis, 'window', prevWindow)
    } else {
      delete (globalThis as { window?: unknown }).window
    }
    if (prevDocument) {
      Object.defineProperty(globalThis, 'document', prevDocument)
    } else {
      delete (globalThis as { document?: unknown }).document
    }
  }
}

function removeBrowserGlobals() {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  delete (globalThis as { window?: unknown }).window
  delete (globalThis as { document?: unknown }).document
  return () => {
    if (prevWindow) {
      Object.defineProperty(globalThis, 'window', prevWindow)
    }
    if (prevDocument) {
      Object.defineProperty(globalThis, 'document', prevDocument)
    }
  }
}

function installFakeSessionStorage(behavior?: { throwOnAccess?: boolean; throwOnWrite?: boolean }) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const map = new Map<string, string>()
  let reads = 0
  let writes = 0
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get() {
      if (behavior?.throwOnAccess) {
        throw new Error('SecurityError')
      }
      return {
        getItem(k: string) {
          reads += 1
          return map.get(k) ?? null
        },
        setItem(k: string, v: string) {
          writes += 1
          if (behavior?.throwOnWrite) {
            throw new Error('QuotaExceededError')
          }
          map.set(k, v)
        },
        removeItem(k: string) {
          map.delete(k)
        },
      }
    },
  })
  return {
    map,
    getReads: () => reads,
    getWrites: () => writes,
    restore() {
      if (prev) {
        Object.defineProperty(globalThis, 'sessionStorage', prev)
      } else {
        delete (globalThis as { sessionStorage?: unknown }).sessionStorage
      }
    },
  }
}

describe('checkout event history', () => {
  test('stores only the last 50 IDs per scope and tolerates corrupt history across reloads', async () => {
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage()
    try {
      const events: string[] = []
      const mount = (basePath = '/billing') => {
        const client = createAppActor({
          session: 'backend', publicKey: PK, environment: 'sandbox', basePath,
          fetch: async url => Response.json({
            attemptId: url.split('/').pop(), environment: 'sandbox', offeringKey: 'web', packageKey: 'yearly',
            status: 'claimable', redemptionEligible: true, retryAfterMs: 0, guestSecret: 'private',
          }),
        })
        client.onCheckoutEvent(event => events.push(event.attemptId))
        return client
      }
      const first = mount()
      const other = mount()
      const ids = Array.from({ length: 51 }, (_, i) => `att_${i}`)
      for (const id of ids) await first.resumeCheckout(id)
      await other.resumeCheckout('att_50')
      expect(events).toEqual(ids)
      const [key] = storage.map.keys()
      expect(key).toMatch(/^appactor:completed:backend:[0-9a-f]{16}:sandbox$/)
      expect([...storage.map.values()]).toEqual([JSON.stringify(ids.slice(1))])
      first.destroy()
      other.destroy()
      await mount().resumeCheckout('att_50')
      expect(events).toHaveLength(51)
      await mount('/other').resumeCheckout('att_50')
      expect(events).toHaveLength(52)
      storage.map.set(key, '{bad json')
      await mount().resumeCheckout('att_recovered')
      expect(storage.map.get(key)).toBe('["att_recovered"]')
    } finally {
      storage.restore()
      restoreBrowser()
    }
  })
})

describe('pending checkout storage', () => {
  test('recovers by backend path across remounts and preserves a newer checkout on completion', async () => {
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage()
    try {
      const config = {
        session: 'backend', publicKey: PK, environment: 'sandbox', basePath: '/billing/private',
      } as const
      let attemptId = 'att_old'
      const makeClient = () => createAppActor({
        ...config,
        fetch: async () => Response.json({ attemptId, url: 'https://checkout.stripe.com/pay', reused: true }),
      })
      const start = makeClient()
      expect((await start.checkout(SAMPLE_PKG)).reused).toBe(true)
      start.destroy()
      expect(start.getPendingCheckoutAttemptId()).toBeNull()
      expect(createAppActor({ ...config, basePath: '/other' }).getPendingCheckoutAttemptId()).toBeNull()

      const next = makeClient()
      const returning = createAppActor({
        ...config,
        fetch: async (url) => {
          attemptId = 'att_new'
          await next.checkout(SAMPLE_PKG)
          return Response.json({
            attemptId: url.split('/').pop(), environment: 'sandbox', offeringKey: 'web', packageKey: 'yearly',
            status: 'failed', redemptionEligible: false, retryAfterMs: 0,
          })
        },
      })
      expect(returning.getPendingCheckoutAttemptId()).toBe('att_old')
      expect((await returning.resumeCheckout()).attemptId).toBe('att_old')
      expect(returning.getPendingCheckoutAttemptId()).toBe('att_new')
      const [key] = storage.map.keys()
      expect(key).toMatch(/^appactor:pending:backend:[0-9a-f]{16}:sandbox$/)
      storage.map.set(key, '../bad')
      expect(returning.getPendingCheckoutAttemptId()).toBeNull()
      await expect(returning.resumeCheckout()).rejects.toMatchObject({
        code: 'VALIDATION_ERROR', message: expect.stringContaining('No pending checkout attemptId'),
      })
    } finally {
      storage.restore()
      restoreBrowser()
    }
  })

  test('SSR keeps pending IDs per instance without reading or writing process-wide storage', async () => {
    const restore = removeBrowserGlobals()
    const storage = installFakeSessionStorage()
    try {
      const config = {
        session: 'backend', publicKey: PK, environment: 'sandbox',
        fetch: async () => Response.json({ attemptId: 'att_ssr', url: 'https://checkout.stripe.com/pay' }),
      } as const
      const client = createAppActor(config)
      await client.checkout(SAMPLE_PKG)
      expect(client.getPendingCheckoutAttemptId()).toBe('att_ssr')
      expect(createAppActor(config).getPendingCheckoutAttemptId()).toBeNull()
      client.destroy()
      expect(client.getPendingCheckoutAttemptId()).toBeNull()
      expect(storage.getReads()).toBe(0)
      expect(storage.getWrites()).toBe(0)
    } finally {
      storage.restore()
      restore()
    }
  })
})

describe("session: 'direct' runtime (/v1/billing/me/*)", () => {
  test('a direct account switch clears the tab ID before automatic polling can send it', async () => {
    const kp = makeEd25519KeyPair()
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage()
    let token = makeJwt({ sub: 'user_A' })
    let calls = 0
    try {
      const config = {
        publicKey: PK, environment: 'sandbox', session: 'direct',
        getToken: () => token,
        signingPublicKey: kp.publicKeyBase64,
      } as const
      const client = createInternalAppActor({
        ...config,
        fetch: async (input, init) => {
          calls += 1
          return signedJsonResponse(kp, input, init, {
            data: { attemptId: 'att_A', url: 'https://checkout.stripe.com/pay', reused: true },
          })
        },
      })
      const checkoutOptions = {
        successUrl: 'https://example.com/success',
        cancelUrl: 'https://example.com/cancel',
        customerEmail: 'buyer@example.com',
      }
      await client.checkout(SAMPLE_PKG, checkoutOptions)
      expect([...storage.map]).toEqual([
        [expect.stringMatching(/^appactor:pending:direct:[0-9a-f]{16}:sandbox$/), 'att_A'],
      ])
      const otherKey = createInternalAppActor({ ...config, publicKey: 'pk_other' })
      const production = createInternalAppActor({ ...config, environment: 'production' })
      const guest = createAppActor({ publicKey: PK, environment: 'sandbox', session: 'guest' })
      expect(createInternalAppActor(config).getPendingCheckoutAttemptId()).toBe('att_A')
      expect(otherKey.getPendingCheckoutAttemptId()).toBeNull()
      expect(production.getPendingCheckoutAttemptId()).toBeNull()
      expect(guest.getPendingCheckoutAttemptId()).toBeNull()

      token = makeJwt({ sub: 'user_B' })
      await expect(client.resumeCheckout()).rejects.toMatchObject({ code: 'ABORTED' })
      expect(calls).toBe(1)
      expect(storage.map.size).toBe(0)
      expect(client.getPendingCheckoutAttemptId()).toBeNull()

      // A fresh instance can detect sign-out before it has ever acquired a token.
      await client.checkout(SAMPLE_PKG, checkoutOptions)
      const signedOut = createInternalAppActor({ ...config, getToken: () => null })
      await expect(signedOut.resumeCheckout()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
      expect(storage.map.size).toBe(0)
    } finally {
      storage.restore()
      restoreBrowser()
    }
  })

  test("requires getToken callback when session is 'direct'", () => {
    const missingGetToken = {
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
    } as unknown as DirectAppActorConfig
    expect(() => createAppActor(missingGetToken)).toThrow(AppActorError)

    try {
      createAppActor(missingGetToken)
      throw new Error('should have thrown')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      expect((err as AppActorError).code).toBe('VALIDATION_ERROR')
    }
  })

  test('executes checkout -> resume -> getCustomerInfo -> createPortalSession with same-origin defaults and request-bound signing', async () => {
    const kp = makeEd25519KeyPair()
    const token = makeJwt({ iss: 'https://issuer.test', sub: 'user_1', exp: 9999999999 })
    const restoreLocation = installFakeLocation('https://app.localhost:19418', '/pricing')
    const seen: Array<{ url: string; method: string; headers: Headers; credentials: RequestCredentials | undefined; body: unknown }> = []

    try {
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        getToken: () => token,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
          seen.push({
            url: String(input),
            method: init?.method ?? 'GET',
            headers,
            credentials: init?.credentials,
            body,
          })

          const pathname = new URL(String(input)).pathname
          if (pathname === '/v1/billing/me/checkout/sessions') {
            return signedJsonResponse(kp, input, init, {
              data: {
                appId: 'app_1',
                attemptId: 'att_direct_1',
                environment: 'sandbox',
                expiresAt: 1790000000,
                mode: 'subscription',
                reused: false,
                sessionId: 'cs_test_1',
                status: 'pending_payment',
                url: 'https://checkout.stripe.com/c/pay/cs_test_1',
              },
              requestId: 'req_me_checkout',
            })
          }
          if (pathname === '/v1/billing/me/checkout/sessions/att_direct_1') {
            return signedJsonResponse(kp, input, init, {
              data: {
                attemptId: 'att_direct_1',
                environment: 'sandbox',
                offeringKey: 'example_web_sandbox',
                packageKey: 'yearly',
                status: 'claimed',
                redemptionEligible: false,
                retryAfterMs: 0,
              },
              requestId: 'req_me_status',
            })
          }
          if (pathname === '/v1/billing/me/entitlements') {
            return signedJsonResponse(kp, input, init, {
              data: makeCustomerInfo(),
              requestId: 'req_me_ent',
            })
          }
          if (pathname === '/v1/billing/me/portal/sessions') {
            return signedJsonResponse(kp, input, init, {
              data: {
                sessionId: 'bps_1',
                url: 'https://billing.stripe.com/p/session/direct_1',
                customerId: 'cus_123',
                environment: 'sandbox',
                appId: 'app_1',
              },
              requestId: 'req_me_portal',
            })
          }
          throw new Error(`Unexpected path: ${pathname}`)
        }) as typeof fetch,
      })

      const checkoutEvents: CheckoutEvent[] = []
      const snapshots: Array<CustomerInfo | null> = []
      client.onCheckoutEvent(event => {
        checkoutEvents.push(event)
        snapshots.push(client.getCustomerInfoSnapshot())
      })
      const checkout = await client.checkout(SAMPLE_PKG, { idempotencyKey: 'idem_direct_1' })
      expect(checkout).toEqual({
        attemptId: 'att_direct_1',
        reused: false,
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      })
      expect(seen[0].url).toBe(`${API_BASE}/v1/billing/me/checkout/sessions`)
      expect(seen[0].credentials).toBe('omit')
      expect(seen[0].headers.get('X-API-Key')).toBe(PK)
      expect(seen[0].headers.get('Authorization')).toBe(`Bearer ${token}`)
      expect(seen[0].headers.get('Idempotency-Key')).toBe('idem_direct_1')
      expect(seen[0].headers.get('X-AppActor-Signature-Binding')).toBe('request')
      expect(seen[0].headers.get('X-AppActor-Signature-Status')).toBe('include')
      expect(seen[0].headers.get('X-AppActor-Signature-Api-Key')).toBe('include')
      expect(seen[0].headers.get('X-AppActor-Nonce')).toMatch(/^[0-9a-f]{32}$/)
      expect(seen[0].body).toEqual({
        environment: 'sandbox',
        offeringKey: 'example_web_sandbox',
        packageKey: 'yearly',
        revision: SAMPLE_PKG.revision,
        successUrl: 'https://app.localhost:19418/pricing',
        cancelUrl: 'https://app.localhost:19418/pricing',
      })

      // Non-backend rejects opts.mode and omits createRedemptionLink / requestRedemptionEmail
      await expect(
        (client as unknown as BackendAppActorClient).checkout(SAMPLE_PKG, { mode: 'guest' }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
      expect(client.session).toBe('direct')
      expect('createRedemptionLink' in client).toBe(false)
      expect('requestRedemptionEmail' in client).toBe(false)

      const events: unknown[] = []
      client.onCustomerInfoChanged((info) => events.push(info))

      expect(client.getPendingCheckoutAttemptId()).toBe('att_direct_1')
      const attempt = await client.resumeCheckout()
      expect(attempt.status).toBe('claimed')
      expect(client.getPendingCheckoutAttemptId()).toBeNull()
      expect(attempt.customerInfo).toBe(client.getCustomerInfoSnapshot()!)
      expect(snapshots).toEqual([null, makeCustomerInfo()])
      expect(checkoutEvents).toMatchObject([
        { type: 'checkout.started', sessionMode: 'direct', checkoutSessionId: 'cs_test_1' },
        { type: 'checkout.completed', customerInfo: { accessStatus: 'active' }, status: { status: 'claimed' } },
      ])
      expect(JSON.stringify(checkoutEvents)).not.toMatch(/cus_123|sub_123|Bearer/)
      expect(seen[1].url).toBe(`${API_BASE}/v1/billing/me/checkout/sessions/att_direct_1?environment=sandbox`)
      expect(seen[2].url).toBe(`${API_BASE}/v1/billing/me/entitlements?environment=sandbox`)
      expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
      expect(events).toHaveLength(1)

      const info = await client.getCustomerInfo()
      expect(seen[3].url).toBe(`${API_BASE}/v1/billing/me/entitlements?environment=sandbox`)
      expect(info.accessStatus).toBe('active')
      expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
      expect(events).toHaveLength(1)

      const portal = await client.createPortalSession({ subscriptionId: 'sub_123' })
      expect(portal).toEqual({ url: 'https://billing.stripe.com/p/session/direct_1' })
      expect(seen[4].body).toEqual({
        environment: 'sandbox',
        subscriptionId: 'sub_123',
        returnUrl: 'https://app.localhost:19418/pricing',
      })
      // Every request used a distinct nonce
      const nonces = new Set(seen.map((req) => req.headers.get('X-AppActor-Nonce')))
      expect(nonces.size).toBe(5)
    } finally {
      restoreLocation()
    }
  })

  test('shares singleflight getToken(), handles unsigned 401 retry/failure without SIGNATURE_INVALID or guest fallback, and clears snapshot on null or account switch', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA1 = makeJwt({ iss: 'https://issuer.test', sub: 'user_A', iat: 1 })
    const jwtA2 = makeJwt({ iss: 'https://issuer.test', sub: 'user_A', iat: 2 })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B', iat: 3 })
    let currentToken: string | null = jwtA1
    let getTokenCalls = 0
    let fetchCount = 0
    let fail401Count = 0
    const seenAuth: string[] = []
    const seenPaths: string[] = []

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: async () => {
        getTokenCalls += 1
        await Promise.resolve()
        return currentToken
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCount += 1
        const url = new URL(String(input))
        seenPaths.push(url.pathname)
        seenAuth.push(new Headers(init?.headers).get('Authorization') ?? '')
        if (fail401Count > 0) {
          fail401Count -= 1
          const sentToken = (new Headers(init?.headers).get('Authorization') ?? '').replace(/^Bearer /, '')
          // Simulate token refresh happening before retry; return UNSIGNED 401!
          if (currentToken === jwtA1) currentToken = jwtA2
          return new Response(
            JSON.stringify({
              error: { code: 'AUTH_REQUIRED', message: `Token rejected: ${sentToken}` },
              requestId: 'req_401_unsigned',
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.pathname.endsWith('/portal/sessions')) {
          return signedJsonResponse(kp, input, init, {
            data: { url: 'https://billing.stripe.com/p/session/ok' },
            requestId: 'req_portal',
          })
        }
        return signedJsonResponse(kp, input, init, {
          data: makeCustomerInfo({ fetchedAt: `2026-12-28T10:00:0${fetchCount}.000Z` }),
          requestId: `req_ent_${fetchCount}`,
        })
      }) as typeof fetch,
    })

    const listenerEvents: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => listenerEvents.push(info))

    // 1. Concurrent calls share a single token fetch
    await Promise.all([
      client.getCustomerInfo(),
      client.createPortalSession({ returnUrl: 'https://app.localhost:19418/account' }),
    ])
    expect(getTokenCalls).toBe(1)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(listenerEvents).toHaveLength(1)

    // 2. Unsigned 401 triggers 1 refresh retry with jwtA2 (same sub), succeeds without SIGNATURE_INVALID or clearing snapshot
    fail401Count = 1
    const afterRefresh = await client.getCustomerInfo()
    expect(afterRefresh.accessStatus).toBe('active')
    expect(seenAuth.slice(-2)).toEqual([`Bearer ${jwtA1}`, `Bearer ${jwtA2}`])
    expect(seenPaths.every((p) => !p.includes('/guest/'))).toBe(true)

    // 3. An unsigned 401 with an unchanged token cannot invalidate the session.
    fail401Count = 2
    try {
      await client.getCustomerInfo()
      throw new Error('should have thrown')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(appErr.code).toBe('AUTH_REQUIRED')
      expect(appErr.message).not.toContain(jwtA1)
      expect(appErr.message).not.toContain(jwtA2)
    }
    expect(client.getCustomerInfoSnapshot()).toEqual(afterRefresh)
    expect(listenerEvents).toHaveLength(1)

    // 4. Token identity change (jwtA2 -> jwtB) clears cached snapshot & notifies listeners before fetching B
    fail401Count = 0
    await client.getCustomerInfo()
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    const eventsBeforeSwitch = listenerEvents.length
    currentToken = jwtB
    await client.getCustomerInfo()
    expect(listenerEvents.slice(eventsBeforeSwitch)[0]).toBeNull()
    expect(listenerEvents.slice(eventsBeforeSwitch)[1]?.accessStatus).toBe('active')

    // 5. getToken() returning null clears snapshot & notifies listeners & throws AUTH_REQUIRED (never guest)
    const eventsBeforeLogout = listenerEvents.length
    currentToken = null
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(client.getCustomerInfoSnapshot()).toBeNull()
    expect(listenerEvents.slice(eventsBeforeLogout)).toEqual([null])
    expect(seenPaths.every((p) => !p.includes('/guest/'))).toBe(true)
  })

  test('does not silently replay a previous user request when 401 refresh switches JWT subject', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })
    let tok = jwtA
    let calls = 0

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      initialCustomerInfo: makeCustomerInfo(),
      getToken: () => tok,
      fetch: (async () => {
        calls += 1
        tok = jwtB
        return new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: 'expired' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch,
    })

    const events: unknown[] = []
    client.onCustomerInfoChanged((info) => events.push(info))
    await expect(
      client.createPortalSession({ returnUrl: 'https://app.localhost:19418/account' }),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(calls).toBe(1)
    expect(client.getCustomerInfoSnapshot()).toEqual(makeCustomerInfo())
    expect(events).toEqual([])
  })

  test('clears cached customerInfo snapshot when getToken() rejects with AUTH_REQUIRED, and preserves snapshot on abort or transient NETWORK_ERROR', async () => {
    const kp = makeEd25519KeyPair()
    const token = makeJwt({ iss: 'https://issuer.test', sub: 'user_1' })
    let mode: 'ok' | 'auth_throw' | 'abort_throw' | 'network_throw' = 'ok'
    let fetchCount = 0

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: async () => {
        if (mode === 'auth_throw') {
          throw new Error('Firebase session invalidated')
        }
        if (mode === 'abort_throw') {
          const err = new Error('aborted')
          err.name = 'AbortError'
          throw err
        }
        if (mode === 'network_throw') {
          throw new AppActorError({
            code: 'NETWORK_ERROR',
            message: 'Temporary outage',
            retryable: true,
            requestId: 'req_net_tmp',
          })
        }
        return token
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCount += 1
        return signedJsonResponse(kp, input, init, {
          data: makeCustomerInfo({ fetchedAt: `2026-12-28T10:00:0${fetchCount}.000Z` }),
          requestId: `req_ent_${fetchCount}`,
        })
      }) as typeof fetch,
    })

    const events: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => events.push(info))

    // Seed snapshot with premium: true
    await client.getCustomerInfo()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    // Caller abort preserves snapshot
    const controller = new AbortController()
    mode = 'abort_throw'
    controller.abort()
    await expect(client.getCustomerInfo({ signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    })
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    // AbortError thrown by getToken() also preserves snapshot
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'ABORTED' })
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    // Transient NETWORK_ERROR preserves snapshot
    mode = 'network_throw'
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    // Auth failure in getToken() clears snapshot and notifies listeners with null
    mode = 'auth_throw'
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(client.getCustomerInfoSnapshot()).toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(false)
    expect(events.at(-1)).toBeNull()
  })

  test('treats transient getToken() network errors as retryable NETWORK_ERROR while preserving customerInfo snapshot', async () => {
    const kp = makeEd25519KeyPair()
    const token = makeJwt({ iss: 'https://issuer.test', sub: 'user_1' })
    let tokenFailure: unknown = null

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: async () => {
        if (tokenFailure !== null) {
          throw tokenFailure
        }
        return token
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        signedJsonResponse(kp, input, init, {
          data: makeCustomerInfo(),
          requestId: 'req_ent_seed',
        })) as typeof fetch,
    })

    const events: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => events.push(info))

    await client.getCustomerInfo()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    tokenFailure = new TypeError('Failed to fetch')
    await expect(client.getCustomerInfo()).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
    })
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    tokenFailure = Object.assign(new Error('Network unavailable'), {
      code: 'auth/network-request-failed',
    })
    await expect(client.getCustomerInfo()).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
    })
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)
  })

  test('preserves customerInfo snapshot and throws retryable NETWORK_ERROR on transient getToken() failure during 401 refresh', async () => {
    const kp = makeEd25519KeyPair()
    const token = makeJwt({ iss: 'https://issuer.test', sub: 'user_1' })
    let refreshFailure: unknown = null
    let return401 = false
    let getTokenCalls = 0
    let fetchCalls = 0

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: async () => {
        getTokenCalls += 1
        // Fail on the refresh call after a 401 response
        if (return401 && getTokenCalls % 2 === 1 && refreshFailure !== null) {
          throw refreshFailure
        }
        return token
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1
        if (return401) {
          return new Response(
            JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: 'expired' }, requestId: 'req_401' }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return signedJsonResponse(kp, input, init, {
          data: makeCustomerInfo(),
          requestId: 'req_ent_seed',
        })
      }) as typeof fetch,
    })

    const events: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => events.push(info))

    await client.getCustomerInfo()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    return401 = true
    for (const err of [
      new TypeError('Failed to fetch'),
      Object.assign(new Error('Network unavailable'), { code: 'auth/network-request-failed' }),
    ]) {
      const fetchCallsBefore = fetchCalls
      refreshFailure = err
      await expect(client.getCustomerInfo()).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: true,
      })
      expect(fetchCalls).toBe(fetchCallsBefore + 1)
      expect(client.getCustomerInfoSnapshot()).not.toBeNull()
      expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
      expect(events).toHaveLength(1)
    }
  })

  test('forwards customerEmail and locale on direct checkout and locale on direct portal, and preserves identity error codes', async () => {
    const kp = makeEd25519KeyPair()
    const token = makeJwt({ iss: 'https://issuer.test', sub: 'user_1' })
    const restoreLocation = installFakeLocation('https://app.localhost:19418', '/pricing')
    const seenBodies: Record<string, unknown>[] = []

    try {
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        getToken: () => token,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
          seenBodies.push(body)
          const pathname = new URL(String(input)).pathname
          if (pathname === '/v1/billing/me/checkout/sessions') {
            return signedJsonResponse(kp, input, init, {
              data: { attemptId: 'att_loc', url: 'https://checkout.stripe.com/c/pay/cs_loc' },
            })
          }
          if (pathname === '/v1/billing/me/portal/sessions') {
            return signedJsonResponse(kp, input, init, {
              data: { url: 'https://billing.stripe.com/p/session/loc' },
            })
          }
          throw new Error(`Unexpected path: ${pathname}`)
        }) as typeof fetch,
      })

      await client.checkout(SAMPLE_PKG, {
        customerEmail: 'buyer@example.com',
        locale: 'en-US',
        utm: { source: ' google ', medium: 'cpc', campaign: '   ' },
      })
      expect(seenBodies[0]).toMatchObject({
        customerEmail: 'buyer@example.com',
        locale: 'en-US',
        utm: { source: 'google', medium: 'cpc' },
      })

      await client.createPortalSession({ locale: 'tr-TR' })
      expect(seenBodies[1]).toMatchObject({
        locale: 'tr-TR',
      })

      // Omitted when not provided
      await client.checkout(SAMPLE_PKG)
      expect('customerEmail' in seenBodies[2]).toBe(false)
      expect('locale' in seenBodies[2]).toBe(false)
      expect('utm' in seenBodies[2]).toBe(false)

      await client.createPortalSession()
      expect('locale' in seenBodies[3]).toBe(false)

      // Preserves IDENTITY_AUTH_DISABLED and ANONYMOUS_IDENTITY_NOT_ALLOWED cleanly
      for (const code of ['IDENTITY_AUTH_DISABLED', 'ANONYMOUS_IDENTITY_NOT_ALLOWED'] as const) {
        const errClient = createInternalAppActor({
          publicKey: PK,
          environment: 'sandbox',
          session: 'direct',
          apiBaseUrl: API_BASE,
          signingPublicKey: kp.publicKeyBase64,
          getToken: () => token,
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
            signedJsonResponse(
              kp,
              input,
              init,
              { error: { code, message: `${code} error` }, requestId: `req_${code}` },
              { status: 403 },
            )) as typeof fetch,
        })
        await expect(errClient.getCustomerInfo()).rejects.toMatchObject({
          code,
          retryable: false,
          requestId: `req_${code}`,
        })
      }
    } finally {
      restoreLocation()
    }
  })

  test('requires explicit redirect URLs in non-browser SSR runtimes when location is absent', async () => {
    const client = createAppActor({
      publicKey: PK,
      environment: 'production',
      session: 'direct',
      apiBaseUrl: API_BASE,
      getToken: () => 'tok_1',
    })
    await expect(client.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(client.createPortalSession()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })
})

describe("session: 'guest' runtime (/v1/billing/guest/*)", () => {
  test('a cancel URL return and tab close without a status read produce no terminal event', async () => {
    const kp = makeEd25519KeyPair()
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage()
    const tab = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: tab })
    const events: CheckoutEvent[] = []
    let requests = 0
    const mount = () => {
      const client = createInternalAppActor({
        publicKey: PK, environment: 'sandbox', session: 'guest', signingPublicKey: kp.publicKeyBase64,
        fetch: async (input, init) => {
          requests += 1
          return signedJsonResponse(kp, input, init, {
            data: { attemptId: 'att_cancel', url: 'https://checkout.stripe.com/pay' },
          })
        },
      })
      client.onCheckoutEvent(event => events.push(event))
      return client
    }
    try {
      const start = mount()
      await start.checkout(SAMPLE_PKG, {
        successUrl: 'https://example.com/success', cancelUrl: 'https://example.com/cancel',
      })
      start.destroy()
      const restoreLocation = installFakeLocation('https://example.com', '/cancel')
      try {
        const returning = mount()
        expect(returning.getPendingCheckoutAttemptId()).toBe('att_cancel')
        tab.dispatchEvent(new Event('beforeunload'))
        tab.dispatchEvent(new Event('pagehide'))
        returning.destroy()
        expect(requests).toBe(1)
        expect(events.map(event => event.type)).toEqual(['checkout.started'])
      } finally {
        restoreLocation()
      }
    } finally {
      storage.restore()
      restoreBrowser()
    }
  })

  test('generates 32B hex guestSecret lazily in sessionStorage scoped by pk hash + env, runs checkout -> resume(portalUrl) -> createRedemptionLink, rejects personal APIs', async () => {
    const kp = makeEd25519KeyPair()
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage()
    const restoreLocation = installFakeLocation('https://app.localhost:19418', '/redeem')
    const seen: Array<{ url: string; headers: Headers; body: unknown; credentials: RequestCredentials | undefined }> = []

    try {
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
          seen.push({ url: String(input), headers, body, credentials: init?.credentials })
          const pathname = new URL(String(input)).pathname

          if (pathname === '/v1/billing/guest/checkout/sessions') {
            return signedJsonResponse(kp, input, init, {
              data: {
                appId: 'app_1',
                attemptId: 'att_guest_1',
                environment: 'sandbox',
                expiresAt: 1790000000,
                mode: 'subscription',
                reused: true,
                sessionId: 'cs_guest_1',
                status: 'pending_payment',
                url: 'https://checkout.stripe.com/c/pay/cs_guest_1',
              },
              requestId: 'req_g_checkout',
            })
          }
          if (pathname === '/v1/billing/guest/checkout/sessions/att_guest_1') {
            return signedJsonResponse(kp, input, init, {
              data: {
                attemptId: 'att_guest_1',
                environment: 'sandbox',
                offeringKey: 'example_web_sandbox',
                packageKey: 'yearly',
                status: 'claimable',
                redemptionEligible: true,
                retryAfterMs: 0,
                claimExpiresAt: '2026-12-28T10:30:00.000Z',
                portalUrl: 'https://billing.stripe.com/p/login/sandbox_portal',
              },
              requestId: 'req_g_status',
            })
          }
          if (pathname === '/v1/billing/guest/redemption-links') {
            return signedJsonResponse(kp, input, init, {
              data: {
                redemptionUrl: 'https://app.localhost:19418/redeem#token=abc123',
              },
              requestId: 'req_g_redeem',
            })
          }
          throw new Error(`Unexpected path: ${pathname}`)
        }) as typeof fetch,
      })

      // Lazy generation: storage untouched until first guest network call
      expect(storage.map.size).toBe(0)

      expect(client.session).toBe('guest')
      expect('getCustomerInfo' in client).toBe(false)
      expect('getCustomerInfoSnapshot' in client).toBe(false)
      expect('onCustomerInfoChanged' in client).toBe(false)
      expect('hasEntitlement' in client).toBe(false)
      expect('createPortalSession' in client).toBe(false)
      expect(storage.map.size).toBe(0)

      const checkoutEvents: CheckoutEvent[] = []
      client.onCheckoutEvent(event => checkoutEvents.push(event))
      const checkout = await client.checkout(SAMPLE_PKG, {
        idempotencyKey: 'idem_guest_1',
        customerEmail: 'guest@example.com',
        locale: 'de-DE',
      })
      expect(checkout.attemptId).toBe('att_guest_1')
      expect(checkout.reused).toBe(true)
      expect(checkout.storagePersisted).toBe(true)
      expect(seen[0].body).toMatchObject({
        customerEmail: 'guest@example.com',
        locale: 'de-DE',
      })

      const pkHashPrefix = createHash('sha256').update(PK).digest('hex').slice(0, 16)
      const expectedKey = `appactor:guest:${pkHashPrefix}:sandbox`
      expect(storage.map.size).toBe(2)
      const pendingKey = [...storage.map.keys()].find(key => key !== expectedKey)!
      expect(pendingKey).toMatch(/^appactor:pending:guest:[0-9a-f]{16}:sandbox$/)
      expect(storage.map.get(pendingKey)).toBe('att_guest_1')
      const guestSecret = storage.map.get(expectedKey)!
      expect(guestSecret).toMatch(/^[0-9a-f]{64}$/)
      expect(seen[0].headers.get('Authorization')).toBe(`Bearer ${guestSecret}`)
      expect(seen[0].credentials).toBe('omit')
      expect(seen[0].url).not.toContain(guestSecret)

      const attempt = await client.resumeCheckout({ signal: new AbortController().signal })
      expect(attempt.status).toBe('claimable')
      expect(client.getPendingCheckoutAttemptId()).toBe('att_guest_1')
      const completedKey = pendingKey.replace(':pending:', ':completed:')
      expect([...storage.map.keys()]).toEqual([expectedKey, pendingKey, completedKey])
      expect(storage.map.get(completedKey)).toBe('["att_guest_1"]')
      expect(checkoutEvents).toMatchObject([
        { type: 'checkout.completed', attemptId: 'att_guest_1', status: { status: 'claimable' } },
      ])
      expect(JSON.stringify(checkoutEvents)).not.toContain(guestSecret)
      expect(JSON.stringify(checkoutEvents)).not.toMatch(/portalUrl|guest@example.com/)
      expect(attempt.portalUrl).toBe('https://billing.stripe.com/p/login/sandbox_portal')
      expect(seen[1].url).toBe(`${API_BASE}/v1/billing/guest/checkout/sessions/att_guest_1?environment=sandbox`)
      expect(seen[1].headers.get('Authorization')).toBe(`Bearer ${guestSecret}`)

      const link = await client.createRedemptionLink(attempt.attemptId, { regenerate: true })
      expect(link).toEqual({ url: 'https://app.localhost:19418/redeem#token=abc123' })
      expect(seen[2].body).toEqual({
        environment: 'sandbox',
        attemptId: 'att_guest_1',
        bounceBaseUrl: 'https://app.localhost:19418/redeem',
        regenerate: true,
      })
      for (const req of seen) {
        expect(req.url).not.toContain(guestSecret)
      }

      // A second client instance with the same publicKey + env reuses the persisted guestSecret
      let reusedAuth = ''
      let guestStatus = 'claimable'
      const client2 = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          reusedAuth = new Headers(init?.headers).get('Authorization') ?? ''
          return signedJsonResponse(kp, input, init, {
            data: {
              attemptId: 'att_guest_1',
              environment: 'sandbox',
              offeringKey: 'example_web_sandbox',
              packageKey: 'yearly',
              status: guestStatus,
              redemptionEligible: guestStatus === 'claimable',
              retryAfterMs: 0,
              portalUrl: null,
            },
          })
        }) as typeof fetch,
      })
      client2.onCheckoutEvent(event => checkoutEvents.push(event))
      const attempt2 = await client2.resumeCheckout('att_guest_1')
      guestStatus = 'claimed'
      expect((await client2.resumeCheckout('att_guest_1')).status).toBe('claimed')
      expect(checkoutEvents).toHaveLength(1)
      expect(reusedAuth).toBe(`Bearer ${guestSecret}`)
      expect(attempt2.portalUrl).toBeNull()

      storage.map.clear()
      expect((await client.checkout(SAMPLE_PKG)).storagePersisted).toBe(false)
    } finally {
      storage.restore()
      restoreLocation()
      restoreBrowser()
    }
  })

  test('checkout reports memory-only guest sessions when storage access or writes fail', async () => {
    const kp = makeEd25519KeyPair()
    for (const behavior of [{ throwOnAccess: true }, { throwOnWrite: true }]) {
      const restoreBrowser = installFakeBrowserGlobals()
      const storage = installFakeSessionStorage(behavior)
      try {
        const client = createInternalAppActor({
          publicKey: PK,
          environment: 'sandbox',
          session: 'guest',
          signingPublicKey: kp.publicKeyBase64,
          fetch: async (input, init) => signedJsonResponse(kp, input, init, {
            data: init?.method === 'POST'
              ? { attemptId: 'att_mem', url: 'https://checkout.stripe.com/c/pay/guest' }
              : {
                  attemptId: 'att_mem', environment: 'sandbox', offeringKey: 'web', packageKey: 'yearly',
                  status: 'expired', redemptionEligible: false, retryAfterMs: 0,
                },
          }),
        })
        const events: CheckoutEvent[] = []
        client.onCheckoutEvent(event => events.push(event))
        const result = await client.checkout(SAMPLE_PKG, {
          successUrl: 'https://example.com/success',
          cancelUrl: 'https://example.com/cancel',
        })
        expect(result.storagePersisted).toBe(false)
        expect(events).toEqual([{
          type: 'checkout.started', attemptId: 'att_mem', sessionMode: 'guest', reused: false,
        }])
        expect(client.getPendingCheckoutAttemptId()).toBe('att_mem')
        expect((await client.resumeCheckout()).status).toBe('expired')
        expect(client.getPendingCheckoutAttemptId()).toBeNull()
        expect((await client.resumeCheckout(result.attemptId)).status).toBe('expired')
        expect(events.map(event => event.type)).toEqual(['checkout.started', 'checkout.expired'])
        expect(storage.map.size).toBe(0)
      } finally {
        storage.restore()
        restoreBrowser()
      }
    }
  })

  test('ignores process-global sessionStorage outside a real browser (Node 25+ SSR) so guest clients never share guestSecret', async () => {
    const kp = makeEd25519KeyPair()
    const restoreNoBrowser = removeBrowserGlobals()
    const storage = installFakeSessionStorage()
    const auths: string[] = []

    try {
      const makeClient = () =>
        createInternalAppActor({
          publicKey: PK,
          environment: 'sandbox',
          session: 'guest',
          apiBaseUrl: API_BASE,
          signingPublicKey: kp.publicKeyBase64,
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            auths.push(new Headers(init?.headers).get('Authorization') ?? '')
            return signedJsonResponse(kp, input, init, {
              data: {
                attemptId: 'att_ssr_1',
                environment: 'sandbox',
                offeringKey: 'example_web_sandbox',
                packageKey: 'yearly',
                status: 'claimable',
                redemptionEligible: true,
                retryAfterMs: 0,
                portalUrl: null,
              },
            })
          }) as typeof fetch,
        })

      const clientA = makeClient()
      const clientB = makeClient()
      await clientA.resumeCheckout('att_ssr_1')
      await clientB.resumeCheckout('att_ssr_1')

      expect(auths).toHaveLength(2)
      expect(auths[0]).toMatch(/^Bearer [0-9a-f]{64}$/)
      expect(auths[1]).toMatch(/^Bearer [0-9a-f]{64}$/)
      expect(auths[0]).not.toBe(auths[1])
      expect(storage.getReads()).toBe(0)
      expect(storage.getWrites()).toBe(0)
      expect(storage.map.size).toBe(0)
    } finally {
      storage.restore()
      restoreNoBrowser()
    }
  })

  test('falls back to in-memory guestSecret when sessionStorage throws or is absent, and redacts guestSecret from errors', async () => {
    const kp = makeEd25519KeyPair()
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage({ throwOnAccess: true })
    const auths: string[] = []
    let leakedSecret = ''

    try {
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const auth = new Headers(init?.headers).get('Authorization') ?? ''
          auths.push(auth)
          leakedSecret = auth.replace(/^Bearer /, '')
          if (auths.length === 1) {
            return signedJsonResponse(kp, input, init, {
              data: {
                attemptId: 'att_guest_mem',
                environment: 'sandbox',
                offeringKey: 'example_web_sandbox',
                packageKey: 'yearly',
                status: 'claimable',
                redemptionEligible: true,
                retryAfterMs: 0,
                portalUrl: 'javascript:alert(1)',
              },
            })
          }
          return signedJsonResponse(
            kp,
            input,
            init,
            {
              error: {
                code: 'LINK_EXPIRED',
                message: `Expired for ${leakedSecret}`,
                details: { token: leakedSecret },
              },
              requestId: 'req_err',
            },
            { status: 410 },
          )
        }) as typeof fetch,
      })

      // Unsafe portalUrl rejected
      await expect(client.resumeCheckout('att_guest_mem')).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })

      // Raw guestSecret scrubbed from error message and details
      try {
        await client.createRedemptionLink('att_guest_mem', {
          bounceBaseUrl: 'https://app.localhost:19418/redeem',
        })
        throw new Error('should have thrown')
      } catch (err) {
        expect(isAppActorError(err)).toBe(true)
        const appErr = err as AppActorError
        expect(appErr.code).toBe('LINK_EXPIRED')
        expect(JSON.stringify(appErr.toJSON())).not.toContain(leakedSecret)
      }
      expect(auths).toHaveLength(2)
      expect(auths[0]).toBe(auths[1])
      expect(leakedSecret).toMatch(/^[0-9a-f]{64}$/)

      // Preserves GUEST_CHECKOUT_DISABLED cleanly
      const disabledClient = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
          signedJsonResponse(
            kp,
            input,
            init,
            {
              error: { code: 'GUEST_CHECKOUT_DISABLED', message: 'Guest checkout disabled.' },
              requestId: 'req_guest_disabled',
            },
            { status: 403 },
          )) as typeof fetch,
      })
      await expect(
        disabledClient.checkout(SAMPLE_PKG, {
          successUrl: 'https://app.localhost:19418/redeem',
          cancelUrl: 'https://app.localhost:19418/cancel',
        }),
      ).rejects.toMatchObject({
        code: 'GUEST_CHECKOUT_DISABLED',
        retryable: false,
        requestId: 'req_guest_disabled',
      })
    } finally {
      storage.restore()
      restoreBrowser()
    }
  })

  test('requestRedemptionEmail() sends signed request with no Authorization header, avoids minting guestSecret, validates email, preserves GUEST_RECOVERY_DISABLED, and scrubs email from errors', async () => {
    const kp = makeEd25519KeyPair()
    const restoreBrowser = installFakeBrowserGlobals()
    const storage = installFakeSessionStorage()
    const seen: Array<{ url: string; method: string; headers: Headers; body: unknown; credentials: RequestCredentials | undefined }> = []

    try {
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
          seen.push({
            url: String(input),
            method: init?.method ?? 'GET',
            headers,
            body,
            credentials: init?.credentials,
          })
          return signedJsonResponse(kp, input, init, {
            data: { accepted: true },
            requestId: 'req_recover_ok',
          })
        }) as typeof fetch,
      })

      const res = await client.requestRedemptionEmail('  Buyer@Example.com  ')
      expect(res).toEqual({ accepted: true })
      expect(seen).toHaveLength(1)
      expect(seen[0].url).toBe(`${API_BASE}/v1/billing/guest/redemption-links/recover`)
      expect(seen[0].method).toBe('POST')
      expect(seen[0].credentials).toBe('omit')
      expect(seen[0].headers.get('Authorization')).toBeNull()
      expect(seen[0].headers.get('X-API-Key')).toBe(PK)
      expect(seen[0].headers.get('X-AppActor-Nonce')).toMatch(/^[0-9a-f]{32}$/)
      expect(seen[0].headers.get('X-AppActor-Signature-Binding')).toBe('request')
      expect(seen[0].headers.get('X-AppActor-Signature-Status')).toBe('include')
      expect(seen[0].headers.get('X-AppActor-Signature-Api-Key')).toBe('include')
      expect(seen[0].body).toEqual({ environment: 'sandbox', email: 'Buyer@Example.com' })
      // Must NOT read or mint guestSecret
      expect(storage.getReads()).toBe(0)
      expect(storage.getWrites()).toBe(0)
      expect(storage.map.size).toBe(0)

      // Local email validation never leaks the raw email into thrown errors
      for (const badEmail of ['', '   ', 'not-an-email', 'a@b', 'a@b.c', 'a..b@example.com', '.a@example.com', 'a.@example.com', 'a\n@b.c', 'a\\b@example.com', `${'a'.repeat(246)}@example.com`]) {
        try {
          await client.requestRedemptionEmail(badEmail)
          throw new Error(`Expected validation error for ${badEmail}`)
        } catch (err) {
          expect(isAppActorError(err)).toBe(true)
          const appErr = err as AppActorError
          expect(appErr.code).toBe('VALIDATION_ERROR')
          if (badEmail.trim().length > 0) {
            expect(appErr.message).not.toContain(badEmail.trim())
          }
        }
      }
      expect(seen).toHaveLength(1)

      // Preserves GUEST_RECOVERY_DISABLED and redacts raw/lowercased email from error message and details
      const secretEmail = 'PrivateBuyer@Example.com'
      const disabledClient = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
          signedJsonResponse(
            kp,
            input,
            init,
            {
              error: {
                code: 'GUEST_RECOVERY_DISABLED',
                message: `Disabled for ${secretEmail} (${secretEmail.toLowerCase()})`,
                details: { email: secretEmail, lower: secretEmail.toLowerCase() },
              },
              requestId: 'req_recovery_disabled',
            },
            { status: 403 },
          )) as typeof fetch,
      })

      try {
        await disabledClient.requestRedemptionEmail(secretEmail)
        throw new Error('should have thrown')
      } catch (err) {
        expect(isAppActorError(err)).toBe(true)
        const appErr = err as AppActorError
        expect(appErr.code).toBe('GUEST_RECOVERY_DISABLED')
        expect(appErr.retryable).toBe(false)
        expect(appErr.requestId).toBe('req_recovery_disabled')
        expect(JSON.stringify(appErr.toJSON())).not.toContain(secretEmail)
        expect(JSON.stringify(appErr.toJSON())).not.toContain(secretEmail.toLowerCase())
      }
    } finally {
      storage.restore()
      restoreBrowser()
    }
  })

  test('strips err.cause and redacts Bearer token, guestSecret, and recovery email when fetch throws', async () => {
    const bearerToken = makeJwt({ iss: 'https://issuer.test', sub: 'user_secret' })
    const directClient = createAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      getToken: () => bearerToken,
      fetch: (async () => {
        throw new Error(`Request failed with Bearer ${bearerToken}`, {
          cause: new Error(`Raw header: Authorization: Bearer ${bearerToken}`),
        })
      }) as unknown as typeof fetch,
    })

    try {
      await directClient.getCustomerInfo()
      throw new Error('should have thrown')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(appErr.message).not.toContain(bearerToken)
      expect(JSON.stringify(appErr.toJSON())).not.toContain(bearerToken)
      expect(appErr.cause).toBeUndefined()
      expect('cause' in appErr).toBe(false)
    }

    let seenGuestSecret = ''
    const guestClient = createAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'guest',
      apiBaseUrl: API_BASE,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenGuestSecret = (new Headers(init?.headers).get('Authorization') ?? '').replace(/^Bearer /, '')
        throw new Error(`Socket closed for ${seenGuestSecret}`, {
          cause: new Error(`guestSecret=${seenGuestSecret}`),
        })
      }) as unknown as typeof fetch,
    })

    const realSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => realSetTimeout(fn, ms === DEFAULT_TIMEOUT_MS ? ms : 0)) as typeof setTimeout)
    try {
      await guestClient.resumeCheckout('att_secret')
      throw new Error('should have thrown')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(seenGuestSecret).toMatch(/^[0-9a-f]{64}$/)
      expect(appErr.message).not.toContain(seenGuestSecret)
      expect(JSON.stringify(appErr.toJSON())).not.toContain(seenGuestSecret)
      expect(appErr.cause).toBeUndefined()
      expect('cause' in appErr).toBe(false)
    } finally {
      timeoutSpy.mockRestore()
    }

    const secretEmail = 'LeakCheck@Example.com'
    const recoverClient = createAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'guest',
      apiBaseUrl: API_BASE,
      fetch: (async () => {
        throw new Error(`SMTP rejected ${secretEmail} (${secretEmail.toLowerCase()})`, {
          cause: new Error(`email=${secretEmail}`),
        })
      }) as unknown as typeof fetch,
    })

    try {
      await recoverClient.requestRedemptionEmail(secretEmail)
      throw new Error('should have thrown')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(appErr.message).not.toContain(secretEmail)
      expect(appErr.message).not.toContain(secretEmail.toLowerCase())
      expect(JSON.stringify(appErr.toJSON())).not.toContain(secretEmail)
      expect(JSON.stringify(appErr.toJSON())).not.toContain(secretEmail.toLowerCase())
      expect(appErr.cause).toBeUndefined()
      expect('cause' in appErr).toBe(false)
    }

    // Cross-realm branded AppActorError is also scrubbed and stripped of cause
    const crossRealm = Object.assign(
      new Error(`Cross-realm ${bearerToken}`, { cause: new Error(bearerToken) }),
      {
        code: 'NETWORK_ERROR',
        retryable: true,
        requestId: 'req_xr',
        details: { leaked: bearerToken },
      },
    )
    Object.defineProperty(crossRealm, Symbol.for('appactor.web.AppActorError'), { value: true })
    const scrubbed = redactSecretFromError(crossRealm, bearerToken) as AppActorError
    expect(scrubbed).toBeInstanceOf(AppActorError)
    expect(scrubbed.message).not.toContain(bearerToken)
    expect(JSON.stringify(scrubbed.details)).not.toContain(bearerToken)
    expect(scrubbed.cause).toBeUndefined()
    expect('cause' in scrubbed).toBe(false)
  })
})

describe('request-bound Ed25519 response signing verification', () => {
  test('missing crypto.subtle gives secure-context guidance for catalog and billing requests', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} })
    try {
      const client = createAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'guest',
        fetch: async () => { throw new Error('Unexpected request without WebCrypto') },
      })
      const expected = {
        code: 'VALIDATION_ERROR',
        message: expect.stringMatching(/crypto\.subtle.*HTTPS.*localhost/),
        retryable: false,
      }
      await expect(client.getOfferings()).rejects.toMatchObject(expected)
      await expect(client.requestRedemptionEmail('buyer@example.com')).rejects.toMatchObject(expected)
    } finally {
      if (original) Object.defineProperty(globalThis, 'crypto', original)
      else delete (globalThis as { crypto?: unknown }).crypto
    }
  })

  test('rejects tampered body, wrong nonce, missing header, stale timestamp, wrong status/apiKey, and wrong key with SIGNATURE_INVALID', async () => {
    const kp = makeEd25519KeyPair()
    const rogueKp = makeEd25519KeyPair()
    const now = Math.floor(Date.now() / 1000)
    const okData = { data: makeCustomerInfo(), requestId: 'req_ok' }

    const cases: Array<{ name: string; build: (input: RequestInfo | URL, init?: RequestInit) => Response; reason: string }> = [
      {
        name: 'missing X-AppActor-Request-Nonce',
        reason: 'signature_missing',
        build: (input, init) =>
          signedJsonResponse(kp, input, init, okData, { omitHeaders: ['X-AppActor-Request-Nonce'] }),
      },
      {
        name: 'mismatched X-AppActor-Request-Nonce',
        reason: 'nonce_mismatch',
        build: (input, init) =>
          signedJsonResponse(kp, input, init, okData, { nonceOverride: 'wrong_nonce' }),
      },
      {
        name: 'tampered response body',
        reason: 'ed25519_mismatch',
        build: (input, init) =>
          signedJsonResponse(kp, input, init, okData, {
            bodyTextOverride: JSON.stringify(okData).replace('active', 'inactive'),
          }),
      },
      {
        name: 'stale timestamp',
        reason: 'timestamp_out_of_range',
        build: (input, init) =>
          // Timestamp outside accepted range must fail closed
          signedJsonResponse(kp, input, init, okData, { timestampOverride: now - 366 * 86_400 }),
      },
      {
        name: 'wrong status bound',
        reason: 'ed25519_mismatch',
        build: (input, init) =>
          signedJsonResponse(kp, input, init, okData, { statusPayloadOverride: 404 }),
      },
      {
        name: 'wrong apiKey bound',
        reason: 'ed25519_mismatch',
        build: (input, init) =>
          signedJsonResponse(kp, input, init, okData, { apiKeyPayloadOverride: 'pk_other_project' }),
      },
      {
        name: 'wrong signing key',
        reason: 'ed25519_mismatch',
        build: (input, init) => signedJsonResponse(rogueKp, input, init, okData),
      },
      {
        name: 'stripped content-type on 200',
        reason: 'signature_missing',
        build: (input, init) =>
          signedJsonResponse(kp, input, init, okData, {
            contentType: 'text/plain',
            omitHeaders: ['X-AppActor-Signature'],
          }),
      },
    ]

    for (const tc of cases) {
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        getToken: () => 'tok_verify',
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
          tc.build(input, init)) as typeof fetch,
      })

      try {
        await client.getCustomerInfo()
        throw new Error(`Expected SIGNATURE_INVALID for ${tc.name}`)
      } catch (err) {
        expect(isAppActorError(err)).toBe(true)
        const appErr = err as AppActorError
        expect(appErr.code).toBe('SIGNATURE_INVALID')
        expect(appErr.details?.reason).toBe(tc.reason)
      }
    }

    // Valid signature with X-AppActor-Key-Id in signingKeys keyring succeeds
    const keyringClient = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
      getToken: () => 'tok_verify',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        signedJsonResponse(kp, input, init, okData, { includeKeyId: true })) as typeof fetch,
    })
    const verified = await keyringClient.getCustomerInfo()
    expect(verified.accessStatus).toBe('active')
  })

  test('claimed direct checkout stays bound to the original identity during refresh', async () => {
    const kp = makeEd25519KeyPair()
    let user = 'A'
    let reads = 0
    const client = createInternalAppActor({
      publicKey: PK, environment: 'sandbox', session: 'direct', apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => makeJwt({ sub: user }),
      async fetch(input, init) {
        if (input.includes('/entitlements')) {
          reads++
          return signedJsonResponse(kp, input, init, { data: makeCustomerInfo({ appUserId: user }) })
        }
        user = 'B'
        return signedJsonResponse(kp, input, init, { data: {
          attemptId: 'att_a', environment: 'sandbox', offeringKey: 'web', packageKey: 'yearly',
          status: 'claimed', redemptionEligible: false, retryAfterMs: 0,
        } })
      },
    })
    const events: CheckoutEvent[] = []
    client.onCheckoutEvent(event => events.push(event))
    const result = await client.resumeCheckout('att_a')
    expect(result.status).toBe('claimed')
    expect(result).not.toHaveProperty('customerInfo')
    expect(events).toEqual([])
    expect(reads).toBe(0)
    expect((await client.getCustomerInfo()).appUserId).toBe('B')
  })

  test('claimed auto-refresh completes within bounded timeout when second getToken() hangs', async () => {
    const kp = makeEd25519KeyPair()
    let getTokenCalls = 0
    const claimedAttempt = {
      attemptId: 'att_claimed_timeout',
      environment: 'sandbox',
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
      status: 'claimed',
      redemptionEligible: false,
      retryAfterMs: 0,
    }
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      timeoutMs: 100,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => {
        getTokenCalls += 1
        if (getTokenCalls === 1) return 'tok_first'
        return new Promise<string | null>(() => {})
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        signedJsonResponse(kp, input, init, { data: claimedAttempt })) as typeof fetch,
    })

    const callsAtCompletion: number[] = []
    client.onCheckoutEvent(event => {
      if (event.type === 'checkout.completed') callsAtCompletion.push(getTokenCalls)
    })
    const started = Date.now()
    const attempt = await client.resumeCheckout('att_claimed_timeout')
    expect(callsAtCompletion).toEqual([2])
    const elapsed = Date.now() - started

    expect(attempt.status).toBe('claimed')
    expect(getTokenCalls).toBe(2)
    expect(elapsed).toBeLessThan(1_000)
  })

  test('unsigned 503 application/json on GET poll retries while bad-signature 503 throws SIGNATURE_INVALID', async () => {
    const kp = makeEd25519KeyPair()
    const claimableAttempt = {
      attemptId: 'att_503_retry',
      environment: 'sandbox',
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
      status: 'claimable',
      redemptionEligible: true,
      retryAfterMs: 0,
    }

    let calls = 0
    const retryClient = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => 'tok_503',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1
        if (calls === 1) {
          return new Response(
            JSON.stringify({ code: 'VALIDATION_ERROR', message: 'proxy outage', retryable: false }),
            {
              status: 503,
              headers: {
                'Content-Type': 'application/json',
                'Retry-After': '0',
                'X-Request-Id': 'req_proxy_503',
              },
            },
          )
        }
        return signedJsonResponse(kp, input, init, { data: claimableAttempt })
      }) as typeof fetch,
    })

    const result = await retryClient.resumeCheckout('att_503_retry')
    expect(calls).toBe(2)
    expect(result.status).toBe('claimable')

    let badSigCalls = 0
    const badSigClient = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => 'tok_503_badsig',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        badSigCalls += 1
        return signedJsonResponse(
          kp,
          input,
          init,
          { error: { code: 'NETWORK_ERROR', message: 'bad sig' } },
          { status: 503, signatureOverride: Buffer.alloc(64, 7).toString('base64') },
        )
      }) as typeof fetch,
    })

    await expect(badSigClient.resumeCheckout('att_503_retry')).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
      retryable: false,
    })
    expect(badSigCalls).toBe(1)
  })

  test('unsigned JSON 429 retries in resumeCheckout, unsigned JSON 503 on POST checkout is retryable SERVER_ERROR, and partial signature headers fail closed', async () => {
    const kp = makeEd25519KeyPair()
    const restoreLocation = installFakeLocation('https://app.localhost:19418', '/pricing')
    const claimableAttempt = {
      attemptId: 'att_429_retry',
      environment: 'sandbox',
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
      status: 'claimable',
      redemptionEligible: true,
      retryAfterMs: 0,
    }

    try {
      let pollCalls = 0
      const retry429Client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        getToken: () => 'tok_429',
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          pollCalls += 1
          if (pollCalls === 1) {
            return new Response(
              JSON.stringify({ code: 'VALIDATION_ERROR', message: 'rate limited', retryable: false }),
              {
                status: 429,
                headers: {
                  'Content-Type': 'application/json',
                  'Retry-After': '0',
                  'X-Request-Id': 'req_gw_429',
                },
              },
            )
          }
          return signedJsonResponse(kp, input, init, { data: claimableAttempt })
        }) as typeof fetch,
      })

      const res = await retry429Client.resumeCheckout('att_429_retry')
      expect(pollCalls).toBe(2)
      expect(res.status).toBe('claimable')

      const post503Client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        getToken: () => 'tok_503_post',
        fetch: (async () =>
          new Response(
            JSON.stringify({ code: 'VALIDATION_ERROR', message: 'gateway error', retryable: false }),
            {
              status: 503,
              headers: {
                'Content-Type': 'application/json',
                'X-Request-Id': 'req_gw_503_post',
              },
            },
          )) as unknown as typeof fetch,
      })

      await expect(post503Client.checkout(SAMPLE_PKG)).rejects.toMatchObject({
        code: 'SERVER_ERROR',
        retryable: true,
        status: 503,
        requestId: 'req_gw_503_post',
      })

      const partialCases: Array<Record<string, string>> = [
        { 'X-AppActor-Signature': Buffer.alloc(64, 1).toString('base64') },
        { 'X-AppActor-Request-Nonce': 'nonce_only' },
      ]
      for (const partialHeaders of partialCases) {
        const partialClient = createInternalAppActor({
          publicKey: PK,
          environment: 'sandbox',
          session: 'direct',
          apiBaseUrl: API_BASE,
          signingPublicKey: kp.publicKeyBase64,
          getToken: () => 'tok_partial',
          fetch: (async () =>
            new Response(
              JSON.stringify({ code: 'NETWORK_ERROR', message: 'partial' }),
              {
                status: 503,
                headers: {
                  'Content-Type': 'application/json',
                  'X-Request-Id': 'req_partial_503',
                  ...partialHeaders,
                },
              },
            )) as unknown as typeof fetch,
        })

        await expect(partialClient.checkout(SAMPLE_PKG)).rejects.toMatchObject({
          code: 'SIGNATURE_INVALID',
          retryable: false,
        })
      }
    } finally {
      restoreLocation()
    }
  })

  test('logout during token identity hashing does not resurrect session, and same-tick retry after aborting stalled getToken starts fresh', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })

    // Pause first SHA-256 digest during computeTokenIdentity while a logout runs
    let currentToken: string | null = jwtA
    let releaseDigest!: () => void
    let pausedOnce = false
    let fetchCalls = 0
    const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle)
    const digestSpy = spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(
      (async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        if (!pausedOnce) {
          pausedOnce = true
          await new Promise<void>((resolve) => {
            releaseDigest = resolve
          })
        }
        return origDigest(algorithm, data)
      }) as typeof globalThis.crypto.subtle.digest,
    )

    try {
      const logoutRaceClient = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        apiBaseUrl: API_BASE,
        signingPublicKey: kp.publicKeyBase64,
        initialCustomerInfo: makeCustomerInfo(),
        getToken: async () => currentToken,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          fetchCalls += 1
          return signedJsonResponse(kp, input, init, { data: makeCustomerInfo() })
        }) as typeof fetch,
      })

      const listenerEvents: Array<CustomerInfo | null> = []
      logoutRaceClient.onCustomerInfoChanged((info) => listenerEvents.push(info))

      const req1 = logoutRaceClient.getCustomerInfo()
      for (let i = 0; i < 10 && !pausedOnce; i += 1) {
        await Promise.resolve()
      }
      expect(pausedOnce).toBe(true)

      // Logout runs while req1 is paused in computeTokenIdentity
      currentToken = null
      await expect(logoutRaceClient.getCustomerInfo()).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
      })
      expect(listenerEvents).toEqual([null])

      releaseDigest()
      await expect(req1).rejects.toMatchObject({ code: 'ABORTED' })
      expect(fetchCalls).toBe(0)
      expect(logoutRaceClient.getCustomerInfoSnapshot()).toBeNull()

      // Subsequent login as user B must not see stale identity A
      currentToken = jwtB
      await logoutRaceClient.getCustomerInfo()
      expect(fetchCalls).toBe(1)
      expect(listenerEvents).toHaveLength(2)
      expect(listenerEvents[1]?.accessStatus).toBe('active')
      logoutRaceClient.destroy()
    } finally {
      digestSpy.mockRestore()
    }

    // Same-tick retry immediately after aborting a stalled sole-waiter getToken()
    let tokenCalls = 0
    let resolveSecond!: (value: string | null) => void
    const abortRetryClient = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => {
        tokenCalls += 1
        if (tokenCalls === 1) {
          return new Promise<string | null>(() => {})
        }
        return new Promise<string | null>((resolve) => {
          resolveSecond = resolve
        })
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        signedJsonResponse(kp, input, init, { data: makeCustomerInfo() })) as typeof fetch,
    })

    const ctrl = new AbortController()
    const first = abortRetryClient.getCustomerInfo({ signal: ctrl.signal })
    await Promise.resolve()
    expect(tokenCalls).toBe(1)

    ctrl.abort()
    const second = abortRetryClient.getCustomerInfo()
    await Promise.resolve()
    expect(tokenCalls).toBe(2)

    resolveSecond(jwtA)
    await expect(first).rejects.toMatchObject({ code: 'ABORTED' })
    expect((await second).accessStatus).toBe('active')
    abortRetryClient.destroy()
  })

  test('resumeCheckout() probe 1 in-place account switch updates pollEpoch and retries transient 503', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })
    let currentToken = jwtA
    let statusCalls = 0
    const claimableAttempt = {
      attemptId: 'att_switch_retry',
      environment: 'sandbox',
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
      status: 'claimable',
      redemptionEligible: true,
      retryAfterMs: 0,
    }

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => currentToken,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname
        if (pathname.endsWith('/entitlements')) {
          return signedJsonResponse(kp, input, init, { data: makeCustomerInfo() })
        }
        statusCalls += 1
        if (statusCalls === 1) {
          return new Response(JSON.stringify({ message: 'unavailable' }), {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '0',
              'X-Request-Id': 'req_switch_503',
            },
          })
        }
        return signedJsonResponse(kp, input, init, { data: claimableAttempt })
      }) as typeof fetch,
    })

    // Establish session for user A
    await client.getCustomerInfo()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)

    // Switch to user B before probe 1 of resumeCheckout()
    currentToken = jwtB
    const result = await client.resumeCheckout('att_switch_retry')
    expect(statusCalls).toBe(2)
    expect(result.status).toBe('claimable')
    client.destroy()
  })

  test('two concurrent direct calls sharing a newly switched user token both succeed', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })
    let currentToken = jwtA
    let getTokenCalls = 0
    let seenBRequests = 0

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: async () => {
        getTokenCalls += 1
        await Promise.resolve()
        return currentToken
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('Authorization')
        if (auth === `Bearer ${jwtB}`) {
          seenBRequests += 1
        }
        const pathname = new URL(String(input)).pathname
        if (pathname.endsWith('/portal/sessions')) {
          return signedJsonResponse(kp, input, init, {
            data: { url: 'https://billing.stripe.com/p/session/user_b' },
          })
        }
        return signedJsonResponse(kp, input, init, { data: makeCustomerInfo() })
      }) as typeof fetch,
    })

    // Establish session for user A
    await client.getCustomerInfo()
    expect(getTokenCalls).toBe(1)

    // Switch to user B and fire two concurrent calls that share the same token slot
    currentToken = jwtB
    const [info, portal] = await Promise.all([
      client.getCustomerInfo(),
      client.createPortalSession({ returnUrl: 'https://app.localhost:19418/account' }),
    ])
    expect(getTokenCalls).toBe(2)
    expect(seenBRequests).toBe(2)
    expect(info.accessStatus).toBe('active')
    expect(portal).toEqual({ url: 'https://billing.stripe.com/p/session/user_b' })
    client.destroy()
  })
})
