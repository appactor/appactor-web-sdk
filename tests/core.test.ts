import { describe, expect, expectTypeOf, test } from 'bun:test'
import { validateConfig } from '../src/config.js'
import { AppActorError, isAppActorError } from '../src/errors.js'
import {
  normalizeErrorResponse,
  normalizeThrownError,
} from '../src/internal/error-utils.js'
import { createAppActor, readUtmParams } from '../src/index.js'
import { createClientCore } from '../src/internal/core.js'
import { createHttpTransport } from '../src/internal/http.js'
import type { AppActorErrorShape, CustomerInfo } from '../src/types.js'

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
        subscriptionId: 'sub_123',
        stripeCustomerId: 'cus_123',
        store: 'stripe',
        canManage: true,
        expiresAt: '2027-12-27T21:15:00.000Z',
        willRenew: true,
      },
    ],
    ...overrides,
  }
}

describe('SSR / zero module-import side effects', () => {
  test('importing @appactor/web does not touch window, document, localStorage, timers, or fetch', () => {
    const script = `
      const forbidden = ['window', 'document', 'localStorage', 'fetch', 'setTimeout', 'setInterval'];
      for (const name of forbidden) {
        Object.defineProperty(globalThis, name, {
          configurable: true,
          get() {
            throw new Error('Unexpected global access during import: ' + name);
          },
        });
      }
      const mod = await import('./src/index.ts');
      if (
        typeof mod.createAppActor !== 'function' ||
        typeof mod.AppActorError !== 'function' ||
        typeof mod.formatPackagePrice !== 'function' ||
        typeof mod.readUtmParams !== 'function'
      ) {
        throw new Error('Missing expected exports');
      }
      if (mod.readUtmParams('?utm_source=test') === undefined) {
        throw new Error('readUtmParams failed in SSR');
      }
      console.log('SSR_OK');
    `
    const proc = Bun.spawnSync({
      cmd: ['bun', '-e', script],
      cwd: new URL('..', import.meta.url).pathname,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(proc.exitCode).toBe(0)
    expect(proc.stdout.toString().trim()).toBe('SSR_OK')
  })
})

describe('config validation', () => {
  test('normalizes valid config and accepts loopback HTTP for local sandbox dev', () => {
    const cfg = validateConfig({
      publicKey: 'pk_sandbox_123456',
      environment: 'sandbox',
      session: 'backend',
      basePath: '/api/billing/',
      apiBaseUrl: 'http://app.localhost:19418/',
    })
    expect(cfg.basePath).toBe('/api/billing')
    expect(cfg.apiBaseUrl).toBe('http://app.localhost:19418')
    expect(cfg.customFetch).toBeUndefined()
  })

  test('rejects invalid publicKey, environment, apiBaseUrl, basePath, and mismatched initial snapshots', () => {
    expect(() =>
      createAppActor({ publicKey: 'sk_live_secret', environment: 'production', session: 'backend' }),
    ).toThrow(AppActorError)

    try {
      createAppActor({
        publicKey: 'pk_prod_123',
        environment: 'staging' as 'production',
        session: 'backend',
      })
      throw new Error('should have thrown')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      expect((err as AppActorError).code).toBe('INVALID_ENVIRONMENT')
    }

    expect(() =>
      createAppActor({
        publicKey: 'pk_prod_123',
        environment: 'production',
        session: 'backend',
        apiBaseUrl: 'http://api.example.com',
      }),
    ).toThrow(AppActorError)

    expect(() =>
      createAppActor({
        publicKey: 'pk_prod_123',
        environment: 'production',
        session: 'backend',
        basePath: '//evil.example.com/api',
      }),
    ).toThrow(AppActorError)

    expect(() =>
      createAppActor({
        publicKey: 'pk_prod_123',
        environment: 'production',
        session: 'backend',
        initialCustomerInfo: makeCustomerInfo({ environment: 'sandbox' }),
      }),
    ).toThrow(AppActorError)

    for (const badKey of ['pk_café', 'pk_abc\x00def', 'pk_abc\ndef', 'pk_abc def', 'pk_abc\x7f']) {
      expect(() =>
        createAppActor({ publicKey: badKey, environment: 'sandbox', session: 'backend' }),
      ).toThrow(AppActorError)
    }
  })

  test('cleans up active AbortController when Headers construction throws', async () => {
    const activeControllers = new Set<AbortController>()
    const transport = createHttpTransport({
      activeControllers,
      getEpoch: () => 0,
      isDestroyed: () => false,
    })

    await expect(
      transport.requestRaw({
        url: 'https://api.example.com/test',
        headers: { 'X-Bad': 'value-\u0100' },
      }),
    ).rejects.toBeInstanceOf(AppActorError)
    expect(activeControllers.size).toBe(0)
  })
})

describe('multi-instance isolation', () => {
  test('two instances share zero state and destroying one does not affect the other', async () => {
    const prodInfo = makeCustomerInfo({ environment: 'production', accessStatus: 'active' })
    const sandboxInfo = makeCustomerInfo({ environment: 'sandbox', accessStatus: 'inactive', entitlements: [] })

    const clientA = createAppActor({
      publicKey: 'pk_live_aaa',
      environment: 'production',
      session: 'backend',
      initialCustomerInfo: prodInfo,
    })
    const clientB = createAppActor({
      publicKey: 'pk_sandbox_bbb',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: sandboxInfo,
    })

    const callsA: Array<CustomerInfo | null> = []
    const callsB: Array<CustomerInfo | null> = []
    clientA.onCustomerInfoChanged((info) => callsA.push(info))
    clientB.onCustomerInfoChanged((info) => callsB.push(info))

    expect(clientA.hasEntitlement('premium')).toBe(true)
    expect(clientB.hasEntitlement('premium')).toBe(false)
    expect(clientA.getCustomerInfoSnapshot()?.environment).toBe('production')
    expect(clientB.getCustomerInfoSnapshot()?.environment).toBe('sandbox')

    clientA.destroy()
    await expect(clientA.getOfferings()).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
    expect(clientB.hasEntitlement('premium')).toBe(false)
    expect(clientB.getCustomerInfoSnapshot()?.environment).toBe('sandbox')
    expect(callsA).toHaveLength(0)
    expect(callsB).toHaveLength(0)
  })
})

describe('AbortSignal, epoch cancellation, and destroy()', () => {
  test('destroy() aborts active request with ABORTED and suppresses stale snapshot/listeners', async () => {
    const captured: { csrf: string | null; aborted: boolean } = { csrf: null, aborted: false }
    let resolveFetch!: (res: Response) => void

    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.csrf = new Headers(init?.headers).get('X-AppActor-CSRF')
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve
        init?.signal?.addEventListener('abort', () => {
          captured.aborted = true
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        })
      })
    }) as typeof fetch

    const core = createClientCore(
      validateConfig({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: mockFetch,
      }),
    )

    const emitted: Array<CustomerInfo | null> = []
    core.onCustomerInfoChanged((info) => emitted.push(info))

    const requestEpoch = core.getEpoch()
    const pending = core.http.requestJson<CustomerInfo>({
      url: '/api/billing/entitlements',
      csrf: true,
    })

    // Ensure fetch started before destroying
    await Promise.resolve()
    core.destroy()

    await expect(pending).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
    })
    expect(captured.csrf).toBe('1')
    expect(captured.aborted).toBe(true)

    // Even if a stale response resolves late, commitCustomerInfo drops it
    resolveFetch?.(new Response(JSON.stringify(makeCustomerInfo()), { status: 200 }))
    expect(core.commitCustomerInfo(makeCustomerInfo(), requestEpoch, core.nextCustomerInfoSeq())).toBe(false)
    expect(core.getCustomerInfoSnapshot()).toBeNull()
    expect(emitted).toHaveLength(0)
  })

  test('caller AbortSignal cancels request and epoch advance discards stale responses', async () => {
    let resolveStale!: (res: Response) => void
    const mockFetch = (async () =>
      new Promise<Response>((resolve) => {
        resolveStale = resolve
      })) as unknown as typeof fetch

    const core = createClientCore(
      validateConfig({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: mockFetch,
      }),
    )

    const emitted: Array<CustomerInfo | null> = []
    core.onCustomerInfoChanged((info) => emitted.push(info))

    const staleEpoch = core.getEpoch()
    const staleReq = core.http.requestJson<CustomerInfo>({ url: '/api/billing/entitlements' })
    await Promise.resolve()
    core.advanceEpoch()
    resolveStale(new Response(JSON.stringify(makeCustomerInfo()), { status: 200 }))

    await expect(staleReq).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
    expect(core.commitCustomerInfo(makeCustomerInfo(), staleEpoch, core.nextCustomerInfoSeq())).toBe(false)
    expect(emitted).toHaveLength(0)

    const controller = new AbortController()
    controller.abort()
    await expect(
      core.http.requestJson({ url: '/api/billing/entitlements', signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED', retryable: false })
  })
})

describe('error normalization', () => {
  test('uses null for missing request IDs and preserves real header or payload IDs', async () => {
    expectTypeOf<AppActorError['requestId']>().toEqualTypeOf<string | null>()
    expectTypeOf<AppActorErrorShape['requestId']>().toEqualTypeOf<string | null>()
    expect(normalizeThrownError(new TypeError('Offline')).toJSON().requestId).toBeNull()
    expect(normalizeErrorResponse(404, undefined)).toMatchObject({ code: 'NOT_FOUND', requestId: null })
    expect(normalizeErrorResponse(409, { requestId: 'req_body' }).requestId).toBe('req_body')
    const headers = new Headers({ 'X-Request-Id': 'req_header' })
    expect(normalizeErrorResponse(500, { requestId: '' }, headers).requestId).toBe('req_header')

    const client = createAppActor({ publicKey: 'pk_sandbox_test', environment: 'sandbox', session: 'backend' })
    await expect(client.resumeCheckout('')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', requestId: null })
    client.destroy()
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'ABORTED', requestId: null })
  })

  test('maps upstream status codes without losing diagnostics', () => {
    for (const [status, upstreamCode, code] of [
      [401, 'AUTH_ERROR', 'INVALID_API_KEY'],
      [409, 'PRODUCT_NOT_CONFIGURED', 'CONFLICT'],
      [429, 'RATE_LIMIT_EXCEEDED', 'RATE_LIMITED'],
      [500, 'INTERNAL_ERROR', 'SERVER_ERROR'],
      [503, 'TEMPORARY_UNAVAILABLE', 'SERVER_ERROR'],
    ] as const) {
      const err = normalizeErrorResponse(status, { error: { code: upstreamCode } })
      expect(err).toMatchObject({ code, status, retryable: status >= 429, details: { upstreamCode } })
    }
  })

  test('parses raw API public-key error with stringified JSON details and plain validation text', () => {
    const jsonDetailsErr = normalizeErrorResponse(
      409,
      {
        error: {
          code: 'OFFER_CHANGED',
          message: 'Offer changed',
          details: JSON.stringify({ offeringKey: 'example_web_sandbox', packageKey: 'yearly' }),
        },
        requestId: 'req_json_1',
      },
    )
    expect(jsonDetailsErr.code).toBe('OFFER_CHANGED')
    expect(jsonDetailsErr.retryable).toBe(false)
    expect(jsonDetailsErr.requestId).toBe('req_json_1')
    expect(jsonDetailsErr.details).toEqual({
      offeringKey: 'example_web_sandbox',
      packageKey: 'yearly',
    })
    expect(jsonDetailsErr.status).toBe(409)
    expect(jsonDetailsErr.toJSON()).toEqual({
      code: 'OFFER_CHANGED',
      message: 'Offer changed',
      retryable: false,
      requestId: 'req_json_1',
      status: 409,
      details: { offeringKey: 'example_web_sandbox', packageKey: 'yearly' },
    })

    const textDetailsErr = normalizeErrorResponse(400, {
      error: {
        code: 'SOME_UNKNOWN_4XX',
        message: 'Bad input',
        details: 'email: invalid email; name: required',
      },
      requestId: 'req_txt_1',
    })
    expect(textDetailsErr.code).toBe('VALIDATION_ERROR')
    expect(textDetailsErr.details).toEqual({
      raw: 'email: invalid email; name: required',
      upstreamCode: 'SOME_UNKNOWN_4XX',
      status: 400,
    })
  })

  test('normalizes BFF error shape, 429 Retry-After, 5xx, and thrown network failures', () => {
    const bffErr = normalizeErrorResponse(409, {
      code: 'PAYMENT_NOT_CONFIRMED',
      message: 'Awaiting paid invoice.',
      retryable: true,
      requestId: 'req_bff_1',
      details: { attemptId: 'att_1' },
    })
    expect(bffErr.code).toBe('PAYMENT_NOT_CONFIRMED')
    expect(bffErr.retryable).toBe(true)
    expect(bffErr.details).toEqual({ attemptId: 'att_1' })

    const rateLimited = normalizeErrorResponse(
      429,
      { code: 'RATE_LIMITED', message: 'Too many requests', requestId: 'req_429' },
      new Headers({ 'Retry-After': '17' }),
    )
    expect(rateLimited.code).toBe('RATE_LIMITED')
    expect(rateLimited.retryable).toBe(true)
    expect(rateLimited.details).toEqual({ retryAfterSeconds: 17 })

    const crossOriginApi429 = normalizeErrorResponse(429, {
      error: { code: 'RATE_LIMITED', message: 'Slow down', retryAfterSeconds: 42 },
      requestId: 'req_429_api',
    })
    expect(crossOriginApi429.details).toEqual({ retryAfterSeconds: 42 })

    const crossOriginEnvelope429 = normalizeErrorResponse(429, {
      error: { code: 'RATE_LIMITED', message: 'Slow down' },
      retryAfterSeconds: 30,
      requestId: 'req_429_env',
    })
    expect(crossOriginEnvelope429.details).toEqual({ retryAfterSeconds: 30 })

    const detailWins429 = normalizeErrorResponse(
      429,
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Slow down',
          retryAfterSeconds: 42,
          details: { retryAfterSeconds: 12 },
        },
        requestId: 'req_429_det',
      },
      new Headers({ 'Retry-After': '99' }),
    )
    expect(detailWins429.details).toEqual({ retryAfterSeconds: 12 })

    const gatewayErr = normalizeErrorResponse(503, undefined, new Headers({ 'X-Request-Id': 'req_503' }))
    expect(gatewayErr.code).toBe('SERVER_ERROR')
    expect(gatewayErr.retryable).toBe(true)
    expect(gatewayErr.requestId).toBe('req_503')

    const causeErr = new TypeError('Failed to fetch')
    const netErr = normalizeThrownError(causeErr, 'req_net')
    expect(netErr.code).toBe('NETWORK_ERROR')
    expect(netErr.retryable).toBe(true)
    expect(netErr.requestId).toBe('req_net')
    expect(netErr.cause).toBe(causeErr)
    expect(Object.keys(netErr)).not.toContain('cause')

    // Cross-realm brand check keeps toJSON() and Object.keys() clean
    const brand = Symbol.for('appactor.web.AppActorError')
    const fakeCrossRealm = Object.defineProperty(new Error('cross-realm'), brand, { value: true })
    expect(fakeCrossRealm instanceof AppActorError).toBe(false)
    expect(isAppActorError(fakeCrossRealm)).toBe(true)
    expect(isAppActorError(new Error('plain'))).toBe(false)
    expect(Object.keys(netErr.toJSON())).toEqual(['code', 'message', 'retryable', 'requestId'])
    expect(Object.prototype.propertyIsEnumerable.call(netErr, brand)).toBe(false)
    expect(Object.prototype.propertyIsEnumerable.call(netErr, 'cause')).toBe(false)
    expect(normalizeThrownError(fakeCrossRealm, 'req_unused')).toBe(fakeCrossRealm as AppActorError)
  })
})

