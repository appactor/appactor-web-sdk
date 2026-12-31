# Backend BFF Setup (`session: 'backend'`)

Use `session: 'backend'` when you already operate a merchant server and session cookie. Your AppActor secret key (`sk_`) stays strictly on the server and calls `/v1/web/*`, while the browser sends billing requests to same-origin `/api/billing/*`. Email recovery uses the public billing API through the BFF.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**. Use the key as issued and select `environment: 'sandbox' | 'production'` separately.
2. Connect Stripe separately for **Production** and **Sandbox** under the **Stripe** tab.
3. Sync your Stripe products in **Catalog › Products** and attach at least one **Entitlement** to each product.
4. Under **Dashboard → App → Stripe policies → Web checkout**, select your **Web offering**, tick **Allowed prices**, and register exact **Allowed redirect URLs** (**Allowed redirect URLs** also gates browser `Origin` checks for `/v1/billing/*` requests).

## BFF Route Contract (`/api/billing/*`)

Every BFF endpoint must:
- Derive identity strictly from the server-side `HttpOnly` (`Secure`, `SameSite=Lax` or `Strict`) session cookie — never trust `appUserId` from request JSON.
- Emit **no** `Access-Control-Allow-Origin` header and always set `Cache-Control: private, no-store`.
- Enforce CSRF checks (return **`403 FORBIDDEN`** on failure):
  - **Mutating `POST` routes:** verify exact `Origin` match + `X-AppActor-CSRF: 1` + reject `Sec-Fetch-Site: cross-site`.
  - **Read-only `GET` routes:** verify `Sec-Fetch-Site === 'same-origin'` when sent (reject `cross-site`), verify exact `Origin` if present, and require `X-AppActor-CSRF: 1` (or verified `HttpOnly` session cookie).
- Forward `Idempotency-Key` on checkout creation (and portal creation when supplied), and normalize errors to `{ code, message, retryable, requestId, details? }`. Preserve the server ID when present and use `null` otherwise (`requestId: string | null`).
- **Mask upstream `401` (invalid `sk_`) as `503`:** If AppActor rejects your server secret key with HTTP `401`, return HTTP `503` (`{ code: 'SERVER_ERROR', retryable: true, ... }`) instead of `401 AUTH_REQUIRED`, so the SDK does not clear cached user state.

| Browser Endpoint | Upstream AppActor call (`Bearer sk_...` except for recovery) | Required Upstream Fields & Notes |
| --- | --- | --- |
| `POST /api/billing/checkout` | `POST /v1/web/checkout/sessions` | Binds `appId`, `environment`, `offeringKey`, `packageKey`, `revision`, `successUrl`, `cancelUrl`, and verified `appUserId` (or SHA-256 `guestSessionHash` when `mode === 'guest'`, minting an `HttpOnly` guest cookie if absent). Consume `mode` locally and **do not** forward `mode` upstream (strict schema rejects unknown fields). Forward required `Idempotency-Key` (for SDK checkout) and optional `customerEmail`, `locale`, and `utm`. Preserve `attemptId`, `url` and the server’s `reused` flag. The SDK defaults an omitted flag to `false`. |
| `GET /api/billing/checkout/:attemptId` | `GET /v1/web/checkout/sessions/:attemptId?environment=<env>&...` | Requires query param `environment` plus **exactly one** of `appUserId` or `guestSessionHash` (and optional `appId`). Verifies `:attemptId` belongs to the current signed-in session or guest `HttpOnly` cookie (`404`/`403` otherwise). |
| `GET /api/billing/entitlements` | `GET /v1/web/users/:id/entitlements?environment=<env>` | Signed-in session only (`401 AUTH_REQUIRED` otherwise). Requires `environment` query param (optional `appId`). |
| `POST /api/billing/portal` | `POST /v1/web/billing-portal/sessions` | Signed-in session only (`401 AUTH_REQUIRED` for guest). Sends `appUserId`, `returnUrl`, `environment` (plus optional `appId`, `subscriptionId`, `locale`, and `Idempotency-Key`). Returns `{ url }`. |
| `POST /api/billing/checkout/:attemptId/redemption-link` | `POST /v1/web/redemption-links` | Guest `HttpOnly` session matching `:attemptId` only; explicit user click only. Sends `appId`, `environment`, `attemptId`, `guestSessionHash`, `bounceBaseUrl`, and optional `regenerate` (`boolean`). Forward the upstream `data` object unchanged. The SDK exposes `{ url }` from `createRedemptionLink()`. |
| `POST /api/billing/redemption-links/recover` | `POST /v1/billing/guest/redemption-links/recover` using `X-API-Key: pk_...` | Receives `{ email }`. The BFF supplies the environment and verified origin. Requires no guest cookie and returns `{ accepted: true }` when enabled. |

