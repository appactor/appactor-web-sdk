import type { NormalizedConfig } from '../config.js'
import type { WebUtmParams } from '../types.js'
import { readUtmParams } from '../utm.js'
import { storageScope } from './session-storage.js'
import { collectUtmParams } from './utm-parse.js'

interface Campaign {
  readonly params: WebUtmParams
  readonly expiresAt: number | null
}

function decode(raw: string, local: boolean): Campaign | undefined {
  try {
    const entry = JSON.parse(raw)
    if (local ? !Number.isSafeInteger(entry?.expiresAt) : entry?.expiresAt !== null) return
    const params = collectUtmParams(key => [entry.params?.[key]])
    if (params) return { params: Object.freeze(params), expiresAt: entry.expiresAt }
  } catch {
    // A malformed entry is never sent to checkout.
  }
}

export function createUtmStore(config: NormalizedConfig) {
  const { utm } = config
  const key = utm ? `appactor:utm:${storageScope(config)}` : ''
  const local = utm && utm.storage === 'local'
  const ttlMs = utm && local ? utm.ttlDays * 86_400_000 : 0
  let memory: Campaign | undefined
  let state: 'synced' | 'memory' | 'clearing' = 'synced'
  let destroyed = false

  function canSend(): boolean {
    try {
      return !utm || !utm.canCollect || utm.canCollect() !== false
    } catch {
      return false
    }
  }

  function allowed(): boolean {
    return !!utm && !destroyed && canSend()
  }

  function storage(): Storage | undefined {
    return globalThis.window?.[local ? 'localStorage' : 'sessionStorage']
  }

  function remove(permitted = true) {
    memory = undefined
    state = 'clearing'
    if (!permitted) return
    try {
      const store = storage()
      if (!store) return
      store.removeItem(key)
      state = 'synced'
    } catch {
      // Ignore stale storage until deletion succeeds or a new campaign replaces it.
    }
  }

  function current(): WebUtmParams | undefined {
    if (state === 'clearing') {
      remove()
      return
    }
    if (state === 'synced') {
      try {
        const raw = storage()?.getItem(key)
        if (raw !== undefined) {
          memory = raw === null ? undefined : decode(raw, local)
          if (raw !== null && !memory) remove()
        }
      } catch {
        // Keep the last snapshot if access was revoked.
      }
    }
    if (memory && memory.expiresAt !== null && memory.expiresAt <= Date.now()) remove()
    return memory?.params
  }

  function capture(input?: string | URL | URLSearchParams): WebUtmParams | undefined {
    if (!allowed()) return
    const params = readUtmParams(input?.toString())
    if (!params) return current()

    memory = { params: Object.freeze(params), expiresAt: local ? Date.now() + ttlMs : null }
    // A blocked replacement must never let an older stored campaign shadow this one.
    state = 'memory'
    try {
      const store = storage()
      const raw = JSON.stringify(memory)
      store?.setItem(key, raw)
      if (store?.getItem(key) === raw) state = 'synced'
    } catch {
      // Storage is optional.
    }
    return memory.params
  }

  if (utm) {
    try {
      if (globalThis.window) capture()
    } catch {
      // Some SSR environments throw even when looking up window.
    }
  }

  return {
    canSend,
    capture,
    get: () => allowed() ? current() : undefined,
    clear() {
      if (utm && !destroyed) remove(true)
    },
    destroy() {
      destroyed = true
      memory = undefined
    },
  }
}
