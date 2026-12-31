import { AppActorError } from '../errors.js'

export const V1_PUBLIC_KEY_BASE64 = 'ucf5p+d5KfS0hZDKe/GFsDMumPpJtwdDHQFB9ymfMlA='

export const ROOT_PUBLIC_KEY_BASE64 = 'T7+gp+5ABLXlyTpnrWWVanJJcpuijExFBn5n/Ek/I1Q='

export const CERT_PREFIX = 'appactor-cert-v1'

export const MIN_PLAUSIBLE_TIMESTAMP = 1_700_000_000
export const MAX_PLAUSIBLE_TIMESTAMP = 4_102_444_800
export const MAX_CLOCK_OFFSET_SECONDS = 365 * 86_400

const SPKI_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
])

const ED25519_PUBLIC_KEY_BYTES = 32
const ED25519_SIGNATURE_BYTES = 64
const V2_CERT_HEADER_BYTES = 52
const V2_BLOB_BYTES = 180
const MAX_TIMESTAMP_DRIFT_SECONDS = 300
const MAX_SIGNATURE_LIFETIME_SECONDS = 86_400
const CERT_PREFIX_BYTES = new TextEncoder().encode(CERT_PREFIX)

const KEY_ID_RE = /^[0-9a-f]{16}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const NON_NEG_INT_RE = /^\d+$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

const keyCacheBySubtle = new WeakMap<SubtleCrypto, Map<string, CryptoKey>>()
let cachedV1KeyId: string | undefined

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new AppActorError({
      code: 'VALIDATION_ERROR',
      message: 'WebCrypto (crypto.subtle) is unavailable. Use HTTPS or localhost for a secure context.',
      retryable: false,
      requestId: null,
      details: { reason: 'crypto_unavailable' },
    })
  }
  return subtle
}

function signatureError(
  requestId: string | null,
  reason: string,
  message = 'Response signature verification failed.',
): AppActorError {
  return new AppActorError({
    code: 'SIGNATURE_INVALID',
    message,
    retryable: false,
    requestId,
    details: { reason },
  })
}

export function randomHexBytes(byteCount: number): string {
  const c = globalThis.crypto
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new AppActorError({
      code: 'VALIDATION_ERROR',
      message: 'WebCrypto getRandomValues is unavailable in this runtime.',
      retryable: false,
      requestId: null,
    })
  }
  return bytesToHex(c.getRandomValues(new Uint8Array(byteCount)))
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

export function decodeBase64(value: string, expectedLength?: number): Uint8Array | null {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    return null
  }
  try {
    const binary = atob(value)
    if (btoa(binary) !== value) {
      return null
    }
    if (expectedLength !== undefined && binary.length !== expectedLength) {
      return null
    }
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

export function buildEd25519Spki(rawPublicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  const spki = new Uint8Array(SPKI_ED25519_PREFIX.length + rawPublicKey.length)
  spki.set(SPKI_ED25519_PREFIX, 0)
  spki.set(rawPublicKey, SPKI_ED25519_PREFIX.length)
  return spki
}

export async function sha256Hex(value: Uint8Array | string): Promise<string> {
  const subtle = requireSubtle()
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  const digest = await subtle.digest('SHA-256', toArrayBuffer(bytes))
  return bytesToHex(new Uint8Array(digest))
}

export async function computeEd25519KeyId(rawPublicKey: Uint8Array): Promise<string> {
  const digest = await sha256Hex(buildEd25519Spki(rawPublicKey))
  return digest.slice(0, 16)
}

export function weakETagsMatch(lhs: string, rhs: string): boolean {
  const opaque = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag)
  return opaque(lhs) === opaque(rhs)
}

type ExtPoint = readonly [x: bigint, y: bigint, z: bigint, t: bigint]

interface CurveParams {
  p: bigint
  l: bigint
  p58: bigint
  d: bigint
  sqrtM1: bigint
  base: ExtPoint
}

let curveParams: CurveParams | undefined

function mod(a: bigint, m: bigint): bigint {
  const r = a % m
  return r >= 0n ? r : r + m
}

function powMod(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n
  let b = mod(base, m)
  let e = exp
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % m
    b = (b * b) % m
    e >>= 1n
  }
  return result
}

function leBytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    out = (out << 8n) | BigInt(bytes[i])
  }
  return out
}

