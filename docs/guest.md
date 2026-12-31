# Guest Checkout & Redemption (`session: 'guest'`)

Use `session: 'guest'` for no-login web purchases against `/v1/billing/guest/*`, Web2App redemption links, email-based activation link recovery, and permanent Stripe Customer Portal login links.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**.
2. Connect Stripe separately for **Production** and **Sandbox** under the **Stripe** tab.
3. Sync your Stripe products in **Catalog › Products** and attach at least one **Entitlement** to each product.
4. Under **Dashboard → App → Stripe policies → Web checkout**, select your **Web offering**, tick **Allowed prices**, and register exact **Allowed redirect URLs** (**Allowed redirect URLs** also gates browser `Origin` checks for `/v1/billing/*` requests).

## Security & Behavior Guarantees

- **Per-tab guest session:** On the first guest request, the SDK lazily generates a high-entropy secret and stores it in first-party `sessionStorage`, scoped to your publishable key and environment. If `sessionStorage` is blocked or throws, it falls back to memory for the current instance.
- **No secret in URLs:** The guest session secret is sent only in the `Authorization` header with `credentials: 'omit'` and is redacted from thrown `AppActorError` messages and `details`.
- **Disabled personal APIs:** `getCustomerInfo`, `getCustomerInfoSnapshot`, `onCustomerInfoChanged`, and `createPortalSession` are omitted from `GuestAppActorClient` in TypeScript and are not attached at runtime (`'getCustomerInfo' in client === false`). Use `attempt.portalUrl` from `resumeCheckout()` instead.
- **Permanent portal login URL (`portalUrl`):** When **Customer portal URL** is configured for the environment, `resumeCheckout()` returns Stripe's permanent per-environment Customer Portal login URL on `CheckoutAttempt.portalUrl` (`string | null | undefined`).
- **Strict environment isolation:** `sandbox` never falls back to `production` (separate `environment`, storage scope, offerings, and `portalUrl`).
- **No global cross-browser dedup claim:** Because the guest session lives in per-tab `sessionStorage`, duplicate-purchase prevention is not guaranteed across separate browsers, devices, or tabs.
- **Disabled when identity is required:** If your project has Identity mode set to `Required`, guest checkout and recovery return `GUEST_CHECKOUT_DISABLED` — use [`direct`](./firebase-auth.md) or [`backend`](./backend-bff.md) mode instead.

## Timing Windows

| Window | Duration | Notes |
| --- | --- | --- |
| Claim window | **30 minutes** | Available after payment confirmation so the buyer can redeem the purchase in the app. |
| Redemption link TTL | **60 minutes** | Maximum lifetime per link. Pass `regenerate: true` on explicit user click to revoke prior open links and mint a new URL. |

## 1. Configure Redirect, Portal & Recovery URLs in Dashboard

Under **Dashboard → App → Stripe policies → Web checkout**, configure these settings separately for **Production** and **Sandbox**:

- **Allowed redirect URLs** — exact full callback URLs required:
  - Every `successUrl` and `cancelUrl` must match an entry in **Allowed redirect URLs** character-for-character — including scheme, host, port (if non-default), path, and query string (e.g. `https://example.com/pricing?checkout=cancelled`, **not** just the bare origin `https://example.com`). No fragments (`#`), credentials, or wildcards (`*`). Otherwise the API rejects the request with `400 VALIDATION_ERROR`.
  - **`bounceBaseUrl`:** Must be in the app's Dashboard **Allowed redirect URLs** (checked against an exact allowlisted entry or matching origin; register the exact `bounceBaseUrl` URL explicitly per environment). For iOS Safari Universal Links, use a dedicated allowlisted subdomain such as `https://go.example.com/redeem`, since Safari keeps same-origin navigations in-browser instead of opening the app.
  - Production requires non-loopback `https://` URLs; Sandbox allows `https://` or loopback `http://` (`localhost`, `*.localhost`, `127.0.0.1`, `::1`, `[::1]`).
  - Example entries to register per environment:
    - **Production** (**Allowed redirect URLs**):
      - `successUrl`: `https://example.com/redeem`
      - `cancelUrl`: `https://example.com/pricing?checkout=cancelled`
      - `bounceBaseUrl`: `https://example.com/redeem`
    - **Sandbox** (**Allowed redirect URLs**):
      - `successUrl`: `http://localhost:3000/redeem`
      - `cancelUrl`: `http://localhost:3000/pricing?checkout=cancelled`
      - `bounceBaseUrl`: `http://localhost:3000/redeem`
- **Customer portal URL** (`Customer portal URL (Production)` / `Customer portal URL (Sandbox)`) — optional permanent Stripe Customer Portal login link returned on `attempt.portalUrl` from `resumeCheckout()`.
- **Guest activation link URL** (`Guest activation link URL (Production)` / `Guest activation link URL (Sandbox)`) — optional URL whose origin matches an entry in **Allowed redirect URLs**. Required to enable `requestRedemptionEmail(email)`; when left unset, recovery requests fail with `GUEST_RECOVERY_DISABLED`.

