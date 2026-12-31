import { afterEach, expect, mock, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  AppActorError, createAppActor, type CheckoutEvent, type EmbeddedCheckoutHandle, type StripeLike, type WebPackage,
} from '../src/index.js'
import { createInternalAppActor } from '../src/internal/client.js'

const base = { publicKey: 'pk_sandbox_app', environment: 'sandbox' } as const
const pkg = { offeringKey: 'web', lookupKey: 'annual', revision: 'rev' } as WebPackage
const returnUrl = 'https://shop.example.com/return'
const ready = { attemptId: 'att_1', checkoutSessionId: 'cs_test_123', reused: false }
const session = {
  ...ready, sessionId: ready.checkoutSessionId, uiMode: 'embedded', mode: 'subscription',
  clientSecret: 'cs_test_123_secret_ABC123', stripePublishableKey: 'pk_test_server',
  status: 'pending_payment', expiresAt: 1800000000,
}
const backend = () => createAppActor({ ...base, session: 'backend', fetch: async () => Response.json(session) })

function instance() {
  return { mount: mock(() => {}), unmount: mock(() => {}), destroy: mock(() => {}) }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

const restore: Array<() => void> = []
function install(name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  restore.push(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

afterEach(() => {
  while (restore.length) restore.pop()!()
})

function browser() {
  const target = { isConnected: true }
  const scripts: HTMLScriptElement[] = []
  const writes: string[] = []
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) { writes.push(key, value); values.set(key, value) },
    removeItem: (key: string) => values.delete(key),
  }
  const win = { sessionStorage: storage, localStorage: storage, Stripe: undefined as unknown }
  const head = { appendChild(script: HTMLScriptElement) { scripts.push(script) } }
  install('document', {
    head, querySelector: (selector: string) => selector === '#pay' ? target : null,
    createElement: () => ({ remove: mock(() => {}) }),
  })
  install('window', win)
  install('sessionStorage', storage)
  install('localStorage', storage)
  return { head, scripts, win, writes, target }
}

test('Hosted Checkout leaves Stripe unloaded and SSR rejects embedded ready before fetching', async () => {
  const { scripts } = browser()
  const fetch = mock(async () => Response.json({ attemptId: 'hosted', url: 'https://checkout.stripe.com/pay' }))
  const client = createAppActor({ ...base, session: 'backend', fetch })
  await client.checkout(pkg)
  expect(scripts).toHaveLength(0)
  install('document', undefined)
  const handle = client.mountCheckout(pkg, { returnUrl })
  await expect(handle.ready).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('document') })
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('lazy loader honors CSP, removes failures, retries, and uses the server key or override', async () => {
  const { head, win, scripts } = browser()
  const factory = mock((_key: string) => ({ initEmbeddedCheckout: async () => instance() }))
  head.appendChild = script => {
    scripts.push(script)
    if (scripts.length === 1) script.onerror!('blocked')
    else {
      win.Stripe = factory
      script.onload!(new Event('load'))
    }
  }
  const client = backend()
  expect(scripts).toHaveLength(0)
  const opts = { returnUrl, scriptNonce: 'nonce-1' }
  await expect(client.mountCheckout(pkg, opts).ready).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
  expect(scripts[0].remove).toHaveBeenCalledTimes(1)
  for (const publishableKey of [undefined, 'pk_test_override']) {
    const handle = client.mountCheckout(pkg, { ...opts, publishableKey })
    expect(await handle.ready).toEqual(ready)
    await handle.destroy()
  }
  expect(factory.mock.calls).toEqual([['pk_test_server'], ['pk_test_override']])
  expect(scripts).toHaveLength(2)
  for (const script of scripts) {
    expect(script.src).toBe('https://js.stripe.com/v3')
    expect(script.nonce).toBe('nonce-1')
    expect(script).not.toHaveProperty('integrity')
  }
})

test('preloaded Dahlia wins over Clover, supports manual remount and keeps secrets in memory', async () => {
  const { target, scripts, writes } = browser()
  const checkout = instance()
  const fallback = mock(async () => instance())
  const events: CheckoutEvent[] = []
  const client = backend()
  client.onCheckoutEvent(event => events.push(event))
  let fetchSecret!: () => Promise<string>
  const handle: EmbeddedCheckoutHandle = client.mountCheckout(pkg, {
    returnUrl,
    stripe: {
      async createEmbeddedCheckoutPage(options) {
        fetchSecret = options.fetchClientSecret
        return checkout
      },
      initEmbeddedCheckout: fallback,
    },
  })
  await handle.mount('#pay')
  expect(await fetchSecret()).toBe(session.clientSecret)
  expect(await handle.ready).toEqual(ready)
  expect(client.getPendingCheckoutAttemptId()).toBe(ready.attemptId)
  expect(events).toMatchObject([{ type: 'checkout.started', checkoutSessionId: ready.checkoutSessionId }])
  expect(JSON.stringify([events, writes])).not.toMatch(/clientSecret|_secret_/)
  expect(fallback).not.toHaveBeenCalled()
  expect(scripts).toHaveLength(0)
  expect(checkout.mount).toHaveBeenCalledWith(target)
  await handle.unmount()
  await handle.mount(target as HTMLElement)
  expect(checkout.unmount).toHaveBeenCalledTimes(1)
  expect(checkout.mount).toHaveBeenCalledTimes(2)
  await Promise.all([handle.destroy(), handle.destroy()])
  expect(checkout.destroy).toHaveBeenCalledTimes(1)
  await expect(handle.mount('#pay')).rejects.toMatchObject({ code: 'ABORTED' })
  await expect(fetchSecret()).rejects.toMatchObject({ code: 'ABORTED' })
})

test('StrictMode remount waits for late initialization and async destruction across clients', async () => {
  browser()
  const started = deferred(), init = deferred(), teardown = deferred(), destroying = deferred()
  const order: string[] = []
  const first = backend().mountCheckout(pkg, {
    returnUrl, container: '#pay', stripe: {
      async initEmbeddedCheckout() {
        started.resolve()
        await init.promise
        return {
          ...instance(), mount() { order.push('stale mount') },
          async destroy() { destroying.resolve(); await teardown.promise; order.push('destroy') },
        }
      },
    },
  })
  await started.promise
  const done = first.destroy()
  const second = backend().mountCheckout(pkg, {
    returnUrl, container: '#pay', stripe: {
      async initEmbeddedCheckout() { order.push('init'); return { ...instance(), mount() { order.push('mount') } } },
    },
  })
  await expect(first.ready).rejects.toMatchObject({ code: 'ABORTED' })
  init.resolve()
  await destroying.promise
  expect(order).toEqual([])
  teardown.resolve()
  await Promise.all([done, second.ready])
  expect(order).toEqual(['destroy', 'init', 'mount'])
  await second.destroy()
})

const alice = {
  appUserId: 'alice', environment: 'sandbox', accessStatus: 'active',
  fetchedAt: '2026-12-31T12:00:00Z', entitlements: [], subscriptions: [],
} as const

for (const [change, mode] of [
  ['logout', undefined], ['logout', 'account'], ['logout', 'guest'],
  ['account switch', 'account'], ['account switch', 'guest'],
] as const) {
  test(`backend ${change} ${mode === 'guest' ? 'preserves' : 'destroys'} a ${mode ?? 'default account'} checkout`, async () => {
    browser()
    const checkout = instance()
    const client = createAppActor({
      ...base, session: 'backend', initialCustomerInfo: mode === undefined ? null : alice,
      async fetch(url) {
        if (url.endsWith('/checkout')) return Response.json(session)
        return change === 'logout'
          ? Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 })
          : Response.json({ ...alice, appUserId: 'bob' })
      },
    })
    const handle = client.mountCheckout(pkg, {
      returnUrl, mode, container: '#pay', stripe: { initEmbeddedCheckout: async () => checkout },
    })
    await handle.ready
    expect(checkout.mount).toHaveBeenCalledTimes(1)
    if (change === 'logout') {
      await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 })
      expect(client.getCustomerInfoSnapshot()).toBeNull()
    } else {
      expect((await client.getCustomerInfo()).appUserId).toBe('bob')
      expect(client.getCustomerInfoSnapshot()?.appUserId).toBe('bob')
    }
    expect(backend().getPendingCheckoutAttemptId()).toBe(mode === 'guest' ? ready.attemptId : null)
    if (mode === 'guest') {
      expect(checkout.destroy).not.toHaveBeenCalled()
      await handle.unmount()
      await handle.mount('#pay')
      expect(checkout.mount).toHaveBeenCalledTimes(2)
      await handle.destroy()
    } else {
      expect(checkout.destroy).toHaveBeenCalledTimes(1)
      expect(client.getPendingCheckoutAttemptId()).toBeNull()
      await expect(handle.mount('#pay')).rejects.toMatchObject({ code: 'ABORTED' })
    }
  })
}

