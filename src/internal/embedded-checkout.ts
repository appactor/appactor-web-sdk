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
let active: Checkout | undefined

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
  const untrack = core.trackAbortController(controller)
  const external = opts?.signal
  const onComplete = opts?.onComplete
  let checkout: Checkout | undefined
  let mounted: HTMLElement | undefined
  let secret: string | undefined
  let teardown: Promise<void> | undefined
  let completed = false

  function safeError(err: unknown) {
    return redactSecretFromError(normalizeThrownError(err), secret ?? '')
  }

  function cleanup() {
    untrack()
    external?.removeEventListener('abort', cancel)
    teardown = enqueue(async () => {
      try {
        await checkout?.destroy()
      } catch (err) {
        throw safeError(err)
      } finally {
        if (checkout === active) active = undefined
        checkout = undefined
        mounted = undefined
        secret = undefined
      }
    })
    // Automatic cleanup (client.destroy, epoch changes, signal) has no awaiting caller.
    teardown.catch(() => {})
  }

  function cancel() {
    if (!signal.aborted) controller.abort(createAbortedError())
  }

  function destroy(): Promise<void> {
    cancel()
    return teardown!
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

  async function setup(pkg: WebPackage, options: MountCheckoutOptions) {
    core.assertActive(signal)
    if (typeof document === 'undefined') {
      throw validationError('mountCheckout() requires a browser document.')
    }
    const session = await startEmbeddedCheckout(core, pkg, options)
    core.assertActive(signal)
    const { result, publishableKey } = session
    secret = session.clientSecret
    const stripe = await resolveStripe(signal, options.stripe, publishableKey, options.scriptNonce)

    return enqueue(async () => {
      core.assertActive(signal)
      if (active) throw validationError('Destroy the active Embedded Checkout before creating another.')
      checkout = await initializeStripeCheckout(stripe, {
        async fetchClientSecret() {
          core.assertActive(signal)
          return secret!
        },
        onComplete: () => complete(result.attemptId).catch(() => {}),
      })
      active = checkout
      core.assertActive(signal)
      if (options.container !== undefined) await attach(options.container)
      return result
    })
  }

  signal.addEventListener('abort', cleanup, { once: true })
  if (external?.aborted) cancel()
  else external?.addEventListener('abort', cancel, { once: true })

  function fail(err: unknown): never {
    const error = safeError(err)
    cancel()
    throw error
  }

  const ready = raceAbort(setup(pkg, { ...opts, signal }), signal).catch(fail)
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
