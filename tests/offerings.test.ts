import { describe, expect, spyOn, test } from 'bun:test'
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto'
import {
  AppActorError,
  createAppActor,
  formatPackagePrice,
  isAppActorError,
  type WebOfferingsResult,
} from '../src/index.js'
import { createInternalAppActor } from '../src/internal/client.js'
import { V1_PUBLIC_KEY_BASE64 } from '../src/internal/signature.js'
import {
  computeEd25519KeyId,
  decodeBase64,
  sha256Hex,
  verifyEd25519Fallback,
} from '../src/internal/crypto.js'

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

interface TestKeyPair {
  privateKey: KeyObject
  rawPublicKey: Uint8Array
  publicKeyBase64: string
  keyId: string
}

function makeEd25519KeyPair(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  const raw = spki.subarray(SPKI_PREFIX.length)
  const keyId = createHash('sha256').update(spki).digest('hex').slice(0, 16)
  return {
    privateKey,
    rawPublicKey: new Uint8Array(raw),
    publicKeyBase64: raw.toString('base64'),
    keyId,
  }
}

function nodeSha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function makeOfferingsEnvelope(
  env: 'production' | 'sandbox' = 'sandbox',
  overrides: Record<string, unknown> = {},
) {
  return {
    data: {
      currentOffering: {
        displayName: 'Example Web Sandbox',
        lookupKey: 'example_web_sandbox',
        packages: [
          {
            amountMicros: 4990000,
            billingPeriodCount: 1,
            billingPeriodUnit: 'week',
            currency: 'USD',
            displayName: 'Weekly',
            entitlementKeys: ['premium'],
            lookupKey: 'weekly',
            offeringKey: 'example_web_sandbox',
            packageType: 'weekly',
            position: 0,
            productType: 'subscription',
            trialPeriodDays: 7,
            allowPromotionCodes: true,
            revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
          },
          {
            amountMicros: 49990000,
            billingPeriodCount: 1,
            billingPeriodUnit: 'year',
            currency: 'USD',
            displayName: 'Yearly',
            entitlementKeys: ['premium'],
            lookupKey: 'yearly',
            offeringKey: 'example_web_sandbox',
            packageType: 'annual',
            position: 1,
            productType: 'non_consumable',
            trialPeriodDays: 14,
            allowPromotionCodes: false,
            revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
          },
          {
            amountMicros: 500000000,
            billingPeriodCount: 1,
            billingPeriodUnit: 'month',
            currency: 'JPY',
            displayName: 'Monthly JP',
            entitlementKeys: ['premium'],
            lookupKey: 'monthly_jp',
            offeringKey: 'example_web_sandbox',
            packageType: 'monthly',
            position: 2,
            revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
          },
        ],
        revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
      },
      environment: env,
      offerings: [
        {
          displayName: 'Example Web Sandbox',
          lookupKey: 'example_web_sandbox',
          packages: [
            {
              amountMicros: 4990000,
              billingPeriodCount: 1,
              billingPeriodUnit: 'week',
              currency: 'USD',
              displayName: 'Weekly',
              entitlementKeys: ['premium'],
              lookupKey: 'weekly',
              offeringKey: 'example_web_sandbox',
              packageType: 'weekly',
              position: 0,
              revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
            },
            {
              amountMicros: 49990000,
              billingPeriodCount: 1,
              billingPeriodUnit: 'year',
              currency: 'USD',
              displayName: 'Yearly',
              entitlementKeys: ['premium'],
              lookupKey: 'yearly',
              offeringKey: 'example_web_sandbox',
              packageType: 'annual',
              position: 1,
              revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
            },
            {
              amountMicros: 500000000,
              billingPeriodCount: 1,
              billingPeriodUnit: 'month',
              currency: 'JPY',
              displayName: 'Monthly JP',
              entitlementKeys: ['premium'],
              lookupKey: 'monthly_jp',
              offeringKey: 'example_web_sandbox',
              packageType: 'monthly',
              position: 2,
              revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
            },
          ],
          revision: 'rev_01J9ZK4A7B8C9D0E1F2G3H4J5K',
        },
      ],
      ...overrides,
    },
    requestId: '9f8e7d6c5b4a3210',
  }
}

