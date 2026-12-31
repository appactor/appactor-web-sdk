import { AppActorError, isAppActorError } from '../errors.js'
import type { ClientCore } from './core.js'
import { assertStillActive, combineAbortSignals, createAbortedError, isCancelled, raceAbort } from './shared.js'
import {
  errorSource,
  extractRequestId,
  markIfConfirmedNotFound,
  normalizeErrorResponse,
  normalizeThrownError,
} from './error-utils.js'

export const DEFAULT_TIMEOUT_MS = 15_000

const authRequiredResponses = new WeakSet<AppActorError>()
const requestCredentialsSupport = new WeakMap<typeof Request, boolean>()

function supportsRequestCredentials(): boolean {
  const RequestCtor = globalThis.Request
  if (typeof RequestCtor !== 'function') {
    return false
  }
  const cached = requestCredentialsSupport.get(RequestCtor)
  if (cached !== undefined) {
    return cached
  }
  let supported: boolean
  try {
    new RequestCtor('https://example.invalid', { credentials: 'omit' })
    supported = true
  } catch {
    supported = false
  }
  requestCredentialsSupport.set(RequestCtor, supported)
  return supported
}

function createTimeoutError(requestId: string | null): AppActorError {
  return new AppActorError({
    code: 'NETWORK_ERROR',
    message: 'Request timed out.',
    retryable: true,
    requestId,
  })
}

export function isJsonResponse(headers: Headers): boolean {
  return headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json'
}

export function parseJsonErrorBody(headers: Headers, bytes: Uint8Array): unknown {
  if (!isJsonResponse(headers)) return undefined
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}

export function safeParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

export interface HttpRequestOptions {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Record<string, string>
  body?: unknown
  rawBody?: string
  csrf?: boolean
  credentials?: RequestCredentials
  signal?: AbortSignal
  allowNonOk?: boolean
  ignoreEpoch?: boolean
}

export interface HttpRawResponse {
  bytes: Uint8Array
  headers: Headers
  status: number
  requestId: string | null
  epoch: number
}

export interface HttpResponse<T> {
  data: T
  headers: Headers
  status: number
  requestId: string | null
  epoch: number
}

export interface HttpTransportDeps {
  customFetch?: (input: string, init?: RequestInit) => Promise<Response>
  timeoutMs?: number
  activeControllers: Set<AbortController>
  epochAgnosticControllers?: Set<AbortController>
  getEpoch: () => number
  isDestroyed: () => boolean
}

export interface HttpTransport {
  requestRaw(options: HttpRequestOptions): Promise<HttpRawResponse>
  requestJson<T = unknown>(options: HttpRequestOptions): Promise<HttpResponse<T>>
}

export async function requestBackendJson<T>(
  core: ClientCore,
  requestEpoch: number,
  requestSeq: number | null,
  options: {
    url: string
    method: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: unknown
    signal?: AbortSignal
  },
  creatingCheckout?: AbortSignal,
): Promise<HttpResponse<T>> {
  try {
    return await core.http.requestJson<T>({
      ...options,
      credentials: 'same-origin',
      csrf: true,
    })
  } catch (err) {
    if (requestSeq !== null && isAppActorError(err) && authRequiredResponses.has(err)) {
      core.clearCustomerInfo(requestEpoch, requestSeq, true, creatingCheckout)
    }
    throw err
  }
}

function invokeFetch(
  customFetch: ((input: string, init?: RequestInit) => Promise<Response>) | undefined,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (customFetch) {
    return customFetch(url, init)
  }
  if (typeof globalThis.fetch !== 'function') {
    throw new AppActorError({
      code: 'NETWORK_ERROR',
      message: 'No fetch implementation is available in this runtime.',
      retryable: true,
      requestId: null,
    })
  }
  return globalThis.fetch(url, init)
}