test('a 401 creating the embedded session reaches ready with the server request ID', async () => {
  browser()
  const client = createAppActor({
    ...base, session: 'backend', initialCustomerInfo: alice,
    fetch: async () => Response.json({ code: 'AUTH_REQUIRED', requestId: 'req_mount' }, { status: 401 }),
  })
  const handle = client.mountCheckout(pkg, { returnUrl })
  await expect(handle.ready).rejects.toBeInstanceOf(AppActorError)
  await expect(handle.ready).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401, requestId: 'req_mount' })
  expect(client.getCustomerInfoSnapshot()).toBeNull()
})

test('a second mount cannot replace a connected checkout or start another session', async () => {
  browser()
  const checkout = instance()
  const fetch = mock(async () => Response.json(session))
  const client = createAppActor({ ...base, session: 'backend', fetch })
  const events: CheckoutEvent[] = []
  client.onCheckoutEvent(event => events.push(event))
  const options = { returnUrl, container: '#pay', stripe: { initEmbeddedCheckout: async () => checkout } }
  const first = client.mountCheckout(pkg, options)
  const second = client.mountCheckout(pkg, options)
  await first.ready
  await expect(second.ready).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(client.mountCheckout(pkg, options).ready).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(events.map(event => event.type)).toEqual(['checkout.started'])
  expect(client.getPendingCheckoutAttemptId()).toBe(ready.attemptId)
  expect(checkout.unmount).not.toHaveBeenCalled()
  expect(checkout.destroy).not.toHaveBeenCalled()
  await first.destroy()
})

