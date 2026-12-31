# `@appactor/web`

Zero-dependency, SSR-safe dual ESM + CJS SDK for AppActor web offerings, Stripe Checkout, guest purchase redemption, email activation recovery, UTM attribution, and customer entitlements.

## Installation

```bash
npm install @appactor/web
```

Copy the Web app's publishable key (`pk_...`) from **SDK & keys**. Use the key as issued. Select the environment separately with `environment: 'sandbox' | 'production'`. Keep `sk_` keys on your server.

## Session Modes

| Mode | Auth Model | Endpoints | Client Type |
| --- | --- | --- | --- |
| `backend` | Merchant BFF (`sk_` server-side only) | `/api/billing/*` → `/v1/web/*` | `BackendAppActorClient` — catalog, checkout, redemption links, email recovery, entitlements, portal. |
| `direct` | BYO-JWT (`getToken({ forceRefresh })` returns a JWT, or `null` or `undefined` when signed out) | `/v1/billing/me/*` | `DirectAppActorClient` — catalog, checkout, entitlements, portal (no `createRedemptionLink` or `requestRedemptionEmail`). |
| `guest` | No-login `pk_` + per-tab guest session | `/v1/billing/guest/*` | `GuestAppActorClient` — catalog, checkout, redemption links, email recovery (`requestRedemptionEmail`), and `attempt.portalUrl` (no entitlements or `createPortalSession`). |

> **Security invariant:** No raw `pk_ + appUserId` web checkout mode exists. Unauthenticated browser purchases use `guest`, authenticated browser purchases use `direct` (verified provider JWT), and merchant servers use `backend` (`sk_`).

## Quick Start

