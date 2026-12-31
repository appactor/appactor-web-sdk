# `@appactor/web`

Zero-dependency, SSR-safe dual ESM + CJS SDK for AppActor web offerings, Stripe Checkout, guest purchase redemption, email activation recovery, UTM attribution, and customer entitlements.

## Installation

```bash
npm install @appactor/web
```

## Session Modes

| Mode | Auth Model | Endpoints | Client Type |
| --- | --- | --- | --- |
| `backend` | Merchant BFF (`sk_` server-side only) | `/api/billing/*` → `/v1/web/*` | `BackendAppActorClient` — catalog, checkout, redemption links, email recovery, entitlements, portal. |
| `direct` | BYO-JWT (`getToken()` returns a JWT, or `null` or `undefined` when signed out) | `/v1/billing/me/*` | `DirectAppActorClient` — catalog, checkout, entitlements, portal (no `createRedemptionLink` or `requestRedemptionEmail`). |
| `guest` | No-login `pk_` + per-tab guest session | `/v1/billing/guest/*` | `GuestAppActorClient` — catalog, checkout, redemption links, email recovery (`requestRedemptionEmail`), and `attempt.portalUrl` (no entitlements or `createPortalSession`). |

> **Security invariant:** No raw `pk_ + appUserId` web checkout mode exists. Unauthenticated browser purchases use `guest`, authenticated browser purchases use `direct` (verified provider JWT), and merchant servers use `backend` (`sk_`).

## Quick Start

### `backend` mode (Merchant BFF)

```ts
import { createAppActor, hasActiveEntitlement, formatPackagePrice, readUtmParams } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_sandbox_...',
  environment: 'sandbox',
  session: 'backend',
  basePath: '/api/billing',
})

const { currentOffering } = await appactor.getOfferings()
const pkg = currentOffering?.packages[0]
if (pkg) {
  console.log(pkg.displayName, formatPackagePrice(pkg, 'en-US'), {
    productType: pkg.productType,
    trialPeriodDays: pkg.trialPeriodDays,
    allowPromotionCodes: pkg.allowPromotionCodes,
  })

  const { attemptId, url } = await appactor.checkout(pkg, {
    mode: 'account',
    customerEmail: 'buyer@example.com',
    locale: 'en',
    utm: readUtmParams(),
  })
  // Redirect to `url`, then on return:
  const attempt = await appactor.resumeCheckout(attemptId)
  if (attempt.redemptionEligible) {
    // Only trigger createRedemptionLink() from an explicit user click.
    const { url } = await appactor.createRedemptionLink(attemptId)
    window.location.assign(url)
  }
}

const info = await appactor.getCustomerInfo()
const isPremium = hasActiveEntitlement(info, 'premium')
const { url: portalUrl } = await appactor.createPortalSession({ locale: 'en' })
console.log({ isPremium, portalUrl })

appactor.destroy()
```

### `direct` mode (BYO-JWT)

```ts
import { createAppActor, hasActiveEntitlement, formatPackagePrice, isAppActorError, readUtmParams } from '@appactor/web'

// Replace with your auth provider's token getter (Firebase, Supabase, Clerk, or Custom OIDC).
async function getToken({ forceRefresh }: { forceRefresh: boolean }): Promise<string | null> {
  void forceRefresh
  return null
}

const appactor = createAppActor({
  publicKey: 'pk_sandbox_...',
  environment: 'sandbox',
  session: 'direct',
  getToken: async ({ forceRefresh }) => getToken({ forceRefresh }),
})

const unsubscribe = appactor.onCustomerInfoChanged((info) => {
  console.log('premium:', hasActiveEntitlement(info, 'premium'))
})

try {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  const checkout = new URLSearchParams(window.location.search).get('checkout')
  if (checkout === 'return' && appactor.getPendingCheckoutAttemptId()) {
    await appactor.resumeCheckout()
  } else if (!checkout && pkg) {
    console.log(pkg.displayName, formatPackagePrice(pkg, 'en-US'))
    const { url } = await appactor.checkout(pkg, {
      successUrl: `${window.location.origin}/pricing?checkout=return`,
      cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
      customerEmail: 'buyer@example.com',
      locale: 'en',
      utm: readUtmParams(),
    })
    window.location.assign(url)
  }

  const info = await appactor.getCustomerInfo()
  if (hasActiveEntitlement(info, 'premium')) {
    const { url: portalUrl } = await appactor.createPortalSession({
      returnUrl: `${window.location.origin}/account`,
      locale: 'en',
    })
    console.log(portalUrl)
  }
} catch (err) {
  if (isAppActorError(err) && (err.code === 'AUTH_REQUIRED' || err.code === 'INVALID_IDENTITY_TOKEN')) {
    // Prompt the user to sign in.
  }
}

unsubscribe()
appactor.destroy()
```

### `guest` mode (No-login checkout, redemption & email recovery)