export function createHttpTransport(deps: HttpTransportDeps): HttpTransport {
  const { customFetch, activeControllers, epochAgnosticControllers, getEpoch } = deps
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const requestRaw = async (options: HttpRequestOptions): Promise<HttpRawResponse> => {
    assertStillActive(deps, undefined, options.signal)

    const requestEpoch = getEpoch()
    const requestController = new AbortController()
    const timeoutController = new AbortController()
    const controllerSet =
      options.ignoreEpoch && epochAgnosticControllers
        ? epochAgnosticControllers
        : activeControllers
    controllerSet.add(requestController)
    let cleanup = () => {}
    let timedOut = false
    let responseRequestId: string | null = null

    const isStale = () =>
      isCancelled(deps, options.ignoreEpoch ? undefined : requestEpoch, options.signal) ||
      requestController.signal.aborted

    const timeoutId = setTimeout(() => {
      if (!isStale()) {
        timedOut = true
        timeoutController.abort(createTimeoutError(responseRequestId))
      }
    }, timeoutMs)

    try {
      const combined = combineAbortSignals([
        requestController.signal,
        options.signal,
        timeoutController.signal,
      ])
      cleanup = combined.cleanup

      const headers = new Headers(options.headers)
      if (!headers.has('Accept')) {
        headers.set('Accept', 'application/json')
      }
      if (options.csrf && !headers.has('X-AppActor-CSRF')) {
        headers.set('X-AppActor-CSRF', '1')
      }

      let serializedBody: string | undefined
      if (options.rawBody !== undefined) {
        if (!headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json')
        }
        serializedBody = options.rawBody
      } else if (options.body !== undefined) {
        if (!headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json')
        }
        serializedBody = JSON.stringify(options.body)
      }

      const init: RequestInit = {
        method: options.method ?? 'GET',
        headers,
        signal: combined.signal,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        ...(options.credentials !== undefined && supportsRequestCredentials()
          ? { credentials: options.credentials }
          : {}),
      }

      const response = await raceAbort(invokeFetch(customFetch, options.url, init), combined.signal)
      responseRequestId = extractRequestId(response.headers)
      const bytes = new Uint8Array(await raceAbort(response.arrayBuffer(), combined.signal))

      if (isStale()) {
        throw createAbortedError(responseRequestId)
      }

      if (!response.ok && !options.allowNonOk) {
        const parsedBody = parseJsonErrorBody(response.headers, bytes)
        const err = normalizeErrorResponse(response.status, parsedBody, response.headers)
        // Only an explicit BFF session failure can invalidate the backend cache.
        const code = errorSource(parsedBody)?.code
        if (err.status === 401 && (code === 'AUTH_REQUIRED' || code === 'INVALID_IDENTITY_TOKEN')) {
          authRequiredResponses.add(err)
        }
        markIfConfirmedNotFound(err, parsedBody)
        throw err
      }

      return {
        bytes,
        headers: response.headers,
        status: response.status,
        requestId: responseRequestId,
        epoch: requestEpoch,
      }
    } catch (err) {
      if (isStale()) {
        if (responseRequestId !== null) {
          throw createAbortedError(responseRequestId)
        }
        if (isAppActorError(err) && err.code === 'ABORTED') {
          throw err
        }
        throw createAbortedError()
      }
      if (timedOut) {
        throw createTimeoutError(responseRequestId)
      }
      throw normalizeThrownError(err, responseRequestId)
    } finally {
      clearTimeout(timeoutId)
      controllerSet.delete(requestController)
      cleanup()
    }
  }

  return {
    requestRaw,
    async requestJson<T = unknown>(options: HttpRequestOptions): Promise<HttpResponse<T>> {
      const raw = await requestRaw(options)
      const text = new TextDecoder().decode(raw.bytes)
      const parsed = text.length > 0 ? safeParseJson(text) : undefined
      const parsedBody = parsed?.ok ? parsed.value : undefined
      const requestId = extractRequestId(raw.headers, parsedBody)

      if (text.length === 0) {
        return {
          data: undefined as T,
          headers: raw.headers,
          status: raw.status,
          requestId,
          epoch: raw.epoch,
        }
      }

      if (!parsed?.ok) {
        throw new AppActorError({
          code: 'NETWORK_ERROR',
          message: 'Invalid JSON response from server.',
          retryable: true,
          requestId,
        })
      }

      return {
        data: parsed.value as T,
        headers: raw.headers,
        status: raw.status,
        requestId,
        epoch: raw.epoch,
      }
    },
  }
}
