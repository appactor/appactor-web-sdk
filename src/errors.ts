import type { AppActorErrorCode, AppActorErrorShape } from './types.js'

const APP_ACTOR_ERROR_BRAND = Symbol.for('appactor.web.AppActorError')

/** Normalized error thrown by `@appactor/web` operations with canonical error codes and request IDs. */
export class AppActorError extends Error implements AppActorErrorShape {
  readonly code: AppActorErrorCode
  readonly retryable: boolean
  readonly requestId: string | null
  readonly status?: number
  readonly retryAfterMs?: number
  readonly details?: Record<string, unknown>

  constructor(shape: AppActorErrorShape, options?: { cause?: unknown }) {
    if (options !== undefined) {
      super(shape.message, options)
    } else {
      super(shape.message)
    }
    this.name = 'AppActorError'
    this.code = shape.code
    this.retryable = shape.retryable
    this.requestId = shape.requestId
    if (shape.status !== undefined) {
      this.status = shape.status
    }
    if (shape.retryAfterMs !== undefined) {
      this.retryAfterMs = shape.retryAfterMs
    }
    if (shape.details !== undefined) {
      this.details = shape.details
    }
    Object.defineProperty(this, APP_ACTOR_ERROR_BRAND, { value: true })
    Object.setPrototypeOf(this, new.target.prototype)
  }

  toJSON(): AppActorErrorShape {
    const out: AppActorErrorShape = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      requestId: this.requestId,
    }
    if (this.status !== undefined) {
      out.status = this.status
    }
    if (this.retryAfterMs !== undefined) {
      out.retryAfterMs = this.retryAfterMs
    }
    if (this.details !== undefined) {
      out.details = this.details
    }
    return out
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