describe('readUtmParams()', () => {
  test('reads, trims, omits empty values, caps at 200 chars, and returns undefined when absent', () => {
    expect(readUtmParams('')).toBeUndefined()
    expect(readUtmParams('?foo=bar&utm_source=%20%20&utm_medium=')).toBeUndefined()
    expect(
      readUtmParams('?utm_source=%20google%20&utm_medium=cpc&utm_campaign=launch&utm_content=%20&utm_term=watch&other=1'),
    ).toEqual({
      source: 'google',
      medium: 'cpc',
      campaign: 'launch',
      term: 'watch',
    })
    expect(readUtmParams(`?utm_campaign=${'a'.repeat(250)}`)).toEqual({
      campaign: 'a'.repeat(200),
    })
    expect(readUtmParams(`?utm_content=${'a'.repeat(199)}${encodeURIComponent('😀')}`)).toEqual({
      content: 'a'.repeat(199),
    })
    expect(readUtmParams()).toBeUndefined()
  })
})

describe('snapshot, listener, and hasEntitlement', () => {
  test('emits on change, suppresses duplicates, supports unsubscribe, and handles unknown accessStatus', () => {
    const core = createClientCore(
      validateConfig({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
      }),
    )

    expect(core.getCustomerInfoSnapshot()).toBeNull()

    const received: Array<CustomerInfo | null> = []
    const unsubscribe = core.onCustomerInfoChanged((info) => received.push(info))

    const active = makeCustomerInfo({ accessStatus: 'active' })
    expect(core.commitCustomerInfo(active, 0, core.nextCustomerInfoSeq())).toBe(true)
    expect(core.commitCustomerInfo(makeCustomerInfo({ accessStatus: 'active' }), 0, core.nextCustomerInfoSeq())).toBe(true)
    expect(received).toHaveLength(1)

    const unknown = makeCustomerInfo({ accessStatus: 'unknown', fetchedAt: '2026-12-27T21:16:00.000Z' })
    expect(core.commitCustomerInfo(unknown, 0, core.nextCustomerInfoSeq())).toBe(true)
    expect(received).toHaveLength(2)

    unsubscribe()
    const inactive = makeCustomerInfo({ accessStatus: 'inactive', fetchedAt: '2026-12-27T21:17:00.000Z', entitlements: [] })
    expect(core.commitCustomerInfo(inactive, 0, core.nextCustomerInfoSeq())).toBe(true)
    expect(received).toHaveLength(2)

    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: active,
    })
    expect(client.hasEntitlement('premium')).toBe(true)
    expect(client.hasEntitlement('pro')).toBe(false)
    expect(client.hasEntitlement('premium', null)).toBe(false)
    expect(client.hasEntitlement('premium', unknown)).toBe(false)
    expect(client.hasEntitlement('premium', inactive)).toBe(false)
    expect(
      client.hasEntitlement(
        'premium',
        makeCustomerInfo({
          entitlements: [{ ...active.entitlements[0], isActive: false }],
        }),
      ),
    ).toBe(false)
  })

  test('clones CustomerInfo on seed, commit, snapshot, and listener delivery', () => {
    const sharedSeed = makeCustomerInfo({ accessStatus: 'active' })
    const clientA = createAppActor({
      publicKey: 'pk_sandbox_a',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: sharedSeed,
    })
    const clientB = createAppActor({
      publicKey: 'pk_sandbox_b',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: sharedSeed,
    })

    sharedSeed.entitlements[0].isActive = false
    sharedSeed.subscriptions[0].canManage = false
    sharedSeed.entitlements.push({ ...sharedSeed.entitlements[0], key: 'mutated' })

    const snapA = clientA.getCustomerInfoSnapshot()!
    snapA.entitlements[0].isActive = false
    snapA.subscriptions[0].canManage = false
    snapA.entitlements.push({ ...snapA.entitlements[0], key: 'extra' })

    expect(clientA.hasEntitlement('premium')).toBe(true)
    expect(clientA.getCustomerInfoSnapshot()!.entitlements).toHaveLength(1)
    expect(clientA.getCustomerInfoSnapshot()!.subscriptions[0].canManage).toBe(true)
    expect(clientB.hasEntitlement('premium')).toBe(true)
    expect(clientB.getCustomerInfoSnapshot()!.entitlements).toHaveLength(1)

    const core = createClientCore(
      validateConfig({
        publicKey: 'pk_sandbox_c',
        environment: 'sandbox',
        session: 'backend',
      }),
    )
    const listenerSnapshots: Array<CustomerInfo | null> = []
    core.onCustomerInfoChanged((info) => {
      if (info) {
        info.entitlements[0].isActive = false
        info.subscriptions[0].canManage = false
      }
      listenerSnapshots.push(info)
    })
    core.onCustomerInfoChanged((info) => {
      listenerSnapshots.push(info)
    })

    const committed = makeCustomerInfo()
    expect(core.commitCustomerInfo(committed, 0, core.nextCustomerInfoSeq())).toBe(true)
    committed.entitlements[0].isActive = false
    committed.subscriptions[0].canManage = false

    expect(core.getCustomerInfoSnapshot()!.entitlements[0].isActive).toBe(true)
    expect(core.getCustomerInfoSnapshot()!.subscriptions[0].canManage).toBe(true)
    expect(listenerSnapshots).toHaveLength(2)
    expect(listenerSnapshots[1]?.entitlements[0].isActive).toBe(true)
    expect(listenerSnapshots[1]?.subscriptions[0].canManage).toBe(true)
  })

  test('isolates throwing onCustomerInfoChanged listeners without rejecting getCustomerInfo()', async () => {
    const fresh = makeCustomerInfo({ fetchedAt: '2026-12-27T21:25:00.000Z' })
    const client = createAppActor({
      publicKey: 'pk_sandbox_throw',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () =>
        new Response(JSON.stringify(fresh), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    })

    const received: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged(() => {
      throw new Error('subscriber boom')
    })
    client.onCustomerInfoChanged((info) => {
      received.push(info)
    })

    const result = await client.getCustomerInfo()
    expect(result).toEqual(fresh)
    expect(client.getCustomerInfoSnapshot()).toEqual(fresh)
    expect(received).toEqual([fresh])
  })

  test('skips duplicate listener emission when only fetchedAt changes while keeping the fresh timestamp', async () => {
    const first = makeCustomerInfo({ fetchedAt: '2026-12-27T21:15:30.000Z' })
    const second = makeCustomerInfo({ fetchedAt: '2026-12-27T21:20:00.000Z' })
    const responses = [first, second]
    let index = 0
    const client = createAppActor({
      publicKey: 'pk_sandbox_fetched_at',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () => {
        const body = responses[index]
        index += 1
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch,
    })

    const received: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => {
      received.push(info)
    })

    const firstResult = await client.getCustomerInfo()
    const secondResult = await client.getCustomerInfo()

    expect(firstResult.fetchedAt).toBe('2026-12-27T21:15:30.000Z')
    expect(secondResult.fetchedAt).toBe('2026-12-27T21:20:00.000Z')
    expect(client.getCustomerInfoSnapshot()?.fetchedAt).toBe('2026-12-27T21:20:00.000Z')
    expect(received).toHaveLength(1)
    expect(received[0]).toEqual(first)
  })
})
