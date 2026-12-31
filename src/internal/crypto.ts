import { AppActorError } from '../errors.js'

const SPKI_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
])

export const ED25519_PUBLIC_KEY_BYTES = 32
export const ED25519_SIGNATURE_BYTES = 64
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

const keyCacheBySubtle = new WeakMap<SubtleCrypto, Map<string, CryptoKey>>()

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