test('a container detached after ready is reclaimed before the next session request', async () => {
  const { target } = browser()
  const firstCheckout = instance(), secondCheckout = instance()
  const first = backend().mountCheckout(pkg, {
    returnUrl, container: '#pay', stripe: { initEmbeddedCheckout: async () => firstCheckout },
  })
  await first.ready
  target.isConnected = false
  const client = createAppActor({
    ...base, session: 'backend', async fetch() {
      expect(firstCheckout.destroy).toHaveBeenCalledTimes(1)
      return Response.json(session)
    },
  })
  const container = { isConnected: true } as HTMLElement
  const second = client.mountCheckout(pkg, {
    returnUrl, container, stripe: { initEmbeddedCheckout: async () => secondCheckout },
  })
  await second.ready
  expect(secondCheckout.mount).toHaveBeenCalledWith(container)
  await expect(first.mount(container)).rejects.toMatchObject({ code: 'ABORTED' })
  await first.destroy()
  expect(firstCheckout.destroy).toHaveBeenCalledTimes(1)
  await second.destroy()
})

test('a container detached during setup releases Stripe before a queued replacement starts', async () => {
  const { target } = browser()
  const started = deferred(), init = deferred()
  const checkout = instance(), replacement = instance()
  const first = backend().mountCheckout(pkg, {
    returnUrl, container: '#pay', stripe: {
      async initEmbeddedCheckout() { started.resolve(); await init.promise; return checkout },
    },
  })
  await started.promise
  target.isConnected = false
  const container = { isConnected: true } as HTMLElement
  const second = backend().mountCheckout(pkg, {
    returnUrl, container, stripe: {
      async initEmbeddedCheckout() {
        expect(checkout.destroy).toHaveBeenCalledTimes(1)
        return replacement
      },
    },
  })
  init.resolve()
  await expect(first.ready).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await second.ready
  expect(checkout.mount).not.toHaveBeenCalled()
  expect(replacement.mount).toHaveBeenCalledWith(container)
  await first.destroy()
  expect(checkout.destroy).toHaveBeenCalledTimes(1)
  await second.destroy()
})

