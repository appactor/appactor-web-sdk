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
