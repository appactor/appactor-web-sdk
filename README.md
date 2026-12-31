# `@appactor/web`

Zero-dependency, SSR-safe dual ESM + CJS SDK for AppActor web offerings, Stripe Checkout, guest purchase redemption, email activation recovery, UTM attribution, and customer entitlements.

## Installation

```bash
npm install @appactor/web
```

## Session Modes

| Mode | Auth Model | Endpoints | Client Type |
| --- | --- | --- | --- |
| `backend` | Merchant BFF (`sk_` server-side only) | `/api/billing/*` → `/v1/web/*` | `BackendAppActorClient` — catalog, checkout, redemption links, entitlements, portal (`requestRedemptionEmail` is `guest`-only). |
| `direct` | BYO-JWT (`pk_` + provider JWT via `getToken()`) | `/v1/billing/me/*` | `DirectAppActorClient` — catalog, checkout, entitlements, portal (no `createRedemptionLink` or `requestRedemptionEmail`). |
| `guest` | No-login `pk_` + per-tab guest session | `/v1/billing/guest/*` | `GuestAppActorClient` — catalog, checkout, redemption links, email recovery (`requestRedemptionEmail`), and `attempt.portalUrl` (no entitlements or `openCustomerPortal`). |

> **Security invariant:** No raw `pk_ + appUserId` web checkout mode exists. Unauthenticated browser purchases use `guest`, authenticated browser purchases use `direct` (verified provider JWT), and merchant servers use `backend` (`sk_`).

## Quick Start

### `backend` mode (Merchant BFF)

```ts
import { createAppActor, formatPackagePrice, readUtmParams } from '@appactor/web'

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
    const { redemptionUrl } = await appactor.createRedemptionLink(attemptId)
    console.log(redemptionUrl)
  }
}

const info = await appactor.getCustomerInfo()
const isPremium = appactor.hasEntitlement('premium', info)
const { url: portalUrl } = await appactor.openCustomerPortal({ locale: 'en' })
console.log({ isPremium, portalUrl })

appactor.destroy()
```

### `direct` mode (BYO-JWT)

```ts
import { createAppActor, formatPackagePrice, isAppActorError, readUtmParams } from '@appactor/web'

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
  console.log('premium:', appactor.hasEntitlement('premium', info))
})

try {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (pkg) {
    console.log(pkg.displayName, formatPackagePrice(pkg, 'en-US'))
    const { attemptId, url } = await appactor.checkout(pkg, {
      successUrl: `${window.location.origin}/pricing?checkout=return`,
      cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
      customerEmail: 'buyer@example.com',
      locale: 'en',
      utm: readUtmParams(),
    })
    try {
      sessionStorage.setItem('last_attempt_id', attemptId)
    } catch {
      // ignore blocked storage
    }
    window.location.assign(url)
  }

  const info = await appactor.getCustomerInfo()
  if (appactor.hasEntitlement('premium', info)) {
    const { url: portalUrl } = await appactor.openCustomerPortal({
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
  const { attemptId, url } = await appactor.checkout(pkg, {
    successUrl: `${window.location.origin}/redeem`,
    cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
    customerEmail: 'buyer@example.com',
    locale: 'en',
    utm: readUtmParams(),
  })
  try {
    sessionStorage.setItem('last_attempt_id', attemptId)
  } catch {
    // ignore blocked storage
  }
  window.location.assign(url)
}

// 2. Return page (/redeem): poll status and bind redemption to a user click
async function handleCheckoutReturn(redeemButton: HTMLButtonElement) {
  const params = new URLSearchParams(window.location.search)
  let storedAttemptId: string | null = null
  try {
    storedAttemptId = sessionStorage.getItem('last_attempt_id')
  } catch {
    // ignore blocked storage
  }
  const attemptId = params.get('attemptId') ?? storedAttemptId
  if (!attemptId) return

  const attempt = await appactor.resumeCheckout(attemptId)
  if (attempt.portalUrl) {
    console.log('Manage subscription:', attempt.portalUrl)
  }
  if (attempt.redemptionEligible) {
    redeemButton.addEventListener('click', async () => {
      const { redemptionUrl } = await appactor.createRedemptionLink(attempt.attemptId, {
        bounceBaseUrl: `${window.location.origin}/redeem`,
      })
      window.location.assign(redemptionUrl)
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
- `WebPackage` fields — includes `productType` (`'subscription' | 'non_consumable'`), `trialPeriodDays` (`number | null`), and `allowPromotionCodes` (`boolean`), defaulting safely for older cached catalogs.
- `getOfferings(opts?)` — fetches and verifies the signed web catalog (`forceRefresh` only bypasses the one-shot `initialOfferings` seed; there is no client-side catalog cache).
- `checkout(pkg, opts?)` — creates a Stripe Checkout session with session-discriminated options (`BackendCheckoutOptions`, `DirectCheckoutOptions`, `GuestCheckoutOptions`; supports optional `customerEmail`, `locale`, `idempotencyKey`, and `utm`).
- `resumeCheckout(attemptId, opts?)` — polls checkout status with visibility-aware backoff (`retryAfterMs` is a hint for caller-driven follow-up polling; `portalUrl` is returned on guest status reads when configured).
- `createRedemptionLink(attemptId, opts?)` — generates a guest purchase redemption link (`BackendRedemptionLinkOptions` / `GuestRedemptionLinkOptions`; call only on explicit user action).
- `requestRedemptionEmail(email, opts?)` — requests a guest activation email without requiring or minting a guest session (`guest` mode only; returns `{ accepted: true }` or throws `GUEST_RECOVERY_DISABLED`).
- `getCustomerInfo(opts?)` — fetches entitlements. In `backend` mode an explicit `401 AUTH_REQUIRED` clears the snapshot. In `direct` mode a 401 with `INVALID_IDENTITY_TOKEN` or `AUTH_REQUIRED` can trigger one forced token refresh. An unsigned 401 cannot clear the snapshot, and `INVALID_API_KEY` never triggers a token refresh.
- `getCustomerInfoSnapshot()` — returns a cloned cached `CustomerInfo` snapshot or `null` (`backend` and `direct` modes).
- `onCustomerInfoChanged(listener)` — subscribes to `(info: CustomerInfo | null) => void` (`backend` and `direct` modes).
- `hasEntitlement(key, info?)` — checks whether an entitlement is active (`backend` and `direct` modes).
- `openCustomerPortal(opts?)` — creates a Stripe Customer Portal session URL (`BackendPortalOptions` / `DirectPortalOptions`; `backend` and `direct` modes).
- `destroy()` — aborts in-flight requests and clears listeners.

## Development

```bash
bun install --offline
bun run verify
```

## Versioning

Releases follow strict `0.0.z` versioning: future releases only increment the patch digit (`0.0.6`, `0.0.7`, ...). Minor and major version numbers remain `0`.

## License

MIT
