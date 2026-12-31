import type { WebUtmParams } from './types.js'

const MAX_UTM_VALUE_LENGTH = 200
const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term'] as const
const SCHEME_PREFIX_RE = /^[a-z][a-z\d+.-]*:\/\//i

function truncateUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  const last = value.charCodeAt(maxLength - 1)
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength)
}

function extractQueryString(rawSearch: string): string | undefined {
  const hashIndex = rawSearch.indexOf('#')
  const withoutHash = hashIndex === -1 ? rawSearch : rawSearch.slice(0, hashIndex)
  if (withoutHash.length === 0) {
    return undefined
  }
  if (withoutHash.startsWith('?')) {
    const query = withoutHash.slice(1)
    return query.length > 0 ? query : undefined
  }
  if (withoutHash.startsWith('/') || SCHEME_PREFIX_RE.test(withoutHash)) {
    const queryIndex = withoutHash.indexOf('?')
    if (queryIndex === -1) {
      return undefined
    }
    const query = withoutHash.slice(queryIndex + 1)
    return query.length > 0 ? query : undefined
  }
  return withoutHash
}

function currentSearch(): string | undefined {
  try {
    return globalThis.window?.location?.search
  } catch {
    return undefined
  }
}

/** Strips controls, trims and caps each UTM value at 200 UTF-16 code units. */
export function readUtmParams(search?: string): WebUtmParams | undefined {
  const rawSearch = search ?? currentSearch()
  if (typeof rawSearch !== 'string' || rawSearch.length === 0) {
    return undefined
  }
  const query = extractQueryString(rawSearch)
  if (!query) {
    return undefined
  }
  const params = new URLSearchParams(query)
  return collectUtmParams(key => params.getAll(`utm_${key}`))
}

/** Apply the same allowlist and value limits to URLs and untrusted storage. */
export function collectUtmParams(values: (key: keyof WebUtmParams) => unknown[]): WebUtmParams | undefined {
  const out: Partial<Record<keyof WebUtmParams, string>> = {}
  let found = false
  for (const key of UTM_KEYS) {
    for (const candidate of values(key)) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.replace(/\p{Cc}/gu, '').trim()
      if (!trimmed) continue
      const truncated = truncateUtf16Safe(trimmed, MAX_UTM_VALUE_LENGTH).trim()
      if (truncated) {
        out[key] = truncated
        found = true
        break
      }
    }
  }
  return found ? out : undefined
}