interface SignedCatalogOptions {
  apiKey: string
  env?: 'production' | 'sandbox'
  keyPair: TestKeyPair
  includeKeyId?: boolean
  keyIdOverride?: string
  rawBody?: string
  signedAt?: number
  expiresAt?: number
  etagOverride?: string
  bodyShaOverride?: string
  signatureOverride?: string
  omitHeaders?: string[]
  modeOverride?: string
}

function makeSignedCatalogResponse(opts: SignedCatalogOptions): Response {
  const env = opts.env ?? 'sandbox'
  const pkHash = nodeSha256Hex(opts.apiKey)
  const target = `/v1/public/catalog/${pkHash}/web/${env}/offerings`
  const body = opts.rawBody ?? JSON.stringify(makeOfferingsEnvelope(env))
  const bodySha = opts.bodyShaOverride ?? nodeSha256Hex(body)
  const etag = opts.etagOverride ?? `W/"${bodySha}"`
  const now = Math.floor(Date.now() / 1000)
  const signedAt = opts.signedAt ?? now
  const expiresAt = opts.expiresAt ?? signedAt + 600
  const payload = ['catalog-v1', pkHash, target, etag, String(signedAt), String(expiresAt), bodySha].join('\n')
  const signature =
    opts.signatureOverride ?? cryptoSign(null, Buffer.from(payload, 'utf8'), opts.keyPair.privateKey).toString('base64')

  const headers = new Headers({
    'Content-Type': 'application/json',
    ETag: etag,
    'X-AppActor-Signature-Mode': opts.modeOverride ?? 'catalog-v1',
    'X-AppActor-Signature': signature,
    'X-AppActor-Signature-Timestamp': String(signedAt),
    'X-AppActor-Signature-Expires': String(expiresAt),
    'X-AppActor-Body-SHA256': bodySha,
    'X-Request-Id': 'req_catalog_test',
  })

  if (opts.keyIdOverride !== undefined) {
    headers.set('X-AppActor-Key-Id', opts.keyIdOverride)
  } else if (opts.includeKeyId) {
    headers.set('X-AppActor-Key-Id', opts.keyPair.keyId)
  }

  for (const name of opts.omitHeaders ?? []) {
    headers.delete(name)
  }

  return new Response(body, { status: 200, headers })
}