## Configure Allowed Redirect URLs

Under **Dashboard → App → Stripe policies → Web checkout → Allowed redirect URLs**, register **exact full callback URLs** separately for **Production** and **Sandbox**:

- **Exact full URL match required:** Every `successUrl`, `cancelUrl`, and browser-direct `returnUrl` must match an entry in **Allowed redirect URLs** character-for-character — including scheme, host, port (if non-default), path, and query string (e.g. `https://example.com/pricing?checkout=return`, **not** just the bare origin `https://example.com`). No fragments (`#`), credentials, or wildcards (`*`). Otherwise the API rejects the request with `400 VALIDATION_ERROR`. For backend portal requests, pass a valid `https://` `returnUrl` derived from your trusted app origin (such as `env.PUBLIC_APP_ORIGIN`).
- **`bounceBaseUrl`:** Checked against an exact entry in **Allowed redirect URLs** or a matching origin of an allowlisted entry; register the exact `bounceBaseUrl` URL explicitly per environment.
- Production requires non-loopback `https://` URLs; Sandbox allows `https://` or loopback `http://` (`localhost`, `*.localhost`, `127.0.0.1`, `::1`, `[::1]`).
- Example entries to register per environment:
  - **Production** (**Allowed redirect URLs**):
    - `successUrl`: `https://example.com/pricing?checkout=return`
    - `cancelUrl`: `https://example.com/pricing?checkout=cancelled`
    - `returnUrl`: `https://example.com/account`
    - `bounceBaseUrl`: `https://example.com/redeem`
  - **Sandbox** (**Allowed redirect URLs**):
    - `successUrl`: `http://localhost:3000/pricing?checkout=return`
    - `cancelUrl`: `http://localhost:3000/pricing?checkout=cancelled`
    - `returnUrl`: `http://localhost:3000/account`
    - `bounceBaseUrl`: `http://localhost:3000/redeem`

## 1. Initialize Browser Client

Use the same Web key, environment and `basePath` on the pricing and return pages. Match the environment to the BFF's `APPACTOR_ENV`. The SDK fetches the signed catalog directly from `https://api.appactor.com` by default. Allow that origin in CSP `connect-src` or set `apiBaseUrl` for a catalog proxy. A trusted `initialOfferings` seed covers only the first call. Passing `{ forceRefresh: true }` discards the seed.

