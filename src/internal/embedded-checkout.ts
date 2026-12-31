import type {
  EmbeddedCheckoutHandle,
  MountCheckoutOptions,
  WebPackage,
} from '../types.js'
import { startEmbeddedCheckout } from './checkout.js'
import type { ClientCore } from './core.js'
import { normalizeThrownError } from './error-utils.js'
import { resumeCheckoutAttempt } from './polling.js'
import { createAbortedError, raceAbort, redactSecretFromError } from './shared.js'
import { initializeStripeCheckout, resolveStripe } from './stripe-loader.js'
import { validationError } from './validation.js'

type Checkout = Awaited<ReturnType<typeof initializeStripeCheckout>>

// Stripe permits one live instance across clients. Keep non-cancellable Stripe calls in
// order even when the caller has already stopped waiting for ready.
let lifecycleQueue = Promise.resolve()
let reclaimActive: (() => Promise<void>) | undefined

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = lifecycleQueue.then(operation)
  lifecycleQueue = result.then(() => {}, () => {})
  return result
}

function resolveTarget(target: string | HTMLElement): HTMLElement {
  let element: HTMLElement | null
  try {
    element = typeof target === 'string' ? document.querySelector<HTMLElement>(target) : target
  } catch {
    throw validationError('Invalid Embedded Checkout container selector.')
  }
  if (!element || element.isConnected === false ||
      (element.isConnected === undefined && document.contains && !document.contains(element))) {
    throw validationError('Embedded Checkout requires a container attached to the document.')
  }
  return element
}

export function mountCheckout(
  core: ClientCore,
  pkg: WebPackage,
  opts: MountCheckoutOptions,
): EmbeddedCheckoutHandle {
  const controller = new AbortController()
  const { signal } = controller
  const external = opts?.signal
  const onComplete = opts?.onComplete
  const options = { ...opts, signal }
  const mode = core.config.session === 'guest' || options.mode === 'guest' ? 'guest' : 'account'
  const untrack = core.trackCheckoutController(controller, mode)
  let checkout: Checkout | undefined
  let mounted: HTMLElement | undefined
  let secret: string | undefined
  let teardown: Promise<void> | undefined
  let queuedTeardown: Promise<void> | undefined
  let completed = false

  function safeError(err: unknown) {
    return redactSecretFromError(normalizeThrownError(err), secret ?? '')
  }

  async function release() {
    try {
      await checkout?.destroy()
    } catch (err) {
      throw safeError(err)
    } finally {
      if (reclaimActive === reclaim) reclaimActive = undefined
      checkout = undefined
      mounted = undefined
      secret = undefined
    }
  }

  function releaseOnce() {
    return teardown ??= release()
  }

  function cleanup() {
    untrack()
    external?.removeEventListener('abort', cancel)
    queuedTeardown = enqueue(releaseOnce)
    // Automatic cleanup (client.destroy, session changes, signal) has no awaiting caller.
    queuedTeardown.catch(() => {})
  }

  function reclaim() {
    if (!signal.aborted && mounted?.isConnected !== false) {
      throw validationError('Destroy the active Embedded Checkout before creating another.')
    }
    cancel()
    // Already inside the queue. Waiting for a queued destroy here would deadlock.
    return releaseOnce()
  }

  function cancel() {
    if (!signal.aborted) controller.abort(createAbortedError())
  }

  function destroy(): Promise<void> {
    cancel()
    return teardown ?? queuedTeardown!
  }

  async function attach(target: string | HTMLElement) {
    core.assertActive(signal)
    const element = resolveTarget(target)
    if (element === mounted) return
    if (mounted) await detach()
    core.assertActive(signal)
    await checkout!.mount(element)
    mounted = element
    if (element.isConnected === false) throw validationError('Embedded Checkout container was detached.')
  }

  async function detach() {
    if (!mounted) return
    await checkout!.unmount()
    mounted = undefined
  }

  async function complete(attemptId: string) {
    if (signal.aborted || completed) return
    completed = true
    // The same server-confirmed path also handles redirects and deduplicates events.
    await resumeCheckoutAttempt(core, attemptId, { signal }).catch(() => {})
    if (!signal.aborted) await onComplete?.()
  }

  async function setup() {
    core.assertActive(signal)
    if (typeof document === 'undefined') {
      throw validationError('mountCheckout() requires a browser document.')
    }
    if (reclaimActive) await reclaimActive()
    core.assertActive(signal)
    const session = await startEmbeddedCheckout(core, pkg, options)
    core.assertActive(signal)
    const { result, publishableKey } = session
    secret = session.clientSecret
    const stripe = await resolveStripe(signal, options.stripe, publishableKey, options.scriptNonce)

    core.assertActive(signal)
    checkout = await initializeStripeCheckout(stripe, {
      async fetchClientSecret() {
        core.assertActive(signal)
        return secret!
      },
      onComplete: () => complete(result.attemptId).catch(() => {}),
    })
    try {
      core.assertActive(signal)
      if (options.container !== undefined) await attach(options.container)
      reclaimActive = reclaim
      return result
    } catch (err) {
      // Preserve the setup error in raceAbort and finish destruction in this queue turn.
      const error = safeError(err)
      controller.abort(error)
      await releaseOnce().catch(() => {})
      throw error
    }
  }

  signal.addEventListener('abort', cleanup, { once: true })
  if (external?.aborted) cancel()
  else external?.addEventListener('abort', cancel, { once: true })

  function fail(err: unknown): never {
    const error = safeError(err)
    cancel()
    throw error
  }

  const ready = raceAbort(enqueue(setup), signal).catch(fail)
  // StrictMode can discard a handle without ever observing its ready promise.
  ready.catch(() => {})

  return {
    ready,
    async mount(target) {
      await ready
      await enqueue(() => attach(target)).catch(fail)
    },
    async unmount() {
      if (signal.aborted) return
      await ready
      await enqueue(detach).catch(err => { throw safeError(err) })
    },
    destroy,
  }
}
