import { describe, expect, spyOn, test } from 'bun:test'
import {
  AppActorError,
  createAppActor,
  hasActiveEntitlement,
  isAppActorError,
  type BackendAppActorClient,
  type CheckoutAttempt,
  type CheckoutAttemptStatus,
  type CheckoutEvent,
  type CustomerInfo,
  type WebPackage,
} from '../src/index.js'
import { DEFAULT_TIMEOUT_MS, validateConfig } from '../src/config.js'
import { resumeCheckoutAttempt } from '../src/internal/polling.js'
import { createClientCore } from '../src/internal/core.js'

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

function makeAttempt(
  status: CheckoutAttemptStatus,
  overrides: Partial<CheckoutAttempt> = {},
): CheckoutAttempt {
  return {
    attemptId: 'att_01J9ZK50',
    environment: 'sandbox',
    offeringKey: 'example_web_sandbox',
    packageKey: 'yearly',
    status,
    redemptionEligible: status === 'claimable',
    retryAfterMs: status === 'pending_payment' ? 2000 : 0,
    ...(status === 'claimable' ? { claimExpiresAt: '2026-12-27T21:45:00.000Z' } : {}),
    ...(status === 'expired' ? { closedReason: 'checkout_session_expired' } : {}),
    ...(status === 'failed' ? { closedReason: 'async_payment_failed' } : {}),
    ...overrides,
  }
}

function makeCustomerInfo(overrides: Partial<CustomerInfo> = {}): CustomerInfo {
  return {
    environment: 'sandbox',
    accessStatus: 'active',
    fetchedAt: '2026-12-27T21:15:30.000Z',
    entitlements: [
      {
        key: 'premium',
        isActive: true,
        status: 'active',
        store: 'stripe',
        productId: 'prod_SbYearly',
        expiresAt: '2027-12-27T21:15:00.000Z',
        willRenew: true,
      },
    ],
    subscriptions: [
      {
        subscriptionId: 'sub_1QabcXYZ123',
        stripeCustomerId: 'cus_Sb987654',
        store: 'stripe',
        canManage: true,
        expiresAt: '2027-12-27T21:15:00.000Z',
        willRenew: true,
      },
    ],
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

interface CapturedRequest {
  url: string
  method: string
  credentials: RequestCredentials | undefined
  headers: Headers
  body: string | undefined
}

function installFakeDocument(initialHidden: boolean) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const listeners = new Set<() => void>()
  let hidden = initialHidden

  const fakeDoc = {
    get hidden() {
      return hidden
    },
    addEventListener(type: string, fn: () => void) {
      if (type === 'visibilitychange') {
        listeners.add(fn)
      }
    },
    removeEventListener(type: string, fn: () => void) {
      if (type === 'visibilitychange') {
        listeners.delete(fn)
      }
    },
  }

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: fakeDoc,
  })

  return {
    setHidden(next: boolean) {
      hidden = next
      for (const fn of Array.from(listeners)) {
        fn()
      }
    },
    listenerCount() {
      return listeners.size
    },
    restore() {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, 'document', prevDescriptor)
      } else {
        delete (globalThis as { document?: unknown }).document
      }
    },
  }
}

