import { collectUtmParams } from './internal/utm-parse.js'
import type { WebUtmParams } from './types.js'

const SCHEME_PREFIX_RE = /^[a-z][a-z\d+.-]*:\/\//i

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
  const queryIndex = withoutHash.indexOf('?')
  // A '?' inside a bare query value (next=pricing?...) is not a path separator.
  const relativePath = withoutHash.startsWith('./') || withoutHash.startsWith('../') ||
    (queryIndex > 0 && !/[=&]/.test(withoutHash.slice(0, queryIndex)))
  if (relativePath || withoutHash.startsWith('/') || SCHEME_PREFIX_RE.test(withoutHash)) {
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