function recoverX(y: bigint, xSign: number, p: bigint, p58: bigint, d: bigint, sqrtM1: bigint): bigint | null {
  if (y >= p) return null
  const y2 = mod(y * y, p)
  const u = mod(y2 - 1n, p)
  const v = mod(d * y2 + 1n, p)
  const v3 = mod(v * v * v, p)
  const v7 = mod(v3 * v3 * v, p)
  let x = mod(u * v3 * powMod(mod(u * v7, p), p58, p), p)
  const vxx = mod(v * x * x, p)
  if (vxx === mod(-u, p)) {
    x = mod(x * sqrtM1, p)
  } else if (vxx !== u) {
    return null
  }
  if (x === 0n && xSign === 1) return null
  if ((x & 1n) !== BigInt(xSign)) x = p - x
  return x
}

function getCurve(): CurveParams {
  if (curveParams) return curveParams
  const p = (1n << 255n) - 19n
  const l = (1n << 252n) + 27742317777372353535851937790883648493n
  const p58 = (p - 5n) >> 3n
  const d = mod(-121665n * powMod(121666n, p - 2n, p), p)
  const sqrtM1 = powMod(2n, (p - 1n) >> 2n, p)
  const by = mod(4n * powMod(5n, p - 2n, p), p)
  const bx = recoverX(by, 0, p, p58, d, sqrtM1)
  if (bx === null) throw new Error('Failed to initialize Ed25519 base point.')
  curveParams = { p, l, p58, d, sqrtM1, base: [bx, by, 1n, mod(bx * by, p)] }
  return curveParams
}

function decodePoint(bytes: Uint8Array, c: CurveParams): ExtPoint | null {
  if (bytes.length !== ED25519_PUBLIC_KEY_BYTES) return null
  const y = leBytesToBigInt(bytes) & ((1n << 255n) - 1n)
  const xSign = bytes[31] >> 7
  const x = recoverX(y, xSign, c.p, c.p58, c.d, c.sqrtM1)
  return x === null ? null : [x, y, 1n, mod(x * y, c.p)]
}

function addPoints(p1: ExtPoint, p2: ExtPoint, c: CurveParams): ExtPoint {
  const { p, d } = c
  const a = mod((p1[1] - p1[0]) * (p2[1] - p2[0]), p)
  const b = mod((p1[1] + p1[0]) * (p2[1] + p2[0]), p)
  const k = mod(2n * d * p1[3] * p2[3], p)
  const m = mod(2n * p1[2] * p2[2], p)
  const e = mod(b - a, p)
  const f = mod(m - k, p)
  const g = mod(m + k, p)
  const h = mod(b + a, p)
  return [mod(e * f, p), mod(g * h, p), mod(f * g, p), mod(e * h, p)]
}

function scalarMul(point: ExtPoint, scalar: bigint, c: CurveParams): ExtPoint {
  let acc: ExtPoint = [0n, 1n, 1n, 0n]
  let cur = point
  let n = scalar
  while (n > 0n) {
    if ((n & 1n) === 1n) acc = addPoints(acc, cur, c)
    cur = addPoints(cur, cur, c)
    n >>= 1n
  }
  return acc
}

export async function verifyEd25519Fallback(
  signature: Uint8Array,
  message: Uint8Array,
  rawPublicKey: Uint8Array,
): Promise<boolean> {
  const subtle = requireSubtle()
  if (signature.length !== ED25519_SIGNATURE_BYTES || rawPublicKey.length !== ED25519_PUBLIC_KEY_BYTES) {
    return false
  }
  const c = getCurve()
  const rBytes = signature.subarray(0, 32)
  const s = leBytesToBigInt(signature.subarray(32, 64))
  if (s >= c.l) return false
  const pubPoint = decodePoint(rawPublicKey, c)
  const rPoint = decodePoint(rBytes, c)
  if (!pubPoint || !rPoint) return false

  const hInput = new Uint8Array(64 + message.length)
  hInput.set(rBytes, 0)
  hInput.set(rawPublicKey, 32)
  hInput.set(message, 64)
  const digest = new Uint8Array(await subtle.digest('SHA-512', toArrayBuffer(hInput)))
  const k = leBytesToBigInt(digest) % c.l

  const lhs = scalarMul(c.base, s, c)
  const rhs = addPoints(rPoint, scalarMul(pubPoint, k, c), c)
  return mod(lhs[0] * rhs[2], c.p) === mod(rhs[0] * lhs[2], c.p) &&
    mod(lhs[1] * rhs[2], c.p) === mod(rhs[1] * lhs[2], c.p)
}

function isNotSupportedError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'NotSupportedError'
}