test('abort signals cancel in-flight requests', async () => {
  browser()
  const controller = new AbortController()
  const started = deferred()
  let signal: AbortSignal | null | undefined
  const client = createAppActor({
    ...base, session: 'backend',
    fetch: (_, init) => { signal = init?.signal; started.resolve(); return new Promise(() => {}) },
  })
  const pending = client.mountCheckout(pkg, { returnUrl, signal: controller.signal })
  await started.promise
  controller.abort()
  await expect(pending.ready).rejects.toMatchObject({ code: 'ABORTED' })
  expect(signal?.aborted).toBe(true)
})

test('inline completion polls the explicit attempt, refreshes CustomerInfo and deduplicates redirect events', async () => {
  const { writes } = browser()
  const events: CheckoutEvent[] = []
  const onComplete = mock(() => {})
  const paths: string[] = []
  let body: unknown
  const client = createAppActor({
    ...base, session: 'backend', utm: { canCollect: () => false },
    async fetch(url, init) {
      paths.push(url)
      if (url.endsWith('/checkout')) {
        body = JSON.parse(String(init?.body))
        return Response.json(session)
      }
      if (url.endsWith('/entitlements')) return Response.json({
        environment: 'sandbox', accessStatus: 'active', fetchedAt: '2026-12-31T12:00:00Z',
        entitlements: [], subscriptions: [],
      })
      return Response.json({
        ...session, environment: 'sandbox', offeringKey: 'web', packageKey: 'annual',
        status: 'claimed', retryAfterMs: 0, redemptionEligible: false,
      })
    },
  })
  client.onCheckoutEvent(event => events.push(event))
  let complete!: () => void
  const handle = client.mountCheckout(pkg, {
    returnUrl, mode: 'account', onComplete, utm: { source: 'blocked' },
    stripe: { async initEmbeddedCheckout(options) { complete = options.onComplete; return instance() } },
  })
  await handle.ready
  expect(body).toEqual({
    offeringKey: 'web', packageKey: 'annual', revision: 'rev', mode: 'account',
    uiMode: 'embedded', returnUrl, redirectOnCompletion: 'if_required',
  })
  await Promise.all([complete(), complete()])
  expect(paths).toEqual(['/api/billing/checkout', '/api/billing/checkout/att_1', '/api/billing/entitlements'])
  expect(client.getCustomerInfoSnapshot()?.accessStatus).toBe('active')
  expect(onComplete).toHaveBeenCalledTimes(1)
  expect(client.getPendingCheckoutAttemptId()).toBeNull()
  expect(events.map(e => e.type)).toEqual(['checkout.started', 'checkout.completed'])
  await client.resumeCheckout(ready.attemptId)
  expect(events).toHaveLength(2)
  expect(JSON.stringify([events, writes])).not.toMatch(/clientSecret|_secret_/)
  await handle.destroy()
})

