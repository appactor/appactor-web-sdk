import { validateConfig } from './config.js'
import { createClientFromConfig } from './internal/client.js'
import type {
  AppActorClient,
  AppActorClientConfig,
  BackendAppActorClient,
  BackendAppActorConfig,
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