This example opts in to [automatic UTM attribution](../README.md#automatic-utm-attribution). Omit `utm` to disable it or supply `canCollect` to check consent. Use `captureUtm()` after consent or route changes, `getUtm()` to read the campaign and `clearUtm()` on withdrawal.

```ts
import { createAppActor, hasActiveEntitlement } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'backend',
  basePath: '/api/billing',
  utm: true,
})

const unsubscribe = appactor.onCheckoutEvent(event => {
  if (event.type === 'checkout.pending') {
    console.log('Payment processing', event.attemptId)
  }
})

// Call from a buy button.
export async function startCheckout(mode: 'account' | 'guest') {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (!pkg) return
  const { attemptId, url, reused } = await appactor.checkout(pkg, { mode })
  if (reused) console.log('Continuing an existing checkout', attemptId)
  window.location.assign(url)
}

// Run on the success route configured by the BFF.
export async function handleCheckoutReturn(redeemButton: HTMLButtonElement) {
  redeemButton.hidden = true
  if (new URLSearchParams(window.location.search).get('checkout') !== 'return') return
  if (!appactor.getPendingCheckoutAttemptId()) return
  const attempt = await appactor.resumeCheckout()
  if (attempt.status === 'claimed' && attempt.customerInfo) {
    const info = attempt.customerInfo
    console.log('Premium access', hasActiveEntitlement(info, 'premium'))
  }
  if (attempt.redemptionEligible) {
    redeemButton.hidden = false
    redeemButton.onclick = async () => {
      const { url } = await appactor.createRedemptionLink(attempt.attemptId)
      window.location.assign(url)
    }
  }
  return attempt
}

export async function recoverGuestPurchase(email: string) {
  return appactor.requestRedemptionEmail(email)
}

// Call from the signed-in customer's Manage billing button.
export async function manageBilling() {
  const { url } = await appactor.createPortalSession()
  window.location.assign(url)
}
```

The SDK tracks the pending ID in this tab. If your server restores the ID separately, call `resumeCheckout(attemptId)`. All statuses except `pending_payment` clear the matching pending ID. Keep the returned `attempt.attemptId` for redemption. The BFF manages the guest cookie, so `storagePersisted` is exclusive to `session: 'guest'`.

A claimed checkout already attempts to refresh customer info. If the refresh fails, `customerInfo` is absent. An explicit BFF 401 with `AUTH_REQUIRED` or `INVALID_IDENTITY_TOKEN` during status polling clears the customer snapshot. See [SDK errors](../README.md#error-handling) for the canonical codes.

## 2. Self-Contained Server Handler Examples (Fetch API / Workers / Node)

```ts
interface Env {
  APPACTOR_API_BASE_URL: string
  APPACTOR_SECRET_KEY: string // sk_ — server-side only
  APPACTOR_PUBLIC_KEY: string // pk_ for guest email recovery
  APPACTOR_WEB_APP_ID: string
  APPACTOR_ENV: 'production' | 'sandbox'
  PUBLIC_APP_ORIGIN: string
  REDEMPTION_BOUNCE_BASE_URL: string // allowlisted URL (dedicated subdomain recommended for iOS Universal Links)
}

interface BffSession {
  appUserId?: string
  guestSessionHash?: string // 64-char lowercase SHA-256 hex of the HttpOnly guest cookie
}

const GUEST_COOKIE_NAME = 'aa_guest'

function json(body: unknown, status: number, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders)
  headers.set('Content-Type', 'application/json')
  headers.set('Cache-Control', 'private, no-store')
  return new Response(JSON.stringify(body), { status, headers })
}

function errorResponse(
  code: string,
  message: string,
  status: number,
  retryable = false,
  requestId: string | null = null,
  details?: Record<string, unknown>,
): Response {
  return json({ code, message, retryable, requestId, ...(details ? { details } : {}) }, status)
}

function verifyCsrf(req: Request, env: Env, mutating: boolean): Response | null {
  const origin = req.headers.get('origin')
  const secFetchSite = req.headers.get('sec-fetch-site')
  if (secFetchSite === 'cross-site' || (origin !== null && origin !== env.PUBLIC_APP_ORIGIN)) {
    return errorResponse('FORBIDDEN', 'CSRF check failed.', 403)
  }
  if (mutating && (origin !== env.PUBLIC_APP_ORIGIN || req.headers.get('x-appactor-csrf') !== '1')) {
    return errorResponse('FORBIDDEN', 'CSRF check failed.', 403)
  }
  if (!mutating && req.headers.get('x-appactor-csrf') !== '1') {
    return errorResponse('FORBIDDEN', 'CSRF check failed.', 403)
  }
  return null
}

function normalizeUpstreamError(payload: unknown, upstream: Response) {
  const { status } = upstream
  const envelope = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : undefined
  const apiError =
    typeof envelope?.error === 'object' && envelope.error !== null
      ? (envelope.error as Record<string, unknown>)
      : undefined
  const requestId = upstream.headers.get('x-request-id') ??
    (typeof envelope?.requestId === 'string' ? envelope.requestId : null)
  const isTransientStatus = status === 408 || status === 429 || status >= 500
  const statusCodes: Record<number, string> = {
    403: 'FORBIDDEN', 404: 'NOT_FOUND', 408: 'NETWORK_ERROR', 409: 'CONFLICT', 429: 'RATE_LIMITED',
  }
  const fallbackCode = status >= 500 ? 'SERVER_ERROR' : statusCodes[status] ?? 'VALIDATION_ERROR'
  return {
    code: typeof apiError?.code === 'string' ? apiError.code : fallbackCode,
    message: typeof apiError?.message === 'string' ? apiError.message : `Request failed with status ${status}.`,
    retryable: isTransientStatus || apiError?.code === 'PAYMENT_NOT_CONFIRMED',
    requestId,
    ...(apiError?.details !== undefined ? { details: apiError.details } : {}),
  }
}

async function forwardUpstream(upstream: Response, extraHeaders?: HeadersInit): Promise<Response> {
  const responseHeaders = new Headers(extraHeaders)
  const retryAfter = upstream.headers.get('retry-after')
  if (retryAfter !== null) responseHeaders.set('Retry-After', retryAfter)
  const mediaType = upstream.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  const payload = mediaType === 'application/json' ? await upstream.json().catch(() => null) : null
  // The BFF supplies the upstream credential. Its rejection is a service error.
  if (upstream.status === 401) {
    return json(
      {
        code: 'SERVER_ERROR',
        message: 'Billing service temporarily unavailable.',
        retryable: true,
        requestId: normalizeUpstreamError(payload, upstream).requestId,
      },
      503,
      responseHeaders,
    )
  }
  if (upstream.ok && payload && typeof payload === 'object' && 'data' in payload) {
    return json((payload as { data: unknown }).data, upstream.status, responseHeaders)
  }
  return json(normalizeUpstreamError(payload, upstream), upstream.status, responseHeaders)
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function mintGuestCookie(): Promise<{ guestSessionHash: string; setCookie: string }> {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const token = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('')
  return {
    guestSessionHash: await sha256Hex(token),
    setCookie: `${GUEST_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/api/billing; Max-Age=86400`,
  }
}

function appActorHeaders(env: Env, idempotencyKey?: string): HeadersInit {
  return {
    Authorization: `Bearer ${env.APPACTOR_SECRET_KEY}`, // sk_ never leaves the server
    'Content-Type': 'application/json',
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  }
}

// 1. POST /api/billing/checkout
export async function handleBillingCheckout(req: Request, env: Env, session: BffSession | null): Promise<Response> {
  const csrfErr = verifyCsrf(req, env, true)
  if (csrfErr) return csrfErr

  const idempotencyKey = req.headers.get('idempotency-key') ?? crypto.randomUUID()
  const { mode, offeringKey, packageKey, revision, customerEmail, locale, utm } = (await req.json()) as {
    offeringKey: string
    packageKey: string
    revision: string
    mode?: 'account' | 'guest'
    customerEmail?: string
    locale?: string
    utm?: { source?: string; medium?: string; campaign?: string; content?: string; term?: string }
  }

  if (mode !== undefined && mode !== 'account' && mode !== 'guest') {
    return errorResponse('VALIDATION_ERROR', "mode must be 'account' or 'guest'.", 400)
  }

  // Consume `mode` locally — never forward it to /v1/web/checkout/sessions (strict schema rejects unknown keys).
  let identity: { appUserId: string } | { guestSessionHash: string }
  let setCookie: string | undefined
  if (mode === 'account') {
    if (!session?.appUserId) return errorResponse('AUTH_REQUIRED', 'Sign in required.', 401)
    identity = { appUserId: session.appUserId }
  } else if (mode === 'guest') {
    if (session?.guestSessionHash) {
      identity = { guestSessionHash: session.guestSessionHash }
    } else {
      const minted = await mintGuestCookie()
      identity = { guestSessionHash: minted.guestSessionHash }
      setCookie = minted.setCookie
    }
  } else if (session?.appUserId) {
    identity = { appUserId: session.appUserId }
  } else if (session?.guestSessionHash) {
    identity = { guestSessionHash: session.guestSessionHash }
  } else {
    return errorResponse('AUTH_REQUIRED', 'Session required.', 401)
  }

  const upstream = await fetch(`${env.APPACTOR_API_BASE_URL}/v1/web/checkout/sessions`, {
    method: 'POST',
    headers: appActorHeaders(env, idempotencyKey),
    body: JSON.stringify({
      appId: env.APPACTOR_WEB_APP_ID,
      environment: env.APPACTOR_ENV,
      offeringKey,
      packageKey,
      revision,
      ...(customerEmail !== undefined ? { customerEmail } : {}),
      ...(locale !== undefined ? { locale } : {}),
      ...(utm !== undefined ? { utm } : {}),
      successUrl: `${env.PUBLIC_APP_ORIGIN}/pricing?checkout=return`,
      cancelUrl: `${env.PUBLIC_APP_ORIGIN}/pricing?checkout=cancelled`,
      ...identity,
    }),
  })
  return forwardUpstream(upstream, setCookie ? { 'Set-Cookie': setCookie } : undefined)
}

// 2. GET /api/billing/checkout/:attemptId
export async function handleCheckoutStatus(
  req: Request,
  env: Env,
  attemptId: string,
  session: BffSession | null,
): Promise<Response> {
  const csrfErr = verifyCsrf(req, env, false)
  if (csrfErr) return csrfErr

  const baseParams = {
    appId: env.APPACTOR_WEB_APP_ID,
    environment: env.APPACTOR_ENV,
  }
  const identityParams: Array<Record<string, string>> = []
  if (session?.appUserId) identityParams.push({ appUserId: session.appUserId })
  if (session?.guestSessionHash) identityParams.push({ guestSessionHash: session.guestSessionHash })
  if (identityParams.length === 0) {
    return errorResponse('AUTH_REQUIRED', 'Session required.', 401)
  }

  const fetchStatus = (identity: Record<string, string>) => {
    const params = new URLSearchParams({ ...baseParams, ...identity })
    return fetch(
      `${env.APPACTOR_API_BASE_URL}/v1/web/checkout/sessions/${encodeURIComponent(attemptId)}?${params.toString()}`,
      { headers: { Authorization: `Bearer ${env.APPACTOR_SECRET_KEY}` } },
    )
  }

  let upstream = await fetchStatus(identityParams[0])
  if (upstream.status === 404 && identityParams.length > 1) {
    upstream = await fetchStatus(identityParams[1])
  }
  return forwardUpstream(upstream)
}

// 3. GET /api/billing/entitlements
export async function handleEntitlements(req: Request, env: Env, session: BffSession | null): Promise<Response> {
  const csrfErr = verifyCsrf(req, env, false)
  if (csrfErr) return csrfErr
  if (!session?.appUserId) return errorResponse('AUTH_REQUIRED', 'Sign in required.', 401)

  const params = new URLSearchParams({
    appId: env.APPACTOR_WEB_APP_ID,
    environment: env.APPACTOR_ENV,
  })
  const upstream = await fetch(
    `${env.APPACTOR_API_BASE_URL}/v1/web/users/${encodeURIComponent(session.appUserId)}/entitlements?${params.toString()}`,
    { headers: { Authorization: `Bearer ${env.APPACTOR_SECRET_KEY}` } },
  )
  return forwardUpstream(upstream)
}

// 4. POST /api/billing/portal
export async function handleBillingPortal(req: Request, env: Env, session: BffSession | null): Promise<Response> {
  const csrfErr = verifyCsrf(req, env, true)
  if (csrfErr) return csrfErr
  if (!session?.appUserId) return errorResponse('AUTH_REQUIRED', 'Sign in required.', 401)

  const { subscriptionId, locale } = (await req.json().catch(() => ({}))) as {
    subscriptionId?: string
    locale?: string
  }
  const upstream = await fetch(`${env.APPACTOR_API_BASE_URL}/v1/web/billing-portal/sessions`, {
    method: 'POST',
    headers: appActorHeaders(env, req.headers.get('idempotency-key') ?? undefined),
    body: JSON.stringify({
      appId: env.APPACTOR_WEB_APP_ID,
      environment: env.APPACTOR_ENV,
      appUserId: session.appUserId,
      returnUrl: `${env.PUBLIC_APP_ORIGIN}/account`,
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
      ...(locale !== undefined ? { locale } : {}),
    }),
  })
  return forwardUpstream(upstream)
}

// 5. POST /api/billing/checkout/:attemptId/redemption-link
export async function handleRedemptionLink(
  req: Request,
  env: Env,
  attemptId: string,
  session: BffSession | null,
): Promise<Response> {
  const csrfErr = verifyCsrf(req, env, true)
  if (csrfErr) return csrfErr
  if (!session?.guestSessionHash) return errorResponse('AUTH_REQUIRED', 'Guest session required.', 401)

  const { regenerate } = (await req.json().catch(() => ({}))) as { regenerate?: boolean }
  const upstream = await fetch(`${env.APPACTOR_API_BASE_URL}/v1/web/redemption-links`, {
    method: 'POST',
    headers: appActorHeaders(env),
    body: JSON.stringify({
      appId: env.APPACTOR_WEB_APP_ID,
      environment: env.APPACTOR_ENV,
      attemptId,
      guestSessionHash: session.guestSessionHash,
      bounceBaseUrl: env.REDEMPTION_BOUNCE_BASE_URL,
      ...(regenerate !== undefined ? { regenerate } : {}),
    }),
  })
  return forwardUpstream(upstream)
}

// 6. POST /api/billing/redemption-links/recover
export async function handleRedemptionEmail(req: Request, env: Env): Promise<Response> {
  const csrfErr = verifyCsrf(req, env, true)
  if (csrfErr) return csrfErr

  const { email } = (await req.json()) as { email: string }
  const upstream = await fetch(`${env.APPACTOR_API_BASE_URL}/v1/billing/guest/redemption-links/recover`, {
    method: 'POST',
    headers: {
      'X-API-Key': env.APPACTOR_PUBLIC_KEY,
      'Content-Type': 'application/json',
      Origin: env.PUBLIC_APP_ORIGIN,
    },
    body: JSON.stringify({ environment: env.APPACTOR_ENV, email }),
  })
  return forwardUpstream(upstream)
}
```

## 3. Cleanup

```ts
export function disposeBilling() {
  unsubscribe()
  appactor.destroy()
}
```

See also: [README](../README.md) · [Guest Checkout](./guest.md) · [Firebase Auth](./firebase-auth.md) · [Supabase Auth](./supabase-auth.md) · [Clerk](./clerk.md) · [Custom OIDC](./custom-oidc.md)
