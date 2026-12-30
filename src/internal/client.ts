import { validateConfig, type NormalizedConfig, type SigningKeyOverrides } from '../config.js'
import type {
  AppActorClient,
  AppActorClientConfig,
  BackendAppActorClient,
  BackendAppActorConfig,
  CheckoutAttempt,
  CheckoutOptions,
  CustomerInfo,
  CustomerInfoListener,
  DirectAppActorClient,
  DirectAppActorConfig,
  GetOfferingsOptions,
  GuestAppActorClient,
  GuestAppActorConfig,
  PortalOptions,
  RedemptionLinkOptions,
  RequestOptions,
  ResumeCheckoutOptions,
  WebOfferingsResult,
  WebPackage,
} from '../types.js'
import { fetchWebOfferings, normalizeInitialOfferings } from './catalog.js'
import {
  fetchCustomerInfo,
  requestCustomerPortal,
  requestGuestRedemptionEmail,
  requestRedemptionLink,
  resumeCheckoutAttempt,
  startCheckout,
} from './checkout.js'
import { createClientCore, hasEntitlementValue } from './core.js'

export type InternalAppActorConfig =
  | (BackendAppActorConfig & SigningKeyOverrides)
  | (DirectAppActorConfig & SigningKeyOverrides)
  | (GuestAppActorConfig & SigningKeyOverrides)

export function createClientFromConfig(normalized: NormalizedConfig): AppActorClient {
  const core = createClientCore(normalized)
  let seededOfferings = normalized.initialOfferings

  const base = {
    async getOfferings(opts?: GetOfferingsOptions): Promise<WebOfferingsResult> {
      core.assertActive(opts?.signal)
      if (opts?.forceRefresh) {
        seededOfferings = null
      } else if (seededOfferings !== null) {
        const result = normalizeInitialOfferings(seededOfferings)
        seededOfferings = null
        return result
      }
      return fetchWebOfferings(core, opts)
    },

    checkout(pkg: WebPackage, opts?: CheckoutOptions): Promise<{ attemptId: string; url: string }> {
      return startCheckout(core, pkg, opts)
    },

    resumeCheckout(attemptId: string, opts?: ResumeCheckoutOptions): Promise<CheckoutAttempt> {
      return resumeCheckoutAttempt(core, attemptId, opts)
    },

    destroy(): void {
      seededOfferings = null
      core.destroy()
    },
  }

  const createRedemptionLink = (
    attemptId: string,
    opts?: RedemptionLinkOptions,
  ): Promise<{ redemptionUrl: string }> => requestRedemptionLink(core, attemptId, opts)

  const customerMethods = {
    getCustomerInfo(opts?: RequestOptions): Promise<CustomerInfo> {
      return fetchCustomerInfo(core, opts)
    },

    getCustomerInfoSnapshot(): CustomerInfo | null {
      return core.getCustomerInfoSnapshot()
    },

    onCustomerInfoChanged(listener: CustomerInfoListener): () => void {
      return core.onCustomerInfoChanged(listener)
    },

    hasEntitlement(key: string, info?: CustomerInfo | null): boolean {
      return info === undefined ? core.hasEntitlement(key) : hasEntitlementValue(key, info)
    },

    openCustomerPortal(opts?: PortalOptions): Promise<{ url: string }> {
      return requestCustomerPortal(core, opts)
    },
  }

  if (normalized.session === 'backend') {
    const client: BackendAppActorClient = {
      session: 'backend',
      ...base,
      createRedemptionLink,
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
    createRedemptionLink,
    requestRedemptionEmail(email: string, opts?: RequestOptions): Promise<{ accepted: true }> {
      return requestGuestRedemptionEmail(core, email, opts)
    },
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
