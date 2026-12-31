import { describe, expect, spyOn, test } from 'bun:test'
import { DEFAULT_TIMEOUT_MS, isLoopbackHost, validateConfig } from '../src/config.js'
import { AppActorError, createAppActor, hasActiveEntitlement, isAppActorError } from '../src/index.js'
import type { CheckoutAttempt, CheckoutEvent, CustomerInfo, WebPackage } from '../src/types.js'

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
  attemptId: string,
  status: CheckoutAttempt['status'],
  overrides: Partial<CheckoutAttempt> = {},
): CheckoutAttempt {
  return {
    attemptId,
    environment: 'sandbox',
    offeringKey: 'example_web_sandbox',
    packageKey: 'yearly',
    status,
    redemptionEligible: status === 'claimable',
    retryAfterMs: status === 'pending_payment' ? 2000 : 0,
    ...overrides,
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
        productId: 'prod_SbYearly',
        expiresAt: '2027-12-30T18:00:00.000Z',
        willRenew: true,
      },
    ],
    subscriptions: [],
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function stubDelays() {
  const delays: number[] = []
  const realSetTimeout = globalThis.setTimeout
  const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: (...args: unknown[]) => void,
    ms?: number,
  ) => {
    if (ms === DEFAULT_TIMEOUT_MS) {
      return realSetTimeout(fn, ms)
    }
    delays.push(ms ?? 0)
    return realSetTimeout(fn, 0)
  }) as typeof setTimeout)
  return {
    delays,
    restore() {
      spy.mockRestore()
    },
  }
}

describe('attemptId traversal guard and response identity check', () => {
  test('rejects invalid and traversal attemptIds in resumeCheckout() and createRedemptionLink()', async () => {
    let calls = 0
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () => {
        calls += 1
        return jsonResponse({})
      }) as unknown as typeof fetch,
    })

    const badIds: unknown[] = [
      '',
      '.',
      '..',
      'att/1',
      'att\\1',
      'att%2f1',
      'att?x=1',
      'att#frag',
      'att 1',
      ' att_1 ',
      'att\t1',
      'att\n1',
      'att\x001',
      'att\x7f1',
      123,
    ]
    for (const bad of badIds) {
      await expect(client.resumeCheckout(bad as string)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        retryable: false,
      })
      await expect(client.createRedemptionLink(bad as string)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        retryable: false,
      })
    }
    expect(calls).toBe(0)
  })

  test('resumeCheckout() rejects mismatched attemptId from server before emitting an event', async () => {
    let updated = false
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () => jsonResponse(makeAttempt('att_other', 'claimable'))) as unknown as typeof fetch,
    })

    client.onCheckoutEvent(() => { updated = true })
    await expect(client.resumeCheckout('att_expected')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    })
    expect(updated).toBe(false)
  })
})

