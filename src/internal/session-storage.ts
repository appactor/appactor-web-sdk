import type { NormalizedConfig } from '../config.js'

export function getSessionStorageSafe(): Storage | null {
  try {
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

function scopeHash(scope: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(scope)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

export function isPendingAttemptId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && !/cs_[\w-]+_secret_/i.test(value)
}

export function storageScope({ session, publicKey, environment, basePath }: NormalizedConfig): string {
  const scope = session === 'backend' ? `${publicKey}\n${basePath}` : publicKey
  return `${session}:${scopeHash(scope)}:${environment}`
}

const HISTORY_LIMIT = 50

export function createCheckoutHistory(config: NormalizedConfig) {
  const scope = storageScope(config)
  const seen = new Set<string>()

  return {
    first(state: 'completed' | 'failed' | 'expired', attemptId: string): boolean {
      const entry = `${state}:${attemptId}`
      if (seen.has(entry)) return false
      seen.add(entry)

      const key = `appactor:${state}:${scope}`
      const storage = getSessionStorageSafe()
      if (!storage) return true
      let recent: string[] = []
      try {
        const parsed: unknown = JSON.parse(storage.getItem(key) ?? '[]')
        if (Array.isArray(parsed)) recent = parsed.slice(-HISTORY_LIMIT).filter(isPendingAttemptId)
      } catch {
      }
      if (recent.includes(attemptId)) return false
      try {
        storage.setItem(key, JSON.stringify([...recent, attemptId].slice(-HISTORY_LIMIT)))
      } catch {
      }
      return true
    },
    clear() {
      seen.clear()
    },
  }
}

export function createPendingCheckout(config: NormalizedConfig) {
  const key = `appactor:pending:${storageScope(config)}`
  type Entry = { id: string; mode?: 'account' | 'guest' }
  let memory: Entry | null = null
  let memoryOnly = false

  function decode(value: string | null): Entry | null {
    if (value === null) return null
    if (config.session === 'backend' && value.includes(':')) {
      const separator = value.indexOf(':')
      const mode = value.slice(0, separator)
      const id = value.slice(separator + 1)
      return (mode === 'account' || mode === 'guest') && isPendingAttemptId(id) ? { id, mode } : null
    }
    return isPendingAttemptId(value) ? { id: value } : null
  }

  function read(): Entry | null {
    if (memoryOnly) return memory
    try {
      const storage = getSessionStorageSafe()
      if (storage) memory = decode(storage.getItem(key))
    } catch {
    }
    return memory
  }

  function clearMatching(matches: (entry: Entry | null) => boolean) {
    const clearMemory = matches(read())
    if (clearMemory) {
      memory = null
      memoryOnly = true
    }
    try {
      const storage = getSessionStorageSafe()
      if (!storage || !matches(decode(storage.getItem(key)))) return
      storage.removeItem(key)
      if (clearMemory) memoryOnly = false
    } catch {
    }
  }

  return {
    get: () => read()?.id ?? null,
    getMode(attemptId: string): Entry['mode'] {
      const entry = read()
      return entry?.id === attemptId ? entry.mode : undefined
    },
    set(id: string, mode?: Entry['mode']) {
      memory = { id, mode }
      const value = mode ? `${mode}:${id}` : id
      memoryOnly = true
      try {
        const storage = getSessionStorageSafe()
        storage?.setItem(key, value)
        memoryOnly = storage?.getItem(key) !== value
      } catch {
      }
    },
    clear(expectedId?: string) {
      clearMatching(entry => expectedId === undefined || entry?.id === expectedId)
    },
    clearAccount() {
      clearMatching(entry => entry?.mode !== 'guest')
    },
    destroy() {
      memory = null
      memoryOnly = true
    },
  }
}
