# Supabase Auth Setup (`session: 'direct'`)

Configure `@appactor/web` to authenticate browser billing requests directly against `/v1/billing/me/*` using Supabase session access tokens.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**. Use the key as issued and select `environment: 'sandbox' | 'production'` separately.
2. Connect Stripe separately for **Production** and **Sandbox** under the **Stripe** tab.
3. Sync your Stripe products in **Catalog › Products** and attach at least one **Entitlement** to each product.
4. Under **Dashboard → App → Stripe policies → Web checkout**, select your **Web offering**, tick **Allowed prices**, and register exact **Allowed redirect URLs** (**Allowed redirect URLs** also gates browser `Origin` checks for `/v1/billing/*` requests).

## Requirements & Token Rules

- **Algorithms:** Asymmetric `ES256` or `RS256` only. Configure your Supabase project to use asymmetric JWT Signing Keys before enabling `direct` mode.
- **Rejected tokens and claims:**
  - `HS256` (legacy symmetric shared secret)
  - `role: 'anon'`
  - `role: 'service_role'`
  - `is_anonymous: true`
- **Token refresh:** Use `getSession()` for normal reads and `refreshSession()` when `forceRefresh` is true.
- **Fail closed:** A missing token raises `AUTH_REQUIRED`. A failed JWT verification raises `INVALID_IDENTITY_TOKEN`. Neither falls back to `guest`. Route anonymous buyers to [`session: 'guest'`](./guest.md).

## 1. Configure Supabase & AppActor

1. **Set Project Identity mode to `Optional` or `Required` in the AppActor Dashboard** (**Project Settings → Identity**). Choosing `Required` disables guest checkout (`GUEST_CHECKOUT_DISABLED`).
2. In Supabase Auth settings, enable asymmetric JWT signing keys (`ES256` or `RS256`).
3. Under **Project Settings → Identity** in AppActor Dashboard, register your Supabase issuer / JWKS endpoint.
4. Under **Dashboard → App → Stripe policies → Web checkout → Allowed redirect URLs**, register **exact full callback URLs** separately for **Production** and **Sandbox**.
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
import { createClient } from '@supabase/supabase-js'
import { createAppActor, hasActiveEntitlement } from '@appactor/web'

const supabase = createClient('https://YOUR_PROJECT.supabase.co', 'YOUR_SUPABASE_ANON_KEY')

const appactor = createAppActor({
  publicKey: 'pk_...',
  environment: 'sandbox',
  session: 'direct',
  getToken: async ({ forceRefresh }) => {
    if (forceRefresh) {
      const { data, error } = await supabase.auth.refreshSession()
      if (error) throw error
      const session = data.session
      if (!session || session.user.is_anonymous) return null
      return session.access_token
    }
    const { data } = await supabase.auth.getSession()
    const session = data.session
    if (!session || session.user.is_anonymous) return null
    return session.access_token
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

See also: [README](../README.md) · [Guest Checkout](./guest.md) · [Firebase Auth](./firebase-auth.md) · [Clerk](./clerk.md) · [Custom OIDC](./custom-oidc.md)
