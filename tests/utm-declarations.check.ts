import { expect, test } from 'bun:test'

// Run after build so the assertions always inspect freshly emitted declarations.
for (const file of ['utm.d.ts', 'utm.d.cts']) {
  test(`${file} exposes readUtmParams without internal helpers`, async () => {
    const declarations = await Bun.file(new URL(`../dist/${file}`, import.meta.url)).text()
    expect(declarations).toContain('export declare function readUtmParams(')
    expect(declarations).not.toContain('collectUtmParams')
    expect(declarations).not.toContain('./internal/')
  })
}

for (const file of ['index.d.ts', 'index.d.cts', 'types.d.ts', 'types.d.cts']) {
  test(`${file} omits removed UTM storage APIs`, async () => {
    const declarations = await Bun.file(new URL(`../dist/${file}`, import.meta.url)).text()
    expect(declarations).not.toContain('WebUtmConfig')
    expect(declarations).not.toContain('captureUtm')
    expect(declarations).not.toContain('getUtm')
    expect(declarations).not.toContain('clearUtm')
  })
}
