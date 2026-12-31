import { validateConfig } from './config.js'
import { createClientFromConfig } from './internal/client.js'
import type {
  AppActorClient,
  AppActorClientConfig,
  BackendAppActorClient,
  BackendAppActorConfig,
  CustomerInfo,
  DirectAppActorClient,
  DirectAppActorConfig,
  GuestAppActorClient,
  GuestAppActorConfig,
} from './types.js'

/** Creates a session-typed AppActor Web SDK client (`backend`, `direct`, or `guest`). */
export function createAppActor(config: BackendAppActorConfig): BackendAppActorClient
/** Creates a session-typed AppActor Web SDK client (`backend`, `direct`, or `guest`). */
export function createAppActor(config: DirectAppActorConfig): DirectAppActorClient
/** Creates a session-typed AppActor Web SDK client (`backend`, `direct`, or `guest`). */
export function createAppActor(config: GuestAppActorConfig): GuestAppActorClient
/** Creates a session-typed AppActor Web SDK client (`backend`, `direct`, or `guest`). */
export function createAppActor(config: AppActorClientConfig): AppActorClient
export function createAppActor(config: AppActorClientConfig): AppActorClient {
  return createClientFromConfig(validateConfig(config))
}

/** Checks access at the snapshot's server-supplied fetchedAt time. Refresh CustomerInfo for current access. */
export function hasActiveEntitlement(
  info: CustomerInfo | null | undefined,
  entitlementKey: string,
): boolean {
  if (!entitlementKey || info?.accessStatus !== 'active') return false
  const fetchedAt = Date.parse(info.fetchedAt)
  return info.entitlements.some(
    (entitlement) =>
      entitlement.key === entitlementKey &&
      entitlement.isActive === true &&
      (entitlement.expiresAt === null || Date.parse(entitlement.expiresAt) > fetchedAt),
  )
}
