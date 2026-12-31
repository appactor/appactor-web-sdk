import { readdirSync, readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const formatKb = (bytes) => `${(bytes / 1024).toFixed(2)} KB`

if (readdirSync(new URL('../dist/', import.meta.url)).some(file => file.endsWith('.map'))) {
  throw new Error('Unexpected source map in dist/')
}

for (const name of ['dist/index.js', 'dist/index.cjs']) {
  const raw = readFileSync(new URL(`../${name}`, import.meta.url))
  if (raw.includes('sourceMappingURL')) throw new Error(`Unexpected source map reference in ${name}`)
  const gzipped = gzipSync(raw, { level: 9 })
  console.log(`${name} raw:    ${raw.length} B (${formatKb(raw.length)})`)
  console.log(`${name} gzip-9: ${gzipped.length} B (${formatKb(gzipped.length)})`)
}
