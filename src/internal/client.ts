import { validateConfig, type NormalizedConfig, type SigningKeyOverrides } from '../config.js'
import type {
  AppActorClient,
  AppActorClientConfig,
  BackendAppActorClient,
  BackendAppActorConfig,
  CheckoutEventListener,
  CheckoutOptions,
  CheckoutStatusResult,
  CustomerInfo,
  CustomerInfoListener,
  DirectAppActorClient,
  DirectAppActorConfig,
  GetOfferingsOptions,
  GuestAppActorClient,
  GuestAppActorConfig,
  MountCheckoutOptions,
  PortalOptions,
  RedemptionLinkOptions,
  RequestOptions,
  ResumeCheckoutOptions,
  WebOfferingsResult,
  WebPackage,
} from '../types.js'
import { fetchWebOfferings } from './catalog.js'
import { startCheckout } from './checkout.js'
import { createClientCore } from './core.js'
import { fetchCustomerInfo, requestCustomerPortal } from './customer.js'
import { mountCheckout } from './embedded-checkout.js'
import { resumeCheckoutAttempt } from './polling.js'
import { requestGuestRedemptionEmail, requestRedemptionLink } from './redemption.js'

export type InternalAppActorConfig =
  | (BackendAppActorConfig & SigningKeyOverrides)
  | (DirectAppActorConfig & SigningKeyOverrides)
  | (GuestAppActorConfig & SigningKeyOverrides)

export function createClientFromConfig(normalized: NormalizedConfig): AppActorClient {
  const core = createClientCore(normalized)
  let seededOfferings = normalized.initialOfferings

  const base = {
    onCheckoutEvent(listener: CheckoutEventListener): () => void {
      return core.checkoutEvents.subscribe(listener)
    },

    async getOfferings(opts?: GetOfferingsOptions): Promise<WebOfferingsResult> {
      core.assertActive(opts?.signal)
      const seed = seededOfferings
      seededOfferings = null
      if (seed !== null && !opts?.forceRefresh) return seed
      return fetchWebOfferings(core, opts)
    },

    getPendingCheckoutAttemptId(): string | null {
      return core.pendingCheckout.get()
    },

    clearPendingCheckout(): void {
      if (core.isDestroyed()) return
      core.pendingCheckout.clear()
    },

    mountCheckout(pkg: WebPackage, opts: MountCheckoutOptions) {
      return mountCheckout(core, pkg, opts)
    },

    resumeCheckout(
      attemptIdOrOpts?: string | ResumeCheckoutOptions,
      opts?: ResumeCheckoutOptions,
    ): Promise<CheckoutStatusResult> {
      return resumeCheckoutAttempt(core, attemptIdOrOpts, opts)
    },

    destroy(): void {
      seededOfferings = null
      core.destroy()
    },
  }

  const createRedemptionLink = (
    attemptId: string,
    opts?: RedemptionLinkOptions,
  ) => requestRedemptionLink(core, attemptId, opts)

  const requestRedemptionEmail = (email: string, opts?: RequestOptions) =>
    requestGuestRedemptionEmail(core, email, opts)

  const customerMethods = {
    checkout(pkg: WebPackage, opts?: CheckoutOptions) {
      return startCheckout(core, pkg, opts)
    },

    getCustomerInfo(opts?: RequestOptions): Promise<CustomerInfo> {
      return fetchCustomerInfo(core, opts)
    },

    getCustomerInfoSnapshot(): CustomerInfo | null {
      return core.getCustomerInfoSnapshot()
    },

    onCustomerInfoChanged(listener: CustomerInfoListener): () => void {
      return core.onCustomerInfoChanged(listener)
    },

    createPortalSession(opts?: PortalOptions) {
      return requestCustomerPortal(core, opts)
    },
  }

  if (normalized.session === 'backend') {
    const client: BackendAppActorClient = {
      session: 'backend',
      ...base,
      createRedemptionLink,
      requestRedemptionEmail,
      ...customerMethods,
    }
    return client
  }

  if (normalized.session === 'direct') {
    const client: DirectAppActorClient = {
      session: 'direct',
      ...base,
      ...customerMethods,
    }
    return client
  }

  const client: GuestAppActorClient = {
    session: 'guest',
    ...base,
    async checkout(pkg, opts) {
      const result = await startCheckout(core, pkg, opts)
      return { ...result, storagePersisted: core.billing.isGuestSecretPersisted() }
    },
    createRedemptionLink,
    requestRedemptionEmail,
  }
  return client
}

export function createInternalAppActor(
  config: BackendAppActorConfig & SigningKeyOverrides,
): BackendAppActorClient
export function createInternalAppActor(
  config: DirectAppActorConfig & SigningKeyOverrides,
): DirectAppActorClient
export function createInternalAppActor(
  config: GuestAppActorConfig & SigningKeyOverrides,
): GuestAppActorClient
export function createInternalAppActor(config: InternalAppActorConfig): AppActorClient
export function createInternalAppActor(config: InternalAppActorConfig): AppActorClient {
  const overrides =
    typeof config === 'object' && config !== null
      ? {
          signingKeys: config.signingKeys,
          signingPublicKey: config.signingPublicKey,
          signingRootPublicKey: config.signingRootPublicKey,
        }
      : undefined
  return createClientFromConfig(validateConfig(config as AppActorClientConfig, overrides))
}
