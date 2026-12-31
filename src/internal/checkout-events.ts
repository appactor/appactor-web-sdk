import type { NormalizedConfig } from '../config.js'
import type { CheckoutAttempt, CheckoutEvent, CheckoutEventListener, CustomerInfo } from '../types.js'
import { createCheckoutHistory } from './session-storage.js'

function eventCustomerInfo(info: CustomerInfo): CustomerInfo {
  const { appUserId, ...snapshot } = info
  if (appUserId === undefined && !info.subscriptions.some(sub => sub.subscriptionId !== null || sub.stripeCustomerId !== null)) {
    return info
  }
  return Object.freeze({
    ...snapshot,
    subscriptions: Object.freeze(info.subscriptions.map(sub => Object.freeze({
      ...sub, subscriptionId: null, stripeCustomerId: null,
    }))),
  })
}

export function createCheckoutEvents(config: NormalizedConfig) {
  const history = createCheckoutHistory(config)
  const listeners = new Set<CheckoutEventListener>()
  let destroyed = false

  function emit(event: CheckoutEvent) {
    Object.freeze(event)
    for (const listener of Array.from(listeners)) {
      if (!listeners.has(listener)) continue
      try {
        Promise.resolve(listener(event)).catch(() => {})
      } catch {
        // Subscriber failures must not interrupt checkout or other subscribers.
      }
    }
  }

  return {
    subscribe(listener: CheckoutEventListener): () => void {
      if (destroyed) return () => {}
      // Each mount owns its registration, even when the same callback is reattached.
      const subscription: CheckoutEventListener = event => listener(event)
      listeners.add(subscription)
      return () => {
        listeners.delete(subscription)
      }
    },

    started(attemptId: string, sessionId: unknown) {
      if (!listeners.size) return
      const validId = typeof sessionId === 'string' && /^cs_[A-Za-z0-9_-]+$/.test(sessionId)
        && !sessionId.includes('_secret_')
      emit({
        type: 'checkout.started', attemptId, sessionMode: config.session, reused: false,
        ...(validId ? { checkoutSessionId: sessionId } : {}),
      })
    },

    status(attempt: CheckoutAttempt, info?: CustomerInfo) {
      if (!listeners.size) return
      const {
        attemptId,
        status: state,
        environment,
        offeringKey,
        packageKey,
        redemptionEligible,
        retryAfterMs,
        mode,
        stripeSessionStatus,
      } = attempt
      // Keep URLs and free-form response fields out of events.
      const customerInfo = info && eventCustomerInfo(info)
      const status = Object.freeze({
        attemptId,
        environment,
        offeringKey,
        packageKey,
        status: state,
        redemptionEligible,
        retryAfterMs,
        ...(mode !== undefined ? { mode } : {}),
        ...(stripeSessionStatus !== undefined ? { stripeSessionStatus } : {}),
        ...(customerInfo && { customerInfo }),
      })
      if (state === 'pending_payment') {
        emit({ type: 'checkout.pending', attemptId, status })
      } else if (state === 'failed' || state === 'expired') {
        if (history.first(state, attemptId)) emit({ type: `checkout.${state}`, attemptId, status })
      } else if (history.first('completed', attemptId)) {
        emit({ type: 'checkout.completed', attemptId, status, ...(customerInfo && { customerInfo }) })
      }
    },

    destroy() {
      destroyed = true
      listeners.clear()
      history.clear()
    },
  }
}