async function expectSignatureInvalid(promise: Promise<unknown>, expectedReason?: string) {
  try {
    const value = await promise
    throw new Error(`Expected SIGNATURE_INVALID, but resolved with payload: ${JSON.stringify(value)}`)
  } catch (err) {
    expect(isAppActorError(err)).toBe(true)
    const appErr = err as AppActorError
    expect(appErr.code).toBe('SIGNATURE_INVALID')
    expect(appErr.retryable).toBe(false)
    if (expectedReason) {
      expect(appErr.details?.reason).toBe(expectedReason)
    }
    expect(JSON.stringify(appErr.toJSON())).not.toContain('example_web_sandbox')
  }
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

describe('getOfferings() + catalog-v1 Ed25519 verification', () => {
  test('pinned v1 public key computes the exact SPKI DER keyId matching Node crypto', async () => {
    const raw = decodeBase64(V1_PUBLIC_KEY_BASE64, 32)
    expect(raw).not.toBeNull()
    const spki = Buffer.concat([SPKI_PREFIX, Buffer.from(raw!)])
    const pub = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    expect(pub.asymmetricKeyType).toBe('ed25519')
    const expectedKeyId = createHash('sha256').update(spki).digest('hex').slice(0, 16)
    expect(await computeEd25519KeyId(raw!)).toBe(expectedKeyId)
    expect(await sha256Hex('pk_sandbox_example')).toBe(nodeSha256Hex('pk_sandbox_example'))
  })

  test('verifies valid signed 200 with and without X-AppActor-Key-Id and omits cookies/nonce/CSRF', async () => {
    const apiKey = 'pk_sandbox_example'
    const pkHash = nodeSha256Hex(apiKey)
    const kp = makeEd25519KeyPair()
    const seen: Array<{ url: string; headers: Headers; credentials: RequestCredentials | undefined }> = []

    const fetchWithKeyId = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        credentials: init?.credentials,
      })
      return makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })
    }) as typeof fetch

    const clientWithKeyId = createInternalAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
      fetch: fetchWithKeyId,
    })

    const resultA = await clientWithKeyId.getOfferings()
    expect(seen[0].url).toBe(`https://api.sandbox.appactor.test/v1/public/catalog/${pkHash}/web/sandbox/offerings`)
    expect(seen[0].headers.get('X-API-Key')).toBe(apiKey)
    expect(seen[0].headers.get('X-AppActor-Nonce')).toBeNull()
    expect(seen[0].headers.get('X-AppActor-CSRF')).toBeNull()
    expect(seen[0].credentials).toBe('omit')

    expect(resultA.environment).toBe('sandbox')
    expect(resultA.currentOffering?.lookupKey).toBe('example_web_sandbox')
    expect(resultA.offerings).toHaveLength(1)
    const pkgs = resultA.currentOffering!.packages
    expect(formatPackagePrice(pkgs[0], 'en-US')).toBe('$4.99')
    expect(formatPackagePrice(pkgs[1], 'en-US')).toBe('$49.99')
    expect(formatPackagePrice(pkgs[2], 'en-US')).toBe('¥500')
    expect(pkgs[0].productType).toBe('subscription')
    expect(pkgs[0].trialPeriodDays).toBe(7)
    expect(pkgs[0].allowPromotionCodes).toBe(true)
    // non_consumable never exposes trialPeriodDays
    expect(pkgs[1].productType).toBe('non_consumable')
    expect(pkgs[1].trialPeriodDays).toBeNull()
    expect(pkgs[1].allowPromotionCodes).toBe(false)
    // Cached catalog entries missing optional fields default safely
    expect(pkgs[2].productType).toBe('subscription')
    expect(pkgs[2].trialPeriodDays).toBeNull()
    expect(pkgs[2].allowPromotionCodes).toBe(false)

    // Without X-AppActor-Key-Id, using signingPublicKey fallback + strong ETag
    const strongTag = `"${nodeSha256Hex(JSON.stringify(makeOfferingsEnvelope('sandbox')))}"`
    const clientWithoutKeyId = createInternalAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      signingPublicKey: kp.publicKeyBase64,
      fetch: (async () =>
        makeSignedCatalogResponse({
          apiKey,
          keyPair: kp,
          includeKeyId: false,
          etagOverride: strongTag,
        })) as unknown as typeof fetch,
    })

    const resultB = await clientWithoutKeyId.getOfferings()
    expect(resultB.currentOffering?.lookupKey).toBe('example_web_sandbox')

    // Also verifies X-AppActor-Key-Id derived automatically when only signingPublicKey is supplied
    const clientDerivedKeyId = createInternalAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      signingPublicKey: kp.publicKeyBase64,
      fetch: (async () =>
        makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })) as unknown as typeof fetch,
    })
    const resultC = await clientDerivedKeyId.getOfferings()
    expect(resultC.offerings).toHaveLength(1)
  })

  test('pure-JS Ed25519 fallback passes RFC 8032 official vectors and rejects invalid/malleable signatures', async () => {
    // RFC 8032 §7.1 TEST 1 (empty message)
    const pub1 = hexToBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a')
    const sig1 = hexToBytes(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155' +
      '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    )
    expect(await verifyEd25519Fallback(sig1, new Uint8Array(0), pub1)).toBe(true)
    expect(await verifyEd25519Fallback(sig1, new Uint8Array([0x01]), pub1)).toBe(false)

    // RFC 8032 §7.1 TEST 2 (single byte 0x72)
    const pub2 = hexToBytes('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c')
    const sig2 = hexToBytes(
      '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da' +
      '085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
    )
    expect(await verifyEd25519Fallback(sig2, new Uint8Array([0x72]), pub2)).toBe(true)

    // Flipped signature bit
    const badSig = sig2.slice()
    badSig[10] ^= 0x01
    expect(await verifyEd25519Fallback(badSig, new Uint8Array([0x72]), pub2)).toBe(false)

    // Malleable S = S + L (S >= L must be rejected)
    const malleableSig = sig1.slice()
    const L = (1n << 252n) + 27742317777372353535851937790883648493n
    let s = 0n
    for (let i = 63; i >= 32; i -= 1) s = (s << 8n) | BigInt(malleableSig[i])
    s += L
    for (let i = 32; i < 64; i += 1) {
      malleableSig[i] = Number(s & 0xffn)
      s >>= 8n
    }
    expect(await verifyEd25519Fallback(malleableSig, new Uint8Array(0), pub1)).toBe(false)
  })

  test('falls back to pure-JS Ed25519 when WebCrypto throws NotSupportedError', async () => {
    const apiKey = 'pk_sandbox_fallback'
    const kp = makeEd25519KeyPair()
    const subtle = globalThis.crypto.subtle
    const notSupported = () =>
      Promise.reject(Object.assign(new Error('Ed25519 is not supported'), { name: 'NotSupportedError' }))

    const importSpy = spyOn(subtle, 'importKey').mockImplementation(notSupported as typeof subtle.importKey)
    const verifySpy = spyOn(subtle, 'verify').mockImplementation(notSupported as typeof subtle.verify)

    try {
      const client = createInternalAppActor({
        publicKey: apiKey,
        environment: 'sandbox',
        session: 'backend',
        apiBaseUrl: 'https://api.sandbox.appactor.test',
        signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
        fetch: (async () =>
          makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })) as unknown as typeof fetch,
      })

      const res = await client.getOfferings()
      expect(importSpy).toHaveBeenCalledTimes(1)
      expect(res.currentOffering?.lookupKey).toBe('example_web_sandbox')

      const badSigClient = createInternalAppActor({
        publicKey: apiKey,
        environment: 'sandbox',
        session: 'backend',
        apiBaseUrl: 'https://api.sandbox.appactor.test',
        signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
        fetch: (async () => {
          const body = JSON.stringify(makeOfferingsEnvelope('sandbox'))
          const valid = makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true, rawBody: body })
          const sigBytes = Buffer.from(valid.headers.get('X-AppActor-Signature')!, 'base64')
          sigBytes[5] ^= 0x01
          return makeSignedCatalogResponse({
            apiKey,
            keyPair: kp,
            includeKeyId: true,
            rawBody: body,
            signatureOverride: sigBytes.toString('base64'),
          })
        }) as unknown as typeof fetch,
      })

      await expectSignatureInvalid(badSigClient.getOfferings(), 'ed25519_mismatch')
      expect(importSpy).toHaveBeenCalledTimes(2)
    } finally {
      importSpy.mockRestore()
      verifySpy.mockRestore()
    }
  })

  test('rejects tampered body, bad signature, missing headers, expired/invalid timestamps, unknown/malformed keyId, and wrong key with zero leaked payload', async () => {
    const apiKey = 'pk_sandbox_sec'
    const kp = makeEd25519KeyPair()
    const rogueKp = makeEd25519KeyPair()
    const now = Math.floor(Date.now() / 1000)

    const makeClient = (
      resFactory: () => Response,
      useDefaultKey = false,
    ) =>
      createInternalAppActor({
        publicKey: apiKey,
        environment: 'sandbox',
        session: 'backend',
        apiBaseUrl: 'https://api.sandbox.appactor.test',
        ...(useDefaultKey
          ? {}
          : { signingKeys: { [kp.keyId]: kp.publicKeyBase64 }, signingPublicKey: kp.publicKeyBase64 }),
        fetch: (async () => resFactory()) as unknown as typeof fetch,
      })

    // 1. Tampered JSON body (raw bytes changed)
    await expectSignatureInvalid(
      makeClient(() => {
        const res = makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })
        const body = JSON.stringify(makeOfferingsEnvelope('sandbox')).replace('4990000', '10000')
        return new Response(body, { status: 200, headers: res.headers })
      }).getOfferings(),
      'body_sha_mismatch',
    )

    // 2. Bad Ed25519 signature (valid body SHA and ETag, signature flipped)
    await expectSignatureInvalid(
      makeClient(() => {
        const body = JSON.stringify(makeOfferingsEnvelope('sandbox'))
        const valid = makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true, rawBody: body })
        const sigBytes = Buffer.from(valid.headers.get('X-AppActor-Signature')!, 'base64')
        sigBytes[0] ^= 0xff
        return makeSignedCatalogResponse({
          apiKey,
          keyPair: kp,
          includeKeyId: true,
          rawBody: body,
          signatureOverride: sigBytes.toString('base64'),
        })
      }).getOfferings(),
      'ed25519_mismatch',
    )

    // 3. Missing signature headers
    for (const omitted of [
      'X-AppActor-Signature-Mode',
      'X-AppActor-Signature',
      'X-AppActor-Signature-Timestamp',
      'X-AppActor-Signature-Expires',
      'X-AppActor-Body-SHA256',
      'ETag',
    ]) {
      await expectSignatureInvalid(
        makeClient(() =>
          makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true, omitHeaders: [omitted] }),
        ).getOfferings(),
        'signature_missing',
      )
    }

    // 4. Expired signature (expires < now)
    await expectSignatureInvalid(
      makeClient(() =>
        makeSignedCatalogResponse({
          apiKey,
          keyPair: kp,
          includeKeyId: true,
          signedAt: now - 1000,
          expiresAt: now - 10,
        }),
      ).getOfferings(),
      'timestamp_out_of_range',
    )

    // 5. Future signedAt beyond 300s drift
    await expectSignatureInvalid(
      makeClient(() =>
        makeSignedCatalogResponse({
          apiKey,
          keyPair: kp,
          includeKeyId: true,
          signedAt: now + 600,
          expiresAt: now + 1200,
        }),
      ).getOfferings(),
      'timestamp_out_of_range',
    )

    // 6. Signature lifetime > 86400s
    await expectSignatureInvalid(
      makeClient(() =>
        makeSignedCatalogResponse({
          apiKey,
          keyPair: kp,
          includeKeyId: true,
          signedAt: now,
          expiresAt: now + 86_401,
        }),
      ).getOfferings(),
      'timestamp_invalid',
    )

    // 7. Unknown X-AppActor-Key-Id (must NOT fall back to signingPublicKey)
    await expectSignatureInvalid(
      makeClient(() =>
        makeSignedCatalogResponse({
          apiKey,
          keyPair: rogueKp,
          keyIdOverride: '0123456789abcdef',
        }),
      ).getOfferings(),
      'key_id_unknown',
    )

    // 8. Malformed X-AppActor-Key-Id (empty string / uppercase / short)
    for (const badId of ['', 'ABCDEF0123456789', 'short']) {
      await expectSignatureInvalid(
        makeClient(() =>
          makeSignedCatalogResponse({ apiKey, keyPair: kp, keyIdOverride: badId }),
        ).getOfferings(),
        'key_id_invalid',
      )
    }

    // 9. ETag mismatch (lowercase w/ is invalid per RFC 7232)
    await expectSignatureInvalid(
      makeClient(() => {
        const body = JSON.stringify(makeOfferingsEnvelope('sandbox'))
        return makeSignedCatalogResponse({
          apiKey,
          keyPair: kp,
          includeKeyId: true,
          rawBody: body,
          etagOverride: `w/"${nodeSha256Hex(body)}"`,
        })
      }).getOfferings(),
      'etag_mismatch',
    )

    // 10. Default pinned AppActor v1 key rejects signature from rogue keypair
    await expectSignatureInvalid(
      makeClient(
        () => makeSignedCatalogResponse({ apiKey, keyPair: rogueKp, includeKeyId: false }),
        true,
      ).getOfferings(),
      'ed25519_mismatch',
    )

    // 11. signingKeys without signingPublicKey rejects unsigned keyId-less response
    const keyringOnlyClient = createInternalAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
      fetch: (async () =>
        makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: false })) as unknown as typeof fetch,
    })
    await expectSignatureInvalid(keyringOnlyClient.getOfferings(), 'key_id_required')
  })

  test('maps 404 MISSING_WEB_OFFERING cleanly and respects destroy()/AbortSignal and one-shot initialOfferings', async () => {
    const apiKey = 'pk_sandbox_404'
    const kp = makeEd25519KeyPair()

    const client404 = createAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      fetch: (async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'MISSING_WEB_OFFERING',
              docUrl: 'https://docs.appactor.com/errors/missing_web_offering',
              message: 'No published web offering is configured for this app and environment.',
            },
            requestId: 'req_missing_off',
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch,
    })

    await expect(client404.getOfferings()).rejects.toMatchObject({
      code: 'MISSING_WEB_OFFERING',
      retryable: false,
      requestId: 'req_missing_off',
    })

    // One-shot initialOfferings returns seed on first call, refreshes via signed API on second
    const seed: WebOfferingsResult = {
      environment: 'sandbox',
      currentOffering: null,
      offerings: [],
    }
    let fetchCalls = 0
    const seededClient = createInternalAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      initialOfferings: seed,
      signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
      fetch: (async () => {
        fetchCalls += 1
        return makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })
      }) as unknown as typeof fetch,
    })
    expect(await seededClient.getOfferings()).toEqual(seed)
    expect(fetchCalls).toBe(0)
    const refreshed = await seededClient.getOfferings()
    expect(fetchCalls).toBe(1)
    expect(refreshed.currentOffering?.lookupKey).toBe('example_web_sandbox')

    // initialOfferings snapshot gets metadata defaults without mutating caller object
    const preUpgradePkg = {
      offeringKey: 'legacy_off',
      lookupKey: 'monthly',
      packageType: 'monthly',
      displayName: 'Monthly',
      position: 0,
      amountMicros: 9990000,
      currency: 'USD',
      billingPeriodUnit: 'month',
      billingPeriodCount: 1,
      entitlementKeys: ['premium'],
      revision: 'rev_legacy',
    } as unknown as NonNullable<WebOfferingsResult['currentOffering']>['packages'][number]
    const preUpgradeSeed: WebOfferingsResult = {
      environment: 'sandbox',
      currentOffering: { lookupKey: 'legacy_off', displayName: 'Legacy', revision: 'rev_legacy', packages: [preUpgradePkg] },
      offerings: [{ lookupKey: 'legacy_off', displayName: 'Legacy', revision: 'rev_legacy', packages: [preUpgradePkg] }],
    }
    const legacySeedClient = createAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      initialOfferings: preUpgradeSeed,
    })
    const normalizedSeed = await legacySeedClient.getOfferings()
    expect(normalizedSeed.currentOffering?.packages[0]).toMatchObject({
      productType: 'subscription',
      trialPeriodDays: null,
      allowPromotionCodes: false,
    })
    expect(normalizedSeed.offerings[0].packages[0]).toMatchObject({
      productType: 'subscription',
      trialPeriodDays: null,
      allowPromotionCodes: false,
    })
    expect('productType' in preUpgradePkg).toBe(false)
    expect('trialPeriodDays' in preUpgradePkg).toBe(false)
    expect('allowPromotionCodes' in preUpgradePkg).toBe(false)

    // forceRefresh: true bypasses and clears initialOfferings immediately
    let forcedFetchCalls = 0
    const forceClient = createInternalAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      initialOfferings: seed,
      signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
      fetch: (async () => {
        forcedFetchCalls += 1
        return makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })
      }) as unknown as typeof fetch,
    })
    const forced = await forceClient.getOfferings({ forceRefresh: true })
    expect(forcedFetchCalls).toBe(1)
    expect(forced.currentOffering?.lookupKey).toBe('example_web_sandbox')
    const afterForce = await forceClient.getOfferings()
    expect(forcedFetchCalls).toBe(2)
    expect(afterForce.currentOffering?.lookupKey).toBe('example_web_sandbox')

    // Abort mid-fetch rejects with ABORTED
    const abortClient = createAppActor({
      publicKey: apiKey,
      environment: 'sandbox',
      session: 'backend',
      apiBaseUrl: 'https://api.sandbox.appactor.test',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        })) as unknown as typeof fetch,
    })
    const pending = abortClient.getOfferings()
    await Promise.resolve()
    abortClient.destroy()
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED', retryable: false })

    // Cancellation during signature verification takes precedence over SIGNATURE_INVALID
    const controller = new AbortController()
    const subtle = globalThis.crypto.subtle
    const verifySpy = spyOn(subtle, 'verify').mockImplementation(async () => {
      controller.abort()
      return false
    })
    try {
      const verifyAbortClient = createInternalAppActor({
        publicKey: apiKey,
        environment: 'sandbox',
        session: 'backend',
        apiBaseUrl: 'https://api.sandbox.appactor.test',
        signingKeys: { [kp.keyId]: kp.publicKeyBase64 },
        fetch: (async () =>
          makeSignedCatalogResponse({ apiKey, keyPair: kp, includeKeyId: true })) as unknown as typeof fetch,
      })
      await expect(verifyAbortClient.getOfferings({ signal: controller.signal })).rejects.toMatchObject({
        code: 'ABORTED',
        retryable: false,
      })
    } finally {
      verifySpy.mockRestore()
    }
  })

  test('formatPackagePrice formats USD, JPY zero-decimal, and sub-cent values cleanly', () => {
    expect(formatPackagePrice({ amountMicros: 4990000, currency: 'USD' }, 'en-US')).toBe('$4.99')
    expect(formatPackagePrice({ amountMicros: 49990000, currency: 'USD' }, 'en-US')).toBe('$49.99')
    expect(formatPackagePrice({ amountMicros: 500000000, currency: 'JPY' }, 'en-US')).toBe('¥500')
    expect(formatPackagePrice({ amountMicros: 4995000, currency: 'usd' }, 'en-US')).toBe('$4.995')
    expect(() => formatPackagePrice({ amountMicros: Number.NaN, currency: 'USD' }, 'en-US')).toThrow(
      AppActorError,
    )
    for (const [pkg, locale] of [
      [{ amountMicros: 4990000, currency: 'INVALID' }, 'en-US'],
      [{ amountMicros: 4990000, currency: 'USD' }, 'not_a_locale!'],
    ] as const) {
      try {
        formatPackagePrice(pkg, locale)
        throw new Error('should have thrown')
      } catch (err) {
        expect(isAppActorError(err)).toBe(true)
        expect((err as AppActorError).code).toBe('VALIDATION_ERROR')
        expect((err as AppActorError).retryable).toBe(false)
      }
    }
  })
})
