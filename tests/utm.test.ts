import { afterEach, expect, spyOn, test } from 'bun:test'
import { createAppActor, readUtmParams, type WebPackage, type WebUtmConfig } from '../src/index.js'

const pkg: WebPackage = {
  offeringKey: 'web', lookupKey: 'yearly', revision: 'rev_1', packageType: 'annual',
  displayName: 'Yearly', position: 1, amountMicros: 49990000, currency: 'USD',
  billingPeriodUnit: 'year', billingPeriodCount: 1, entitlementKeys: ['premium'],
  productType: 'subscription', trialPeriodDays: null, allowPromotionCodes: false,
}
const config = { publicKey: 'pk_test', environment: 'sandbox', session: 'backend' } as const
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

function browser(search = '') {
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
  const win = { location: { search }, sessionStorage: storage }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  return { win, storage, data }
}

function backend(utm?: boolean | WebUtmConfig) {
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

test('direct visits preserve a scoped campaign and the next tagged page replaces it entirely', async () => {
  const { win, data } = browser('?utm_source=meta&utm_campaign=c1&email=private')
  expect(backend().client.getUtm()).toBeUndefined()
  expect(data.size).toBe(0)
  backend(true).client.destroy()
  expect(data.size).toBe(1)
  expect([...data.keys()][0]).not.toContain(config.publicKey)
  expect([...data.values()][0]).not.toContain('private')

  win.location.search = ''
  const { client, bodies } = backend(true)
  expect(client.captureUtm('/pricing')).toEqual({ source: 'meta', campaign: 'c1' })
  expect(Object.isFrozen(client.getUtm())).toBe(true)
  await client.checkout(pkg)
  expect(bodies[0].utm).toEqual({ source: 'meta', campaign: 'c1' })
  for (const scope of [{ publicKey: 'pk_other' }, { basePath: '/other' }, { environment: 'production' }] as const) {
    expect(createAppActor({ ...config, ...scope, utm: true }).getUtm()).toBeUndefined()
  }

  win.location.search = '?utm_source=google'
  const next = backend(true).client
  expect(next.getUtm()).toEqual({ source: 'google' })
  expect(client.getUtm()).toEqual({ source: 'google' })
  next.clearUtm()
  expect(client.getUtm()).toBeUndefined()
  expect(data.size).toBe(0)
})

test('guest and direct clients accept URL and URLSearchParams inputs', () => {
  browser()
  for (const client of [
    createAppActor({ ...config, session: 'guest', utm: true }),
    createAppActor({ ...config, session: 'direct', getToken: () => null, utm: true }),
  ]) {
    expect(client.captureUtm(new URL('https://app.test/?utm_source=x'))).toEqual({ source: 'x' })
    expect(client.captureUtm(new URLSearchParams('utm_term=a%26b'))).toEqual({ term: 'a&b' })
    expect(client.captureUtm('?utm_source=%00')).toEqual({ term: 'a&b' })
    client.clearUtm()
    expect(client.getUtm()).toBeUndefined()
  }
})

test('local TTL accepts whole days 1..30, defaults to 7 and expires without renewal on direct visits', () => {
  const { win, data, storage } = browser()
  Object.assign(win, { localStorage: storage, sessionStorage: undefined })
  for (const ttlDays of [0, 31, 1.5, NaN]) {
    expect(() => backend({ storage: 'local', ttlDays })).toThrow('utm.ttlDays')
  }
  const clock = spyOn(Date, 'now').mockReturnValue(1000)
  try {
    for (const ttlDays of [1, undefined, 30]) {
      const options = { storage: 'local', ttlDays } as const
      const expires = Date.now() + (ttlDays ?? 7) * 86_400_000
      backend(options).client.captureUtm('?utm_source=ad')
      expect(data.size).toBe(1)
      clock.mockReturnValue(expires - 1)
      const { client } = backend(options)
      expect(client.getUtm()).toEqual({ source: 'ad' })
      clock.mockReturnValue(expires)
      expect(client.getUtm()).toBeUndefined()
      expect(data.size).toBe(0)
    }
  } finally {
    clock.mockRestore()
  }
})

test('denied or throwing consent blocks capture, storage access and automatic and manual checkout UTM', async () => {
  const { win, storage, data } = browser('?utm_source=meta')
  let accesses = 0
  Object.defineProperty(win, 'sessionStorage', { get() { accesses++; return storage } })
  let consent: boolean | undefined = false
  const { client, bodies } = backend({ canCollect() {
    if (consent === undefined) throw new Error('consent unavailable')
    return consent
  } })
  expect(client.captureUtm()).toBeUndefined()
  expect(accesses).toBe(0)
  consent = true
  expect(client.captureUtm()).toEqual({ source: 'meta' })
  const before = accesses
  for (consent of [false, undefined]) {
    expect(client.captureUtm('?utm_source=other')).toBeUndefined()
    expect(client.getUtm()).toBeUndefined()
    await client.checkout(pkg)
    expect(bodies.at(-1)).not.toHaveProperty('utm')
    await client.checkout(pkg, { utm: { source: 'manual' } })
    expect(bodies.at(-1)).not.toHaveProperty('utm')
  }
  expect(accesses).toBe(before)
  consent = false
  expect(data.size).toBe(1)
  client.clearUtm()
  expect(data.size).toBe(0)
  consent = true
  expect(client.getUtm()).toBeUndefined()
  await client.checkout(pkg, { utm: { source: 'manual' } })
  expect(bodies.at(-1)?.utm).toEqual({ source: 'manual' })
})

test('manual UTM replaces the full campaign and null suppresses only one checkout', async () => {
  browser('?utm_source=meta&utm_campaign=c1')
  const { client, bodies } = backend(true)
  await client.checkout(pkg, { utm: { medium: 'email' } })
  await client.checkout(pkg, { utm: null })
  await client.checkout(pkg, { utm: undefined })
  expect(bodies[0].utm).toEqual({ medium: 'email' })
  expect(bodies[1]).not.toHaveProperty('utm')
  expect(bodies[2].utm).toEqual({ source: 'meta', campaign: 'c1' })
})

test('failed writes cannot restore stale attribution and blocked storage never interrupts checkout', async () => {
  const { win, storage } = browser('?utm_source=old')
  const { client, bodies } = backend(true)
  storage.setItem = () => { throw new Error('quota') }
  client.captureUtm('?utm_medium=new')
  expect(client.getUtm()).toEqual({ medium: 'new' })
  Object.defineProperty(win, 'sessionStorage', { get() { throw new Error('blocked') } })
  await client.checkout(pkg)
  expect(bodies[0].utm).toEqual({ medium: 'new' })
  client.clearUtm()
  expect(client.getUtm()).toBeUndefined()
  const blocked = backend(true)
  await blocked.client.checkout(pkg)
  expect(blocked.bodies[0].utm).toEqual({ source: 'old' })
})

test('SSR and inaccessible browser globals do not trigger automatic attribution or break checkout', async () => {
  const blocked = () => { throw new Error('blocked') }
  for (const get of [() => undefined, blocked, () => ({ get location() { return blocked() } })]) {
    Object.defineProperty(globalThis, 'window', { configurable: true, get })
    const { client, bodies } = backend({ storage: 'local' })
    expect(readUtmParams()).toBeUndefined()
    expect(client.getUtm()).toBeUndefined()
    await client.checkout(pkg)
    expect(bodies[0]).not.toHaveProperty('utm')
  }
})
