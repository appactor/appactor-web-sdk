import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const formatKb = (bytes) => `${(bytes / 1024).toFixed(2)} KB`

for (const name of ['dist/index.js', 'dist/index.cjs']) {
  const raw = readFileSync(new URL(`../${name}`, import.meta.url))
  const gzipped = gzipSync(raw, { level: 9 })
  console.log(`${name} raw:    ${raw.length} B (${formatKb(raw.length)})`)
  console.log(`${name} gzip-9: ${gzipped.length} B (${formatKb(gzipped.length)})`)
}
