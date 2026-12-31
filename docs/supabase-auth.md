# Supabase Auth Setup (`session: 'direct'`)

Configure `@appactor/web` to authenticate browser billing requests directly against `/v1/billing/me/*` using Supabase session access tokens.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**.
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
- **Token refresh:** Short-lived access tokens are refreshed automatically through `getToken()`.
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
import { createAppActor, hasActiveEntitlement, isAppActorError } from '@appactor/web'

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)

const appactor = createAppActor({
  publicKey: 'pk_sandbox_...', // or pk_live_...
  environment: 'sandbox',      // 'production' | 'sandbox'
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

const unsubscribe = appactor.onCustomerInfoChanged((info) => {
  // info is CustomerInfo | null (null when cleared on sign-out or account switch)
  console.log('premium:', hasActiveEntitlement(info, 'premium'))
})
```

## 3. Checkout, Return Page, Entitlements & Portal

```ts
import { readUtmParams } from '@appactor/web'

// 1. Bind checkout initiation to an explicit user action (e.g., buy button click).
async function startCheckout() {
  try {
    const { currentOffering } = await appactor.getOfferings()
    const pkg = currentOffering?.packages[0]
    if (!pkg) return
    const { attemptId, url } = await appactor.checkout(pkg, {
      successUrl: `${window.location.origin}/pricing?checkout=return`,
      cancelUrl: `${window.location.origin}/pricing?checkout=cancelled`,
      utm: readUtmParams(),
    })
    try {
      sessionStorage.setItem('last_attempt_id', attemptId)
    } catch {
      // ignore blocked storage
    }
    window.location.assign(url)
  } catch (err) {
    if (isAppActorError(err) && (err.code === 'AUTH_REQUIRED' || err.code === 'INVALID_IDENTITY_TOKEN')) {
      // Prompt the user to sign in with a permanent account.
    }
  }
}

// 2. Run separately on page load when returning from Stripe (/pricing?checkout=return).
async function handleCheckoutReturn() {
  const params = new URLSearchParams(window.location.search)
  if (params.get('checkout') !== 'return') return
  let attemptId: string | null = null
  try {
    attemptId = sessionStorage.getItem('last_attempt_id')
  } catch {
    // ignore blocked storage
  }
  if (!attemptId) return

  const attempt = await appactor.resumeCheckout(attemptId)
  if (attempt.status === 'claimed') {
    try {
      sessionStorage.removeItem('last_attempt_id')
    } catch {
      // ignore blocked storage
    }
    const info = await appactor.getCustomerInfo()
    if (hasActiveEntitlement(info, 'premium')) {
      const { url: portalUrl } = await appactor.createPortalSession({
        returnUrl: `${window.location.origin}/account`,
      })
      console.log(portalUrl)
    }
  }
}

if (new URLSearchParams(window.location.search).get('checkout') === 'return') {
  void handleCheckoutReturn()
}
buyButton.addEventListener('click', () => {
  void startCheckout()
})
```

## 4. Sign-Out & Cleanup

```ts
unsubscribe()
appactor.destroy()
```

See also: [README](../README.md) · [Guest Checkout](./guest.md) · [Firebase Auth](./firebase-auth.md) · [Clerk](./clerk.md) · [Custom OIDC](./custom-oidc.md)
