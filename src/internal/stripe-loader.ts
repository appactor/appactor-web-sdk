import { AppActorError } from '../errors.js'
import type { StripeLike } from '../types.js'
import { raceAbort } from './shared.js'
import { validationError } from './validation.js'

type StripeFactory = (key: string) => StripeLike
let loading: Promise<StripeFactory> | undefined

function stripeFactory(): StripeFactory | undefined {
  const browser = globalThis.window as { Stripe?: StripeFactory } | undefined
  const factory = browser?.Stripe ?? (globalThis as { Stripe?: StripeFactory }).Stripe
  return typeof factory === 'function' ? factory : undefined
}

async function loadStripe(nonce?: string): Promise<StripeFactory> {
  const existing = stripeFactory()
  if (existing) return existing
  if (loading) return loading

  const script = document.createElement('script')
  script.src = 'https://js.stripe.com/v3'
  script.async = true
  if (nonce !== undefined) script.nonce = nonce
  loading = new Promise<StripeFactory>((resolve, reject) => {
    const fail = () => reject(new AppActorError({
      code: 'NETWORK_ERROR', message: 'Failed to load Stripe.js.', retryable: true, requestId: null,
    }))
    script.onerror = fail
    script.onload = () => {
      const factory = stripeFactory()
      if (factory) resolve(factory)
      else fail()
    }
    document.head.appendChild(script)
  })
  try {
    return await loading
  } catch (error) {
    script.remove()
    throw error
  } finally {
    // Share only in-flight loads. A successful script installs window.Stripe.
    loading = undefined
    script.onload = script.onerror = null
  }
}

export async function resolveStripe(
  signal: AbortSignal,
  stripe?: StripeLike,
  key?: string,
  nonce?: string,
): Promise<StripeLike> {
  if (stripe) return stripe
  if (!key) throw validationError('A Stripe publishable key is required.')
  const factory = await raceAbort(loadStripe(nonce), signal)
  return factory(key)
}

export function initializeStripeCheckout(
  stripe: StripeLike,
  options: Parameters<NonNullable<StripeLike['createEmbeddedCheckoutPage']>>[0],
) {
  if (typeof stripe.createEmbeddedCheckoutPage === 'function') return stripe.createEmbeddedCheckoutPage(options)
  if (typeof stripe.initEmbeddedCheckout === 'function') return stripe.initEmbeddedCheckout(options)
  throw validationError('This version of Stripe.js does not support Embedded Checkout.')
}
