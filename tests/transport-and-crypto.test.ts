import { describe, expect, test } from 'bun:test'
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto'
import { DEFAULT_TIMEOUT_MS, validateConfig } from '../src/config.js'
import { AppActorError } from '../src/errors.js'
import {
  normalizeErrorResponse,
  parseRetryAfterSeconds,
} from '../src/internal/error-utils.js'
import { createInternalAppActor } from '../src/internal/client.js'
import { createClientCore } from '../src/internal/core.js'
import {
  CERT_PREFIX,
  verifyNonceResponse,
} from '../src/internal/signature.js'

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PK = 'pk_sandbox_transport_123'

interface KeyPair {
  privateKey: KeyObject
  rawPublicKey: Buffer
  publicKeyBase64: string
  keyId: string
}

function makeEd25519KeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  const rawPublicKey = spki.subarray(SPKI_PREFIX.length)
  const keyId = createHash('sha256').update(spki).digest('hex').slice(0, 16)
  return { privateKey, rawPublicKey, publicKeyBase64: rawPublicKey.toString('base64'), keyId }
}

function makeV2Blob(params: {
  rootPrivateKey: KeyObject
  intermediate: KeyPair
  payload: Buffer
  issuedAt: number
  expiresAt: number
  version?: number
  flags?: number
  corruptRootSig?: boolean
}): string {
  const header = Buffer.alloc(52)
  header[0] = params.version ?? 0x02
  header[1] = params.flags ?? 0x00
  header.writeBigUInt64BE(BigInt(params.issuedAt), 4)
  header.writeBigUInt64BE(BigInt(params.expiresAt), 12)
  params.intermediate.rawPublicKey.copy(header, 20)

  const certPayload = Buffer.concat([Buffer.from(CERT_PREFIX, 'utf8'), header])
  const rootSig = Buffer.from(cryptoSign(null, certPayload, params.rootPrivateKey))
  if (params.corruptRootSig) {
    rootSig[0] ^= 0xff
  }
  const payloadSig = Buffer.from(cryptoSign(null, params.payload, params.intermediate.privateKey))
  return Buffer.concat([header, rootSig, payloadSig]).toString('base64')
}

function buildNoncePayload(params: {
  nonce: string
  timestamp: number
  status: number
  apiKey: string
  method: string
  targetPath: string
  requestBody: Buffer
  responseBody: Buffer
}): Buffer {
  const reqHash = createHash('sha256').update(params.requestBody).digest('hex')
  const prefix = `${params.nonce}\n${params.timestamp}\n${params.status}\n${params.apiKey}\n${params.method}\n${params.targetPath}\n${reqHash}\n`
  return Buffer.concat([Buffer.from(prefix, 'utf8'), params.responseBody])
}

function signedBillingResponse(params: {
  input: RequestInfo | URL
  init?: RequestInit
  bodyObj: unknown
  timestamp: number
  requestId?: string
  targetPathOverride?: string
  sign: (payload: Buffer) => { signature: string; keyId?: string }
}): Response {
  const reqHeaders = new Headers(params.init?.headers)
  const nonce = reqHeaders.get('X-AppActor-Nonce') ?? ''
  const method = (params.init?.method ?? 'GET').toUpperCase()
  const parsed = new URL(String(params.input))
  const targetPath = params.targetPathOverride ?? `${parsed.pathname}${parsed.search}`
  const reqBody = typeof params.init?.body === 'string'
    ? Buffer.from(params.init.body, 'utf8')
    : Buffer.alloc(0)
  const bodyBuf = Buffer.from(JSON.stringify(params.bodyObj), 'utf8')
  const payload = buildNoncePayload({
    nonce,
    timestamp: params.timestamp,
    status: 200,
    apiKey: PK,
    method,
    targetPath,
    requestBody: reqBody,
    responseBody: bodyBuf,
  })
  const { signature, keyId } = params.sign(payload)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Request-Id': params.requestId ?? 'req_signed_1',
    'X-AppActor-Request-Nonce': nonce,
    'X-AppActor-Signature': signature,
    'X-AppActor-Signature-Timestamp': String(params.timestamp),
  }
  if (keyId) {
    headers['X-AppActor-Key-Id'] = keyId
  }
  return new Response(bodyBuf, { status: 200, headers })
}