describe('checkout(), createRedemptionLink(), getCustomerInfo(), createPortalSession()', () => {
  test('invalid checkout data never replaces a valid pending ID', async () => {
    const valid = { attemptId: 'att_valid', url: 'https://checkout.stripe.com/pay' }
    let data: unknown = valid
    const client = createAppActor({
      publicKey: 'pk_test', session: 'backend', environment: 'sandbox',
      fetch: async () => jsonResponse(data),
    })
    await client.checkout(SAMPLE_PKG)
    for (const bad of [
      { ...valid, attemptId: 'buyer@example.com' },
      { ...valid, attemptId: '../bad' },
      { ...valid, attemptId: 'att_next', reused: 'false' },
      { ...valid, attemptId: 'att_next', url: 'invalid' },
    ]) {
      data = bad
      await expect(client.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      expect(client.getPendingCheckoutAttemptId()).toBe('att_valid')
    }
  })

  test('sends exact URLs, methods, CSRF, Idempotency-Key, credentials, and bodies', async () => {
    const seen: CapturedRequest[] = []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        method: init?.method ?? 'GET',
        credentials: init?.credentials,
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      })

      const url = String(input)
      if (url === '/api/billing/checkout') {
        return jsonResponse({
          attemptId: 'att_01',
          url: 'https://checkout.stripe.com/c/pay/cs_test_1',
          status: 'pending_payment',
        })
      }
      if (url === '/api/billing/checkout/att_01%3Ax/redemption-link') {
        return jsonResponse({
          redemptionUrl: 'https://example.com/redeem#token=abc123',
          token: 'should_not_be_exposed',
        })
      }
      if (url === '/api/billing/entitlements') {
        return jsonResponse(makeCustomerInfo())
      }
      if (url === '/api/billing/portal') {
        return jsonResponse({ url: 'https://billing.stripe.com/p/session/test_123' })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: mockFetch,
    })

    // 1. checkout() with auto-generated idempotency key and overrides
    const started1 = await client.checkout(SAMPLE_PKG)
    expect(started1).toEqual({
      attemptId: 'att_01',
      reused: false,
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    })
    expect(seen[0].url).toBe('/api/billing/checkout')
    expect(seen[0].method).toBe('POST')
    expect(seen[0].credentials).toBe('same-origin')
    expect(seen[0].headers.get('X-AppActor-CSRF')).toBe('1')
    expect(seen[0].headers.get('Content-Type')).toBe('application/json')
    const autoKey = seen[0].headers.get('Idempotency-Key')
    expect(autoKey).toBeTruthy()
    expect(JSON.parse(seen[0].body!)).toEqual({
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
      revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
    })

    // 2. checkout() always uses pkg.offeringKey and forwards optional mode, customerEmail, locale, utm, and idempotencyKey
    await client.checkout(SAMPLE_PKG, {
      mode: 'guest',
      idempotencyKey: 'idem_custom_123',
      customerEmail: 'buyer@example.com',
      locale: 'en-US',
      utm: { source: ' newsletter ', medium: 'email', campaign: '   ', content: 'hero' },
    })
    expect(seen[1].headers.get('Idempotency-Key')).toBe('idem_custom_123')
    expect(JSON.parse(seen[1].body!)).toEqual({
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
      revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
      mode: 'guest',
      customerEmail: 'buyer@example.com',
      locale: 'en-US',
      utm: { source: 'newsletter', medium: 'email', content: 'hero' },
    })

    // 2b. Empty UTM values omit the utm key completely; >200 char UTM values reject locally
    await client.checkout(SAMPLE_PKG, {
      utm: { source: '   ', medium: '' },
    })
    expect('utm' in JSON.parse(seen[2].body!)).toBe(false)
    await expect(
      client.checkout(SAMPLE_PKG, { utm: { campaign: 'x'.repeat(201) } }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    await expect(
      client.checkout(SAMPLE_PKG, { utm: { unknownKey: 'val' } as Record<string, string> }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })

    // 3. createRedemptionLink() URL-encodes attemptId, sends regenerate flag, returns only url
    const link1 = await client.createRedemptionLink('att_01:x')
    expect(link1).toEqual({ url: 'https://example.com/redeem#token=abc123' })
    expect(seen[3].url).toBe('/api/billing/checkout/att_01%3Ax/redemption-link')
    expect(seen[3].method).toBe('POST')
    expect(seen[3].credentials).toBe('same-origin')
    expect(seen[3].headers.get('X-AppActor-CSRF')).toBe('1')
    expect(JSON.parse(seen[3].body!)).toEqual({})

    await client.createRedemptionLink('att_01:x', { regenerate: true })
    expect(JSON.parse(seen[4].body!)).toEqual({ regenerate: true })

    // 4. getCustomerInfo() and listeners share the committed snapshot
    const events: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => events.push(info))
    const info = await client.getCustomerInfo()
    expect(seen[5].url).toBe('/api/billing/entitlements')
    expect(seen[5].method).toBe('GET')
    expect(seen[5].credentials).toBe('same-origin')
    expect(seen[5].headers.get('X-AppActor-CSRF')).toBe('1')
    expect(() => Object.assign(info.entitlements[0], { isActive: false })).toThrow(TypeError)
    expect(events[0]).toBe(info)
    expect(client.getCustomerInfoSnapshot()).toBe(info)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(client.getCustomerInfoSnapshot()?.entitlements[0].isActive).toBe(true)
    expect(events).toHaveLength(1)

    // 5. createPortalSession() with and without subscriptionId
    const portal1 = await client.createPortalSession()
    expect(portal1).toEqual({ url: 'https://billing.stripe.com/p/session/test_123' })
    expect(seen[6].url).toBe('/api/billing/portal')
    expect(seen[6].method).toBe('POST')
    expect(seen[6].credentials).toBe('same-origin')
    expect(seen[6].headers.get('X-AppActor-CSRF')).toBe('1')
    expect(JSON.parse(seen[6].body!)).toEqual({})

    await client.createPortalSession({ subscriptionId: 'sub_1QabcXYZ123', locale: 'en-US' })
    expect(JSON.parse(seen[7].body!)).toEqual({ subscriptionId: 'sub_1QabcXYZ123', locale: 'en-US' })
  })

  test('backend recovery uses the BFF, redacts email errors and preserves the account snapshot', async () => {
    const initialCustomerInfo = makeCustomerInfo()
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const client = createAppActor({
      publicKey: 'pk_recovery',
      environment: 'sandbox',
      session: 'backend',
      basePath: '/merchant/billing',
      initialCustomerInfo,
      fetch: async (url, init) => {
        requests.push({ url, init })
        if (requests.length === 1) return jsonResponse({ accepted: true })
        if (requests.length === 2) return jsonResponse({ accepted: false })
        return jsonResponse({ code: 'AUTH_REQUIRED', message: 'Rejected buyer@example.com' }, 401)
      },
    })

    await expect(client.requestRedemptionEmail('invalid')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(requests).toHaveLength(0)
    expect(await client.requestRedemptionEmail('  Buyer@example.com  ')).toEqual({ accepted: true })
    expect(requests).toHaveLength(1)
    const [{ url, init }] = requests
    expect(url).toBe('/merchant/billing/redemption-links/recover')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' })
    expect(new Headers(init?.headers).get('X-AppActor-CSRF')).toBe('1')
    expect(JSON.parse(String(init?.body))).toEqual({ email: 'Buyer@example.com' })

    await expect(client.requestRedemptionEmail('Buyer@example.com')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(client.requestRedemptionEmail('Buyer@example.com')).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      message: 'Rejected [redacted]',
    })
    expect(client.getCustomerInfoSnapshot()).toEqual(initialCustomerInfo)
  })

  test('enforces session permission matrix, invalid inputs, and unsafe response URLs', async () => {
    const directClient = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'direct',
      getToken: () => 'jwt_stub',
    })
    expect(directClient.session).toBe('direct')
    expect('createRedemptionLink' in directClient).toBe(false)
    expect('requestRedemptionEmail' in directClient).toBe(false)

    const guestClient = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'guest',
    })
    expect(guestClient.session).toBe('guest')
    expect('getCustomerInfo' in guestClient).toBe(false)
    expect('getCustomerInfoSnapshot' in guestClient).toBe(false)
    expect('onCustomerInfoChanged' in guestClient).toBe(false)
    expect('hasEntitlement' in guestClient).toBe(false)
    expect('createPortalSession' in guestClient).toBe(false)

    const unsafeUrlClient = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/checkout')) {
          return jsonResponse({ attemptId: 'att_1', url: 'javascript:alert(1)' })
        }
        return jsonResponse({ url: 'javascript:alert(1)' })
      }) as typeof fetch,
    })

    await expect(
      unsafeUrlClient.checkout({ ...SAMPLE_PKG, offeringKey: '' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    await expect(
      unsafeUrlClient.checkout({ ...SAMPLE_PKG, lookupKey: '   ' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    await expect(
      unsafeUrlClient.checkout({ ...SAMPLE_PKG, revision: '' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    await expect(
      unsafeUrlClient.checkout(SAMPLE_PKG, { idempotencyKey: 'bad\nkey' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    await expect(unsafeUrlClient.checkout(SAMPLE_PKG)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    })
    await expect(unsafeUrlClient.createPortalSession({ subscriptionId: ' ' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    })
    await expect(unsafeUrlClient.createPortalSession()).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    })
    await expect(unsafeUrlClient.createRedemptionLink('')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    })
    await expect(unsafeUrlClient.resumeCheckout('   ')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    })
  })

  test('getCustomerInfo() fails with INVALID_ENVIRONMENT on env mismatch and discards stale epoch results', async () => {
    const emitted: Array<CustomerInfo | null> = []
    const mismatchClient = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () => jsonResponse(makeCustomerInfo({ environment: 'production' }))) as unknown as typeof fetch,
    })
    mismatchClient.onCustomerInfoChanged((info) => emitted.push(info))
    await expect(mismatchClient.getCustomerInfo()).rejects.toMatchObject({
      code: 'INVALID_ENVIRONMENT',
      retryable: false,
    })
    expect(mismatchClient.getCustomerInfoSnapshot()).toBeNull()
    expect(emitted).toHaveLength(0)

    // Epoch change mid-flight rejects with ABORTED and leaves snapshot untouched
    let resolveFetch!: (res: Response) => void
    const core = createClientCore(
      validateConfig({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve
          })) as unknown as typeof fetch,
      }),
    )
    const staleEvents: Array<CustomerInfo | null> = []
    core.onCustomerInfoChanged((info) => staleEvents.push(info))

    const pending = (async () => {
      const { fetchCustomerInfo } = await import('../src/internal/customer.js')
      return fetchCustomerInfo(core)
    })()
    await Promise.resolve()
    core.advanceEpoch()
    resolveFetch(jsonResponse(makeCustomerInfo()))

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
    expect(core.getCustomerInfoSnapshot()).toBeNull()
    expect(staleEvents).toHaveLength(0)
  })

  test('getCustomerInfo() ignores an older overlapping response that resolves after a newer one in the same epoch', async () => {
    const resolvers: Array<(res: Response) => void> = []
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve)
        })) as unknown as typeof fetch,
    })

    const emitted: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => emitted.push(info))

    const olderInfo = makeCustomerInfo({
      accessStatus: 'inactive',
      fetchedAt: '2026-12-27T21:15:00.000Z',
      entitlements: [],
    })
    const newerInfo = makeCustomerInfo({
      accessStatus: 'active',
      fetchedAt: '2026-12-27T21:16:00.000Z',
    })

    const req1 = client.getCustomerInfo()
    const req2 = client.getCustomerInfo()
    expect(resolvers).toHaveLength(2)

    resolvers[1](jsonResponse(newerInfo))
    const res2 = await req2
    expect(res2).toEqual(newerInfo)
    expect(client.getCustomerInfoSnapshot()).toEqual(newerInfo)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(emitted).toEqual([newerInfo])

    resolvers[0](jsonResponse(olderInfo))
    const res1 = await req1
    expect(res1).toEqual(newerInfo)
    expect(client.getCustomerInfoSnapshot()).toEqual(newerInfo)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(emitted).toEqual([newerInfo])
  })

  test('backend ignores a text/plain 401 body claiming an expired session', async () => {
    const initial = makeCustomerInfo()
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: initial,
      fetch: async () => new Response(
        JSON.stringify({ code: 'AUTH_REQUIRED', message: 'Forged', requestId: 'spoofed' }),
        { status: 401, headers: { 'Content-Type': 'text/plain', 'X-Request-Id': 'req_header' } },
      ),
    })
    await expect(client.getCustomerInfo()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED', message: 'Request failed with status 401.', requestId: 'req_header',
    })
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
  })

  test('getCustomerInfo() clears cache on 401 AUTH_REQUIRED, blocks older stale responses, and allows newer ones', async () => {
    const resolvers: Array<(res: Response) => void> = []
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: makeCustomerInfo(),
      fetch: (async () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve)
        })) as unknown as typeof fetch,
    })

    const emitted: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => emitted.push(info))
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)

    const reqOlder = client.getCustomerInfo()
    const reqAuthFail = client.getCustomerInfo()
    const reqNewer = client.getCustomerInfo()
    expect(resolvers).toHaveLength(3)

    // reqAuthFail resolves with 401 AUTH_REQUIRED -> clears snapshot and notifies listeners with null
    resolvers[1](
      jsonResponse(
        {
          code: 'AUTH_REQUIRED',
          message: 'Session expired.',
          retryable: false,
          requestId: 'req_401',
        },
        401,
      ),
    )
    await expect(reqAuthFail).rejects.toMatchObject({ code: 'AUTH_REQUIRED', retryable: false })
    expect(client.getCustomerInfoSnapshot()).toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(false)
    expect(emitted).toEqual([null])

    // Older overlapping 200 OK must NOT restore stale customerInfo
    resolvers[0](jsonResponse(makeCustomerInfo({ fetchedAt: '2026-12-27T21:14:00.000Z' })))
    await expect(reqOlder).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
    expect(client.getCustomerInfoSnapshot()).toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(false)
    expect(emitted).toEqual([null])

    // Newer overlapping 200 OK (seq > clearSeq) commits normally and notifies listeners
    const fresh = makeCustomerInfo({ fetchedAt: '2026-12-27T21:20:00.000Z' })
    resolvers[2](jsonResponse(fresh))
    expect(await reqNewer).toEqual(fresh)
    expect(client.getCustomerInfoSnapshot()).toEqual(fresh)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(emitted).toEqual([null, fresh])
  })

  test('getCustomerInfo() preserves cached customerInfo on transient 503 SERVER_ERROR, 429 RATE_LIMITED, and ABORTED', async () => {
    const initial = makeCustomerInfo()
    let mode: '503' | '429' | 'abort' = '503'
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: initial,
      fetch: (async () => {
        if (mode === '503') {
          return jsonResponse({ message: 'Unavailable' }, 503, { 'X-Request-Id': 'req_503' })
        }
        if (mode === '429') {
          return jsonResponse(
            { code: 'RATE_LIMITED', message: 'Slow down', retryable: true, requestId: 'req_429' },
            429,
            { 'Retry-After': '5' },
          )
        }
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      }) as unknown as typeof fetch,
    })

    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'SERVER_ERROR' })
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)

    mode = '429'
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)

    mode = 'abort'
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'ABORTED' })
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
  })

  test('getCustomerInfo(), createPortalSession(), and account checkout() clear cache only on HTTP 401 AUTH_REQUIRED (not 403 AUTH_REQUIRED, 403, 503, or guest checkout)', async () => {
    const initial = makeCustomerInfo()
    let status = 403
    let body: Record<string, unknown> = {
      code: 'AUTH_REQUIRED',
      message: 'CSRF check failed.',
      retryable: false,
      requestId: 'req_csrf_403',
    }
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: initial,
      fetch: (async () => jsonResponse(body, status)) as unknown as typeof fetch,
    })

    const emitted: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => emitted.push(info))

    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    await expect(client.createPortalSession()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    await expect(client.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(emitted).toHaveLength(0)

    body = { code: 'FORBIDDEN', message: 'Forbidden', requestId: 'req_403' }
    await expect(client.createPortalSession()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    status = 503
    body = { message: 'Unavailable', requestId: 'req_503' }
    await expect(client.createPortalSession()).rejects.toMatchObject({ code: 'SERVER_ERROR' })
    status = 401
    body = { code: 'AUTH_REQUIRED', message: 'Session expired.', retryable: false, requestId: 'req_401' }
    await expect(client.checkout(SAMPLE_PKG, { mode: 'guest' })).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    })
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
    expect(emitted).toHaveLength(0)

    await expect(client.createPortalSession()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(client.getCustomerInfoSnapshot()).toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(false)
    expect(emitted).toEqual([null])

    const client2 = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: initial,
      fetch: (async () => jsonResponse(body, 401)) as unknown as typeof fetch,
    })
    const emitted2: Array<CustomerInfo | null> = []
    client2.onCustomerInfoChanged((info) => emitted2.push(info))
    await expect(client2.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(client2.getCustomerInfoSnapshot()).toBeNull()
    expect(emitted2).toEqual([null])
  })
})