for (const mode of ['direct', 'guest'] as const) {
  test(`${mode} uses the signed embedded wire contract and tears down on identity change or client destroy`, async () => {
    browser()
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    let token: string | null = 'identity'
    const checkout = instance()
    const request: { path?: string; body?: unknown; key?: string | null } = {}
    const client = createInternalAppActor({
      ...base, ...(mode === 'direct' ? { session: mode, getToken: () => token } : { session: mode }),
      signingPublicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
      async fetch(url, init) {
        const path = new URL(url).pathname
        request.path = path
        const headers = new Headers(init?.headers)
        request.key = headers.get('Idempotency-Key')
        const nonce = headers.get('X-AppActor-Nonce')!
        const timestamp = String(Math.floor(Date.now() / 1000))
        request.body = JSON.parse(String(init?.body))
        const hash = createHash('sha256').update(String(init?.body)).digest('hex')
        const json = JSON.stringify({ data: { ...session, reused: true } })
        const payload = [nonce, timestamp, 200, base.publicKey, 'POST', path, hash, json].join('\n')
        return new Response(json, { headers: {
          'Content-Type': 'application/json', 'X-AppActor-Request-Nonce': nonce,
          'X-AppActor-Signature-Timestamp': timestamp,
          'X-AppActor-Signature': sign(null, Buffer.from(payload), privateKey).toString('base64'),
        } })
      },
    })
    const listener = mock(() => {})
    client.onCheckoutEvent(listener)
    const handle = client.mountCheckout(pkg, {
      returnUrl, redirectOnCompletion: 'always', customerEmail: 'test@example.com', locale: 'en',
      idempotencyKey: 'checkout-key', utm: { source: 'news' }, stripe: { initEmbeddedCheckout: async () => checkout },
    })
    expect(await handle.ready).toEqual({ ...ready, reused: true, ...(mode === 'guest' && { storagePersisted: true }) })
    expect(listener).not.toHaveBeenCalled()
    expect(request.path).toBe(`/v1/billing/${mode === 'direct' ? 'me' : 'guest'}/checkout/sessions`)
    expect(request.key).toBe('checkout-key')
    expect(request.body).toEqual({
      environment: 'sandbox', offeringKey: 'web', packageKey: 'annual', revision: 'rev',
      uiMode: 'embedded', returnUrl, redirectOnCompletion: 'always',
      customerEmail: 'test@example.com', locale: 'en', utm: { source: 'news' },
    })
    if (client.session === 'direct') {
      token = null
      await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    } else {
      client.destroy()
    }
    await Promise.resolve()
    expect(checkout.destroy).toHaveBeenCalledTimes(1)
  })
}

test('redacts nested API errors and thrown Stripe errors', async () => {
  browser()
  const stripe: StripeLike = { async initEmbeddedCheckout({ fetchClientSecret }) {
    throw new Error(`Stripe rejected ${await fetchClientSecret()}`)
  } }
  const errorClient = createAppActor({
    ...base, session: 'backend', fetch: async () => Response.json({
      message: 'clientSecret=opaque cs_live_ab_secret_OTHER', requestId: session.clientSecret,
      details: { list: [{ clientSecret: 'opaque', reason: session.clientSecret }] },
    }, { status: 400 }),
  })
  for (const client of [errorClient, backend()]) {
    const error = await client.mountCheckout(pkg, { returnUrl, stripe }).ready.catch(err => err)
    expect(error.message).toContain('[redacted]')
    expect(error.cause).toBeUndefined()
    expect(JSON.stringify(error)).not.toMatch(/clientSecret|opaque|_secret_/)
  }
})

test('malformed identifiers cannot persist or emit the session secret', async () => {
  const { writes } = browser()
  const listener = mock(() => {})
  for (const field of ['attemptId', 'checkoutSessionId']) {
    const client = createAppActor({
      ...base, session: 'backend', fetch: async () => Response.json({ ...session, [field]: session.clientSecret }),
    })
    client.onCheckoutEvent(listener)
    await expect(client.mountCheckout(pkg, { returnUrl }).ready).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(client.getPendingCheckoutAttemptId()).toBeNull()
  }
  expect(listener).not.toHaveBeenCalled()
  expect(writes).toEqual([])
})

test('Stripe lifecycle failures redact the exact secret even when it has no Stripe prefix', async () => {
  browser()
  const client = createAppActor({
    ...base, session: 'backend', fetch: async () => Response.json({ ...session, clientSecret: 'opaque-value' }),
  })
  const fail = () => { throw new Error('Rejected opaque-value') }
  const handle = client.mountCheckout(pkg, {
    returnUrl, container: '#pay',
    stripe: { initEmbeddedCheckout: async () => ({ ...instance(), unmount: fail, destroy: fail }) },
  })
  await handle.ready
  await expect(handle.unmount()).rejects.toThrow('Rejected [redacted]')
  await expect(handle.destroy()).rejects.toThrow('Rejected [redacted]')
})
