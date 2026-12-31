# Custom OIDC Setup (`session: 'direct'`)

Configure `@appactor/web` to authenticate browser billing requests directly against `/v1/billing/me/*` using RS256 or ES256 ID/access tokens from Auth0, Microsoft Entra ID, AWS Cognito, or any standards-compliant OpenID Connect provider.

## Prerequisites (AppActor Dashboard)

1. Create a **Web** app in the AppActor Dashboard and copy its publishable key (`pk_...`) from **SDK & keys**.
2. Connect Stripe separately for **Production** and **Sandbox** under the **Stripe** tab.
3. Sync your Stripe products in **Catalog › Products** and attach at least one **Entitlement** to each product.
4. Under **Dashboard → App → Stripe policies → Web checkout**, select your **Web offering**, tick **Allowed prices**, and register exact **Allowed redirect URLs** (**Allowed redirect URLs** also gates browser `Origin` checks for `/v1/billing/*` requests).

## Requirements & Token Rules

- **Algorithms:** Asymmetric `RS256` or `ES256` only (`HS256` and unsigned tokens are rejected).
- **Required claims:** `sub`, `exp`, and `iat` (plus exact `iss` and matching `aud`).
- **HTTPS issuer (exact trailing slash):** AppActor preserves a single trailing slash on the configured `issuer`. It must match the JWT `iss` claim character-for-character (for example, Auth0 uses `https://YOUR_TENANT.us.auth0.com/` **with** a trailing slash, while AWS Cognito omits it).
- **JWKS URI:** Must be a valid HTTPS URL serving your provider's public signing keys.
- **Audiences (`aud`):** Register 1–20 exact audience values expected in your provider JWTs.
- **Multi-tenant:** Enable the optional multi-tenant flag when your provider issues tokens across tenants under the configured issuer.
- **Fail closed:** A missing token raises `AUTH_REQUIRED`. A failed JWT verification raises `INVALID_IDENTITY_TOKEN`. Neither falls back to `guest`. Route unauthenticated buyers to [`session: 'guest'`](./guest.md).

## Provider Configuration Examples

| Provider | Issuer (`iss`) | JWKS URI | Audience (`aud`) | Notes |
| --- | --- | --- | --- | --- |
| **Auth0** | `https://YOUR_TENANT.us.auth0.com/` (keep trailing slash) | `https://YOUR_TENANT.us.auth0.com/.well-known/jwks.json` | Your API identifier (e.g. `https://api.example.com`) or client ID | Access tokens for a custom API are standard `RS256` JWTs with the API identifier in `aud`. |
| **Microsoft Entra ID** | `https://login.microsoftonline.com/<TENANT_ID>/v2.0` | `https://login.microsoftonline.com/<TENANT_ID>/discovery/v2.0/keys` | Your Application (client) ID or API URI | For multi-tenant apps, verify the tenant-specific `iss` matches your configured issuer and enable multi-tenant mode if applicable. |
| **AWS Cognito** | `https://cognito-idp.<REGION>.amazonaws.com/<USER_POOL_ID>` (no trailing slash) | `https://cognito-idp.<REGION>.amazonaws.com/<USER_POOL_ID>/.well-known/jwks.json` | App client ID (for ID tokens) | Cognito access tokens place the app client ID in `client_id` rather than `aud`; pass the **ID token** (or a token carrying `aud`) to `getToken()`. |
| **Generic OIDC** | Exact HTTPS `issuer` from `/.well-known/openid-configuration` | Exact HTTPS `jwks_uri` from discovery metadata | Expected `aud` claim value(s) | Ensure tokens are signed with `RS256` or `ES256` and include `sub`, `exp`, and `iat`. |

## 1. Configure Identity & Redirect URLs in Dashboard

1. **Set Project Identity mode to `Optional` or `Required` in the AppActor Dashboard** (**Project Settings → Identity**). Choosing `Required` disables guest checkout (`GUEST_CHECKOUT_DISABLED`).
2. Select **Custom OIDC** and fill in **Issuer** (HTTPS, preserving a single trailing slash if your provider includes one), **JWKS URI** (HTTPS), and **Audiences**.
3. Under **Dashboard → App → Stripe policies → Web checkout → Allowed redirect URLs**, register **exact full callback URLs** separately for **Production** and **Sandbox**:
   - **Exact full URL match required:** Every `successUrl`, `cancelUrl`, and `returnUrl` must match an entry in **Allowed redirect URLs** character-for-character — including scheme, host, port (if non-default), path, and query string. No fragments (`#`), credentials, or wildcards (`*`). Otherwise the API rejects the request with `400 VALIDATION_ERROR`.
   - Production requires non-loopback `https://` URLs; Sandbox allows `https://` or loopback `http://` (`localhost`, `*.localhost`, `127.0.0.1`, `::1`, `[::1]`).

## 2. Initialize `@appactor/web`

```ts
import { createAppActor, hasActiveEntitlement, isAppActorError, readUtmParams } from '@appactor/web'

const appactor = createAppActor({
  publicKey: 'pk_sandbox_...', // or pk_live_...
  environment: 'sandbox',      // 'production' | 'sandbox'
  session: 'direct',
  getToken: async ({ forceRefresh }) => {
    // Return your current RS256/ES256 JWT (or null when signed out).
    // Force a fresh token from your OIDC provider when `forceRefresh` is true.
    return getCurrentOidcJwt({ forceRefresh })
  },
})

const unsubscribe = appactor.onCustomerInfoChanged((info) => {
  console.log('premium:', hasActiveEntitlement(info, 'premium'))
})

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
      // Redirect the user to your OIDC sign-in flow.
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

## 3. Sign-Out & Cleanup

```ts
unsubscribe()
appactor.destroy()
```

See also: [README](../README.md) · [Guest Checkout](./guest.md) · [Firebase Auth](./firebase-auth.md) · [Supabase Auth](./supabase-auth.md) · [Clerk](./clerk.md) · [Backend BFF](./backend-bff.md)