describe('backend pending checkout ownership', () => {
  const config = { publicKey: 'pk_pending', session: 'backend', environment: 'sandbox' } as const
  const attempt = makeAttempt('claimable')
  const checkout = { attemptId: attempt.attemptId, url: 'https://checkout.stripe.com/pay' }

  for (const [mode, cached] of [['guest', false], ['guest', true], ['account', true], [undefined, false]] as const) {
    test(`401 during ${mode ?? 'default account'} checkout with ${cached ? 'cached' : 'no'} CustomerInfo`, async () => {
      const client = createAppActor({
        ...config,
        initialCustomerInfo: cached ? makeCustomerInfo() : null,
        async fetch(url, init) {
          if (url.endsWith('/entitlements')) return jsonResponse({ code: 'AUTH_REQUIRED' }, 401)
          return jsonResponse(init?.method === 'POST' ? checkout : attempt)
        },
      })
      await client.checkout(SAMPLE_PKG, { mode })
      expect(client.getPendingCheckoutAttemptId()).toBe(attempt.attemptId)
      await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 })
      expect(client.getCustomerInfoSnapshot()).toBeNull()
      if (mode === 'guest') {
        expect((await client.resumeCheckout()).attemptId).toBe(attempt.attemptId)
      } else {
        expect(client.getPendingCheckoutAttemptId()).toBeNull()
      }
    })
  }

  for (const change of ['switch', 'logout'] as const) {
    test(`backend ${change} discards delayed account checkout and portal URLs but preserves guest checkout`, async () => {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const client = createAppActor({
        ...config,
        initialCustomerInfo: makeCustomerInfo({ appUserId: 'A' }),
        async fetch(url, init) {
          if (url.endsWith('/entitlements')) {
            return change === 'switch'
              ? jsonResponse(makeCustomerInfo({ appUserId: 'B' }))
              : jsonResponse({ code: 'AUTH_REQUIRED' }, 401)
          }
          await gate
          if (url.endsWith('/portal')) return jsonResponse({ url: 'https://example.org/portal/A' })
          const { mode } = JSON.parse(String(init?.body))
          return jsonResponse({ ...checkout, attemptId: mode === 'guest' ? 'guest_id' : 'old_account' })
        },
      })
      const events: string[] = []
      client.onCheckoutEvent(event => events.push(event.attemptId))
      const account = client.checkout(SAMPLE_PKG)
      const portal = client.createPortalSession()
      const guest = client.checkout(SAMPLE_PKG, { mode: 'guest' })
      if (change === 'switch') await client.getCustomerInfo()
      else await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
      release()
      const results = await Promise.allSettled([account, portal, guest])
      expect(results.slice(0, 2)).toEqual([0, 1].map(() => ({
        status: 'rejected', reason: expect.objectContaining({ code: 'ABORTED' }),
      })))
      expect(results[2].status).toBe('fulfilled')
      expect(events).toEqual(['guest_id'])
      expect(client.getPendingCheckoutAttemptId()).toBe('guest_id')
    })
  }

  test('BFF owner rejects a stale URL even when the first snapshot arrives while checkout is in flight', async () => {
    const client = createAppActor({
      ...config,
      async fetch(url) {
        if (url.endsWith('/entitlements')) return jsonResponse(makeCustomerInfo({ appUserId: 'B' }))
        await client.getCustomerInfo()
        return jsonResponse({ ...checkout, appUserId: 'A' })
      },
    })
    await expect(client.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(client.getPendingCheckoutAttemptId()).toBeNull()
    expect(client.getCustomerInfoSnapshot()?.appUserId).toBe('B')
  })

  test('a guest status request survives an account switch during polling', async () => {
    const client = createAppActor({
      ...config, initialCustomerInfo: makeCustomerInfo({ appUserId: 'A' }),
      async fetch(url, init) {
        if (url.endsWith('/entitlements')) return jsonResponse(makeCustomerInfo({ appUserId: 'B' }))
        if (init?.method === 'POST') return jsonResponse(checkout)
        await client.getCustomerInfo()
        return jsonResponse(attempt)
      },
    })
    await client.checkout(SAMPLE_PKG, { mode: 'guest' })
    expect((await client.resumeCheckout()).status).toBe('claimable')
    expect(client.getPendingCheckoutAttemptId()).toBe(attempt.attemptId)
  })

  test('account refresh for the same user does not invalidate checkout or portal', async () => {
    const info = makeCustomerInfo({ appUserId: 'A' })
    const client = createAppActor({
      ...config, initialCustomerInfo: info,
      async fetch(url) {
        if (url.endsWith('/entitlements')) return jsonResponse(info)
        await client.getCustomerInfo()
        return jsonResponse({ ...checkout, appUserId: 'A' })
      },
    })
    expect((await client.checkout(SAMPLE_PKG)).url).toBe(checkout.url)
    expect((await client.createPortalSession()).url).toBe(checkout.url)
  })

  for (const seeded of [true, false]) {
    test(`claimed backend attempt never includes a different customer's snapshot (seeded: ${seeded})`, async () => {
      const client = createAppActor({
        ...config, initialCustomerInfo: seeded ? makeCustomerInfo({ appUserId: 'A' }) : null,
        async fetch(url) {
          if (url.endsWith('/entitlements')) return jsonResponse(makeCustomerInfo({ appUserId: 'B' }))
          return jsonResponse({ ...makeAttempt('claimed'), ...(!seeded && { appUserId: 'A' }) })
        },
      })
      const events: CheckoutEvent[] = []
      client.onCheckoutEvent(event => events.push(event))
      const result = await client.resumeCheckout(attempt.attemptId)
      expect(result.status).toBe('claimed')
      expect(result).not.toHaveProperty('customerInfo')
      expect(result).not.toHaveProperty('appUserId')
      expect(events).toEqual([])
      expect(client.getCustomerInfoSnapshot()?.appUserId).toBe('B')
    })
  }

  test('a late backend account status cannot trigger an entitlement refresh after a switch', async () => {
    let reads = 0
    const client = createAppActor({
      ...config, initialCustomerInfo: makeCustomerInfo({ appUserId: 'A' }),
      async fetch(url) {
        if (url.endsWith('/entitlements')) {
          reads++
          return jsonResponse(makeCustomerInfo({ appUserId: 'B' }))
        }
        await client.getCustomerInfo()
        return jsonResponse(makeAttempt('claimed', { mode: 'account' }))
      },
    })
    await expect(client.resumeCheckout(attempt.attemptId)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(reads).toBe(1)
  })

  test('only a change of account clears the pending ID on a successful refresh', async () => {
    let appUserId = 'user_A'
    const client = createAppActor({
      ...config,
      initialCustomerInfo: makeCustomerInfo({ appUserId }),
      fetch: async url => jsonResponse(url.endsWith('/entitlements') ? makeCustomerInfo({ appUserId }) : checkout),
    })
    await client.checkout(SAMPLE_PKG)
    await client.getCustomerInfo()
    expect(client.getPendingCheckoutAttemptId()).toBe(attempt.attemptId)
    appUserId = 'user_B'
    expect((await client.getCustomerInfo()).appUserId).toBe('user_B')
    expect(client.getPendingCheckoutAttemptId()).toBeNull()
  })
})

