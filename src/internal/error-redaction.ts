import type { AppActorErrorShape } from '../types.js'

const CHECKOUT_SECRET = /cs_[\w-]+_secret_[\w-]+|client_?secret(?:["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,}&]+))?/gi

/** Also scrub SDK errors created outside the HTTP transport, before Error captures a stack. */
export function redactErrorShape(shape: AppActorErrorShape, credential?: string | RegExp): AppActorErrorShape {
  let changed = false

  function clean(text: string): string {
    const masked = text.replaceAll(CHECKOUT_SECRET, '[redacted]')
    const result = credential ? masked.replaceAll(credential, '[redacted]') : masked
    if (result !== text) changed = true
    return result
  }

  function visit(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') return clean(value)
    if (value === null || typeof value !== 'object') return value
    // Bound recursion for malformed or circular third-party error details.
    if (depth >= 32) {
      changed = true
      return '[redacted]'
    }
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1))
    const entries: [string, unknown][] = []
    for (const [key, item] of Object.entries(value)) {
      if (/client_?secret/i.test(key)) {
        changed = true
        continue
      }
      entries.push([clean(key), visit(item, depth + 1)])
    }
    return Object.fromEntries(entries)
  }

  const message = clean(shape.message)
  const requestId = shape.requestId && clean(shape.requestId) === shape.requestId ? shape.requestId : null
  const details = visit(shape.details) as AppActorErrorShape['details']
  if (!changed) return shape
  return {
    code: shape.code, message, requestId, details,
    retryable: shape.retryable, status: shape.status, retryAfterMs: shape.retryAfterMs,
  }
}
