# Clerk Setup (`session: 'direct'`)

Configure `@appactor/web` to authenticate browser billing requests directly against `/v1/billing/me/*` using Clerk session JWTs.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**. Use the key as issued and select `environment: 'sandbox' | 'production'` separately.
2. Connect Stripe separately for **Production** and **Sandbox** under the **Stripe** tab.
3. Sync your Stripe products in **Catalog › Products** and attach at least one **Entitlement** to each product.
4. Under **Dashboard → App → Stripe policies → Web checkout**, select your **Web offering**, tick **Allowed prices**, and register exact **Allowed redirect URLs** (**Allowed redirect URLs** also gates browser `Origin` checks for `/v1/billing/*` requests).

## Requirements & Token Rules

- **Key strength:** Asymmetric RSA-2048 or RSA-3072 (`RS256`).
- **`azp` origin check:** AppActor validates the JWT `azp` (authorized party) claim against your configured allowed origins.
- **`Allowed origins` textarea:** Leave the field blank when you do not want to restrict `azp` origins.
- **Token refresh:** Forward `forceRefresh` to Clerk as `skipCache` after Clerk has loaded.
- **Fail closed:** A missing token raises `AUTH_REQUIRED`. A failed JWT verification raises `INVALID_IDENTITY_TOKEN`. Neither falls back to `guest`.

## 1. Configure Clerk & AppActor

1. **Set Project Identity mode to `Optional` or `Required` in the AppActor Dashboard** (**Project Settings → Identity**). Choosing `Required` disables guest checkout (`GUEST_CHECKOUT_DISABLED`).
2. Copy your Clerk **`Frontend API`** URL (RSA-2048 or RSA-3072). The JWKS URI is derived automatically from `Frontend API` — do **not** paste a separate JWKS URI manually.
3. Under **Project Settings → Identity** in AppActor Dashboard, enter your Clerk **`Frontend API`** and optionally list **bare origins** (one per line, e.g. `https://example.com`, no path or query string) in **`Allowed origins`** for the JWT `azp` check. Leave the textarea blank if unused.
4. Under **Dashboard → App → Stripe policies → Web checkout → Allowed redirect URLs** (a separate setting from `Allowed origins`), register **exact full callback URLs** separately for **Production** and **Sandbox**:
   - **Exact full URL match required:** Every `successUrl`, `cancelUrl`, and `returnUrl` must match an entry in **Allowed redirect URLs** character-for-character — including scheme, host, port (if non-default), path, and query string (e.g. `https://example.com/pricing?checkout=return`, **not** just the bare origin `https://example.com`). No fragments (`#`), credentials, or wildcards (`*`). Otherwise the API rejects the request with `400 VALIDATION_ERROR`.
   - Production requires non-loopback `https://` URLs; Sandbox allows `https://` or loopback `http://` (`localhost`, `*.localhost`, `127.0.0.1`, `::1`, `[::1]`).
   - Example entries to register per environment:
     - **Production** (**Allowed redirect URLs**):
       - `successUrl`: `https://example.com/pricing?checkout=return`
       - `cancelUrl`: `https://example.com/pricing?checkout=cancelled`
       - `returnUrl`: `https://example.com/account`
     - **Sandbox** (**Allowed redirect URLs**):
       - `successUrl`: `http://localhost:3000/pricing?checkout=return`
       - `cancelUrl`: `http://localhost:3000/pricing?checkout=cancelled`
       - `returnUrl`: `http://localhost:3000/account`

## 2. Initialize `@appactor/web`

```ts
import { createAppActor, hasActiveEntitlement } from '@appactor/web'
import { Clerk } from '@clerk/clerk-js'

const clerk = new Clerk('YOUR_CLERK_PUBLISHABLE_KEY')
await clerk.load()

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'direct',
  getToken: async ({ forceRefresh }) => {
    return (await clerk.session?.getToken({ skipCache: forceRefresh })) ?? null
  },
})

const unsubscribe = appactor.onCheckoutEvent(event => {
  if (event.type === 'checkout.pending') {
    console.log('Payment processing', event.attemptId)
  }
})
```

The SDK can call `getToken({ forceRefresh: true })` once after an identity challenge. An `INVALID_API_KEY` error means you should check the Web app key. It does not trigger token refresh.

[Automatic UTM attribution](../README.md#automatic-utm-attribution) is enabled by default and reads `window.location.search` directly at checkout without writing to browser storage or cookies. Set `utm: false` to disable automatic reading. For multi-page flows, extract parameters with `readUtmParams()` and pass them via `opts.utm`, or pass `opts.utm: null` to suppress attribution for a single checkout.

## 3. Checkout, Return Page, Entitlements & Portal

Call `startCheckout()` from your buy button and `handleCheckoutReturn()` on the pricing page after Stripe redirects back. The SDK saves the pending ID for this tab. If you recovered an ID separately, you can also call `appactor.resumeCheckout(attemptId)`.

```ts
export async function startCheckout() {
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

export async function handleCheckoutReturn() {
  if (new URLSearchParams(window.location.search).get('checkout') !== 'return') return
  if (!appactor.getPendingCheckoutAttemptId()) return
  const attempt = await appactor.resumeCheckout()
  if (attempt.status === 'claimed' && attempt.customerInfo) {
    const info = attempt.customerInfo
    console.log('Premium access', hasActiveEntitlement(info, 'premium'))
  }
  return attempt
}

// Call from the Manage billing button.
export async function manageBilling() {
  const { url } = await appactor.createPortalSession({
    returnUrl: `${window.location.origin}/account`,
  })
  window.location.assign(url)
}
```

A claimed checkout already attempts to refresh customer info. If `customerInfo` is missing, offer a retry to fetch access. Handle [SDK errors](../README.md#error-handling) with `isAppActorError(err)` and `err.code`. The server identifier is nullable (`requestId: string | null`).

## 4. Sign-Out & Cleanup

```ts
export function disposeBilling() {
  unsubscribe()
  appactor.destroy()
}
```

See also: [README](../README.md) · [Guest Checkout](./guest.md) · [Firebase Auth](./firebase-auth.md) · [Supabase Auth](./supabase-auth.md) · [Custom OIDC](./custom-oidc.md)
