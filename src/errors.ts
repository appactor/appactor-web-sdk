import { redactErrorShape } from './internal/error-redaction.js'
import type { AppActorErrorCode, AppActorErrorShape } from './types.js'

const APP_ACTOR_ERROR_BRAND = Symbol.for('appactor.web.AppActorError')

/** Normalized error thrown by `@appactor/web` operations with canonical error codes and request IDs. */
export class AppActorError extends Error implements AppActorErrorShape {
  readonly code: AppActorErrorCode
  readonly retryable: boolean
  readonly requestId: string | null
  readonly status?: number
  readonly retryAfterMs?: number
  readonly details?: AppActorErrorShape['details']

  constructor(shape: AppActorErrorShape, options?: { cause?: unknown }) {
    const safe = redactErrorShape(shape)
    super(safe.message, safe === shape ? options : undefined)
    this.name = 'AppActorError'
    this.code = safe.code
    this.retryable = safe.retryable
    this.requestId = safe.requestId
    if (safe.status !== undefined) {
      this.status = safe.status
    }
    if (safe.retryAfterMs !== undefined) {
      this.retryAfterMs = safe.retryAfterMs
    }
    if (safe.details !== undefined) {
      this.details = safe.details
    }
    Object.defineProperty(this, APP_ACTOR_ERROR_BRAND, { value: true })
    Object.setPrototypeOf(this, new.target.prototype)
  }

  toJSON(): AppActorErrorShape {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      requestId: this.requestId,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

/** Type guard matching `AppActorError` instances across realms via a non-enumerable symbol brand. */
export function isAppActorError(value: unknown): value is AppActorError {
  return (
    value instanceof AppActorError ||
    (typeof value === 'object' &&
      value !== null &&
      (value as Record<symbol, unknown>)[APP_ACTOR_ERROR_BRAND] === true)
  )
}