## 2. Initialize & Start Guest Checkout

```ts
import { createAppActor, readUtmParams } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_sandbox_...', // or pk_live_...
  environment: 'sandbox',      // 'production' | 'sandbox' (never falls back)
  session: 'guest',
})

const { currentOffering } = await appactor.getOfferings()
const pkg = currentOffering?.packages[0]
if (pkg) {
  const { url, storagePersisted } = await appactor.checkout(pkg, {
    successUrl: `${window.location.origin}/redeem`,
    cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
    utm: readUtmParams(),
  })
  if (storagePersisted || window.confirm('You may need email recovery after checkout. Continue?')) {
    window.location.assign(url)
  }
}
```

> **Storage note:** `guest` mode persists its session token in `sessionStorage`. If browser storage is blocked or cleared before activation, users can still recover their activation link via `requestRedemptionEmail()`.

## 3. Resume Checkout & Show Portal / Redemption Action

```ts
import { isAppActorError, type CheckoutAttempt } from '@appactor/web'

function renderAttempt(attempt: CheckoutAttempt) {
  if (attempt.portalUrl) {
    // Permanent per-environment Stripe Customer Portal login URL
    console.log('Manage subscription:', attempt.portalUrl)
  }

  if (attempt.status === 'pending_payment') {
    // Show "Payment processing" and a retry button that polls again.
    statusText.textContent = 'Payment processing'
    retryButton.hidden = false
    redeemButton.hidden = true
    retryButton.onclick = async () => {
      const next = await appactor.resumeCheckout(attempt.attemptId)
      renderAttempt(next)
    }
    return
  }

  retryButton.hidden = true
  if (attempt.redemptionEligible) {
    statusText.textContent = 'Ready to activate'
    redeemButton.hidden = false
    // Attach createRedemptionLink() to an explicit user button click (never run on page load/GET).
    redeemButton.onclick = async () => {
      try {
        const { url } = await appactor.createRedemptionLink(attempt.attemptId, {
          bounceBaseUrl: 'https://go.example.com/redeem', // dedicated allowlisted subdomain recommended for iOS Universal Links
        })
        window.location.assign(url)
      } catch (err) {
        if (isAppActorError(err) && err.code === 'VALIDATION_ERROR' && err.details?.upstreamCode === 'CONFLICT') {
          // An active link already exists; ask the buyer for confirmation before revoking it.
          if (!window.confirm('An active activation link already exists. Replace it?')) return
          const { url } = await appactor.createRedemptionLink(attempt.attemptId, {
            bounceBaseUrl: 'https://go.example.com/redeem',
            regenerate: true, // revokes the prior active link and issues a new one
          })
          window.location.assign(url)
          return
        }
        throw err
      }
    }
  } else {
    redeemButton.hidden = true
    statusText.textContent = `Checkout status: ${attempt.status}`
  }
}

const attemptId = appactor.getPendingCheckoutAttemptId()
if (attemptId) {
  const unsubscribe = appactor.onCheckoutEvent(event => {
    if (event.attemptId === attemptId && event.type === 'checkout.pending') {
      statusText.textContent = 'Payment processing'
    }
  })
  try {
    renderAttempt(await appactor.resumeCheckout(attemptId))
  } finally {
    unsubscribe()
  }
}
```

If an active redemption link already exists for the attempt, calling `createRedemptionLink()` without `regenerate: true` fails with `VALIDATION_ERROR` where `error.details?.upstreamCode === 'CONFLICT'` (upstream HTTP `409`). Pass `{ regenerate: true }` on explicit user action to revoke the previous link and issue a new one.

## 4. Recover Activation Link by Email

If a buyer closed their tab or switched devices before activating, let them request a fresh 60-minute activation link using their checkout email. `requestRedemptionEmail()` does not require or create a guest session and always resolves with `{ accepted: true }` when enabled (avoiding account enumeration).

```ts
import { isAppActorError } from '@appactor/web'

try {
  const { accepted } = await appactor.requestRedemptionEmail(emailInput.value)
  if (accepted) {
    // Show confirmation: "If we found an eligible purchase, an activation link is on its way."
  }
} catch (err) {
  if (isAppActorError(err) && err.code === 'GUEST_RECOVERY_DISABLED') {
    // Guest activation link URL is not configured for this environment.
  }
}
```

## 5. Cleanup

```ts
appactor.destroy()
```

See also: [README](../README.md) · [Backend BFF](./backend-bff.md) · [Firebase Auth](./firebase-auth.md) · [Supabase Auth](./supabase-auth.md) · [Clerk](./clerk.md) · [Custom OIDC](./custom-oidc.md)
