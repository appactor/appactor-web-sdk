# Guest Checkout & Redemption (`session: 'guest'`)

Use `session: 'guest'` for no-login web purchases against `/v1/billing/guest/*`, Web2App redemption links, email-based activation link recovery, and permanent Stripe Customer Portal login links.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**. Use the key as issued and select `environment: 'sandbox' | 'production'` separately.
2. Connect Stripe separately for **Production** and **Sandbox** under the **Stripe** tab.
3. Sync your Stripe products in **Catalog › Products** and attach at least one **Entitlement** to each product.
4. Under **Dashboard → App → Stripe policies → Web checkout**, select your **Web offering**, tick **Allowed prices**, and register exact **Allowed redirect URLs** (**Allowed redirect URLs** also gates browser `Origin` checks for `/v1/billing/*` requests).

## Security & Behavior Guarantees

- **Per-tab guest session:** On the first request that requires a guest session, the SDK lazily generates a high-entropy secret and stores it in first-party `sessionStorage`, scoped to your publishable key and environment. If `sessionStorage` is blocked or throws, it falls back to memory for the current instance.
- **No secret in URLs:** The guest session secret is sent only in the `Authorization` header with `credentials: 'omit'` and is redacted from thrown `AppActorError` messages and `details`.
- **Disabled personal APIs:** `getCustomerInfo`, `getCustomerInfoSnapshot`, `onCustomerInfoChanged`, and `createPortalSession` are omitted from `GuestAppActorClient` in TypeScript and are not attached at runtime (`'getCustomerInfo' in client === false`). Use `attempt.portalUrl` from `resumeCheckout()` instead.
- **Permanent portal login URL (`portalUrl`):** When **Customer portal URL** is configured for the environment, `resumeCheckout()` returns Stripe's permanent per-environment Customer Portal login URL on `CheckoutStatusResult.portalUrl` (`string | null | undefined`).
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
  - Register the hosted `successUrl` and `cancelUrl` or the embedded `returnUrl` exactly, including scheme, host, port, path and query string. No fragments, credentials or wildcards. The examples use `/redeem` for both hosted success and embedded returns.
  - **`bounceBaseUrl`:** Must be in the app's Dashboard **Allowed redirect URLs** (checked against an exact allowlisted entry or matching origin; register the exact `bounceBaseUrl` URL explicitly per environment). For iOS Safari Universal Links, use a dedicated allowlisted subdomain such as `https://go.example.com/redeem`, since Safari keeps same-origin navigations in-browser instead of opening the app.
  - Production requires non-loopback `https://` URLs; Sandbox allows `https://` or loopback `http://` (`localhost`, `*.localhost`, `127.0.0.1`, `::1`, `[::1]`).
  - Example entries to register per environment:
    - **Production** (**Allowed redirect URLs**):
      - `successUrl`: `https://example.com/redeem`
      - `cancelUrl`: `https://example.com/pricing?checkout=cancelled`
      - `bounceBaseUrl`: `https://go.example.com/redeem`
    - **Sandbox** (**Allowed redirect URLs**):
      - `successUrl`: `http://localhost:3000/redeem`
      - `cancelUrl`: `http://localhost:3000/pricing?checkout=cancelled`
      - `bounceBaseUrl`: `http://go.localhost:3000/redeem`
- **Customer portal URL** (`Customer portal URL (Production)` / `Customer portal URL (Sandbox)`) — optional permanent Stripe Customer Portal login link returned on `attempt.portalUrl` from `resumeCheckout()`.
- **Guest activation link URL** (`Guest activation link URL (Production)` / `Guest activation link URL (Sandbox)`) — optional URL whose origin matches an entry in **Allowed redirect URLs**. Required to enable `requestRedemptionEmail(email)`; when left unset, recovery requests fail with `GUEST_RECOVERY_DISABLED`.

## 2. Initialize & Start Guest Checkout

