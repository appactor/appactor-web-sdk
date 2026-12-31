import { describe, expect, test } from 'bun:test'
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto'
import { AppActorError, isAppActorError } from '../src/errors.js'
import { createInternalAppActor } from '../src/internal/client.js'
import { sha256Hex } from '../src/internal/signature.js'
import { createAppActor, hasActiveEntitlement, type CustomerInfo } from '../src/index.js'

const PK = 'pk_sandbox_auth_123'
const API_BASE = 'https://api.sandbox.appactor.test'
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

interface KeyPair {
  privateKey: KeyObject
  publicKeyBase64: string
  keyId: string
}

function makeEd25519KeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  const rawPublicKey = spki.subarray(SPKI_PREFIX.length)
  const keyId = createHash('sha256').update(spki).digest('hex').slice(0, 16)
  return { privateKey, publicKeyBase64: rawPublicKey.toString('base64'), keyId }
}

function makeJwt(claims: Record<string, unknown>): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url')
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}.sig`
}

function makeCustomerInfo(overrides?: Partial<CustomerInfo>): CustomerInfo {
  return {
    environment: 'sandbox',
    accessStatus: 'active',
    fetchedAt: '2026-12-30T17:00:00.000Z',
    entitlements: [
      {
        key: 'premium',
        isActive: true,
        status: 'active',
        store: 'stripe',
        productId: 'prod_1',
        expiresAt: null,
        willRenew: true,
      },
    ],
    subscriptions: [],
    ...overrides,
  }
}

function signedBillingJson(
  kp: KeyPair,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  bodyObj: unknown,
  status = 200,
  requestId = 'req_signed_auth',
): Response {
  const reqHeaders = new Headers(init?.headers)
  const nonce = reqHeaders.get('X-AppActor-Nonce') ?? ''
  const method = (init?.method ?? 'GET').toUpperCase()
  const parsed = new URL(String(input))
  const targetPath = `${parsed.pathname}${parsed.search}`
  const reqBody = typeof init?.body === 'string'
    ? Buffer.from(init.body, 'utf8')
    : Buffer.alloc(0)
  const reqHash = createHash('sha256').update(reqBody).digest('hex')
  const timestamp = Math.floor(Date.now() / 1000)
  const bodyBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8')
  const prefix = `${nonce}\n${timestamp}\n${status}\n${PK}\n${method}\n${targetPath}\n${reqHash}\n`
  const payload = Buffer.concat([Buffer.from(prefix, 'utf8'), bodyBuf])
  const signature = cryptoSign(null, payload, kp.privateKey).toString('base64')
  return new Response(bodyBuf, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
      'X-AppActor-Request-Nonce': nonce,
      'X-AppActor-Signature': signature,
      'X-AppActor-Signature-Timestamp': String(timestamp),
      'X-AppActor-Key-Id': kp.keyId,
    },
  })
}

async function signedCatalogJson(kp: KeyPair): Promise<Response> {
  const pkHash = await sha256Hex(PK)
  const canonicalTarget = `/v1/public/catalog/${pkHash}/web/sandbox/offerings`
  const nowSec = Math.floor(Date.now() / 1000)
  const expires = nowSec + 3600
  const bodyBuf = Buffer.from(
    JSON.stringify({
      data: { environment: 'sandbox', currentOffering: null, offerings: [] },
    }),
    'utf8',
  )
  const bodySha = createHash('sha256').update(bodyBuf).digest('hex')
  const etag = `W/"${bodySha}"`
  const payload = [
    'catalog-v1',
    pkHash,
    canonicalTarget,
    etag,
    String(nowSec),
    String(expires),
    bodySha,
  ].join('\n')
  const signature = cryptoSign(null, Buffer.from(payload, 'utf8'), kp.privateKey).toString('base64')
  return new Response(bodyBuf, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': 'req_catalog_auth',
      'X-AppActor-Signature-Mode': 'catalog-v1',
      'X-AppActor-Signature': signature,
      'X-AppActor-Signature-Timestamp': String(nowSec),
      'X-AppActor-Signature-Expires': String(expires),
      'X-AppActor-Body-SHA256': bodySha,
      'X-AppActor-Key-Id': kp.keyId,
      ETag: etag,
    },
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('unsigned 401 and non-JSON 4xx/5xx smuggling defense', () => {
  for (const code of ['AUTH_ERROR', 'INVALID_API_KEY']) {
    test(`direct 401 ${code} surfaces INVALID_API_KEY without refreshing or clearing CustomerInfo`, async () => {
      const initial = makeCustomerInfo()
      const contexts: boolean[] = []
      const events: Array<CustomerInfo | null> = []
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        initialCustomerInfo: initial,
        getToken: (ctx) => {
          contexts.push(Boolean(ctx?.forceRefresh))
          return makeJwt({ sub: 'user' })
        },
        fetch: async () => Response.json(
          { error: { code, message: 'Invalid API key.' }, requestId: 'req_pk' },
          { status: 401 },
        ),
      })
      client.onCustomerInfoChanged((info) => events.push(info))
      await expect(client.getCustomerInfo()).rejects.toMatchObject({
        code: 'INVALID_API_KEY',
        status: 401,
        message: 'Invalid API key.',
        requestId: 'req_pk',
        retryable: false,
      })
      expect(contexts).toEqual([false])
      expect(client.getCustomerInfoSnapshot()).toEqual(initial)
      expect(events).toEqual([])
    })
  }

  for (const code of ['INVALID_IDENTITY_TOKEN', 'AUTH_REQUIRED']) {
    test(`unsigned 401 ${code} prompts one refresh without writing session state`, async () => {
      const initial = makeCustomerInfo()
      const contexts: boolean[] = []
      const client = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        initialCustomerInfo: initial,
        getToken: (ctx) => {
          contexts.push(Boolean(ctx?.forceRefresh))
          return ctx?.forceRefresh ? null : 'jwt'
        },
        fetch: async () => Response.json(
          { code, message: 'Expired jwt', requestId: 'body_id', retryable: true, data: makeCustomerInfo({ accessStatus: 'inactive' }) },
          { status: 401, headers: { 'X-Request-Id': 'req_auth' } },
        ),
      })
      await expect(client.getCustomerInfo()).rejects.toMatchObject({
        code, status: 401, requestId: 'req_auth', retryable: false, message: 'Expired [redacted]',
      })
      expect(contexts).toEqual([false, true])
      expect(client.getCustomerInfoSnapshot()).toEqual(initial)
    })
  }

  test('an unsigned 401 on the refreshed request cannot clear the snapshot', async () => {
    const initial = makeCustomerInfo()
    let calls = 0
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      initialCustomerInfo: initial,
      getToken: (ctx) => makeJwt({ sub: 'user', iat: ctx?.forceRefresh ? 2 : 1 }),
      fetch: async () => {
        calls += 1
        const code = calls === 1 ? 'INVALID_IDENTITY_TOKEN' : 'AUTH_REQUIRED'
        return Response.json({ error: { code } }, { status: 401 })
      },
    })
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', requestId: null })
    expect(calls).toBe(2)
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
  })

  test('guest 401 preserves INVALID_GUEST_SECRET and redacts the bearer', async () => {
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'guest',
      fetch: async (_, init) => {
        const bearer = new Headers(init?.headers).get('Authorization')
        return Response.json(
          { error: { code: 'INVALID_GUEST_SECRET', message: `Invalid ${bearer}` }, requestId: 'req_guest' },
          { status: 401 },
        )
      },
    })
    await expect(client.resumeCheckout('att_guest')).rejects.toMatchObject({
      code: 'INVALID_GUEST_SECRET', message: 'Invalid Bearer [redacted]', requestId: 'req_guest', retryable: false,
    })
  })

  test('401 ignores text/plain JSON and fails closed on a partial signature', async () => {
    const initial = makeCustomerInfo()
    const headers = new Headers({ 'Content-Type': 'text/plain; note=application/json', 'X-Request-Id': 'req_header' })
    let refreshes = 0
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      initialCustomerInfo: initial,
      getToken: (ctx) => {
        if (ctx?.forceRefresh) refreshes += 1
        return 'jwt'
      },
      fetch: async () => new Response(
        JSON.stringify({ error: { code: 'INVALID_IDENTITY_TOKEN', message: 'Forged' }, requestId: 'fake' }),
        { status: 401, headers },
      ),
    })
    await expect(client.getCustomerInfo()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED', message: 'Authentication is required.', requestId: 'req_header',
    })
    headers.set('Content-Type', 'application/json')
    headers.set('X-AppActor-Signature', 'invalid')
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' })
    expect(refreshes).toBe(0)
    expect(client.getCustomerInfoSnapshot()).toEqual(initial)
  })

  test('coerces unsigned 401 JSON body with forged code/details/requestId to AUTH_REQUIRED using header requestId only', async () => {
    const kp = makeEd25519KeyPair()
    const jwt = makeJwt({ iss: 'https://issuer.test', sub: 'user_forged_401' })
    let includeHeaderReqId = true

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => jwt,
      fetch: (async () => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (includeHeaderReqId) {
          headers['X-Request-Id'] = 'req_header_401'
        }
        return new Response(
          JSON.stringify({
            code: 'ALREADY_ENTITLED',
            message: `Forged msg with ${jwt}`,
            retryable: true,
            requestId: 'req_spoofed_body',
            details: { injected: true, token: jwt },
          }),
          { status: 401, headers },
        )
      }) as unknown as typeof fetch,
    })

    try {
      await client.getCustomerInfo()
      throw new Error('expected AUTH_REQUIRED')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(appErr.code).toBe('AUTH_REQUIRED')
      expect(appErr.retryable).toBe(false)
      expect(appErr.status).toBe(401)
      expect(appErr.requestId).toBe('req_header_401')
      expect(appErr.details).toBeUndefined()
      expect(appErr.message).not.toContain(jwt)
    }

    includeHeaderReqId = false
    try {
      await client.getCustomerInfo()
      throw new Error('expected AUTH_REQUIRED')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(appErr.code).toBe('AUTH_REQUIRED')
      expect(appErr.requestId).toBeNull()
      expect(appErr.details).toBeUndefined()
    }

    client.destroy()
  })

  test('ignores forged JSON text in non-JSON 4xx/5xx responses so canonical codes, details, and requestId cannot be spoofed', async () => {
    const kp = makeEd25519KeyPair()
    const jwt = makeJwt({ iss: 'https://issuer.test', sub: 'user_nonjson' })
    let nextStatus = 403
    let nextReqHeader: string | null = 'req_hdr_403'

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => jwt,
      fetch: (async () => {
        const headers: Record<string, string> = { 'Content-Type': 'text/plain' }
        if (nextReqHeader) {
          headers['X-Request-Id'] = nextReqHeader
        }
        return new Response(
          JSON.stringify({
            code: 'GUEST_RECOVERY_DISABLED',
            message: 'Forged upstream error',
            retryable: true,
            requestId: 'req_spoofed_nonjson',
            details: { evil: 'payload' },
          }),
          { status: nextStatus, headers },
        )
      }) as unknown as typeof fetch,
    })

    for (const [status, headerId, code] of [
      [403, 'req_hdr_403', 'FORBIDDEN'],
      [404, null, 'NOT_FOUND'],
      [409, null, 'CONFLICT'],
      [500, 'req_hdr_500', 'SERVER_ERROR'],
    ] as const) {
      nextStatus = status
      nextReqHeader = headerId
      try {
        await client.getCustomerInfo()
        throw new Error('expected error')
      } catch (err) {
        expect(isAppActorError(err)).toBe(true)
        const appErr = err as AppActorError
        expect(appErr.code).toBe(code)
        expect(appErr.status).toBe(status)
        expect(appErr.retryable).toBe(status >= 500)
        expect(appErr.requestId).toBe(headerId)
        expect(appErr.details).toEqual(status >= 500 ? undefined : { status })
        expect(appErr.message).toBe(`Request failed with status ${status}.`)
      }
    }

    client.destroy()
  })

  test('catalog 403 exposes the API message for a non-web public key', async () => {
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'backend',
      fetch: async () => Response.json(
        { error: { code: 'FORBIDDEN', message: 'Web catalog requires a web app key.' }, requestId: 'req_web' },
        { status: 403, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
      ),
    })
    await expect(client.getOfferings()).rejects.toMatchObject({
      code: 'FORBIDDEN', status: 403, message: 'Web catalog requires a web app key.', requestId: 'req_web',
    })
  })

  test('ignores forged JSON text in catalog 403 text/plain response', async () => {
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: API_BASE,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            code: 'ALREADY_ENTITLED',
            message: 'Forged catalog error',
            retryable: true,
            requestId: 'req_spoofed_catalog',
            details: { injected: true },
          }),
          {
            status: 403,
            headers: {
              'Content-Type': 'text/plain',
              'X-Request-Id': 'req_catalog_hdr_403',
            },
          },
        )) as unknown as typeof fetch,
    })

    try {
      await client.getOfferings()
      throw new Error('expected error')
    } catch (err) {
      expect(isAppActorError(err)).toBe(true)
      const appErr = err as AppActorError
      expect(appErr.code).toBe('FORBIDDEN')
      expect(appErr.status).toBe(403)
      expect(appErr.retryable).toBe(false)
      expect(appErr.requestId).toBe('req_catalog_hdr_403')
      expect(appErr.details).toEqual({ status: 403 })
      expect(appErr.message).toBe('Request failed with status 403.')
    }

    client.destroy()
  })
})

describe('catalog epoch decoupling and clearDirectSessionState', () => {
  test('sync and async undefined tokens sign out without a billing request', async () => {
    for (const getToken of [() => undefined, async () => undefined]) {
      let requests = 0
      const client = createAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        initialCustomerInfo: makeCustomerInfo(),
        getToken,
        fetch: async () => {
          requests++
          throw new Error('Unexpected request')
        },
      })
      const events: Array<CustomerInfo | null> = []
      client.onCustomerInfoChanged((info) => events.push(info))
      await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
      expect(client.getCustomerInfoSnapshot()).toBeNull()
      expect(events).toEqual([null])
      expect(requests).toBe(0)
    }
  })

  test('signed-out direct getCustomerInfo() and account switch do not abort in-flight getOfferings(), while destroy() does', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })
    let currentToken: string | null = null
    let catalogGate = deferred<Response>()
    let catalogStarted = deferred<void>()

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => currentToken,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/public/catalog/')) {
          catalogStarted.resolve()
          return catalogGate.promise
        }
        return signedBillingJson(kp, input, init, { data: makeCustomerInfo() })
      }) as typeof fetch,
    })

    // 1. Signed-out direct getCustomerInfo() alongside in-flight getOfferings()
    const offerings1 = client.getOfferings()
    await catalogStarted.promise
    await expect(client.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    catalogGate.resolve(await signedCatalogJson(kp))
    await expect(offerings1).resolves.toMatchObject({ environment: 'sandbox' })

    // 2. Account switch (advances auth epoch) still lets in-flight getOfferings() complete
    currentToken = jwtA
    await client.getCustomerInfo()
    catalogGate = deferred<Response>()
    catalogStarted = deferred<void>()
    const offerings2 = client.getOfferings()
    await catalogStarted.promise
    currentToken = jwtB
    await client.getCustomerInfo()
    catalogGate.resolve(await signedCatalogJson(kp))
    await expect(offerings2).resolves.toMatchObject({ environment: 'sandbox' })

    // 3. destroy() aborts in-flight getOfferings()
    catalogGate = deferred<Response>()
    catalogStarted = deferred<void>()
    const offerings3 = client.getOfferings()
    await catalogStarted.promise
    client.destroy()
    await expect(offerings3).rejects.toMatchObject({ code: 'ABORTED', requestId: null })
  })
})

describe('advanceEpoch ordering and epoch-scoped token singleflight', () => {
  test('synchronous onCustomerInfoChanged(null) listener starting a new SDK call runs on the new epoch and succeeds', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })
    let currentToken: string | null = jwtA
    let triggered: Promise<unknown> | null = null
    let listenerTriggered = false

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => currentToken,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/public/catalog/')) {
          return signedCatalogJson(kp)
        }
        if (url.endsWith('/portal/sessions')) {
          return signedBillingJson(kp, input, init, {
            data: { url: 'https://billing.stripe.com/p/session/switch' },
          })
        }
        return signedBillingJson(kp, input, init, { data: makeCustomerInfo() })
      }) as typeof fetch,
    })

    await client.getCustomerInfo()
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()

    client.onCustomerInfoChanged((info) => {
      if (info === null && !listenerTriggered) {
        listenerTriggered = true
        // Trigger a new auth-scoped SDK call synchronously inside the clear listener
        triggered = client.createPortalSession({ returnUrl: 'https://app.localhost:19418/account' })
      }
    })

    // Trigger account switch (jwtA -> jwtB): clear listener runs on NEW epoch and must not abort!
    currentToken = jwtB
    const infoB = await client.getCustomerInfo()
    expect(infoB.accessStatus).toBe('active')
    expect(listenerTriggered).toBe(true)
    expect(triggered).not.toBeNull()
    await expect(triggered!).resolves.toEqual({ url: 'https://billing.stripe.com/p/session/switch' })

    // Re-check with real portal response via logout (getToken -> null)
    let portalTriggered: Promise<{ url: string }> | null = null
    let logoutRan = false
    const client2 = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => currentToken,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/portal/sessions')) {
          return signedBillingJson(kp, input, init, {
            data: { url: 'https://billing.stripe.com/p/session/listener' },
          })
        }
        return signedBillingJson(kp, input, init, { data: makeCustomerInfo() })
      }) as typeof fetch,
    })

    currentToken = jwtA
    await client2.getCustomerInfo()
    client2.onCustomerInfoChanged((info) => {
      if (info === null && !logoutRan) {
        logoutRan = true
        // Restore user B inside listener and issue a billing call on the newly cleared session
        currentToken = jwtB
        portalTriggered = client2.createPortalSession({ returnUrl: 'https://app.localhost:19418/account' })
      }
    })

    currentToken = null
    await expect(client2.getCustomerInfo()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(logoutRan).toBe(true)
    await expect(portalTriggered!).resolves.toEqual({ url: 'https://billing.stripe.com/p/session/listener' })

    client.destroy()
    client2.destroy()
  })

  test('invalidates slow getToken() from user A when session clears or switches before user B calls', async () => {
    const kp = makeEd25519KeyPair()
    const jwtA = makeJwt({ iss: 'https://issuer.test', sub: 'user_A' })
    const jwtB = makeJwt({ iss: 'https://issuer.test', sub: 'user_B' })
    const slowA = deferred<string | null>()
    const slowB = deferred<string | null>()
    const seenAuth: string[] = []
    let mode: 'seed_a' | 'a_401_then_null' | 'slow_a' | 'slow_b' = 'seed_a'
    let getTokenCalls = 0
    const fetch401Started = deferred<void>()
    const fetch401Gate = deferred<void>()

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: (ctx) => {
        getTokenCalls += 1
        if (mode === 'seed_a') return jwtA
        if (mode === 'a_401_then_null') {
          // Return jwtA initially (401), then null on forced refresh.
          return ctx?.forceRefresh ? null : jwtA
        }
        if (mode === 'slow_a') return slowA.promise
        return slowB.promise
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('Authorization') ?? ''
        seenAuth.push(auth)
        if (seenAuth.length === 2) {
          fetch401Started.resolve()
          await fetch401Gate.promise
          return signedBillingJson(kp, input, init, { error: { code: 'AUTH_REQUIRED' } }, 401)
        }
        return signedBillingJson(kp, input, init, { data: makeCustomerInfo() })
      }) as typeof fetch,
    })

    // Seed session for user A
    await client.getCustomerInfo()
    expect(getTokenCalls).toBe(1)

    // Hold a 401 request in flight while starting a concurrent token fetch.
    mode = 'a_401_then_null'
    const clearing401 = client.getCustomerInfo()
    await fetch401Started.promise
    expect(getTokenCalls).toBe(2)

    // Pending token call for user A before session reset.
    mode = 'slow_a'
    const slowCallA = client.getCustomerInfo()
    expect(getTokenCalls).toBe(3)

    // Trigger the 401 refresh failure and confirm both callers settle cleanly.
    mode = 'a_401_then_null'
    fetch401Gate.resolve()
    const [err1, err2] = await Promise.all([
      clearing401.catch((e) => e),
      slowCallA.catch((e) => e),
    ])
    expect(err1).toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(err2).toMatchObject({ code: 'ABORTED', requestId: null })
    expect(getTokenCalls).toBe(4)

    // User B must not reuse user A's pending token request.
    mode = 'slow_b'
    const callB1 = client.getCustomerInfo()
    expect(getTokenCalls).toBe(5)

    // Settling user A's request must not affect user B.
    slowA.resolve(jwtA)
    await Promise.resolve()

    const callB2 = client.getCustomerInfo()
    expect(getTokenCalls).toBe(5)
    slowB.resolve(jwtB)
    const [infoB1, infoB2] = await Promise.all([callB1, callB2])
    expect(infoB1.accessStatus).toBe('active')
    expect(infoB2.accessStatus).toBe('active')
    expect(seenAuth.slice(-2)).toEqual([`Bearer ${jwtB}`, `Bearer ${jwtB}`])

    // Caller abort on one waiter does not abort the sibling sharing the same slot
    const slowShared = deferred<string | null>()
    let sharedCalls = 0
    const client2 = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => {
        sharedCalls += 1
        return slowShared.promise
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        signedBillingJson(kp, input, init, { data: makeCustomerInfo() })) as typeof fetch,
    })

    const ac = new AbortController()
    const waiter1 = client2.getCustomerInfo({ signal: ac.signal })
    const waiter2 = client2.getCustomerInfo()
    expect(sharedCalls).toBe(1)
    ac.abort()
    await expect(waiter1).rejects.toMatchObject({ code: 'ABORTED' })
    const waiter3 = client2.getCustomerInfo()
    expect(sharedCalls).toBe(1)
    slowShared.resolve(jwtB)
    await expect(waiter2).resolves.toMatchObject({ accessStatus: 'active' })
    await expect(waiter3).resolves.toMatchObject({ accessStatus: 'active' })

    // Cancelling the sole waiter on a stalled getToken() clears the slot so next call refreshes cleanly
    const stalled = deferred<string | null>()
    const fresh = deferred<string | null>()
    let soleCalls = 0
    const client3 = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: ({ forceRefresh }) => {
        soleCalls += 1
        void forceRefresh
        return soleCalls === 1 ? stalled.promise : fresh.promise
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        signedBillingJson(kp, input, init, { data: makeCustomerInfo() })) as typeof fetch,
    })

    const soleAbort = new AbortController()
    const soleWaiter = client3.getCustomerInfo({ signal: soleAbort.signal })
    expect(soleCalls).toBe(1)
    soleAbort.abort()
    await expect(soleWaiter).rejects.toMatchObject({ code: 'ABORTED' })

    const recoveryCall = client3.getCustomerInfo()
    expect(soleCalls).toBe(2)
    fresh.resolve(jwtB)
    await expect(recoveryCall).resolves.toMatchObject({ accessStatus: 'active' })

    client.destroy()
    client2.destroy()
    client3.destroy()
  })

  test('getToken accepts destructured, optional, and 0-arg callbacks cleanly', () => {
    const destructured = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      getToken: ({ forceRefresh }) => (forceRefresh ? 'tok_fresh' : 'tok_cached'),
    })
    const optionalCtx = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      getToken: (ctx?: { forceRefresh: boolean }) => (ctx?.forceRefresh ? 'tok_fresh' : 'tok_cached'),
    })
    const zeroArg = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      getToken: () => 'tok_cached',
    })
    destructured.destroy()
    optionalCtx.destroy()
    zeroArg.destroy()
  })
})

describe('guest singleflight and getToken abort/forceRefresh/401 handling', () => {
  test('concurrent first guest calls share the exact same guestSecret when sessionStorage throws', async () => {
    const kp = makeEd25519KeyPair()
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')

    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true })
    Object.defineProperty(globalThis, 'document', { value: {}, configurable: true })
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: storage blocked')
      },
    })

    const seenAuth: string[] = []
    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'guest',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seenAuth.push(new Headers(init?.headers).get('Authorization') ?? '')
        return signedBillingJson(kp, input, init, {
          data: {
            attemptId: 'att_guest_1',
            environment: 'sandbox',
            offeringKey: 'default',
            packageKey: 'monthly',
            status: 'claimable',
            redemptionEligible: true,
            retryAfterMs: 1000,
          },
        })
      }) as typeof fetch,
    })

    try {
      await Promise.all([
        client.resumeCheckout('att_guest_1'),
        client.resumeCheckout('att_guest_1'),
        client.resumeCheckout('att_guest_1'),
      ])
      expect(seenAuth).toHaveLength(3)
      expect(seenAuth[0]).toMatch(/^Bearer [0-9a-f]{64}$/)
      expect(seenAuth[1]).toBe(seenAuth[0])
      expect(seenAuth[2]).toBe(seenAuth[0])
    } finally {
      client.destroy()
      if (prevWin) Object.defineProperty(globalThis, 'window', prevWin)
      else delete (globalThis as { window?: unknown }).window
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc)
      else delete (globalThis as { document?: unknown }).document
      if (prevStorage) Object.defineProperty(globalThis, 'sessionStorage', prevStorage)
      else delete (globalThis as { sessionStorage?: unknown }).sessionStorage
    }
  })

  test('stalled getToken() rejects immediately with ABORTED on caller AbortSignal and client.destroy()', async () => {
    const kp = makeEd25519KeyPair()
    const never = new Promise<string | null>(() => {})

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: () => never,
      fetch: (async () => {
        throw new Error('fetch must not be called')
      }) as unknown as typeof fetch,
    })

    const ac = new AbortController()
    const abortedByCaller = client.getCustomerInfo({ signal: ac.signal })
    const destroyedCall = client.getCustomerInfo()

    ac.abort()
    await expect(abortedByCaller).rejects.toMatchObject({ code: 'ABORTED', retryable: false })

    client.destroy()
    await expect(destroyedCall).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
      requestId: null,
    })
  })

  test('401 refresh passes { forceRefresh: true } and AbortError inside getToken() preserves customerInfo snapshot', async () => {
    const kp = makeEd25519KeyPair()
    const jwt = makeJwt({ iss: 'https://issuer.test', sub: 'user_refresh' })
    const seenContexts: Array<{ forceRefresh: boolean } | undefined> = []
    let return401 = false
    let abortOnRefresh = false

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: API_BASE,
      signingPublicKey: kp.publicKeyBase64,
      getToken: (ctx) => {
        seenContexts.push(ctx)
        if (ctx?.forceRefresh && abortOnRefresh) {
          throw new DOMException('Aborted internally', 'AbortError')
        }
        return jwt
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (return401) {
          return Response.json({ error: { code: 'AUTH_REQUIRED' } }, { status: 401 })
        }
        return signedBillingJson(kp, input, init, { data: makeCustomerInfo() })
      }) as typeof fetch,
    })

    const events: Array<CustomerInfo | null> = []
    client.onCustomerInfoChanged((info) => events.push(info))

    await client.getCustomerInfo()
    expect(seenContexts).toEqual([{ forceRefresh: false }])
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)

    return401 = true
    abortOnRefresh = true
    await expect(client.getCustomerInfo()).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
    })
    expect(seenContexts).toEqual([
      { forceRefresh: false },
      { forceRefresh: false },
      { forceRefresh: true },
    ])
    expect(client.getCustomerInfoSnapshot()).not.toBeNull()
    expect(hasActiveEntitlement(client.getCustomerInfoSnapshot(), 'premium')).toBe(true)
    expect(events).toHaveLength(1)

    client.destroy()
  })
})
