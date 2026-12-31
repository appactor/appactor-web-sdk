import type { WebUtmParams } from '../types.js'

const MAX_UTM_VALUE_LENGTH = 200
const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term'] as const

function truncateUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  const last = value.charCodeAt(maxLength - 1)
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength)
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