function signedCatalogResponse(params: {
  kp: KeyPair
  pkHash: string
  canonicalTarget: string
  timestamp: number
  expires: number
}): Response {
  const bodyObj = {
    data: { environment: 'sandbox', currentOffering: null, offerings: [] },
  }
  const bodyBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8')
  const bodySha = createHash('sha256').update(bodyBuf).digest('hex')
  const etag = `W/"${bodySha}"`
  const payload = [
    'catalog-v1',
    params.pkHash,
    params.canonicalTarget,
    etag,
    String(params.timestamp),
    String(params.expires),
    bodySha,
  ].join('\n')
  const signature = cryptoSign(null, Buffer.from(payload, 'utf8'), params.kp.privateKey).toString('base64')
  return new Response(bodyBuf, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': 'req_cat_1',
      'X-AppActor-Signature-Mode': 'catalog-v1',
      'X-AppActor-Signature': signature,
      'X-AppActor-Signature-Timestamp': String(params.timestamp),
      'X-AppActor-Signature-Expires': String(params.expires),
      'X-AppActor-Body-SHA256': bodySha,
      'X-AppActor-Key-Id': params.kp.keyId,
      ETag: etag,
    },
  })
}

async function sha256HexNode(value: string): Promise<string> {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

const SAMPLE_CUSTOMER_DATA = {
  environment: 'sandbox',
  accessStatus: 'active',
  fetchedAt: '2026-12-30T17:00:00.000Z',
  entitlements: [],
  subscriptions: [],
}

describe('Workers credentials compatibility', () => {
  test('omits RequestInit.credentials when Request throws on credentials option', async () => {
    const OriginalRequest = globalThis.Request
    class WorkersLikeRequest extends OriginalRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        if (init && 'credentials' in init && init.credentials !== undefined) {
          throw new TypeError("The 'credentials' field on 'RequestInitializerDict' is not implemented.")
        }
        super(input, init)
      }
    }

    let seenInit: RequestInit | undefined
    globalThis.Request = WorkersLikeRequest as typeof Request
    try {
      const core = createClientCore(
        validateConfig({
          publicKey: PK,
          environment: 'sandbox',
          session: 'backend',
          fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
            seenInit = init
            return new Response(JSON.stringify({ ok: true }), { status: 200 })
          }) as typeof fetch,
        }),
      )
      await core.http.requestJson({
        url: 'https://api.sandbox.appactor.test/v1/test',
        credentials: 'omit',
      })
      expect(seenInit).toBeDefined()
      expect('credentials' in seenInit!).toBe(false)
    } finally {
      globalThis.Request = OriginalRequest
    }
  })
})

