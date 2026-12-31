import { AppActorError } from '../errors.js'
import {
  ED25519_PUBLIC_KEY_BYTES,
  ED25519_SIGNATURE_BYTES,
  computeEd25519KeyId,
  decodeBase64,
  sha256Hex,
  verifyEd25519,
} from './crypto.js'

export const V1_PUBLIC_KEY_BASE64 = 'ucf5p+d5KfS0hZDKe/GFsDMumPpJtwdDHQFB9ymfMlA='

export const ROOT_PUBLIC_KEY_BASE64 = 'T7+gp+5ABLXlyTpnrWWVanJJcpuijExFBn5n/Ek/I1Q='

export const CERT_PREFIX = 'appactor-cert-v1'

export const MIN_PLAUSIBLE_TIMESTAMP = 1_700_000_000
export const MAX_PLAUSIBLE_TIMESTAMP = 4_102_444_800
export const MAX_CLOCK_OFFSET_SECONDS = 365 * 86_400

const V2_CERT_HEADER_BYTES = 52
const V2_BLOB_BYTES = 180
const MAX_TIMESTAMP_DRIFT_SECONDS = 300
const MAX_SIGNATURE_LIFETIME_SECONDS = 86_400
const CERT_PREFIX_BYTES = new TextEncoder().encode(CERT_PREFIX)

const KEY_ID_RE = /^[0-9a-f]{16}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const NON_NEG_INT_RE = /^\d+$/

let cachedV1KeyId: string | undefined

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

export function weakETagsMatch(lhs: string, rhs: string): boolean {
  const opaque = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag)
  return opaque(lhs) === opaque(rhs)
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