describe('resumeCheckout() retry, customerInfo refresh, event re-entrancy & waitForVisibleDelay', () => {
  test('retries transient 503 and 429 without double-sleeping and clamps Retry-After to 8000ms', async () => {
    const timer = stubDelays()
    try {
      let attemptCount = 0
      const client = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => {
          attemptCount += 1
          if (attemptCount === 1) {
            return jsonResponse({ message: 'Temporarily down' }, 503)
          }
          if (attemptCount === 2) {
            return jsonResponse(
              { code: 'RATE_LIMITED', message: 'Slow down', retryable: true, requestId: 'req_r1' },
              429,
              { 'Retry-After': '3' },
            )
          }
          if (attemptCount === 3) {
            return jsonResponse(
              { code: 'RATE_LIMITED', message: 'Back off', retryable: true, requestId: 'req_r2' },
              429,
              { 'Retry-After': '25' },
            )
          }
          return jsonResponse(makeAttempt('att_retry', 'claimable'))
        }) as unknown as typeof fetch,
      })

      const result = await client.resumeCheckout('att_retry')
      expect(result.status).toBe('claimable')
      expect(attemptCount).toBe(4)
      expect(timer.delays).toEqual([1000, 3000, 8000])
    } finally {
      timer.restore()
    }
  })

  test('does not retry non-retryable or AUTH_REQUIRED errors and rethrows when final probe fails', async () => {
    const timer = stubDelays()
    try {
      let authCalls = 0
      const authClient = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => {
          authCalls += 1
          return jsonResponse(
            { code: 'AUTH_REQUIRED', message: 'Expired', retryable: true, requestId: 'req_auth' },
            401,
          )
        }) as unknown as typeof fetch,
      })
      await expect(authClient.resumeCheckout('att_auth')).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
      })
      expect(authCalls).toBe(1)

      let failCalls = 0
      const failClient = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => {
          failCalls += 1
          return jsonResponse({ message: 'Still down' }, 503)
        }) as unknown as typeof fetch,
      })
      const events: CheckoutEvent[] = []
      failClient.onCheckoutEvent(event => events.push(event))
      await expect(failClient.resumeCheckout('att_down')).rejects.toMatchObject({
        code: 'SERVER_ERROR',
      })
      expect(events).toEqual([])
      expect(failCalls).toBe(5)
      expect(timer.delays).toEqual([1000, 2000, 4000, 8000])
    } finally {
      timer.restore()
    }
  })

  test('claimed status auto-refreshes CustomerInfo best-effort and emits listener', async () => {
    const seen: string[] = []
    const events: Array<CustomerInfo | null> = []
    const info = makeCustomerInfo()
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input)
        seen.push(url)
        if (url === '/api/billing/checkout/att_claimed') {
          return jsonResponse(makeAttempt('att_claimed', 'claimed'))
        }
        return jsonResponse(info)
      }) as typeof fetch,
    })
    client.onCustomerInfoChanged((next) => events.push(next))

    const completed: CheckoutEvent[] = []
    const snapshots: Array<CustomerInfo | null> = []
    client.onCheckoutEvent(event => {
      completed.push(event)
      snapshots.push(client.getCustomerInfoSnapshot())
    })
    const attempt = await client.resumeCheckout('att_claimed')
    expect(completed).toEqual([{
      type: 'checkout.completed', attemptId: 'att_claimed', status: attempt, customerInfo: info,
    }])
    expect(snapshots).toEqual([info])
    expect(snapshots[0]).toBe(attempt.customerInfo!)
    expect(attempt.status).toBe('claimed')
    expect(attempt.customerInfo).toBe(client.getCustomerInfoSnapshot()!)
    expect(seen).toEqual(['/api/billing/checkout/att_claimed', '/api/billing/entitlements'])
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toEqual([info])

    // Refresh failure is swallowed cleanly
    const failingRefreshClient = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      initialCustomerInfo: info,
      fetch: (async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/entitlements')) {
          return jsonResponse({ message: 'Oops' }, 503)
        }
        return jsonResponse(makeAttempt('att_claimed_fail', 'claimed'))
      }) as typeof fetch,
    })
    const failedRefreshEvents: CheckoutEvent[] = []
    failingRefreshClient.onCheckoutEvent(event => failedRefreshEvents.push(event))
    const failedRefresh = await failingRefreshClient.resumeCheckout('att_claimed_fail')
    expect(failedRefreshEvents).toEqual([{
      type: 'checkout.completed', attemptId: 'att_claimed_fail', status: failedRefresh,
    }])
    expect(failedRefresh.status).toBe('claimed')
    expect(failedRefresh).not.toHaveProperty('customerInfo')
  })

  test('destroy() or abort inside checkout.completed returns latest cleanly', async () => {
    for (const status of ['claimable', 'claimed'] as const) {
      let entCalls = 0
      const client = createAppActor({
        publicKey: 'pk_sandbox_123',
        environment: 'sandbox',
        session: 'backend',
        fetch: (async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/entitlements')) {
            entCalls += 1
          }
          return jsonResponse(makeAttempt('att_term', status))
        }) as typeof fetch,
      })

      const delivered: string[] = []
      client.onCheckoutEvent(event => {
        delivered.push(event.type)
        client.destroy()
      })
      client.onCheckoutEvent(() => delivered.push('after destroy'))
      const result = await client.resumeCheckout('att_term')
      expect(delivered).toEqual(['checkout.completed'])
      expect(result.status).toBe(status)
      expect(entCalls).toBe(status === 'claimed' ? 1 : 0)
    }

    const controller = new AbortController()
    const clientAbort = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async () => jsonResponse(makeAttempt('att_term_abort', 'claimable'))) as unknown as typeof fetch,
    })
    clientAbort.onCheckoutEvent(() => controller.abort())
    const res = await clientAbort.resumeCheckout('att_term_abort', { signal: controller.signal })
    expect(controller.signal.aborted).toBe(true)
    expect(res.status).toBe('claimable')
  })

  test('waitForVisibleDelay handles hidden DOM without addEventListener and backwards clock jump', async () => {
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const prevPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance')
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout

    try {
      // Minimal hidden document shim without addEventListener must not hang
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: { hidden: true },
      })
      let calls = 0
      const timer = stubDelays()
      try {
        const client = createAppActor({
          publicKey: 'pk_sandbox_123',
          environment: 'sandbox',
          session: 'backend',
          fetch: (async () => {
            calls += 1
            return jsonResponse(makeAttempt('att_min_dom', calls === 1 ? 'pending_payment' : 'claimable'))
          }) as unknown as typeof fetch,
        })
        const res = await client.resumeCheckout('att_min_dom')
        expect(res.status).toBe('claimable')
        expect(timer.delays).toEqual([1000])
      } finally {
        timer.restore()
      }

      // Backwards wall-clock jump (without performance.now) must not inflate remaining delay
      const listeners = new Set<() => void>()
      let hidden = false
      let fakeNow = 50_000
      Object.defineProperty(globalThis, 'performance', {
        configurable: true,
        writable: true,
        value: undefined,
      })
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: {
          get hidden() {
            return hidden
          },
          addEventListener(_t: string, fn: () => void) {
            listeners.add(fn)
          },
          removeEventListener(_t: string, fn: () => void) {
            listeners.delete(fn)
          },
        },
      })
      const scheduled: Array<{ fn: () => void; ms: number }> = []
      const dateSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow)
      const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: () => void,
        ms?: number,
      ) => {
        if (ms === DEFAULT_TIMEOUT_MS) return realSetTimeout(fn, ms)
        const entry = { fn, ms: ms ?? 0 }
        scheduled.push(entry)
        return entry as unknown as ReturnType<typeof setTimeout>
      }) as typeof setTimeout)
      const clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(((
        id: ReturnType<typeof setTimeout>,
      ) => {
        if (typeof id === 'object' && id !== null && 'fn' in id) return
        realClearTimeout(id)
      }) as typeof clearTimeout)
      try {
        let probe = 0
        const client = createAppActor({
          publicKey: 'pk_sandbox_123',
          environment: 'sandbox',
          session: 'backend',
          fetch: (async () => {
            probe += 1
            return jsonResponse(makeAttempt('att_clock', probe === 1 ? 'pending_payment' : 'claimable'))
          }) as unknown as typeof fetch,
        })
        const poll = client.resumeCheckout('att_clock')
        for (let i = 0; i < 12 && scheduled.length === 0; i += 1) {
          await Promise.resolve()
        }
        expect(scheduled[0].ms).toBe(1000)

        // Jump backwards by 10 seconds before hiding
        fakeNow = 40_000
        hidden = true
        for (const fn of Array.from(listeners)) fn()
        hidden = false
        for (const fn of Array.from(listeners)) fn()

        expect(scheduled[1].ms).toBe(1000)
        scheduled[1].fn()
        expect((await poll).status).toBe('claimable')
      } finally {
        dateSpy.mockRestore()
        timeoutSpy.mockRestore()
        clearSpy.mockRestore()
      }
    } finally {
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc)
      else delete (globalThis as { document?: unknown }).document
      if (prevPerf) Object.defineProperty(globalThis, 'performance', prevPerf)
      else delete (globalThis as { performance?: unknown }).performance
    }
  })
})

