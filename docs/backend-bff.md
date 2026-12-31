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
| `POST /api/billing/checkout` | `POST /v1/web/checkout/sessions` | Bind `appId`, `environment`, `offeringKey`, `packageKey`, `revision` and verified `appUserId` or SHA-256 `guestSessionHash`. Mint an `HttpOnly` guest cookie if needed for `mode: 'guest'`. Consume `mode` locally. Forward `Idempotency-Key` and optional `customerEmail`, `locale` and `utm`. Select callback fields by [checkout UI mode](#embedded-checkout-contract). |
| `GET /api/billing/checkout/:attemptId` | `GET /v1/web/checkout/sessions/:attemptId?environment=<env>&...` | Requires query param `environment` plus **exactly one** of `appUserId` or `guestSessionHash` (and optional `appId`). Verifies `:attemptId` belongs to the current signed-in session or guest `HttpOnly` cookie (`404`/`403` otherwise). |
| `GET /api/billing/entitlements` | `GET /v1/web/users/:id/entitlements?environment=<env>` | Signed-in session only (`401 AUTH_REQUIRED` otherwise). Requires `environment` query param (optional `appId`). |
| `POST /api/billing/portal` | `POST /v1/web/billing-portal/sessions` | Signed-in session only (`401 AUTH_REQUIRED` for guest). Sends `appUserId`, `returnUrl`, `environment` (plus optional `appId`, `subscriptionId`, `locale`, and `Idempotency-Key`). Returns `{ url }`. |
| `POST /api/billing/checkout/:attemptId/redemption-link` | `POST /v1/web/redemption-links` | Guest `HttpOnly` session matching `:attemptId` only; explicit user click only. Sends `appId`, `environment`, `attemptId`, `guestSessionHash`, `bounceBaseUrl`, and optional `regenerate` (`boolean`). Forward the upstream `data` object unchanged. The SDK exposes `{ url }` from `createRedemptionLink()`. |
| `POST /api/billing/redemption-links/recover` | `POST /v1/billing/guest/redemption-links/recover` using `X-API-Key: pk_...` | Receives `{ email }`. The BFF supplies the environment and verified origin. Requires no guest cookie and returns `{ accepted: true }` when enabled. |

## Embedded Checkout contract

Both checkout methods use the same authenticated BFF route. Keep the identity choice (`mode`) separate from the presentation choice (`uiMode`). The upstream schema rejects `mode`. Treat an omitted `mode` as `account` even when a guest cookie exists. Only an explicit `mode: 'guest'` selects that cookie.

For account checkout, status, entitlements and portal responses, include the authenticated session's `appUserId` in the unwrapped JSON. Use the same stable, non-sensitive identifier on each route. The SDK uses this field to detect a switch even before its first entitlement snapshot. Never take this identifier from the browser. Guest responses omit it. When your app signs out or switches users, dispose of the old client with `destroy()` and create a new one. The SDK cannot observe cookie changes until the BFF reports them.

Preserve explicit upstream `NOT_FOUND` or `RESOURCE_NOT_FOUND` errors. An HTML or codeless 404 from a proxy must not clear the pending checkout. The example returns a retryable 502 for these ambiguous responses.

- **Hosted** — `checkout()` omits `uiMode`. Supply your server's `successUrl` and `cancelUrl` and return `{ attemptId, url, reused }`.
- **Embedded** — `mountCheckout()` adds `uiMode: 'embedded'`, an absolute `returnUrl` and `redirectOnCompletion: 'if_required' | 'always'` (default `'if_required'`). Validate the exact return URL against your server configuration and forward these three fields. Omit both `successUrl` and `cancelUrl`. AppActor maps `returnUrl` to Stripe's `return_url`.

For embedded sessions, unwrap the upstream `data` object and preserve these fields. Both session IDs refer to the same Stripe Checkout Session. There is no hosted `url`.

```json
{
  "attemptId": "00000000-0000-4000-8000-000000000001",
  "sessionId": "cs_test_example",
  "checkoutSessionId": "cs_test_example",
  "uiMode": "embedded",
  "clientSecret": "<in-memory Stripe Checkout Session secret>",
  "stripePublishableKey": "pk_test_example",
  "reused": false
}
```

**Keep `clientSecret` strictly in memory.** Pass it only in the HTTPS checkout response to the initiating browser with `Cache-Control: private, no-store`. Disable response-body capture in logs, tracing and analytics. Never put it in URLs, cookies, storage, databases or idempotency caches. The SDK supplies it to Stripe.js. Use `attemptId` for subsequent status and redemption requests.

Verify that the Stripe connection has the matching Stripe publishable key (`pk_test_` for sandbox or `pk_live_` for production). If OAuth did not supply it, configure it in the AppActor Stripe settings. Keep the AppActor Web key in `createAppActor()`.

## Apple Pay and Content Security Policy

1. Serve checkout over HTTPS. In the Stripe account that creates the sessions, register each checkout hostname, including subdomains, under [Payment Method Domains](https://docs.stripe.com/payments/payment-methods/pmd-registration). Check registration in sandbox and live mode. AppActor's redirect allowlist is a separate setting.
2. If Stripe requests Apple Pay domain verification, serve the supplied file unchanged at `https://<checkout-host>/.well-known/apple-developer-merchantid-domain-association`. Allow public access without authentication, redirects or an SPA fallback. Confirm Apple Pay is active for the domain in Stripe.
3. Merge the following sources into your existing CSP. Keep your app's sources, including `'self'` for the BFF and your AppActor catalog origin in `connect-src`. Include `https://hooks.stripe.com` for 3D Secure and redirect methods. See [Stripe's CSP guide](https://docs.stripe.com/security/guide#content-security-policy) for additional features such as Link.

```text
script-src https://js.stripe.com https://*.js.stripe.com https://checkout.stripe.com;
frame-src https://checkout.stripe.com https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com;
connect-src https://api.stripe.com https://checkout.stripe.com;
img-src https://*.stripe.com;
```

Pass the page's per-response nonce as `scriptNonce` if required by `script-src`. Load Stripe.js directly from Stripe without SRI. Supplying an initialized `stripe` instance skips the SDK's script injection.

## Configure Allowed Redirect URLs

Under **Dashboard → App → Stripe policies → Web checkout → Allowed redirect URLs**, register **exact full callback URLs** separately for **Production** and **Sandbox**:

- **Exact full URL match required** — register the hosted `successUrl` and `cancelUrl` or the embedded `returnUrl`, including scheme, host, port, path and query string. Avoid fragments, credentials and wildcards. The example uses the same `/pricing?checkout=return` route for hosted success and embedded returns. The billing portal has its own `returnUrl` derived from your trusted origin.
- **`bounceBaseUrl`:** Checked against an exact entry in **Allowed redirect URLs** or a matching origin of an allowlisted entry; register the exact `bounceBaseUrl` URL explicitly per environment. For iOS Safari Universal Links, use a dedicated allowlisted subdomain such as `https://go.example.com/redeem`, since Safari keeps same-origin navigations in-browser instead of opening the app.
- Production requires non-loopback `https://` URLs; Sandbox allows `https://` or loopback `http://` (`localhost`, `*.localhost`, `127.0.0.1`, `::1`, `[::1]`).
- Example entries to register per environment:
  - **Production** (**Allowed redirect URLs**):
    - Hosted `successUrl` or embedded `returnUrl` — `https://example.com/pricing?checkout=return`
    - `cancelUrl`: `https://example.com/pricing?checkout=cancelled`
    - Portal `returnUrl` — `https://example.com/account`
    - `bounceBaseUrl`: `https://go.example.com/redeem`
  - **Sandbox** (**Allowed redirect URLs**):
    - Hosted `successUrl` or embedded `returnUrl` — `http://localhost:3000/pricing?checkout=return`
    - `cancelUrl`: `http://localhost:3000/pricing?checkout=cancelled`
    - Portal `returnUrl` — `http://localhost:3000/account`
    - `bounceBaseUrl`: `http://go.localhost:3000/redeem`

## 1. Initialize Browser Client

Use the same Web key, environment and `basePath` on the pricing and return pages. Match the environment to the BFF's `APPACTOR_ENV`. The SDK fetches the signed catalog directly from `https://api.appactor.com` by default. Allow that origin in CSP `connect-src` or set `apiBaseUrl` for a catalog proxy. A trusted `initialOfferings` seed covers only the first call. Passing `{ forceRefresh: true }` discards the seed.

[Automatic UTM attribution](../README.md#automatic-utm-attribution) is enabled by default and reads `window.location.search` directly at checkout without writing to browser storage or cookies. Set `utm: false` to disable automatic reading. For multi-page flows, extract parameters with `readUtmParams()` and pass them via `opts.utm`, or pass `opts.utm: null` to suppress attribution for a single checkout.

```ts
import { createAppActor, hasActiveEntitlement, type WebPackage } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'backend',
  basePath: '/api/billing',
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

// Use this buy action for Embedded Checkout. Await handle.ready in the caller.
export function startEmbeddedCheckout(pkg: WebPackage, mode: 'account' | 'guest', container: HTMLElement) {
  return appactor.mountCheckout(pkg, {
    mode,
    container,
    returnUrl: `${window.location.origin}/pricing?checkout=return`,
    redirectOnCompletion: 'if_required',
  })
}

// Run on the hosted success route or embedded return route.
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

For inline card payments, the SDK polls the BFF status route automatically before invoking any optional `onComplete` callback. Handle `checkout.completed` in the listener above to display confirmed access or enable redemption when `event.status.redemptionEligible` is true. Use `onComplete` only for UI cleanup. For redirect methods such as iDEAL, or when using `'always'`, run `handleCheckoutReturn()` on the return page. See the [handle lifecycle](../README.md#embedded-checkout) for mounting, unmounting and destroying the form.

The SDK tracks the pending ID in this tab. If your server restores the ID separately, call `resumeCheckout(attemptId)`. A `claimable` attempt with `redemptionEligible: true` keeps the pending ID so reloads and App Store round-trips still resume; terminal statuses (`claimed`, `failed`, `expired`) and `claimable` with `redemptionEligible: false` clear the matching pending ID. A `404 NOT_FOUND` response also clears the matching pending ID, and `clearPendingCheckout()` clears it manually (for example if the buyer abandons a `pending_payment` attempt whose `stripeSessionStatus === 'open'`). Keep the returned `attempt.attemptId` for redemption. The BFF manages the guest cookie, so `storagePersisted` is exclusive to `session: 'guest'`.

A claimed account checkout already attempts to refresh customer info. A claimed guest checkout (`mode: 'guest'`) skips that refresh. If the refresh fails, `customerInfo` is absent. An explicit BFF 401 with `AUTH_REQUIRED` or `INVALID_IDENTITY_TOKEN` during account status polling clears the customer snapshot. See [SDK errors](../README.md#error-handling) for the canonical codes.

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
    403: 'FORBIDDEN', 408: 'NETWORK_ERROR', 409: 'CONFLICT', 429: 'RATE_LIMITED',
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

async function forwardUpstream(
  upstream: Response,
  appUserId?: string,
  extraHeaders?: HeadersInit,
): Promise<Response> {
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
    const data = payload.data
    const result = appUserId && data && typeof data === 'object' ? { ...data, appUserId } : data
    return json(result, upstream.status, responseHeaders)
  }
  const error = normalizeUpstreamError(payload, upstream)
  if (upstream.status === 404 && error.code !== 'NOT_FOUND' && error.code !== 'RESOURCE_NOT_FOUND') {
    return errorResponse('SERVER_ERROR', 'Unconfirmed upstream 404.', 502, true, error.requestId)
  }
  return json(error, upstream.status, responseHeaders)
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
  const {
    mode = 'account', offeringKey, packageKey, revision, customerEmail, locale, utm,
    uiMode = 'hosted', returnUrl, redirectOnCompletion, successUrl, cancelUrl,
  } = (await req.json()) as {
    offeringKey: string
    packageKey: string
    revision: string
    mode?: 'account' | 'guest'
    uiMode?: 'hosted' | 'embedded'
    returnUrl?: string
    redirectOnCompletion?: 'if_required' | 'always'
    successUrl?: string
    cancelUrl?: string
    customerEmail?: string
    locale?: string
    utm?: { source?: string; medium?: string; campaign?: string; content?: string; term?: string }
  }

  if (mode !== 'account' && mode !== 'guest') {
    return errorResponse('VALIDATION_ERROR', "mode must be 'account' or 'guest'.", 400)
  }

  const returnPage = `${env.PUBLIC_APP_ORIGIN}/pricing?checkout=return`
  if (uiMode === 'embedded') {
    if (returnUrl !== returnPage || successUrl !== undefined || cancelUrl !== undefined) {
      return errorResponse('VALIDATION_ERROR', 'Invalid embedded checkout URLs.', 400)
    }
    if (redirectOnCompletion !== undefined && redirectOnCompletion !== 'if_required' && redirectOnCompletion !== 'always') {
      return errorResponse('VALIDATION_ERROR', 'Invalid redirectOnCompletion.', 400)
    }
  } else if (uiMode !== 'hosted' || returnUrl !== undefined || redirectOnCompletion !== undefined) {
    return errorResponse('VALIDATION_ERROR', 'Invalid checkout UI options.', 400)
  }

  // Consume `mode` locally — never forward it to /v1/web/checkout/sessions (strict schema rejects unknown keys).
  let identity: { appUserId: string } | { guestSessionHash: string }
  let setCookie: string | undefined
  if (mode === 'account') {
    if (!session?.appUserId) return errorResponse('AUTH_REQUIRED', 'Sign in required.', 401)
    identity = { appUserId: session.appUserId }
  } else {
    if (session?.guestSessionHash) {
      identity = { guestSessionHash: session.guestSessionHash }
    } else {
      const minted = await mintGuestCookie()
      identity = { guestSessionHash: minted.guestSessionHash }
      setCookie = minted.setCookie
    }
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
      ...(uiMode === 'embedded'
        ? { uiMode, returnUrl: returnPage, redirectOnCompletion: redirectOnCompletion ?? 'if_required' }
        : { successUrl: returnPage, cancelUrl: `${env.PUBLIC_APP_ORIGIN}/pricing?checkout=cancelled` }),
      ...identity,
    }),
  })
  return forwardUpstream(
    upstream,
    'appUserId' in identity ? identity.appUserId : undefined,
    setCookie ? { 'Set-Cookie': setCookie } : undefined,
  )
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

  const fetchStatus = async (identity: Record<string, string>) => {
    const params = new URLSearchParams({ ...baseParams, ...identity })
    const response = await fetch(
      `${env.APPACTOR_API_BASE_URL}/v1/web/checkout/sessions/${encodeURIComponent(attemptId)}?${params.toString()}`,
      { headers: { Authorization: `Bearer ${env.APPACTOR_SECRET_KEY}` } },
    )
    return forwardUpstream(response, identity.appUserId)
  }

  let upstream = await fetchStatus(identityParams[0])
  if (upstream.status === 404 && identityParams.length > 1) {
    upstream = await fetchStatus(identityParams[1])
  }
  return upstream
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
  return forwardUpstream(upstream, session.appUserId)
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
  return forwardUpstream(upstream, session.appUserId)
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