describe('HTTP timeout & stale abort requestId', () => {
  test('defaults timeoutMs to 15000 and rejects out-of-range values', () => {
    const cfg = validateConfig({ publicKey: PK, environment: 'sandbox', session: 'backend' })
    expect(cfg.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    expect(DEFAULT_TIMEOUT_MS).toBe(15_000)
    expect(() =>
      validateConfig({ publicKey: PK, environment: 'sandbox', session: 'backend', timeoutMs: 99 }),
    ).toThrow(AppActorError)
    expect(() =>
      validateConfig({ publicKey: PK, environment: 'sandbox', session: 'backend', timeoutMs: 300_001 }),
    ).toThrow(AppActorError)
    expect(() =>
      validateConfig({ publicKey: PK, environment: 'sandbox', session: 'backend', timeoutMs: 150.5 }),
    ).toThrow(AppActorError)
  })

  test('times out hanging fetch and hanging body read as retryable NETWORK_ERROR (not ABORTED)', async () => {
    const fetchHangCore = createClientCore(
      validateConfig({
        publicKey: PK,
        environment: 'sandbox',
        session: 'backend',
        timeoutMs: 100,
        fetch: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
      }),
    )
    await expect(
      fetchHangCore.http.requestRaw({ url: 'https://api.sandbox.appactor.test/hang-fetch' }),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
      requestId: null,
    })

    const bodyHangCore = createClientCore(
      validateConfig({
        publicKey: PK,
        environment: 'sandbox',
        session: 'backend',
        timeoutMs: 100,
        fetch: (async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'X-Request-Id': 'req_body_hang' }),
          arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
        })) as unknown as typeof fetch,
      }),
    )
    await expect(
      bodyHangCore.http.requestRaw({ url: 'https://api.sandbox.appactor.test/hang-body' }),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
      requestId: 'req_body_hang',
    })
  })

  test('preserves response X-Request-Id when stale abort fires after headers arrive', async () => {
    let core!: ReturnType<typeof createClientCore>
    core = createClientCore(
      validateConfig({
        publicKey: PK,
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'X-Request-Id': 'req_after_headers' }),
          arrayBuffer: async () => {
            core.advanceEpoch()
            return new Uint8Array([123, 125]).buffer
          },
        })) as unknown as typeof fetch,
      }),
    )

    await expect(
      core.http.requestRaw({ url: 'https://api.sandbox.appactor.test/stale-after-headers' }),
    ).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
      requestId: 'req_after_headers',
    })
  })

  test('returns a null requestId on mid-body abort when response has no X-Request-Id header', async () => {
    let core!: ReturnType<typeof createClientCore>
    core = createClientCore(
      validateConfig({
        publicKey: PK,
        environment: 'sandbox',
        session: 'backend',
        fetch: (async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: () =>
            new Promise<ArrayBuffer>(() => {
              queueMicrotask(() => core.destroy())
            }),
        })) as unknown as typeof fetch,
      }),
    )

    await expect(
      core.http.requestRaw({ url: 'https://api.sandbox.appactor.test/mid-body-headerless' }),
    ).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
      requestId: null,
    })
  })
})

describe('HTTP 408, Retry-After & AppActorError metadata', () => {
  test('maps 408 and REQUEST_TIMEOUT to retryable NETWORK_ERROR and honors BFF retryable: true on 409', () => {
    const status408 = normalizeErrorResponse(
      408,
      undefined,
      new Headers({ 'Retry-After': '4', 'X-Request-Id': 'req_408' }),
    )
    expect(status408.code).toBe('NETWORK_ERROR')
    expect(status408.retryable).toBe(true)
    expect(status408.status).toBe(408)
    expect(status408.retryAfterMs).toBe(4000)
    expect(status408.details).toEqual({ retryAfterSeconds: 4, status: 408 })

    const rawTimeoutCode = normalizeErrorResponse(408, {
      error: { code: 'REQUEST_TIMEOUT', message: 'Upstream timed out' },
      requestId: 'req_rt_1',
    })
    expect(rawTimeoutCode.code).toBe('NETWORK_ERROR')
    expect(rawTimeoutCode.retryable).toBe(true)
    expect(rawTimeoutCode.status).toBe(408)
    expect(rawTimeoutCode.details).toEqual({ upstreamCode: 'REQUEST_TIMEOUT', status: 408 })

    const bff409 = normalizeErrorResponse(409, {
      code: 'CHECKOUT_LOCK_BUSY',
      message: 'Please retry',
      retryable: true,
      requestId: 'req_409',
    })
    expect(bff409.code).toBe('CONFLICT')
    expect(bff409.retryable).toBe(true)
    expect(bff409.status).toBe(409)
    expect(bff409.details).toEqual({ upstreamCode: 'CHECKOUT_LOCK_BUSY', status: 409 })

    const status503 = normalizeErrorResponse(
      503,
      undefined,
      new Headers({ 'Retry-After': '9', 'X-Request-Id': 'req_503_ra' }),
    )
    expect(status503.code).toBe('SERVER_ERROR')
    expect(status503.retryable).toBe(true)
    expect(status503.status).toBe(503)
    expect(status503.retryAfterMs).toBe(9000)
    expect(status503.details).toEqual({ retryAfterSeconds: 9 })
  })

  test('parseRetryAfterSeconds rejects negative numbers and malformed strings while accepting HTTP-dates', () => {
    expect(parseRetryAfterSeconds('-5')).toBeUndefined()
    expect(parseRetryAfterSeconds('-0')).toBeUndefined()
    expect(parseRetryAfterSeconds('foo 2099')).toBeUndefined()
    expect(parseRetryAfterSeconds('2099')).toBe(2099)
    expect(parseRetryAfterSeconds('1.2')).toBe(2)
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2099 07:28:00 GMT')).toBeGreaterThan(0)
  })
})