describe('onCheckoutEvent()', () => {
  const config = { publicKey: 'pk_events', session: 'backend', environment: 'sandbox' } as const
  const attemptId = 'att_events'
  const checkout = { attemptId, url: 'https://checkout.stripe.com/pay' }

  test('only new attempts start, with safe metadata and isolated listener errors', async () => {
    let reused: boolean | undefined
    const client = createAppActor({
      ...config,
      fetch: async (_, init) => jsonResponse(init?.method === 'POST'
        ? { ...checkout, reused, guestSecret: 'private', sessionId: 'cs_test_123', customerEmail: 'a@b.com' }
        : { ...makeAttempt('claimable', { attemptId }), guestSecret: 'private', portalUrl: 'https://example.com/private' }),
    })
    const events: CheckoutEvent[] = []
    client.onCheckoutEvent(() => { throw new Error('subscriber failed') })
    client.onCheckoutEvent(async () => { throw new Error('async subscriber failed') })
    client.onCheckoutEvent(event => events.push(event))
    await client.checkout(SAMPLE_PKG, { customerEmail: 'a@b.com', idempotencyKey: 'private' })
    reused = true
    await client.checkout(SAMPLE_PKG)
    await client.resumeCheckout()
    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({
      type: 'checkout.started', attemptId, sessionMode: 'backend', reused: false, checkoutSessionId: 'cs_test_123',
    })
    expect(Object.isFrozen(events[0])).toBe(true)
    expect(events[1]).toMatchObject({ type: 'checkout.completed', attemptId, status: { status: 'claimable' } })
    expect(JSON.stringify(events)).not.toContain('private')
  })

  test('independently deduplicates terminal states and allows late payment after expiry', async () => {
    let status: CheckoutAttemptStatus = 'failed'
    const client = createAppActor({
      ...config,
      fetch: async url => jsonResponse(url.endsWith('/entitlements')
        ? makeCustomerInfo({ appUserId: 'user_private', subscriptions: [] })
        : makeAttempt(status, { attemptId })),
    })
    const events: CheckoutEvent[] = []
    client.onCheckoutEvent(event => events.push(event))
    for (status of ['failed', 'expired', 'claimed'] as const) {
      await Promise.all([client.resumeCheckout(attemptId), client.resumeCheckout(attemptId)])
      await client.resumeCheckout(attemptId)
    }
    expect(events.map(event => event.type)).toEqual(['checkout.failed', 'checkout.expired', 'checkout.completed'])
    expect(JSON.stringify(events)).not.toContain('user_private')
    expect(events.map(event => event.type !== 'checkout.started' && event.status.status))
      .toEqual(['failed', 'expired', 'claimed'])
  })

  test('StrictMode cleanup, remount and unsubscribe during delivery respect registration lifetime', async () => {
    const client = createAppActor({ ...config, fetch: async () => jsonResponse(checkout) })
    const calls: string[] = []
    const listener = () => { calls.push('mounted') }
    const unmount = client.onCheckoutEvent(listener)
    unmount()
    const remountCleanup = client.onCheckoutEvent(listener)
    unmount()
    const removeFirst = client.onCheckoutEvent(() => {
      calls.push('first')
      removeSecond()
      client.onCheckoutEvent(second)
    })
    const second = () => { calls.push('second') }
    const removeSecond = client.onCheckoutEvent(second)
    await client.checkout(SAMPLE_PKG)
    expect(calls).toEqual(['mounted', 'first'])
    remountCleanup()
    removeFirst()
    await client.checkout(SAMPLE_PKG)
    expect(calls).toEqual(['mounted', 'first', 'second'])
    client.destroy()
    client.onCheckoutEvent(listener)
    await expect(client.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls).toHaveLength(3)
  })

  test('abort, destroy, validation errors and network timeouts never synthesize terminal events', async () => {
    const events: CheckoutEvent[] = []
    for (const action of ['abort', 'destroy'] as const) {
      const controller = new AbortController()
      const client = createAppActor({
        ...config,
        fetch: async () => {
          if (action === 'abort') controller.abort()
          else client.destroy()
          return jsonResponse(makeAttempt('expired', { attemptId }))
        },
      })
      client.onCheckoutEvent(event => events.push(event))
      await expect(client.resumeCheckout(attemptId, { signal: controller.signal }))
        .rejects.toMatchObject({ code: 'ABORTED' })
    }

    const client = createAppActor({
      ...config, timeoutMs: 100,
      fetch: async () => new Promise<Response>(() => {}),
    })
    client.onCheckoutEvent(event => events.push(event))
    await expect(client.resumeCheckout('buyer@example.com')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(client.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    expect(events).toEqual([])
  })

  test('destroy during customer refresh suppresses completion after the server confirmed claimed', async () => {
    const client = createAppActor({
      ...config,
      fetch: async url => jsonResponse(url.endsWith('/entitlements')
        ? makeCustomerInfo()
        : makeAttempt('claimed', { attemptId })),
    })
    const events: CheckoutEvent[] = []
    client.onCheckoutEvent(event => events.push(event))
    client.onCustomerInfoChanged(() => client.destroy())
    expect((await client.resumeCheckout(attemptId)).status).toBe('claimed')
    expect(events).toEqual([])
  })
})

describe('resumeCheckout() polling, visibility pause, and abort safety', () => {
  for (const code of ['AUTH_REQUIRED', 'INVALID_IDENTITY_TOKEN', 'INVALID_API_KEY']) {
    test(`backend 401 ${code} only clears the snapshot for session failures`, async () => {
      const client = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        initialCustomerInfo: makeCustomerInfo(),
        fetch: async (_, init) => init?.method === 'POST'
          ? jsonResponse({ attemptId: 'att_401', url: 'https://checkout.stripe.com/pay' })
          : jsonResponse({ code }, 401),
      })
      await client.checkout(SAMPLE_PKG)
      const initial = client.getCustomerInfoSnapshot()
      const events: Array<CustomerInfo | null> = []
      client.onCustomerInfoChanged((info) => events.push(info))

      await expect(client.resumeCheckout('att_401')).rejects.toMatchObject({ code, status: 401 })
      expect(client.getCustomerInfoSnapshot()).toBe(code === 'INVALID_API_KEY' ? initial : null)
      expect(client.getPendingCheckoutAttemptId()).toBe(code === 'INVALID_API_KEY' ? 'att_401' : null)
      expect(events).toEqual(code === 'INVALID_API_KEY' ? [] : [null])
    })
  }

  test('stops immediately on claimable, claimed, failed, and expired without calling redemption-link', async () => {
    for (const status of ['claimable', 'claimed', 'failed', 'expired'] as const) {
      const urls: string[] = []
      const updates: CheckoutAttempt[] = []
      const client = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return jsonResponse({ attemptId: 'att_01J9ZK50', url: 'https://checkout.stripe.com/pay' })
          }
          const url = String(input)
          urls.push(url)
          const headers = new Headers(init?.headers)
          expect(init?.method ?? 'GET').toBe('GET')
          expect(init?.credentials).toBe('same-origin')
          expect(headers.get('X-AppActor-CSRF')).toBe('1')
          if (url === '/api/billing/entitlements') {
            return jsonResponse(makeCustomerInfo())
          }
          return jsonResponse(makeAttempt(status))
        }) as typeof fetch,
      })

      await client.checkout(SAMPLE_PKG)
      client.onCheckoutEvent(event => {
        if (event.type === 'checkout.started') return
        updates.push(event.status)
        // @ts-expect-error simulate mutation of a readonly attempt by a JavaScript listener
        event.status.offeringKey = 'mutated_by_listener'
      })
      const result = await client.resumeCheckout(undefined, {})
      expect(Object.isFrozen(updates[0])).toBe(true)
      expect(updates[0].offeringKey).toBe('example_web_sandbox')

      expect(urls).toEqual(
        status === 'claimed'
          ? ['/api/billing/checkout/att_01J9ZK50', '/api/billing/entitlements']
          : ['/api/billing/checkout/att_01J9ZK50'],
      )
      if (status === 'claimed') {
        expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
      }
      expect(result.status).toBe(status)
      expect(client.getPendingCheckoutAttemptId()).toBe(status === 'claimable' ? 'att_01J9ZK50' : null)
      expect(result.offeringKey).toBe('example_web_sandbox')
      expect(updates).toHaveLength(1)
    }
  })

  test('claimable with redemptionEligible: true keeps pendingCheckout across resumeCheckout() without repeating checkout.completed', async () => {
    const attempt = makeAttempt('claimable', { attemptId: 'att_redeem_reload', redemptionEligible: true })
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: async (_, init) => jsonResponse(
        init?.method === 'POST'
          ? { attemptId: attempt.attemptId, url: 'https://checkout.stripe.com/pay' }
          : attempt,
      ),
    })
    const events: CheckoutEvent[] = []
    client.onCheckoutEvent(event => events.push(event))

    await client.checkout(SAMPLE_PKG)
    const first = await client.resumeCheckout()
    expect(first.status).toBe('claimable')
    expect(client.getPendingCheckoutAttemptId()).toBe(attempt.attemptId)

    const second = await client.resumeCheckout()
    expect(second.status).toBe('claimable')
    expect(client.getPendingCheckoutAttemptId()).toBe(attempt.attemptId)
    expect(events.map(event => event.type)).toEqual(['checkout.started', 'checkout.completed'])
  })

  test('claimable with redemptionEligible: false and claimable -> claimed transition clear pendingCheckout', async () => {
    let current = makeAttempt('claimable', { attemptId: 'att_not_eligible', redemptionEligible: false })
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: async (url, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({ attemptId: current.attemptId, url: 'https://checkout.stripe.com/pay' })
        }
        if (url === '/api/billing/entitlements') {
          return jsonResponse(makeCustomerInfo())
        }
        return jsonResponse(current)
      },
    })

    await client.checkout(SAMPLE_PKG)
    expect((await client.resumeCheckout()).redemptionEligible).toBe(false)
    expect(client.getPendingCheckoutAttemptId()).toBeNull()

    current = makeAttempt('claimable', { attemptId: 'att_then_claimed', redemptionEligible: true })
    await client.checkout(SAMPLE_PKG)
    expect((await client.resumeCheckout()).status).toBe('claimable')
    expect(client.getPendingCheckoutAttemptId()).toBe('att_then_claimed')

    current = makeAttempt('claimed', { attemptId: 'att_then_claimed', redemptionEligible: false })
    expect((await client.resumeCheckout()).status).toBe('claimed')
    expect(client.getPendingCheckoutAttemptId()).toBeNull()
  })

  test('enforces incremental [0, 1000, 2000, 4000, 8000] ms sleeps (15000ms cumulative) and returns pending_payment after 5 reads', async () => {
    const delays: number[] = []
    const events: string[] = []
    const realSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      if (ms === DEFAULT_TIMEOUT_MS) {
        return realSetTimeout(fn, ms)
      }
      delays.push(ms ?? 0)
      events.push(`sleep:${ms ?? 0}`)
      return realSetTimeout(fn, 0)
    }) as typeof setTimeout)

    try {
      let count = 0
      const updates: string[] = []
      const client = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: async (_, init) => {
          if (init?.method === 'POST') {
            return jsonResponse({ attemptId: 'att_01J9ZK50', url: 'https://checkout.stripe.com/pay' })
          }
          count += 1
          events.push(`fetch:${count}`)
          return jsonResponse(makeAttempt('pending_payment', { retryAfterMs: 9999 }))
        },
      })

      await client.checkout(SAMPLE_PKG)
      client.onCheckoutEvent(event => {
        if (event.type === 'checkout.pending') updates.push(event.status.status)
      })
      const result = await client.resumeCheckout({})

      const sleepSchedule = [0, ...delays]
      const cumulativeDelayMs = sleepSchedule.reduce((sum, ms) => sum + ms, 0)
      expect(count).toBe(5)
      expect(events[0]).toBe('fetch:1')
      expect(delays).toEqual([1000, 2000, 4000, 8000])
      expect(sleepSchedule).toEqual([0, 1000, 2000, 4000, 8000])
      expect(cumulativeDelayMs).toBe(15000)
      expect(updates).toEqual([
        'pending_payment',
        'pending_payment',
        'pending_payment',
        'pending_payment',
        'pending_payment',
      ])
      expect(result.status).toBe('pending_payment')
      expect(client.getPendingCheckoutAttemptId()).toBe(result.attemptId)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  test('pauses when document.hidden (initial and mid-delay) and always removes visibilitychange listeners', async () => {
    const fakeDoc = installFakeDocument(true)
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
    let fakeNow = 10_000
    const perfSpy = spyOn(globalThis.performance, 'now').mockImplementation(() => fakeNow)
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms === DEFAULT_TIMEOUT_MS) {
        return realSetTimeout(fn, ms)
      }
      const entry = { fn, ms: ms ?? 0, cleared: false }
      scheduled.push(entry)
      return entry as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    const clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(((
      id: ReturnType<typeof setTimeout>,
    ) => {
      if (typeof id === 'object' && id !== null && 'cleared' in id) {
        ;(id as unknown as { cleared: boolean }).cleared = true
        return
      }
      realClearTimeout(id)
    }) as typeof clearTimeout)

    try {
      let calls = 0
      const client = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => {
          calls += 1
          return jsonResponse(
            makeAttempt(calls === 1 ? 'pending_payment' : 'claimable', { attemptId: 'att_vis' }),
          )
        }) as unknown as typeof fetch,
      })

      const pollPromise = client.resumeCheckout('att_vis')
      // Still hidden at t=0: zero requests issued, waiting on visibilitychange
      await Promise.resolve()
      expect(calls).toBe(0)
      expect(fakeDoc.listenerCount()).toBe(1)

      // Tab becomes visible -> GET #1 runs immediately, schedules 1000ms wait
      fakeDoc.setHidden(false)
      for (let i = 0; i < 12 && scheduled.length === 0; i += 1) {
        await Promise.resolve()
      }
      expect(calls).toBe(1)
      expect(scheduled).toHaveLength(1)
      expect(scheduled[0].ms).toBe(1000)

      // Tab hides after 400ms -> timer cleared, remaining = 600ms
      fakeNow = 10_400
      fakeDoc.setHidden(true)
      expect(scheduled[0].cleared).toBe(true)

      // Tab becomes visible again -> resumes with remaining 600ms
      fakeNow = 15_000
      fakeDoc.setHidden(false)
      expect(scheduled).toHaveLength(2)
      expect(scheduled[1].ms).toBe(600)

      scheduled[1].fn()
      const finalAttempt = await pollPromise
      expect(calls).toBe(2)
      expect(finalAttempt.status).toBe('claimable')
      expect(fakeDoc.listenerCount()).toBe(0)
    } finally {
      perfSpy.mockRestore()
      timeoutSpy.mockRestore()
      clearSpy.mockRestore()
      fakeDoc.restore()
    }
  })

  test('destroy() and AbortSignal stop polling mid-wait with ABORTED and leak zero listeners', async () => {
    const fakeDoc = installFakeDocument(false)
    let pendingTimer: (() => void) | undefined
    let cleared = false
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms === DEFAULT_TIMEOUT_MS) {
        return realSetTimeout(fn, ms)
      }
      pendingTimer = fn
      return 42 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    const clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(((
      id: ReturnType<typeof setTimeout>,
    ) => {
      if ((id as unknown) === 42) {
        cleared = true
        return
      }
      realClearTimeout(id)
    }) as typeof clearTimeout)

    try {
      // 1. destroy() during sleeping wait
      let callsA = 0
      const clientA = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => {
          callsA += 1
          return jsonResponse(makeAttempt('pending_payment', { attemptId: 'att_destroy' }))
        }) as unknown as typeof fetch,
      })

      const pollA = clientA.resumeCheckout('att_destroy')
      for (let i = 0; i < 12 && pendingTimer === undefined; i += 1) {
        await Promise.resolve()
      }
      expect(callsA).toBe(1)
      expect(pendingTimer).toBeDefined()
      expect(fakeDoc.listenerCount()).toBe(1)

      clientA.destroy()
      await expect(pollA).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
      expect(cleared).toBe(true)
      expect(fakeDoc.listenerCount()).toBe(0)

      // 2. AbortSignal while paused on document.hidden
      fakeDoc.setHidden(true)
      let callsB = 0
      const controller = new AbortController()
      const coreB = createClientCore(
        validateConfig({
          publicKey: 'pk_sandbox_123',
          environment: 'sandbox',
          session: 'backend',
          fetch: (async () => {
            callsB += 1
            return jsonResponse(makeAttempt('pending_payment', { attemptId: 'att_abort' }))
          }) as unknown as typeof fetch,
        }),
      )

      const pollB = resumeCheckoutAttempt(coreB, 'att_abort', { signal: controller.signal })
      await Promise.resolve()
      expect(callsB).toBe(0)
      expect(fakeDoc.listenerCount()).toBe(1)

      controller.abort()
      await expect(pollB).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
      expect(fakeDoc.listenerCount()).toBe(0)
    } finally {
      timeoutSpy.mockRestore()
      clearSpy.mockRestore()
      fakeDoc.restore()
    }
  })

  test('destroy() inside checkout.pending stops further polling immediately with ABORTED', async () => {
    let calls = 0
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () => {
        calls += 1
        return jsonResponse(makeAttempt('pending_payment', { attemptId: 'att_pending_destroy' }))
      }) as unknown as typeof fetch,
    })

    const events: string[] = []
    client.onCheckoutEvent(event => {
      events.push(event.type)
      client.destroy()
    })
    client.onCheckoutEvent(() => events.push('after destroy'))
    await expect(client.resumeCheckout('att_pending_destroy')).rejects.toMatchObject({
      code: 'ABORTED', retryable: false,
    })
    expect(events).toEqual(['checkout.pending'])
    expect(calls).toBe(1)
  })
})