Choose one session mode. The examples below use Stripe-hosted Checkout. All three modes also support [Embedded Checkout](#embedded-checkout). Initialize the client on both the pricing page and the return page with the same configuration. Register the exact callback URLs for each environment in the Dashboard. The SDK tracks the attempt across same-tab redirects, so keep the URLs fixed. Call `appactor.destroy()` when you dispose of the client.

### `backend` mode (Merchant BFF)

Your [BFF](./docs/backend-bff.md) supplies the callback URLs and verifies the session cookie. This example uses an account checkout. Use `mode: 'guest'` for a purchase that the buyer will redeem in the app.

```ts
import { createAppActor, hasActiveEntitlement, formatPackagePrice } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'backend',
  basePath: '/api/billing',
})

export async function startCheckout() {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (!pkg) return
  console.log(pkg.displayName, formatPackagePrice(pkg, 'en-US'))

  const { attemptId, url, reused } = await appactor.checkout(pkg, { mode: 'account' })
  console.log(reused ? 'Resuming checkout' : 'Starting checkout', attemptId)
  window.location.assign(url)
}

export async function handleCheckoutReturn() {
  if (!appactor.getPendingCheckoutAttemptId()) return
  const attempt = await appactor.resumeCheckout()
  if (attempt.status === 'claimed' && attempt.customerInfo) {
    console.log('Premium access', hasActiveEntitlement(attempt.customerInfo, 'premium'))
  }
  return attempt
}

// Call from the signed-in customer's Manage billing button.
export async function manageBilling() {
  const { url } = await appactor.createPortalSession()
  window.location.assign(url)
}
```

### `direct` mode (BYO-JWT)

Supply your provider's token getter. Wait for session initialization, return `null` or `undefined` when signed out, and bypass the provider cache when `forceRefresh` is true. See the [provider guides](#setup-guides) for implementations.

```ts
import { createAppActor, hasActiveEntitlement, type DirectAppActorConfig } from '@appactor/web'

export function createBilling(getProviderToken: DirectAppActorConfig['getToken']) {
  const appactor = createAppActor({
    publicKey: 'pk_...',
    environment: 'sandbox',
    session: 'direct',
    getToken: ({ forceRefresh }) => getProviderToken({ forceRefresh }),
  })

  async function startCheckout() {
    const { currentOffering } = await appactor.getOfferings()
    const pkg = currentOffering?.packages[0]
    if (!pkg) return
    const { attemptId, url, reused } = await appactor.checkout(pkg, {
      successUrl: `${window.location.origin}/pricing?checkout=return`,
      cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
    })
    if (reused) console.log('Continuing an existing checkout', attemptId)
    window.location.assign(url)
  }

  async function handleCheckoutReturn() {
    if (new URLSearchParams(window.location.search).get('checkout') !== 'return') return
    if (!appactor.getPendingCheckoutAttemptId()) return
    const attempt = await appactor.resumeCheckout()
    if (attempt.status === 'claimed' && attempt.customerInfo) {
      console.log('Premium access', hasActiveEntitlement(attempt.customerInfo, 'premium'))
    }
    return attempt
  }

  return { appactor, startCheckout, handleCheckoutReturn }
}
```

On an account page outside the return flow, fetch a fresh snapshot with `const info = await appactor.getCustomerInfo()` and check it with `hasActiveEntitlement(info, 'premium')`. On checkout return, use the refreshed `attempt.customerInfo`. If it is missing on a claimed attempt, offer a retry to refresh access.

### `guest` mode (No-login checkout, redemption & email recovery)

```ts
import { createAppActor, formatPackagePrice, isAppActorError } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'guest',
})

// 1. Pricing page: start guest checkout
export async function startGuestCheckout() {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (!pkg) return

  console.log(pkg.displayName, formatPackagePrice(pkg, 'en-US'))
  const { attemptId, url, reused, storagePersisted } = await appactor.checkout(pkg, {
    successUrl: `${window.location.origin}/redeem`,
    cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
    locale: 'en',
  })
  if (reused) console.log('Continuing an existing checkout', attemptId)
  if (!storagePersisted) {
    throw new Error('Allow session storage to keep your guest session during checkout.')
  }
  window.location.assign(url)
}

// 2. Return page (/redeem): poll status and bind redemption to a user click
export async function handleCheckoutReturn(redeemButton: HTMLButtonElement) {
  if (!appactor.getPendingCheckoutAttemptId()) return
  const attempt = await appactor.resumeCheckout()
  if (attempt.portalUrl) {
    console.log('Manage subscription:', attempt.portalUrl)
  }
  if (attempt.redemptionEligible) {
    redeemButton.addEventListener('click', async () => {
      const { url } = await appactor.createRedemptionLink(attempt.attemptId, {
        // Matches the Sandbox allowlist entry in docs/guest.md; use https://go.example.com/redeem in production so iOS Safari opens Universal Links.
        bounceBaseUrl: 'http://go.localhost:3000/redeem',
      })
      window.location.assign(url)
    })
  }
}

// 3. Recovery page: request a fresh activation link email (does not create a guest session)
export async function recoverByEmail(email: string) {
  try {
    const { accepted } = await appactor.requestRedemptionEmail(email)
    return accepted
  } catch (err) {
    if (isAppActorError(err) && err.code === 'GUEST_RECOVERY_DISABLED') {
      return false
    }
    throw err
  }
}

// Call appactor.destroy() on unmount / teardown.
```

## Embedded Checkout

Call `mountCheckout()` from a buy action in the browser. Register the absolute `returnUrl` under **Allowed redirect URLs** even if you expect cards to finish inline. Use the same origin and tab so the return page can recover the AppActor attempt. For `backend`, implement the [embedded BFF contract](./docs/backend-bff.md#embedded-checkout-contract) first. For `guest`, see [how to check storage before mounting](./docs/guest.md#embedded-guest-checkout).

This example uses the account client from the backend quick start. For `direct`, use your direct client and omit `mode`.

```ts
import type { BackendAppActorClient, EmbeddedCheckoutHandle, StripeLike, WebPackage } from '@appactor/web'

export function showCheckout(
  appactor: BackendAppActorClient,
  pkg: WebPackage,
  container: HTMLElement,
  scriptNonce?: string,
  stripe?: StripeLike,
): EmbeddedCheckoutHandle {
  return appactor.mountCheckout(pkg, {
    mode: 'account',
    returnUrl: `${window.location.origin}/pricing?checkout=return`,
    redirectOnCompletion: 'if_required',
    container,
    scriptNonce,
    stripe,
    onComplete: () => { container.hidden = true },
  })
}

// Run on /pricing?checkout=return with the same client configuration.
export async function resumeOnReturn(appactor: BackendAppActorClient) {
  if (appactor.getPendingCheckoutAttemptId()) return appactor.resumeCheckout()
}
```

`mountCheckout()` returns an **`EmbeddedCheckoutHandle` synchronously**. Keep the handle so you can cancel setup if the component disappears.

| Member | When to use it |
| --- | --- |
| `await handle.ready` | Wait for Stripe initialization and automatic mounting if you supplied `container`. Resolves to `{ attemptId, checkoutSessionId, reused }` plus `storagePersisted` for guest sessions. Handle setup errors here. |
| `await handle.mount(target)` | Attach later or move the form. Both `target` and `container` accept a CSS selector or an element attached to the document. |
| `await handle.unmount()` | Detach temporarily. Call `mount()` again to reuse the instance. |
| `await handle.destroy()` | Cancel setup and release Stripe on teardown or before starting another checkout. Safe to repeat. Only one instance can be active across clients. |

### Inline completion and redirects

Subscribe to [checkout events](#checkout-events) before mounting. With the default `redirectOnCompletion: 'if_required'`, cards can finish inline. When Stripe signals completion, the SDK automatically polls the attempt through `resumeCheckout()` and then calls your optional `onComplete` UI callback. The callback can run even if polling failed or payment is still pending. Use `checkout.completed` or a confirmed status for fulfillment and check entitlements before granting access. Retry with `resumeCheckout(attemptId)` if needed.

Methods such as iDEAL can take the buyer away from the page. With `'always'`, Stripe redirects after completion even for cards. In either redirect flow, run `resumeCheckout()` on `returnUrl` as shown above. The SDK uses the saved AppActor attempt ID, so you can leave `{CHECKOUT_SESSION_ID}` out of the URL.

### Stripe.js, Apple Pay and CSP

The SDK loads Stripe.js from `https://js.stripe.com/v3` only for Embedded Checkout. Pass an initialized `stripe` instance to skip injection or `scriptNonce` to set the nonce on the injected script. Do not pin Stripe.js with Subresource Integrity (SRI). The SDK keeps the session `clientSecret` strictly in memory and excludes it from the handle and events.

For Apple Pay, register each checkout host in Stripe **Payment Method Domains** and serve the verification file at `/.well-known/apple-developer-merchantid-domain-association` when requested. Merge `script-src https://js.stripe.com`, `frame-src https://checkout.stripe.com https://js.stripe.com` and `connect-src https://api.stripe.com` into your CSP. See [domain verification and CSP](./docs/backend-bff.md#apple-pay-and-content-security-policy) for additional sources including 3D Secure.

## Automatic UTM attribution

Automatic UTM attribution is **enabled by default** (`utm: true`) in every session mode. On each `checkout()` or `mountCheckout()` call, the SDK reads `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, and `utm_term` directly from `window.location.search`. It **never** writes UTM data to `sessionStorage`, `localStorage`, or cookies, and has no built-in consent gate.

Set `utm: false` to disable automatic URL reading. For multi-page funnels where the buyer lands on one page and checks out on another, extract campaign parameters on entry with the pure `readUtmParams()` helper, store them in your own state or storage, and pass them via `opts.utm`.

```ts
import { createAppActor, readUtmParams, type WebPackage } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'guest',
  utm: false, // omit or set true to read window.location.search automatically
})

export function captureLandingUtm() {
  return readUtmParams(window.location.search)
}

export async function checkoutWithSavedUtm(pkg: WebPackage) {
  const utm = captureLandingUtm()
  return appactor.checkout(pkg, {
    successUrl: `${window.location.origin}/redeem`,
    cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
    utm,
  })
}
```

- `readUtmParams(search?)` accepts an optional search string, path (including `./pricing` or `../pricing`), or full URL and defaults to `window.location.search`. It strips control characters, trims whitespace, caps values at 200 UTF-16 code units, and returns `undefined` when no usable UTM values are present.
- `checkout(pkg, { utm: { source: 'newsletter' } })` replaces automatic lookup for one checkout, even when `utm: false` is configured.
- Pass `utm: null` to suppress attribution for a single checkout. Omitting `utm` or passing `undefined` reads `window.location.search` automatically when `utm` is enabled.

## Setup Guides

- [Backend BFF (`backend` mode)](./docs/backend-bff.md)
- [Firebase Auth (`direct` mode)](./docs/firebase-auth.md)
- [Supabase Auth (`direct` mode)](./docs/supabase-auth.md)
- [Clerk (`direct` mode)](./docs/clerk.md)
- [Custom OIDC (`direct` mode — Auth0, Entra ID, Cognito)](./docs/custom-oidc.md)
- [Guest Checkout & Redemption (`guest` mode)](./docs/guest.md)

## Design Guarantees

- **Zero runtime dependencies** (standard Web APIs only).
- **Zero module-import side effects** (safe in Node, Bun, Cloudflare Workers, and SSR).
- **Strict per-instance isolation** via `createAppActor(config)` with session-epoch cancellation and `destroy()`.
- **Request-bound Ed25519 verification** on signed catalog and `/v1/billing/*` responses (`SIGNATURE_INVALID` on mismatch or tampering).
- **Canonical error handling** via `AppActorError` (including `IDENTITY_AUTH_DISABLED`, `GUEST_CHECKOUT_DISABLED`, `GUEST_RECOVERY_DISABLED`, and `ANONYMOUS_IDENTITY_NOT_ALLOWED`), cross-realm `isAppActorError()` branding, and preserved `cause` on normalized network errors.

## API Surface

- `createAppActor(config)` — creates a session-typed client (`BackendAppActorClient`, `DirectAppActorClient`, or `GuestAppActorClient`).
- `formatPackagePrice(pkg, locale?)` — formats `amountMicros` and `currency` using `Intl.NumberFormat`.
- `readUtmParams(search?)` — standalone parser for `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, and `utm_term` (controls stripped, trimmed, empty values omitted, capped at 200 UTF-16 code units per value, returns `undefined` if none match).
- `AppActorError`, `isAppActorError(err)` — normalized error class and cross-realm type guard. `requestId` is the server request ID or `null` when absent. HTTP 5xx errors default to `SERVER_ERROR`. Connection failures and timeouts use `NETWORK_ERROR`.
- `WebPackage` fields — includes `productType` (`'subscription' | 'non_consumable'`), `trialPeriodDays` (`number | null`), and `allowPromotionCodes` (`boolean`), with defaults for omitted metadata.
- `getOfferings(opts?)` — uses `initialOfferings` once if supplied. Pass `{ forceRefresh: true }` to discard that seed. Every call without a seed fetches and verifies the signed catalog.
- `checkout(pkg, opts?)` — returns `{ attemptId, url, reused }`. The server sets `reused` when it returns an existing Stripe Checkout session. It defaults to `false` if omitted. In `guest` mode, check `storagePersisted` before redirecting. If false, the guest secret is only in memory and will be lost on navigation.
- `mountCheckout(pkg, opts)` — starts [Embedded Checkout](#embedded-checkout) and returns an `EmbeddedCheckoutHandle`. Requires `returnUrl` in every session mode.
- `getPendingCheckoutAttemptId()` — returns the pending ID for this tab or `null`. The SDK saves the ID in `sessionStorage`, scoped by session mode, Web key, environment and backend base path where applicable. Backend entries also record `account` (the default) or `guest`. When the SDK detects an account switch or backend session expiry, it clears account checkouts and rejects stale account checkout and portal URLs with `ABORTED`. Explicit guest checkouts remain independent. Follow the [BFF identity contract](./docs/backend-bff.md#embedded-checkout-contract) and recreate the client when your application changes accounts. With storage blocked, the ID lives in memory on this client. After navigating, use `resumeCheckout(attemptId)` if your app can recover the ID. A guest also needs the original session secret.
- `clearPendingCheckout()` — clears this tab's pending checkout ID (idempotent; no-op after `destroy()`).
- `resumeCheckout(opts?)` or `resumeCheckout(attemptId?, opts?)` — polls checkout status with visibility-aware backoff. Omitting the ID uses the pending checkout or raises `VALIDATION_ERROR` if none exists. A `claimable` attempt with `redemptionEligible: true` keeps the pending ID so `/redeem` reloads and App Store round-trips can resume it (without repeating `checkout.completed`). Terminal statuses (`claimed`, `failed`, `expired`), `claimable` with `redemptionEligible: false`, and `404 NOT_FOUND` responses clear the matching pending ID. When returned by the server, `mode` (`'account' | 'guest'`) and `stripeSessionStatus` (`'open' | 'complete' | 'expired'`) are preserved on both the result and checkout events; if `status === 'pending_payment'` and `stripeSessionStatus === 'open'`, checkout has not completed yet (retry later or call `clearPendingCheckout()` if abandoned). `retryAfterMs` is a hint for follow-up polling. Guest reads include `portalUrl` when configured. For a `claimed` checkout in `direct` mode or an account checkout in `backend` mode, the result includes `customerInfo` if the refresh succeeds (`backend` guest checkouts skip the refresh). If the account changes during that refresh, the confirmed `claimed` result is preserved without `customerInfo` and no completion event is sent to the new account.
- `createRedemptionLink(attemptId, opts?)` — returns `{ url }` for a guest purchase redemption link in `backend` and `guest` modes. Call only on explicit user action.
- `requestRedemptionEmail(email, opts?)` — requests a guest activation email without requiring or minting a guest session in `guest` and `backend` modes. Returns `{ accepted: true }` when enabled. Backend mode requires the [BFF recovery route](./docs/backend-bff.md).
- `getCustomerInfo(opts?)` — fetches entitlements. In `backend` mode, an explicit 401 with `AUTH_REQUIRED` or `INVALID_IDENTITY_TOKEN` clears the snapshot, including during `resumeCheckout()`. In `direct` mode these codes can trigger one forced token refresh. An unsigned direct 401 cannot clear the snapshot. `INVALID_API_KEY` never triggers a token refresh or clears the snapshot.
- `getCustomerInfoSnapshot()` — returns the same deeply frozen `CustomerInfo` reference until replaced or cleared, or `null` when unavailable. Customer info listeners receive that same snapshot (`backend` and `direct` modes).
- `onCustomerInfoChanged(listener)` — subscribes to `(info: CustomerInfo | null) => void` (`backend` and `direct` modes).
- `hasActiveEntitlement(info, key)` — pure exported helper that checks active access and expiry as of `info.fetchedAt`. Missing snapshots return `false`. Fetch new customer info to check for changes.
- `createPortalSession(opts?)` — returns `{ url }` for a Stripe Customer Portal session in `backend` and `direct` modes.
- `destroy()` — aborts in-flight requests and clears listeners.

### Checkout events

Call `client.onCheckoutEvent(listener)` in any session mode before starting or resuming checkout. Call the returned unsubscribe function on cleanup. Each `CheckoutEvent` includes an `attemptId`.

```ts
import type { AppActorClient } from '@appactor/web'

export function watchCheckout(client: AppActorClient) {
  return client.onCheckoutEvent(event => {
    console.log(event.attemptId, event.type)
    if (event.type === 'checkout.pending') {
      console.log('Suggested follow-up delay in ms', event.status.retryAfterMs)
    }
  })
}
```

- `checkout.started` fires for a new attempt. Reusing a session skips this event.
- `checkout.pending` fires on each confirmed `pending_payment` response.
- `checkout.completed` fires once for `claimable` or `claimed`, including free trials. A transition from `claimable` to `claimed` does not emit a second completion. Completion confirms checkout, and the amount collected may be zero. For a claimed account checkout, it waits for the customer refresh and includes `customerInfo` on success.
- `checkout.failed` and `checkout.expired` require matching server statuses. Cancellation redirects, aborts, thrown errors and teardown do not emit these events. A late payment can still complete an expired attempt.

The SDK remembers the last 50 attempt IDs per terminal event in scoped tab storage to suppress repeats on reload. With storage blocked, deduplication lasts for the client lifetime. Event snapshots omit URLs and mask subscription and Stripe customer IDs. Use the `resumeCheckout()` result for the full details.

### Error handling

Narrow caught errors with `isAppActorError(err)` and branch on `err.code`. The field `requestId: string | null` contains the server request ID when available. Use `retryable` and the optional `retryAfterMs` for retry decisions.

| Code | How to respond |
| --- | --- |
| `INVALID_API_KEY` | Check the Web app key. This error does not trigger a JWT refresh or clear customer info. |
| `AUTH_REQUIRED`, `INVALID_IDENTITY_TOKEN` | Restore the session or sign in again. Direct mode can request one forced token refresh on an identity challenge. |
| `INVALID_GUEST_SECRET` | Return to the original guest session or offer email recovery if enabled. |
| `FORBIDDEN`, `NOT_FOUND`, `CONFLICT` | Check permissions, resource ownership or conflicting state respectively. |
| `RATE_LIMITED`, `SERVER_ERROR`, `NETWORK_ERROR` | Check retry hints for rate limits, server errors and connection failures or timeouts. |
| `ABORTED` | Stop work for the cancelled request. |

```ts
import { isAppActorError } from '@appactor/web'

export function handleBillingError(err: unknown) {
  if (!isAppActorError(err)) throw err
  if (err.code === 'ABORTED') return
  console.error(err.code, err.requestId)
  if (err.code === 'AUTH_REQUIRED' || err.code === 'INVALID_IDENTITY_TOKEN') {
    return 'Please sign in again.'
  }
  return err.retryable ? 'Please try again later.' : 'Please contact support.'
}
```

## Development

```bash
bun install --offline
bun run verify
```

## Versioning

Releases follow strict `0.0.z` versioning. Each release increments the patch by one (`0.0.9`, `0.0.10`, ...). Minor and major version numbers remain `0`.

## License

MIT