describe('canonical route binding for path-prefixed apiBaseUrl', () => {
  test('verifies signed billing requests when apiBaseUrl includes a proxy path prefix', async () => {
    const kp = makeEd25519KeyPair()
    const nowSec = Math.floor(Date.now() / 1000)
    const canonicalPath = '/v1/billing/me/entitlements?environment=sandbox'

    const client = createInternalAppActor({
      publicKey: PK,
      environment: 'sandbox',
      session: 'direct',
      apiBaseUrl: 'https://proxy.example.com/appactor',
      getToken: () => 'jwt_proxy_user',
      signingPublicKey: kp.publicKeyBase64,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe(`https://proxy.example.com/appactor${canonicalPath}`)
        return signedBillingResponse({
          input,
          init,
          bodyObj: { data: SAMPLE_CUSTOMER_DATA },
          timestamp: nowSec,
          targetPathOverride: canonicalPath,
          sign: (payload) => ({
            signature: cryptoSign(null, payload, kp.privateKey).toString('base64'),
            keyId: kp.keyId,
          }),
        })
      }) as typeof fetch,
    })

    const info = await client.getCustomerInfo()
    expect(info.accessStatus).toBe('active')
    client.destroy()
  })
})

describe('Ed25519 v2 180-byte cert-chain verification', () => {
  test('accepts valid v2 cert-chain and rejects expired, future issuedAt, bad flags, and bad root sig', async () => {
    const root = makeEd25519KeyPair()
    const intermediate = makeEd25519KeyPair()
    const nowSec = Math.floor(Date.now() / 1000)
    const nonce = '0123456789abcdef0123456789abcdef'
    const bodyObj = { data: SAMPLE_CUSTOMER_DATA }
    const bodyBytes = new Uint8Array(Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    const targetPath = '/v1/billing/me/entitlements?environment=sandbox'
    const payload = buildNoncePayload({
      nonce,
      timestamp: nowSec,
      status: 200,
      apiKey: PK,
      method: 'GET',
      targetPath,
      requestBody: Buffer.alloc(0),
      responseBody: Buffer.from(bodyBytes),
    })

    const verifyWithBlob = (blob: string) =>
      verifyNonceResponse({
        status: 200,
        headers: new Headers({
          'X-AppActor-Request-Nonce': nonce,
          'X-AppActor-Signature': blob,
          'X-AppActor-Signature-Timestamp': String(nowSec),
        }),
        body: bodyBytes,
        expectedNonce: nonce,
        requestId: 'req_v2',
        apiKey: PK,
        method: 'GET',
        targetPath,
        includeStatus: true,
        includeApiKey: true,
        signingRootPublicKey: root.publicKeyBase64,
        nowSeconds: nowSec,
      })

    // Valid
    await expect(
      verifyWithBlob(
        makeV2Blob({
          rootPrivateKey: root.privateKey,
          intermediate,
          payload,
          issuedAt: nowSec - 60,
          expiresAt: nowSec + 3600,
        }),
      ),
    ).resolves.toBeUndefined()

    // Expired
    await expect(
      verifyWithBlob(
        makeV2Blob({
          rootPrivateKey: root.privateKey,
          intermediate,
          payload,
          issuedAt: nowSec - 3600,
          expiresAt: nowSec,
        }),
      ),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID', details: { reason: 'intermediate_key_expired' } })

    // Future issuedAt
    await expect(
      verifyWithBlob(
        makeV2Blob({
          rootPrivateKey: root.privateKey,
          intermediate,
          payload,
          issuedAt: nowSec + 60,
          expiresAt: nowSec + 3600,
        }),
      ),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID', details: { reason: 'intermediate_cert_invalid' } })

    // Bad flags byte (0x01)
    await expect(
      verifyWithBlob(
        makeV2Blob({
          rootPrivateKey: root.privateKey,
          intermediate,
          payload,
          issuedAt: nowSec - 60,
          expiresAt: nowSec + 3600,
          flags: 0x01,
        }),
      ),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID', details: { reason: 'signature_invalid' } })

    // Bad root sig
    await expect(
      verifyWithBlob(
        makeV2Blob({
          rootPrivateKey: root.privateKey,
          intermediate,
          payload,
          issuedAt: nowSec - 60,
          expiresAt: nowSec + 3600,
          corruptRootSig: true,
        }),
      ),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID', details: { reason: 'intermediate_cert_invalid' } })
  })
})

describe('per-instance clock-skew calibration', () => {
  test('recovers on drifted clock via nonce-bound billing response, refuses catalog-v1 calibration, and stays instance-isolated', async () => {
    const kp = makeEd25519KeyPair()
    const realDateNow = Date.now
    const serverNowSec = 1_798_652_000
    const skewedDeviceMs = (serverNowSec - 86_400) * 1000
    const pkHash = await sha256HexNode(PK)
    const catalogTarget = `/v1/public/catalog/${pkHash}/web/sandbox/offerings`

    Date.now = () => skewedDeviceMs
    try {
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/public/catalog/')) {
          return signedCatalogResponse({
            kp,
            pkHash,
            canonicalTarget: catalogTarget,
            timestamp: serverNowSec - 60,
            expires: serverNowSec + 3600,
          })
        }
        return signedBillingResponse({
          input,
          init,
          bodyObj: { data: SAMPLE_CUSTOMER_DATA },
          timestamp: serverNowSec,
          sign: (payload) => ({
            signature: cryptoSign(null, payload, kp.privateKey).toString('base64'),
            keyId: kp.keyId,
          }),
        })
      }) as typeof fetch

      const clientA = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        getToken: () => 'jwt_clock_a',
        signingPublicKey: kp.publicKeyBase64,
        fetch: mockFetch,
      })
      const clientB = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        getToken: () => 'jwt_clock_b',
        signingPublicKey: kp.publicKeyBase64,
        fetch: mockFetch,
      })

      // catalog-v1 alone cannot calibrate clientA
      await expect(clientA.getOfferings()).rejects.toMatchObject({
        code: 'SIGNATURE_INVALID',
        details: { reason: 'timestamp_out_of_range' },
      })

      // Nonce-bound billing response calibrates clientA and succeeds
      const infoA = await clientA.getCustomerInfo()
      expect(infoA.accessStatus).toBe('active')

      // Subsequent catalog-v1 call on calibrated clientA succeeds
      const offeringsA = await clientA.getOfferings()
      expect(offeringsA.environment).toBe('sandbox')

      // Separate instance clientB remains uncalibrated (zero global state leakage)
      await expect(clientB.getOfferings()).rejects.toMatchObject({
        code: 'SIGNATURE_INVALID',
        details: { reason: 'timestamp_out_of_range' },
      })

      clientA.destroy()
      clientB.destroy()
    } finally {
      Date.now = realDateNow
    }
  })

  test('invalidates clock calibration after simulated device sleep drift (>30s wall vs monotonic)', () => {
    const realDateNow = Date.now
    const perfNow = globalThis.performance?.now
    const serverNowSec = 1_798_652_000
    let wallMs = (serverNowSec - 120) * 1000
    let monoMs = 1_000

    Date.now = () => wallMs
    if (globalThis.performance) {
      globalThis.performance.now = () => monoMs
    }
    try {
      const core = createClientCore(
        validateConfig({ publicKey: PK, environment: 'sandbox', session: 'backend' }),
      )
      expect(core.calibrateClock(serverNowSec)).toBe(true)
      expect(core.isClockCalibrated()).toBe(true)

      // Within tolerance: monotonic and wall both advance by 10s
      wallMs += 10_000
      monoMs += 10_000
      expect(core.getCalibratedNowSeconds()).toBeCloseTo(serverNowSec + 10, 3)
      expect(core.isClockCalibrated()).toBe(true)

      // Simulated sleep: wall clock jumps +60s while performance.now() stands still
      wallMs += 60_000
      expect(core.getCalibratedNowSeconds()).toBe(Math.floor(wallMs / 1000))
      expect(core.isClockCalibrated()).toBe(false)
    } finally {
      Date.now = realDateNow
      if (globalThis.performance && perfNow) {
        globalThis.performance.now = perfNow
      }
    }
  })

  test('rejects expired v2 cert replayed with past timestamp and refuses backwards rollback or skew-retry once calibrated', async () => {
    const root = makeEd25519KeyPair()
    const intermediate = makeEd25519KeyPair()
    const realDateNow = Date.now
    const perfNow = globalThis.performance?.now
    const deviceNowSec = 1_798_652_000
    const pastTs = deviceNowSec - 7_200
    let wallMs = deviceNowSec * 1000
    let monoMs = 1_000

    Date.now = () => wallMs
    if (globalThis.performance) {
      globalThis.performance.now = () => monoMs
    }
    try {
      // Expired v2 cert whose timestamp falls inside [issuedAt, expiresAt) must fail closed
      const pkHash = await sha256HexNode(PK)
      const catalogTarget = `/v1/public/catalog/${pkHash}/web/sandbox/offerings`
      const expiredReplayClient = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        getToken: () => 'jwt_expired_v2',
        signingRootPublicKey: root.publicKeyBase64,
        signingPublicKey: intermediate.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes('/v1/public/catalog/')) {
            return signedCatalogResponse({
              kp: intermediate,
              pkHash,
              canonicalTarget: catalogTarget,
              timestamp: pastTs - 60,
              expires: pastTs + 3_600,
            })
          }
          return signedBillingResponse({
            input,
            init,
            bodyObj: { data: SAMPLE_CUSTOMER_DATA },
            timestamp: pastTs,
            sign: (payload) => ({
              signature: makeV2Blob({
                rootPrivateKey: root.privateKey,
                intermediate,
                payload,
                issuedAt: pastTs - 3_600,
                expiresAt: pastTs + 3_600,
              }),
            }),
          })
        }) as typeof fetch,
      })

      await expect(expiredReplayClient.getCustomerInfo()).rejects.toMatchObject({
        code: 'SIGNATURE_INVALID',
      })
      // Clock must not have been calibrated backwards to pastTs
      await expect(expiredReplayClient.getOfferings()).rejects.toMatchObject({
        code: 'SIGNATURE_INVALID',
        details: { reason: 'timestamp_out_of_range' },
      })
      expiredReplayClient.destroy()

      // Calibrated core refuses backwards rollback beyond recalibration tolerance
      const core = createClientCore(
        validateConfig({ publicKey: PK, environment: 'sandbox', session: 'backend' }),
      )
      expect(core.calibrateClock(deviceNowSec)).toBe(true)
      wallMs += 10_000
      monoMs += 10_000
      expect(core.calibrateClock(deviceNowSec - 20)).toBe(false)
      expect(core.getCalibratedNowSeconds()).toBeCloseTo(deviceNowSec + 10, 3)

      // Calibrated billing client refuses skew-retry at an earlier server timestamp
      let billingCall = 0
      const calibratedClient = createInternalAppActor({
        publicKey: PK,
        environment: 'sandbox',
        session: 'direct',
        getToken: () => 'jwt_calibrated',
        signingPublicKey: intermediate.publicKeyBase64,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          billingCall += 1
          const ts = billingCall === 1 ? deviceNowSec : pastTs
          return signedBillingResponse({
            input,
            init,
            bodyObj: { data: SAMPLE_CUSTOMER_DATA },
            timestamp: ts,
            sign: (payload) => ({
              signature: cryptoSign(null, payload, intermediate.privateKey).toString('base64'),
              keyId: intermediate.keyId,
            }),
          })
        }) as typeof fetch,
      })

      expect((await calibratedClient.getCustomerInfo()).accessStatus).toBe('active')
      await expect(calibratedClient.getCustomerInfo()).rejects.toMatchObject({
        code: 'SIGNATURE_INVALID',
        details: { reason: 'timestamp_out_of_range' },
      })
      calibratedClient.destroy()
    } finally {
      Date.now = realDateNow
      if (globalThis.performance && perfNow) {
        globalThis.performance.now = perfNow
      }
    }
  })
})