describe('canonical error passthrough', () => {
  test('passes through all 7 contract errors intact from BFF responses', async () => {
    const cases: Array<{
      name: string
      status: number
      body: Record<string, unknown>
      headers?: Record<string, string>
      invoke: (client: BackendAppActorClient) => Promise<unknown>
      expected: {
        code: string
        retryable: boolean
        details?: Record<string, unknown>
      }
    }> = [
      {
        name: 'OFFER_CHANGED',
        status: 409,
        body: {
          code: 'OFFER_CHANGED',
          message: 'Package price changed.',
          retryable: false,
          requestId: 'req_offer_changed',
          details: { offeringKey: 'example_web_sandbox', packageKey: 'yearly' },
        },
        invoke: (c) => c.checkout(SAMPLE_PKG),
        expected: {
          code: 'OFFER_CHANGED',
          retryable: false,
          details: { offeringKey: 'example_web_sandbox', packageKey: 'yearly' },
        },
      },
      {
        name: 'ALREADY_ENTITLED',
        status: 409,
        body: {
          code: 'ALREADY_ENTITLED',
          message: 'User already holds premium.',
          retryable: false,
          requestId: 'req_entitled',
        },
        invoke: (c) => c.checkout(SAMPLE_PKG),
        expected: { code: 'ALREADY_ENTITLED', retryable: false },
      },
      {
        name: 'AMBIGUOUS_SUBSCRIPTION',
        status: 409,
        body: {
          code: 'AMBIGUOUS_SUBSCRIPTION',
          message: 'Specify subscriptionId.',
          retryable: false,
          requestId: 'req_ambig',
          details: { subscriptionIds: ['sub_1QabcXYZ123', 'sub_1QdefUVW456'] },
        },
        invoke: (c) => c.createPortalSession(),
        expected: {
          code: 'AMBIGUOUS_SUBSCRIPTION',
          retryable: false,
          details: { subscriptionIds: ['sub_1QabcXYZ123', 'sub_1QdefUVW456'] },
        },
      },
      {
        name: 'INVALID_ENVIRONMENT',
        status: 400,
        body: {
          code: 'INVALID_ENVIRONMENT',
          message: 'Environment mismatch.',
          retryable: false,
          requestId: 'req_env',
        },
        invoke: (c) => c.getCustomerInfo(),
        expected: { code: 'INVALID_ENVIRONMENT', retryable: false },
      },
      {
        name: 'LINK_EXPIRED',
        status: 410,
        body: {
          code: 'LINK_EXPIRED',
          message: 'Redemption link expired.',
          retryable: false,
          requestId: 'req_expired',
        },
        invoke: (c) => c.createRedemptionLink('att_1'),
        expected: { code: 'LINK_EXPIRED', retryable: false },
      },
      {
        name: 'PAYMENT_NOT_CONFIRMED',
        status: 409,
        body: {
          code: 'PAYMENT_NOT_CONFIRMED',
          message: 'Initial invoice not paid yet.',
          retryable: true,
          requestId: 'req_unpaid',
        },
        invoke: (c) => c.createRedemptionLink('att_1'),
        expected: { code: 'PAYMENT_NOT_CONFIRMED', retryable: true },
      },
      {
        name: 'RATE_LIMITED 429',
        status: 429,
        headers: { 'Retry-After': '23' },
        body: {
          code: 'RATE_LIMITED',
          message: 'Too many requests.',
          retryable: true,
          requestId: 'req_429',
        },
        invoke: (c) => c.resumeCheckout('att_1'),
        expected: {
          code: 'RATE_LIMITED',
          retryable: true,
          details: { retryAfterSeconds: 23 },
        },
      },
    ]

    const realSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => realSetTimeout(fn, ms === DEFAULT_TIMEOUT_MS ? ms : 0)) as typeof setTimeout)

    try {
      for (const tc of cases) {
        const client = createAppActor({
          publicKey: 'pk_sandbox_123',
          environment: 'sandbox',
          session: 'backend',
          fetch: (async () => jsonResponse(tc.body, tc.status, tc.headers)) as unknown as typeof fetch,
        })

        try {
          await tc.invoke(client)
          throw new Error(`Expected ${tc.name} to throw`)
        } catch (err) {
          expect(isAppActorError(err)).toBe(true)
          const appErr = err as AppActorError
          expect(appErr.code).toBe(tc.expected.code as AppActorError['code'])
          expect(appErr.retryable).toBe(tc.expected.retryable)
          if (tc.expected.details) {
            expect(appErr.details).toEqual(tc.expected.details)
          }
        }
      }
    } finally {
      timeoutSpy.mockRestore()
    }
  })
})

