import { afterEach, expect, test } from 'bun:test'
import { createAppActor, readUtmParams, type WebPackage } from '../src/index.js'

const pkg: WebPackage = {
  offeringKey: 'web', lookupKey: 'yearly', revision: 'rev_1', packageType: 'annual',
  displayName: 'Yearly', position: 1, amountMicros: 49990000, currency: 'USD',
  billingPeriodUnit: 'year', billingPeriodCount: 1, entitlementKeys: ['premium'],
  productType: 'subscription', trialPeriodDays: null, allowPromotionCodes: false,
}
const config = { publicKey: 'pk_test', environment: 'sandbox', session: 'backend' } as const
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
  if (originalSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage)
  else Reflect.deleteProperty(globalThis, 'sessionStorage')
  if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

function browser(search = '') {
  const sessionData = new Map<string, string>()
  const localData = new Map<string, string>()
  let localAccesses = 0
  const makeStorage = (data: Map<string, string>) => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  })
  const sessionStorage = makeStorage(sessionData)
  const localStorage = makeStorage(localData)
  const win = {
    location: { search },
    sessionStorage,
    get localStorage() {
      localAccesses += 1
      return localStorage
    },
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: sessionStorage })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage })
  return { win, sessionData, localData, localAccesses: () => localAccesses }
}

function backend(utm?: boolean) {
  const bodies: Record<string, unknown>[] = []
  const client = createAppActor({
    ...config, utm,
    async fetch(_, init) {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ attemptId: 'att_1', url: 'https://checkout.stripe.com/pay' })
    },
  })
  return { client, bodies }
}

test('strips C0, DEL and C1 controls before trimming, choosing duplicates and capping', () => {
  expect(readUtmParams('?utm_source=%00%20me%7Fta%C2%9F&utm_campaign=%0A%C2%80')).toEqual({ source: 'meta' })
  expect(readUtmParams('?utm_source=%00&utm_source=second')).toEqual({ source: 'second' })
  expect(readUtmParams('?utm_source=%00%20%C2%85')).toBeUndefined()
  expect(readUtmParams('?utm_term=%00' + 'a'.repeat(200))).toEqual({ term: 'a'.repeat(200) })
})

test('relative paths preserve the first UTM without treating nested query values as paths', () => {
  for (const prefix of ['./pricing', '../shop/pricing', './plans/tier=2', 'pricing', 'plans/yearly', '/pricing']) {
    expect(readUtmParams(prefix + '?utm_source=meta&utm_medium=cpc#footer'))
      .toEqual({ source: 'meta', medium: 'cpc' })
  }
  expect(readUtmParams('next=./pricing?utm_source=inner&utm_medium=cpc')).toEqual({ medium: 'cpc' })
  expect(readUtmParams('utm_source=mail?utm_source=inner')).toEqual({ source: 'mail?utm_source=inner' })
})

test('default utm reads window.location.search on checkout without writing UTM to browser storage', async () => {
  const { win, sessionData, localData, localAccesses } = browser('?utm_source=meta&utm_campaign=c1&email=private')
  const { client, bodies } = backend()
  await client.checkout(pkg)
  expect(bodies[0].utm).toEqual({ source: 'meta', campaign: 'c1' })

  win.location.search = '?utm_source=google'
  await client.checkout(pkg)
  expect(bodies[1].utm).toEqual({ source: 'google' })

  win.location.search = ''
  await client.checkout(pkg)
  expect(bodies[2]).not.toHaveProperty('utm')

  expect(localAccesses()).toBe(0)
  expect(localData.size).toBe(0)
  expect([...sessionData.keys()].some(key => key.includes('utm'))).toBe(false)
})

test('utm: false disables automatic URL reading while explicit opts.utm still sends attribution', async () => {
  browser('?utm_source=meta&utm_campaign=c1')
  const { client, bodies } = backend(false)
  await client.checkout(pkg)
  expect(bodies[0]).not.toHaveProperty('utm')

  await client.checkout(pkg, { utm: { source: 'newsletter' } })
  expect(bodies[1].utm).toEqual({ source: 'newsletter' })
})

test('manual opts.utm replaces URL attribution and null suppresses only one checkout', async () => {
  browser('?utm_source=meta&utm_campaign=c1')
  const { client, bodies } = backend(true)
  await client.checkout(pkg, { utm: { medium: 'email' } })
  await client.checkout(pkg, { utm: null })
  await client.checkout(pkg, { utm: undefined })
  expect(bodies[0].utm).toEqual({ medium: 'email' })
  expect(bodies[1]).not.toHaveProperty('utm')
  expect(bodies[2].utm).toEqual({ source: 'meta', campaign: 'c1' })
})

test('rejects non-boolean utm config values with VALIDATION_ERROR', () => {
  for (const invalid of [{}, { storage: 'local' }, 'true', 1, null]) {
    expect(() =>
      createAppActor({ ...config, utm: invalid as unknown as boolean }),
    ).toThrow('utm must be a boolean.')
  }
})

test('SSR and inaccessible browser globals do not break readUtmParams() or checkout()', async () => {
  const blocked = () => { throw new Error('blocked') }
  for (const get of [() => undefined, blocked, () => ({ get location() { return blocked() } })]) {
    Object.defineProperty(globalThis, 'window', { configurable: true, get })
    const { client, bodies } = backend()
    expect(readUtmParams()).toBeUndefined()
    await client.checkout(pkg)
    expect(bodies[0]).not.toHaveProperty('utm')
  }
})