describe('URL, loopback, basePath, and email hardening', () => {
  test('isLoopbackHost and normalizeBasePath block obfuscated loopback hosts and backslash bypasses', async () => {
    for (const host of [
      'localhost.',
      'sub.localhost.',
      '127.0.0.2',
      '127.255.255.254',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::ffff:7fff:ffff]',
    ]) {
      expect(isLoopbackHost(host)).toBe(true)
    }
    for (const host of [
      '.localhost.',
      '127.256.0.1',
      '127.0.0.1.evil.com',
      '[::ffff:7e00:1]',
      '[::ffff:127.foo]',
      'example.com',
    ]) {
      expect(isLoopbackHost(host)).toBe(false)
    }

    for (const badBasePath of ['/\\evil.com', '/api/\\evil']) {
      expect(() =>
        validateConfig({
          publicKey: 'pk_live_123',
          environment: 'production',
          session: 'backend',
          basePath: badBasePath,
        }),
      ).toThrow(AppActorError)
    }

    const prodClient = createAppActor({
      publicKey: 'pk_live_123',
      environment: 'production',
      session: 'backend',
      fetch: (async () =>
        jsonResponse({ attemptId: 'att_1', url: 'https://[::ffff:127.0.0.1]/pay' })) as unknown as typeof fetch,
    })
    await expect(prodClient.checkout(SAMPLE_PKG)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  test('requireValidUrl canonicalizes href preserving fragments and rejects parser differentials', async () => {
    const prodClientFor = (url: string) =>
      createAppActor({
        publicKey: 'pk_live_123',
        environment: 'production',
        session: 'backend',
        fetch: (async () => jsonResponse({ attemptId: 'att_1', url })) as unknown as typeof fetch,
      })

    for (const badUrl of [
      'https:evil.com',
      ' https://example.com/ok',
      'https://example.com/ok ',
      'https://:@example.com/ok',
      'https://localhost./ok',
      'https://sub.localhost./ok',
      'https://127.0.0.2/ok',
      'https://[::ffff:7f00:1]/ok',
    ]) {
      await expect(prodClientFor(badUrl).checkout(SAMPLE_PKG)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
    }

    const redeemClient = createAppActor({
      publicKey: 'pk_live_123',
      environment: 'production',
      session: 'backend',
      fetch: (async () =>
        jsonResponse({ redemptionUrl: 'HTTPS://EXAMPLE.COM/redeem#token=abc123' })) as unknown as typeof fetch,
    })
    expect(await redeemClient.createRedemptionLink('att_1')).toEqual({
      url: 'https://example.com/redeem#token=abc123',
    })
  })

  test('validateRedirectUrl rejects trailing #, empty userinfo, wildcards, >2048 chars, and production loopback', async () => {
    const prodGuest = createAppActor({
      publicKey: 'pk_live_123',
      environment: 'production',
      session: 'guest',
    })

    const badRedirects = [
      'https://example.com/ok#',
      'https://:@example.com/ok',
      'https://@example.com/ok',
      'https://example.com/path/*',
      `https://example.com/${'a'.repeat(2040)}`,
      'https://localhost./ok',
      'https://sub.localhost./ok',
      'https://127.0.0.2/ok',
      'https://[::ffff:127.0.0.1]/ok',
      'https://[::ffff:7f00:1]/ok',
      'https:evil.com',
      'https:///example.com/ok',
      'https:///:@example.com/ok',
      'https://example.com/ok with space',
    ]
    for (const badUrl of badRedirects) {
      await expect(
        prodGuest.checkout(SAMPLE_PKG, {
          successUrl: badUrl,
          cancelUrl: 'https://example.com/cancel',
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    }
  })

  test('accepts punycode IDN emails and scrubs customerEmail case-insensitively from startCheckout() errors', async () => {
    const secretEmail = 'Buyer@Example.com'
    let seenEmail: unknown
    let shouldFail = false
    const client = createAppActor({
      publicKey: 'pk_sandbox_123',
      environment: 'sandbox',
      session: 'backend',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { customerEmail?: unknown }
        seenEmail = body.customerEmail
        if (shouldFail) {
          return jsonResponse(
            {
              code: 'VALIDATION_ERROR',
              message: `Rejected ${secretEmail.toLowerCase()} / ${secretEmail.toUpperCase()}`,
              retryable: false,
              requestId: 'req_email_fail',
              details: { nested: [`smtp:${secretEmail}`] },
            },
            400,
          )
        }
        return jsonResponse({ attemptId: 'att_idn', url: 'https://checkout.stripe.com/c/pay/cs_idn' })
      }) as typeof fetch,
    })

    await client.checkout(SAMPLE_PKG, { customerEmail: 'buyer@example.xn--p1ai' })
    expect(seenEmail).toBe('buyer@example.xn--p1ai')

    await expect(
      client.checkout(SAMPLE_PKG, { customerEmail: 'bad-email-value' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      client.checkout(SAMPLE_PKG, { customerEmail: 'buyer@example.xn--a-' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    shouldFail = true
    try {
      await client.checkout(SAMPLE_PKG, { customerEmail: secretEmail })
      throw new Error('expected checkout error')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const json = JSON.stringify((err as AppActorError).toJSON()).toLowerCase()
      expect(json).not.toContain(secretEmail.toLowerCase())
    }
  })
})