describe('backend guest claimed skip, 404 cleanup, clearPendingCheckout(), and stripeSessionStatus', () => {
  test('skips /entitlements on claimed backend guest checkouts via storedMode or server mode, and avoids 401 snapshot wipe', async () => {
    // 1. storedMode === 'guest' with server omitting `mode`
    const urls1: string[] = []
    const client1 = createAppActor({
      publicKey: 'pk_guest_skip_1',
      environment: 'sandbox',
      session: 'backend',
      fetch: async (input, init) => {
        const url = String(input)
        urls1.push(url)
        if (init?.method === 'POST') {
          return jsonResponse({ attemptId: 'att_guest_stored', url: 'https://checkout.stripe.com/pay' })
        }
        return jsonResponse(makeAttempt('claimed', { attemptId: 'att_guest_stored', redemptionEligible: false }))
      },
    })
    await client1.checkout(SAMPLE_PKG, { mode: 'guest' })
    const res1 = await client1.resumeCheckout()
    expect(res1.status).toBe('claimed')
    expect(res1.customerInfo).toBeUndefined()
    expect(urls1).toEqual(['/api/billing/checkout', '/api/billing/checkout/att_guest_stored'])
    expect(client1.getPendingCheckoutAttemptId()).toBeNull()

    // 2. storedMode undefined (explicit attemptId) with server returning mode: 'guest'
    const urls2: string[] = []
    const client2 = createAppActor({
      publicKey: 'pk_guest_skip_2',
      environment: 'sandbox',
      session: 'backend',
      fetch: async (input) => {
        const url = String(input)
        urls2.push(url)
        return jsonResponse(
          makeAttempt('claimed', {
            attemptId: 'att_guest_server',
            mode: 'guest',
            redemptionEligible: false,
          }),
        )
      },
    })
    const res2 = await client2.resumeCheckout('att_guest_server')
    expect(res2.status).toBe('claimed')
    expect(res2.mode).toBe('guest')
    expect(res2.customerInfo).toBeUndefined()
    expect(urls2).toEqual(['/api/billing/checkout/att_guest_server'])

    // 3. storedMode === 'guest' receiving 401 AUTH_REQUIRED preserves cached account CustomerInfo
    const initial = makeCustomerInfo()
    const client3 = createAppActor({
      publicKey: 'pk_guest_401_keep',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: initial,
      fetch: async (_, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({ attemptId: 'att_guest_401', url: 'https://checkout.stripe.com/pay' })
        }
        return jsonResponse({ code: 'AUTH_REQUIRED', message: 'Guest cookie missing' }, 401)
      },
    })
    await client3.checkout(SAMPLE_PKG, { mode: 'guest' })
    await expect(client3.resumeCheckout()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 })
    expect(client3.getCustomerInfoSnapshot()).toEqual(initial)
    expect(client3.getPendingCheckoutAttemptId()).toBe('att_guest_401')
  })

  test('resumeCheckout() clears matching pendingCheckout on 404 NOT_FOUND but preserves it for a different explicit attemptId', async () => {
    const client = createAppActor({
      publicKey: 'pk_404_cleanup',
      environment: 'sandbox',
      session: 'backend',
      fetch: async (input, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({ attemptId: 'att_stored_1', url: 'https://checkout.stripe.com/pay' })
        }
        return jsonResponse({ code: 'NOT_FOUND', message: `Missing ${String(input)}` }, 404)
      },
    })

    await client.checkout(SAMPLE_PKG)
    expect(client.getPendingCheckoutAttemptId()).toBe('att_stored_1')

    // Explicit foreign ID returning 404 must NOT clear stored pending ID
    await expect(client.resumeCheckout('att_foreign_404')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    })
    expect(client.getPendingCheckoutAttemptId()).toBe('att_stored_1')

    // Matching stored ID returning 404 MUST clear pending ID
    await expect(client.resumeCheckout()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    })
    expect(client.getPendingCheckoutAttemptId()).toBeNull()
  })

  test('resumeCheckout() clears pendingCheckout on structured JSON 404 NOT_FOUND and preserves it on proxy/CDN HTML or codeless 404', async () => {
    let responseMode: 'html' | 'codeless-json' | 'json-not-found' = 'html'
    const client = createAppActor({
      publicKey: 'pk_404_proxy_guard',
      environment: 'sandbox',
      session: 'backend',
      fetch: async (_input, init) => {
        if (init?.method === 'POST') {
          return jsonResponse({ attemptId: 'att_proxy_guard', url: 'https://checkout.stripe.com/pay' })
        }
        if (responseMode === 'html') {
          return new Response('<html><body>404 Not Found</body></html>', {
            status: 404,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        if (responseMode === 'codeless-json') {
          return jsonResponse({ message: 'Not Found' }, 404)
        }
        return jsonResponse(
          { code: 'NOT_FOUND', message: 'Checkout session attempt not found.' },
          404,
        )
      },
    })

    await client.checkout(SAMPLE_PKG)
    expect(client.getPendingCheckoutAttemptId()).toBe('att_proxy_guard')

    // (b) Proxy/CDN HTML 404 without JSON body must NOT clear pendingCheckout
    await expect(client.resumeCheckout()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    })
    expect(client.getPendingCheckoutAttemptId()).toBe('att_proxy_guard')

    // Codeless JSON 404 must NOT clear pendingCheckout
    responseMode = 'codeless-json'
    await expect(client.resumeCheckout()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    })
    expect(client.getPendingCheckoutAttemptId()).toBe('att_proxy_guard')

    // (a) Structured server JSON 404 NOT_FOUND clears matching pendingCheckout
    responseMode = 'json-not-found'
    await expect(client.resumeCheckout()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
      message: 'Checkout session attempt not found.',
    })
    expect(client.getPendingCheckoutAttemptId()).toBeNull()
  })

  test('clearPendingCheckout() clears pending ID, is idempotent, and is a no-op after destroy()', async () => {
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    }
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: {} })
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: {} })
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: fakeStorage })

    try {
      const config = {
        publicKey: 'pk_clear_pending',
        environment: 'sandbox' as const,
        session: 'backend' as const,
        fetch: async () => jsonResponse({ attemptId: 'att_clear_1', url: 'https://checkout.stripe.com/pay' }),
      }
      const clientA = createAppActor(config)
      await clientA.checkout(SAMPLE_PKG)
      expect(clientA.getPendingCheckoutAttemptId()).toBe('att_clear_1')

      clientA.clearPendingCheckout()
      expect(clientA.getPendingCheckoutAttemptId()).toBeNull()
      clientA.clearPendingCheckout()
      expect(clientA.getPendingCheckoutAttemptId()).toBeNull()

      const clientB = createAppActor(config)
      await clientB.checkout(SAMPLE_PKG)
      expect(clientB.getPendingCheckoutAttemptId()).toBe('att_clear_1')

      clientA.destroy()
      clientA.clearPendingCheckout()
      // Destroyed clientA must not wipe active clientB's tab storage
      expect(clientB.getPendingCheckoutAttemptId()).toBe('att_clear_1')
      clientB.destroy()
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
      else delete (globalThis as { window?: unknown }).window
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc)
      else delete (globalThis as { document?: unknown }).document
      if (prevStorage) Object.defineProperty(globalThis, 'sessionStorage', prevStorage)
      else delete (globalThis as { sessionStorage?: unknown }).sessionStorage
    }
  })

  test('propagates stripeSessionStatus (open | complete | expired) and mode on status results and checkout events', async () => {
    const realSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => realSetTimeout(fn, ms === DEFAULT_TIMEOUT_MS ? ms : 0)) as typeof setTimeout)

    try {
      const cases = [
        { status: 'pending_payment' as const, stripeSessionStatus: 'open' as const, mode: 'guest' as const, expectedEvent: 'checkout.pending' as const },
        { status: 'claimable' as const, stripeSessionStatus: 'complete' as const, mode: 'guest' as const, expectedEvent: 'checkout.completed' as const },
        { status: 'expired' as const, stripeSessionStatus: 'expired' as const, mode: 'account' as const, expectedEvent: 'checkout.expired' as const },
      ]

      for (const tc of cases) {
        const events: CheckoutEvent[] = []
        const client = createAppActor({
          publicKey: `pk_sss_${tc.stripeSessionStatus}`,
          environment: 'sandbox',
          session: 'backend',
          fetch: async () =>
            jsonResponse(
              makeAttempt(tc.status, {
                attemptId: `att_sss_${tc.stripeSessionStatus}`,
                mode: tc.mode,
                stripeSessionStatus: tc.stripeSessionStatus,
              }),
            ),
        })
        client.onCheckoutEvent((ev) => events.push(ev))
        const result = await client.resumeCheckout(`att_sss_${tc.stripeSessionStatus}`)
        expect(result.stripeSessionStatus).toBe(tc.stripeSessionStatus)
        expect(result.mode).toBe(tc.mode)
        expect(events.length).toBeGreaterThanOrEqual(1)
        const ev = events[0]
        expect(ev.type).toBe(tc.expectedEvent)
        if (ev.type !== 'checkout.started') {
          expect(ev.status.stripeSessionStatus).toBe(tc.stripeSessionStatus)
          expect(ev.status.mode).toBe(tc.mode)
        }
      }

      // Unknown/unrecognized values (including legacy Stripe mode strings) are safely omitted
      const unknownEvents: CheckoutEvent[] = []
      const unknownClient = createAppActor({
        publicKey: 'pk_sss_unknown',
        environment: 'sandbox',
        session: 'backend',
        fetch: async () =>
          jsonResponse({
            ...makeAttempt('pending_payment'),
            mode: 'subscription',
            stripeSessionStatus: 'unknown',
          }),
      })
      unknownClient.onCheckoutEvent((ev) => unknownEvents.push(ev))
      const unknownResult = await unknownClient.resumeCheckout('att_01J9ZK50')
      expect('mode' in unknownResult).toBe(false)
      expect('stripeSessionStatus' in unknownResult).toBe(false)
      const unknownEv = unknownEvents[0]
      expect(unknownEv.type).toBe('checkout.pending')
      if (unknownEv.type !== 'checkout.started') {
        expect('mode' in unknownEv.status).toBe(false)
        expect('stripeSessionStatus' in unknownEv.status).toBe(false)
      }
    } finally {
      timeoutSpy.mockRestore()
    }
  })
})