```ts
import { createAppActor, formatPackagePrice, isAppActorError, readUtmParams } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_sandbox_...',
  environment: 'sandbox',
  session: 'guest',
})

// 1. Pricing page: start guest checkout
async function startGuestCheckout() {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (!pkg) return

  console.log(pkg.displayName, formatPackagePrice(pkg, 'en-US'))
  const { url, storagePersisted } = await appactor.checkout(pkg, {
    successUrl: `${window.location.origin}/redeem`,
    cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
    customerEmail: 'buyer@example.com',
    locale: 'en',
    utm: readUtmParams(),
  })
  if (!storagePersisted) {
    throw new Error('Allow session storage to keep your guest session during checkout.')
  }
  window.location.assign(url)
}

// 2. Return page (/redeem): poll status and bind redemption to a user click
async function handleCheckoutReturn(redeemButton: HTMLButtonElement) {
  if (!appactor.getPendingCheckoutAttemptId()) return
  const attempt = await appactor.resumeCheckout()
  if (attempt.portalUrl) {
    console.log('Manage subscription:', attempt.portalUrl)
  }
  if (attempt.redemptionEligible) {
    redeemButton.addEventListener('click', async () => {
      const { url } = await appactor.createRedemptionLink(attempt.attemptId, {
        bounceBaseUrl: `${window.location.origin}/redeem`,
      })
      window.location.assign(url)
    })
  }
}

// 3. Recovery page: request a fresh activation link email (does not create a guest session)
async function recoverByEmail(email: string) {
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
- `readUtmParams(search?)` — pure opt-in helper reading `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, and `utm_term` (trimmed, empty omitted, capped at 200 chars; returns `undefined` if none match).
- `AppActorError`, `isAppActorError(err)` — normalized error class and cross-realm type guard. `requestId` is the server request ID or `null` when absent. HTTP 5xx errors default to `SERVER_ERROR`. Connection failures and timeouts use `NETWORK_ERROR`.
- `WebPackage` fields — includes `productType` (`'subscription' | 'non_consumable'`), `trialPeriodDays` (`number | null`), and `allowPromotionCodes` (`boolean`), with defaults for omitted metadata.
- `getOfferings(opts?)` — uses `initialOfferings` once if supplied. Pass `{ forceRefresh: true }` to discard that seed. Every call without a seed fetches and verifies the signed catalog.
- `checkout(pkg, opts?)` — returns `{ attemptId, url, reused }`. The server sets `reused` when it returns an existing Stripe Checkout session. It defaults to `false` if omitted. In `guest` mode, check `storagePersisted` before redirecting. If false, the guest secret is only in memory and will be lost on navigation.
- `getPendingCheckoutAttemptId()` — returns the pending ID for this tab or `null`. The SDK saves only the ID in the pending entry in `sessionStorage`. With storage blocked, the ID lives in memory on this client. After navigating, pass the ID explicitly if available.
- `resumeCheckout(opts?)` or `resumeCheckout(attemptId?, opts?)` — polls checkout status with visibility-aware backoff. Omitting the ID uses the pending checkout or raises `VALIDATION_ERROR` if none exists. Terminal results clear the matching pending ID and still include `attemptId` for redemption. `retryAfterMs` is a hint for follow-up polling. Guest reads include `portalUrl` when configured. For a `claimed` checkout in `backend` or `direct` mode, the result includes `customerInfo` if the refresh succeeds.
- `createRedemptionLink(attemptId, opts?)` — returns `{ url }` for a guest purchase redemption link (`BackendRedemptionLinkOptions` / `GuestRedemptionLinkOptions`; call only on explicit user action).
- `requestRedemptionEmail(email, opts?)` — requests a guest activation email without requiring or minting a guest session in `guest` and `backend` modes. Returns `{ accepted: true }` when enabled. Backend mode requires the [BFF recovery route](./docs/backend-bff.md).
- `getCustomerInfo(opts?)` — fetches entitlements. In `backend` mode, an explicit 401 with `AUTH_REQUIRED` or `INVALID_IDENTITY_TOKEN` clears the snapshot, including during `resumeCheckout()`. In `direct` mode these codes can trigger one forced token refresh. An unsigned direct 401 cannot clear the snapshot. `INVALID_API_KEY` never triggers a token refresh or clears the snapshot.
- `getCustomerInfoSnapshot()` — returns the same deeply frozen `CustomerInfo` reference until replaced or cleared, or `null` when unavailable. Customer info listeners receive that same snapshot (`backend` and `direct` modes).
- `onCustomerInfoChanged(listener)` — subscribes to `(info: CustomerInfo | null) => void` (`backend` and `direct` modes).
- `hasActiveEntitlement(info, entitlementKey)` — exported helper that checks active access and expiry as of `info.fetchedAt`. Missing snapshots return `false`. Fetch new customer info to check for changes.
- `createPortalSession(opts?)` — returns `{ url }` for a Stripe Customer Portal session (`BackendPortalOptions` / `DirectPortalOptions`; `backend` and `direct` modes).
- `destroy()` — aborts in-flight requests and clears listeners.

### Checkout events

Call `client.onCheckoutEvent(listener)` in any session mode before starting or resuming checkout. Call the returned unsubscribe function on cleanup. Each `CheckoutEvent` includes an `attemptId`.

- `checkout.started` fires for a new attempt. Reusing a session skips this event.
- `checkout.pending` fires on each confirmed `pending_payment` response.
- `checkout.completed` fires once for `claimable` or `claimed`, including free trials. For a claimed account checkout, it waits for the customer refresh and includes `customerInfo` on success.
- `checkout.failed` and `checkout.expired` require matching server statuses. A late payment can still complete an expired attempt.

The SDK remembers the last 50 attempt IDs per terminal event in scoped tab storage to suppress repeats on reload. With storage blocked, deduplication lasts for the client lifetime. Event snapshots omit URLs and mask subscription and Stripe customer IDs. Use the `resumeCheckout()` result for the full details.

## Development

```bash
bun install --offline
bun run verify
```

## Versioning

Releases follow strict `0.0.z` versioning: future releases only increment the patch digit (`0.0.6`, `0.0.7`, ...). Minor and major version numbers remain `0`.

## License

MIT