Use the same client configuration on the pricing and return pages. Call `startGuestCheckout()` from a buy button. [Automatic UTM attribution](../README.md#automatic-utm-attribution) is enabled by default and reads `window.location.search` directly at checkout without writing to browser storage or cookies. Set `utm: false` to disable automatic reading. For multi-page flows, extract parameters with `readUtmParams()` and pass them via `opts.utm`, or pass `opts.utm: null` to suppress attribution for a single checkout.

```ts
import { createAppActor, isAppActorError, type CheckoutStatusResult } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'guest',
})

export async function startGuestCheckout() {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (!pkg) return
  const { attemptId, url, reused, storagePersisted } = await appactor.checkout(pkg, {
    successUrl: `${window.location.origin}/redeem`,
    cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
  })
  if (reused) console.log('Continuing an existing checkout', attemptId)
  if (!storagePersisted) {
    throw new Error('Allow session storage to keep your guest session during checkout.')
  }
  window.location.assign(url)
}
```

The SDK saves the pending `attemptId` for this tab. The guest-only `storagePersisted` flag describes the **guest secret**. If it is false, navigating away loses that secret. An explicit attempt ID alone cannot restore the session. Offer email recovery if enabled.

### Embedded guest checkout

Use the same guest client and [Stripe.js, Apple Pay and CSP setup](./backend-bff.md#apple-pay-and-content-security-policy). Omit `container` to check `handle.ready` before displaying the form. Even with `'if_required'`, the buyer might choose a redirect method. This example stops if the guest secret would be lost on navigation. The Stripe `clientSecret` always stays in memory, independent of `storagePersisted`.

```ts
export async function showGuestCheckout(container: HTMLElement, redeemButton: HTMLButtonElement) {
  const { currentOffering } = await appactor.getOfferings()
  const pkg = currentOffering?.packages[0]
  if (!pkg) return

  redeemButton.hidden = true
  const handle = appactor.mountCheckout(pkg, {
    returnUrl: `${window.location.origin}/redeem`,
    redirectOnCompletion: 'if_required',
  })
  const { attemptId, storagePersisted } = await handle.ready
  if (!storagePersisted) {
    await handle.destroy()
    throw new Error('Allow session storage to keep your guest session during checkout.')
  }

  const unsubscribe = appactor.onCheckoutEvent(event => {
    if (event.attemptId !== attemptId || event.type !== 'checkout.completed') return
    if (event.status.redemptionEligible) {
      redeemButton.hidden = false
      redeemButton.onclick = () => redeem(attemptId)
    }
  })
  async function dispose() {
    unsubscribe()
    await handle.destroy()
  }
  try {
    await handle.mount(container)
    return dispose
  } catch (error) {
    await dispose()
    throw error
  }
}
```

Call the returned `dispose()` on teardown. Inline completion triggers automatic status polling. The example uses the confirmed event and the `redeem()` helper below to offer Web2App activation on a click. The optional `onComplete` callback alone cannot establish eligibility. For redirect methods or `redirectOnCompletion: 'always'`, use the same `handleCheckoutReturn()` below on `/redeem`. To retrieve the portal URL after inline completion, call `resumeCheckout(attemptId)` with the ID from `ready`.

## 3. Resume Checkout & Show Portal / Redemption Action

Call `handleCheckoutReturn()` on `/redeem`. Use the result of `resumeCheckout()` for the full status and portal URL. [Checkout events](../README.md#checkout-events) omit URLs. A `claimable` attempt with `redemptionEligible: true` keeps the pending ID so `/redeem` reloads and App Store round-trips still resume; terminal statuses (`claimed`, `failed`, `expired`) and `claimable` with `redemptionEligible: false` clear the matching pending ID. A `404 NOT_FOUND` response also clears the matching pending ID, and `clearPendingCheckout()` clears it manually (for example if the buyer abandons a `pending_payment` attempt whose `stripeSessionStatus === 'open'`). Use the returned `attempt.attemptId` for redemption.

```ts
export async function handleCheckoutReturn(
  statusText: HTMLElement,
  retryButton: HTMLButtonElement,
  redeemButton: HTMLButtonElement,
  portalLink: HTMLAnchorElement,
) {
  retryButton.hidden = redeemButton.hidden = portalLink.hidden = true
  const attemptId = appactor.getPendingCheckoutAttemptId()
  if (!attemptId) {
    statusText.textContent = 'No pending checkout in this tab.'
    return
  }

  const unsubscribe = appactor.onCheckoutEvent(event => {
    if (event.attemptId === attemptId && event.type === 'checkout.pending') {
      statusText.textContent = 'Payment processing'
    }
  })
  try {
    renderAttempt(await appactor.resumeCheckout())
  } finally {
    unsubscribe()
  }

  function renderAttempt(attempt: CheckoutStatusResult) {
    statusText.textContent = attempt.redemptionEligible ? 'Ready to activate' : attempt.status
    portalLink.hidden = !attempt.portalUrl
    if (attempt.portalUrl) portalLink.href = attempt.portalUrl

    retryButton.hidden = attempt.status !== 'pending_payment'
    retryButton.onclick = async () => {
      renderAttempt(await appactor.resumeCheckout(attempt.attemptId))
    }

    redeemButton.hidden = !attempt.redemptionEligible
    if (attempt.redemptionEligible) {
      redeemButton.onclick = () => redeem(attempt.attemptId)
    }
  }
}

async function redeem(attemptId: string) {
  // Matches the Sandbox allowlist entry above; use https://go.example.com/redeem in production so iOS Safari opens Universal Links.
  const bounceBaseUrl = 'http://go.localhost:3000/redeem'
  try {
    const { url } = await appactor.createRedemptionLink(attemptId, { bounceBaseUrl })
    window.location.assign(url)
  } catch (err) {
    if (!isAppActorError(err) || err.code !== 'CONFLICT') throw err
    if (!window.confirm('An activation link already exists. Replace it?')) return
    const { url } = await appactor.createRedemptionLink(attemptId, {
      bounceBaseUrl,
      regenerate: true,
    })
    window.location.assign(url)
  }
}
```

Create a link only on an explicit click. For an existing link, handle `CONFLICT` (HTTP 409) and confirm before revoking it with `regenerate: true`. For `INVALID_GUEST_SECRET`, offer email recovery if enabled. For `INVALID_API_KEY`, check the Web app key. [SDK errors](../README.md#error-handling) carry `requestId: string | null` for diagnostics.

## 4. Recover Activation Link by Email

If a buyer closed their tab or switched devices before activating, let them request a fresh 60-minute activation link using their checkout email. `requestRedemptionEmail()` does not require or create a guest session. Show the same confirmation for every accepted request to avoid revealing which addresses have purchases.

```ts
export async function recoverByEmail(email: string) {
  try {
    const { accepted } = await appactor.requestRedemptionEmail(email)
    if (accepted) return 'If we found an eligible purchase, an activation link is on its way.'
  } catch (err) {
    if (isAppActorError(err) && err.code === 'GUEST_RECOVERY_DISABLED') {
      return 'Email recovery is unavailable.'
    }
    throw err
  }
}
```

## 5. Cleanup

Call `appactor.destroy()` when the page or component is torn down.

See also: [README](../README.md) · [Backend BFF](./backend-bff.md) · [Firebase Auth](./firebase-auth.md) · [Supabase Auth](./supabase-auth.md) · [Clerk](./clerk.md) · [Custom OIDC](./custom-oidc.md)
