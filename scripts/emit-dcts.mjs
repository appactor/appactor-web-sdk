import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const distDir = resolve('dist')
const modules = ['index', 'client', 'errors', 'format', 'utm', 'types']
const RELATIVE_JS_SPECIFIER_RE = /(from\s+|import\s*\(\s*|import\s+)(['"])(\.\/[a-zA-Z0-9_-]+)\.js\2/g

for (const name of modules) {
  const source = readFileSync(resolve(distDir, `${name}.d.ts`), 'utf8')
  const rewritten = source.replace(RELATIVE_JS_SPECIFIER_RE, '$1$2$3.cjs$2')
  writeFileSync(resolve(distDir, `${name}.d.cts`), rewritten, 'utf8')
}