export async function verifyEd25519(
  signature: Uint8Array,
  message: Uint8Array,
  publicKeyBase64: string,
  rawPublicKey: Uint8Array,
): Promise<boolean> {
  const subtle = requireSubtle()
  if (signature.length !== ED25519_SIGNATURE_BYTES || rawPublicKey.length !== ED25519_PUBLIC_KEY_BYTES) {
    return false
  }
  if (typeof subtle.importKey !== 'function' || typeof subtle.verify !== 'function') {
    return verifyEd25519Fallback(signature, message, rawPublicKey)
  }

  try {
    let cache = keyCacheBySubtle.get(subtle)
    if (!cache) {
      cache = new Map()
      keyCacheBySubtle.set(subtle, cache)
    }
    let cryptoKey = cache.get(publicKeyBase64)
    if (!cryptoKey) {
      cryptoKey = await subtle.importKey(
        'spki',
        buildEd25519Spki(rawPublicKey),
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      cache.set(publicKeyBase64, cryptoKey)
    }
    return await subtle.verify({ name: 'Ed25519' }, cryptoKey, toArrayBuffer(signature), toArrayBuffer(message))
  } catch (err) {
    if (isNotSupportedError(err)) {
      return verifyEd25519Fallback(signature, message, rawPublicKey)
    }
    return false
  }
}

async function resolveSigningKey(
  keyId: string | null,
  signingKeys: Readonly<Record<string, string>> | undefined,
  signingPublicKey: string | undefined,
  requestId: string | null,
): Promise<{ base64: string; raw: Uint8Array }> {
  const hasCustomKeyring = signingKeys !== undefined
  const hasCustomFallback = signingPublicKey !== undefined

  if (keyId === null) {
    if (hasCustomKeyring && !hasCustomFallback) {
      throw signatureError(requestId, 'key_id_required')
    }
    const base64 = hasCustomFallback ? signingPublicKey : V1_PUBLIC_KEY_BASE64
    const raw = decodeBase64(base64, ED25519_PUBLIC_KEY_BYTES)
    if (!raw) throw signatureError(requestId, 'public_key_unavailable')
    return { base64, raw }
  }

  if (!KEY_ID_RE.test(keyId)) {
    throw signatureError(requestId, 'key_id_invalid')
  }

  let matchedBase64: string | undefined
  if (hasCustomKeyring) {
    matchedBase64 = Object.hasOwn(signingKeys, keyId) ? signingKeys[keyId] : undefined
  } else if (hasCustomFallback) {
    const rawFallback = decodeBase64(signingPublicKey, ED25519_PUBLIC_KEY_BYTES)
    if (!rawFallback) throw signatureError(requestId, 'public_key_unavailable')
    const derivedId = await computeEd25519KeyId(rawFallback)
    if (keyId === derivedId) matchedBase64 = signingPublicKey
  } else {
    if (!cachedV1KeyId) {
      const v1Raw = decodeBase64(V1_PUBLIC_KEY_BASE64, ED25519_PUBLIC_KEY_BYTES)
      if (!v1Raw) throw signatureError(requestId, 'public_key_unavailable')
      cachedV1KeyId = await computeEd25519KeyId(v1Raw)
    }
    if (keyId === cachedV1KeyId) matchedBase64 = V1_PUBLIC_KEY_BASE64
  }

  if (!matchedBase64) {
    throw signatureError(requestId, 'key_id_unknown')
  }
  const raw = decodeBase64(matchedBase64, ED25519_PUBLIC_KEY_BYTES)
  if (!raw) throw signatureError(requestId, 'public_key_unavailable')
  return { base64: matchedBase64, raw }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function readUInt64BE(bytes: Uint8Array, offset: number): bigint {
  let value = 0n
  for (let i = 0; i < 8; i += 1) {
    value = (value << 8n) | BigInt(bytes[offset + i])
  }
  return value
}

async function verifyV2Blob(params: {
  blob: Uint8Array
  payload: Uint8Array
  requestId: string | null
  nowSeconds: number
  certExpiryFloorSeconds?: number
  signingRootPublicKey?: string
  mismatchMessage?: string
}): Promise<void> {
  const {
    blob,
    payload,
    requestId,
    nowSeconds,
    certExpiryFloorSeconds,
    signingRootPublicKey,
    mismatchMessage,
  } = params
  const rootBase64 = signingRootPublicKey ?? ROOT_PUBLIC_KEY_BASE64
  const rootRaw = decodeBase64(rootBase64, ED25519_PUBLIC_KEY_BYTES)
  if (!rootRaw) {
    throw signatureError(requestId, 'public_key_unavailable')
  }

  const certHeader = blob.subarray(0, V2_CERT_HEADER_BYTES)
  const rootCertSig = blob.subarray(52, 116)
  const payloadSig = blob.subarray(116, V2_BLOB_BYTES)

  if (certHeader[0] !== 0x02 || certHeader[1] !== 0x00) {
    throw signatureError(requestId, 'signature_invalid')
  }

  const issuedAt = readUInt64BE(certHeader, 4)
  const expiresAt = readUInt64BE(certHeader, 12)
  const nowBigInt = BigInt(Math.floor(Math.max(0, nowSeconds)))
  if (nowBigInt < issuedAt) {
    throw signatureError(requestId, 'intermediate_cert_invalid', 'Response signature verification failed.')
  }
  const expiryCheckSec =
    certExpiryFloorSeconds !== undefined && Number.isFinite(certExpiryFloorSeconds)
      ? Math.max(nowSeconds, certExpiryFloorSeconds)
      : nowSeconds
  const expiryNowBigInt = BigInt(Math.floor(Math.max(0, expiryCheckSec)))
  if (expiryNowBigInt >= expiresAt) {
    throw signatureError(requestId, 'intermediate_key_expired', 'Response signature verification failed.')
  }

  const certPayload = new Uint8Array(CERT_PREFIX_BYTES.length + certHeader.length)
  certPayload.set(CERT_PREFIX_BYTES, 0)
  certPayload.set(certHeader, CERT_PREFIX_BYTES.length)
  const rootValid = await verifyEd25519(rootCertSig, certPayload, rootBase64, rootRaw)
  if (!rootValid) {
    throw signatureError(requestId, 'intermediate_cert_invalid', 'Response signature verification failed.')
  }

  const intermediateRaw = certHeader.subarray(20, 52)
  const intermediateBase64 = bytesToBase64(intermediateRaw)
  const valid = await verifyEd25519(payloadSig, payload, intermediateBase64, intermediateRaw)
  if (!valid) {
    throw signatureError(requestId, 'ed25519_mismatch', mismatchMessage)
  }
}

async function verifySignaturePayload(params: {
  signatureBytes: Uint8Array
  payload: Uint8Array
  headers: Headers
  requestId: string | null
  nowSeconds: number
  certExpiryFloorSeconds?: number
  signingKeys?: Readonly<Record<string, string>>
  signingPublicKey?: string
  signingRootPublicKey?: string
  mismatchMessage?: string
}): Promise<void> {
  const {
    signatureBytes,
    payload,
    headers,
    requestId,
    nowSeconds,
    certExpiryFloorSeconds,
    mismatchMessage,
  } = params
  if (signatureBytes.length === V2_BLOB_BYTES) {
    await verifyV2Blob({
      blob: signatureBytes,
      payload,
      requestId,
      nowSeconds,
      certExpiryFloorSeconds,
      signingRootPublicKey: params.signingRootPublicKey,
      mismatchMessage,
    })
    return
  }

  const key = await resolveSigningKey(
    headers.get('X-AppActor-Key-Id'),
    params.signingKeys,
    params.signingPublicKey,
    requestId,
  )
  const valid = await verifyEd25519(signatureBytes, payload, key.base64, key.raw)
  if (!valid) {
    throw signatureError(requestId, 'ed25519_mismatch', mismatchMessage)
  }
}

function decodeSignatureBlob(signature: string, requestId: string | null): Uint8Array {
  const bytes = decodeBase64(signature)
  if (!bytes || (bytes.length !== ED25519_SIGNATURE_BYTES && bytes.length !== V2_BLOB_BYTES)) {
    throw signatureError(requestId, 'signature_malformed')
  }
  return bytes
}

export interface VerifyCatalogInput {
  status: number
  headers: Headers
  body: Uint8Array
  pkHash: string
  canonicalTarget: string
  requestId: string | null
  signingKeys?: Readonly<Record<string, string>>
  signingPublicKey?: string
  signingRootPublicKey?: string
  nowSeconds?: number
  certExpiryFloorSeconds?: number
}

export async function verifyCatalogResponse(input: VerifyCatalogInput): Promise<void> {
  const { status, headers, body, pkHash, canonicalTarget, requestId } = input
  const mode = headers.get('X-AppActor-Signature-Mode')
  if (!mode || mode.toLowerCase() !== 'catalog-v1') {
    throw signatureError(requestId, mode ? 'signature_mode_invalid' : 'signature_missing')
  }

  const signature = headers.get('X-AppActor-Signature')
  const signed = headers.get('X-AppActor-Signature-Timestamp')
  const expires = headers.get('X-AppActor-Signature-Expires')
  const bodySha = headers.get('X-AppActor-Body-SHA256')
  const etag = headers.get('ETag')
  if (!signature || !signed || !expires || !bodySha || !etag) {
    throw signatureError(requestId, 'signature_missing')
  }

  const signatureBytes = decodeSignatureBlob(signature, requestId)

  if (!NON_NEG_INT_RE.test(signed) || !NON_NEG_INT_RE.test(expires)) {
    throw signatureError(requestId, 'timestamp_invalid')
  }
  const start = Number(signed)
  const end = Number(expires)
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end <= start ||
    end - start > MAX_SIGNATURE_LIFETIME_SECONDS
  ) {
    throw signatureError(requestId, 'timestamp_invalid')
  }

  if (!SHA256_HEX_RE.test(bodySha)) {
    throw signatureError(requestId, 'body_sha_invalid')
  }
  if (!weakETagsMatch(etag, `"${bodySha}"`)) {
    throw signatureError(requestId, 'etag_mismatch')
  }
  if (status !== 200) {
    throw signatureError(requestId, 'status_invalid')
  }

  const computedSha = await sha256Hex(body)
  if (computedSha !== bodySha) {
    throw signatureError(requestId, 'body_sha_mismatch')
  }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (start > now + MAX_TIMESTAMP_DRIFT_SECONDS || now >= end) {
    throw signatureError(requestId, 'timestamp_out_of_range')
  }

  const payload = ['catalog-v1', pkHash, canonicalTarget, etag, signed, expires, bodySha].join('\n')
  await verifySignaturePayload({
    signatureBytes,
    payload: new TextEncoder().encode(payload),
    headers,
    requestId,
    nowSeconds: now,
    signingKeys: input.signingKeys,
    signingPublicKey: input.signingPublicKey,
    signingRootPublicKey: input.signingRootPublicKey,
    mismatchMessage: 'Catalog response signature verification failed.',
  })
}

export interface VerifyNonceInput {
  status: number
  headers: Headers
  body: Uint8Array
  expectedNonce: string
  requestId: string | null
  apiKey?: string
  method?: string
  url?: string
  targetPath?: string
  requestBody?: Uint8Array
  includeStatus?: boolean
  includeApiKey?: boolean
  signingKeys?: Readonly<Record<string, string>>
  signingPublicKey?: string
  signingRootPublicKey?: string
  nowSeconds?: number
  certExpiryFloorSeconds?: number
}

export async function verifyNonceResponse(input: VerifyNonceInput): Promise<void> {
  const { headers, body, expectedNonce, requestId } = input
  const echoedNonce = headers.get('X-AppActor-Request-Nonce')
  const signature = headers.get('X-AppActor-Signature')
  const signed = headers.get('X-AppActor-Signature-Timestamp')
  if (!echoedNonce || !signature || !signed) {
    throw signatureError(requestId, 'signature_missing')
  }
  if (echoedNonce !== expectedNonce) {
    throw signatureError(requestId, 'nonce_mismatch')
  }
  const signatureBytes = decodeSignatureBlob(signature, requestId)
  if (!NON_NEG_INT_RE.test(signed)) {
    throw signatureError(requestId, 'timestamp_invalid')
  }
  const ts = Number(signed)
  if (!Number.isSafeInteger(ts)) {
    throw signatureError(requestId, 'timestamp_invalid')
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(now - ts) > MAX_TIMESTAMP_DRIFT_SECONDS) {
    throw signatureError(requestId, 'timestamp_out_of_range')
  }

  let bodyText: string
  try {
    bodyText = new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    throw signatureError(requestId, 'body_invalid_utf8')
  }

  const statusPart = input.includeStatus ? `${input.status}\n` : ''
  const apiKeyPart = input.includeApiKey ? `${input.apiKey ?? ''}\n` : ''
  let bindingPart = ''
  if (input.method !== undefined && (input.targetPath !== undefined || input.url !== undefined)) {
    const parsedUrl =
      input.targetPath !== undefined
        ? new URL(input.targetPath, 'https://appactor.invalid')
        : new URL(input.url!)
    const reqHash = await sha256Hex(input.requestBody ?? new Uint8Array(0))
    bindingPart = `${input.method}\n${parsedUrl.pathname}${parsedUrl.search}\n${reqHash}\n`
  }

  const payload = `${expectedNonce}\n${signed}\n${statusPart}${apiKeyPart}${bindingPart}${bodyText}`
  await verifySignaturePayload({
    signatureBytes,
    payload: new TextEncoder().encode(payload),
    headers,
    requestId,
    nowSeconds: now,
    certExpiryFloorSeconds: input.certExpiryFloorSeconds,
    signingKeys: input.signingKeys,
    signingPublicKey: input.signingPublicKey,
    signingRootPublicKey: input.signingRootPublicKey,
  })
}
