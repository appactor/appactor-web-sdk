import type { NormalizedConfig } from '../config.js'

export function getSessionStorageSafe(): Storage | null {
  try {
    // Some SSR runtimes expose process-wide storage.
    if (typeof globalThis.window === 'undefined' || typeof globalThis.document === 'undefined') {
      return null
    }
    const storage = globalThis.sessionStorage
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage
    }
  } catch {
  }
  return null
}

// Synchronous FNV-1a for storage namespacing so a fresh client can read the ID immediately.
function scopeHash(scope: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(scope)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

export function isPendingAttemptId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)
}

export function createPendingCheckout({ session, publicKey, environment, basePath }: NormalizedConfig) {
  const scope = session === 'backend' ? `${publicKey}\n${basePath}` : publicKey
  const key = `appactor:pending:${session}:${scopeHash(scope)}:${environment}`
  let memory: string | null = null
  let memoryOnly = false

  function get(): string | null {
    if (memoryOnly) return memory
    try {
      const storage = getSessionStorageSafe()
      if (storage) {
        const value = storage.getItem(key)
        memory = isPendingAttemptId(value) ? value : null
      }
    } catch {
      // Keep the most recent ID if access was revoked.
    }
    return memory
  }

  return {
    get,
    set(id: string) {
      memory = id
      memoryOnly = true
      try {
        const storage = getSessionStorageSafe()
        storage?.setItem(key, id)
        // A failed write must not let an older persisted ID override this checkout.
        memoryOnly = storage?.getItem(key) !== id
      } catch {
      }
    },
    clear(expectedId?: string) {
      if (expectedId !== undefined && get() !== expectedId) return
      memory = null
      memoryOnly = true
      try {
        const storage = getSessionStorageSafe()
        if (!storage) return
        // A memory-only checkout may shadow an older ID after a failed write.
        if (expectedId !== undefined && storage.getItem(key) !== expectedId) return
        storage.removeItem(key)
        memoryOnly = false
      } catch {
      }
    },
    destroy() {
      // A remount or redirect must still be able to recover the tab's checkout.
      memory = null
      memoryOnly = true
    },
  }
}
