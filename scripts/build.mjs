import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

const entry = resolve('src/index.ts')
const distDir = resolve('dist')

const targets = [
  { format: 'esm', file: 'index.js', map: 'index.js.map' },
  { format: 'cjs', file: 'index.cjs', map: 'index.cjs.map' },
]

// Bun 1.3.11 drops barrel re-exports when the entrypoint itself sits under
// "sideEffects": false. Wrapping from an external temp file preserves all
// exports while keeping "sideEffects": false intact for downstream consumers.
const tempDir = mkdtempSync(join(tmpdir(), 'appactor-web-build-'))
const wrapperPath = join(tempDir, 'entry.ts')

try {
  writeFileSync(wrapperPath, `export * from ${JSON.stringify(entry)}\n`, 'utf8')
  mkdirSync(distDir, { recursive: true })

  for (const target of targets) {
    const outdir = join(tempDir, `out-${target.format}`)
    const result = await Bun.build({
      entrypoints: [wrapperPath],
      outdir,
      naming: target.file,
      target: 'browser',
      format: target.format,
      minify: true,
      sourcemap: 'linked',
    })
    if (!result.success) {
      for (const log of result.logs) {
        console.error(log)
      }
      process.exit(1)
    }

    const builtFile = join(outdir, target.file)
    const builtMap = join(outdir, target.map)
    const size = statSync(builtFile).size
    if (size < 100) {
      console.error(`Build output ${target.file} unexpectedly small (${size} bytes).`)
      process.exit(1)
    }
    copyFileSync(builtFile, join(distDir, target.file))
    const map = JSON.parse(readFileSync(builtMap, 'utf8'))
    if (Array.isArray(map.sources)) {
      map.sources = map.sources.map((source) =>
        typeof source === 'string'
          ? relative(distDir, resolve(outdir, source)).replace(/\\/g, '/')
          : source,
      )
    }
    writeFileSync(join(distDir, target.map), JSON.stringify(map), 'utf8')
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
