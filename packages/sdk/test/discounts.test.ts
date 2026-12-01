import { isAutomatedVisit } from '../src/store/partners'
import { describe, expect, it } from 'vitest'
import { defineStorefront, discountAmount, findDiscount, flatRate, freeShipping, type DiscountCode } from '../src'
import { serializeOrder } from '../src/api/serialize'
import { migrateSqlite, storefrontMigrations } from '../src/db/sqlite'
import { config, placeOrder, rig, seed } from './helpers'

const codes: DiscountCode[] = [
  { code: 'Podcast', percentOff: 10, partner: 'orbit-show', commissionPercent: 15 },
  { code: 'TENOFF', amountOff: 1000 },
  { code: 'LATER', percentOff: 50, startsAt: '2027-01-01T00:00:00Z' },
  { code: 'OFF', percentOff: 50, active: false },
]

const withCodes = defineStorefront({
  name: 'Test Store',
  url: 'https://store.test',
  currency: 'usd',
  shipping: [
    freeShipping('us', 'Free shipping (United States)', { countries: ['US'] }),
    flatRate('intl', 'International shipping', { amount: 4000, currency: 'usd' }),
  ],
  shipToCountries: ['US', 'CA', 'GB'],
  discounts: codes,
  partners: [{ id: 'orbit-show', name: 'The Orbit Show', contact: 'Dana Host', email: 'host@example.com', welcome: 'Tune in.' }],
  quantityDiscounts: [{ minQuantity: 2, percentOff: 5 }, { minQuantity: 3, percentOff: 20 }],
})

describe('discount codes', () => {
  it('validates configuration', () => {
    const base = { name: 'X', url: 'https://x.test', currency: 'usd', shipping: config.shipping, shipToCountries: ['US'] }
    expect(() => defineStorefront({ ...base, discounts: [{ code: 'A B!' , percentOff: 5 }] })).toThrow(/letters/)
    expect(() => defineStorefront({ ...base, discounts: [{ code: 'DUP', percentOff: 5 }, { code: 'dup', amountOff: 100 }] })).toThrow(/twice/)
    expect(() => defineStorefront({ ...base, discounts: [{ code: 'BOTH', percentOff: 5, amountOff: 100 }] })).toThrow(/exactly one/)
    expect(() => defineStorefront({ ...base, discounts: [{ code: 'CUT', percentOff: 5, commissionPercent: 10 }] })).toThrow(/partner/)
    expect(() => defineStorefront({ ...base, referral: { param: 'Bad Param' } })).toThrow(/query parameter/)
    expect(defineStorefront(base).referral).toEqual({ param: 'code', cookieDays: 30 })
  })

  it('matches case- and space-insensitively and honours the window and the switch', () => {
    const now = new Date('2026-10-16T00:00:00Z')
    expect(findDiscount(codes, ' pod cast ', now)?.code).toBe('Podcast')
    expect(findDiscount(codes, 'LATER', now)).toBeNull()
    expect(findDiscount(codes, 'LATER', new Date('2027-02-01T00:00:00Z'))?.code).toBe('LATER')
    expect(findDiscount(codes, 'OFF', now)).toBeNull()
    expect(findDiscount(codes, 'NOPE', now)).toBeNull()
    expect(discountAmount({ code: 'X', percentOff: 10 }, 14999)).toBe(1500)
    expect(discountAmount({ code: 'X', amountOff: 99999 }, 14999)).toBe(14999)
  })

  it('prices the code into the order, snapshots the partner commission and reports it', async () => {
    const { store, clock } = rig({ SESSION_SECRET: 'test-secret' }, withCodes)
    await seed(store)
    const order = await placeOrder(store, { discountCode: 'podcast' })
    expect(order.subtotal.amount).toBe(109900)
    expect(order.discount.amount).toBe(10990)
    expect(order.total.amount).toBe(98910)
    expect(order.discountCode).toBe('PODCAST')
    expect(order.appliedDiscount).toEqual({ type: 'code', label: '10% off', percentOff: 10 })
    expect(order.partner).toEqual({ id: 'orbit-show', commission: { amount: 14837, currency: 'usd' } })

    // Unpaid orders are not the partner's business.
    expect((await store.partners.report('orbit-show')).lines).toEqual([])

    await store.orders.markPaid(order.id, { provider: 'manual', reference: null })
    const held = await store.partners.report('orbit-show')
    expect(held.lines).toHaveLength(1)
    expect(held.lines[0]).toMatchObject({ number: order.number, country: 'US', units: 1, state: 'held', merchandise: { amount: 98910 }, commission: { amount: 14837 } })
    expect(held.totals).toMatchObject({ orders: 1, payable: { amount: 0 }, held: { amount: 14837 } })
    expect(JSON.stringify(held)).not.toContain('ada@example.com')

    clock.tick(31 * 86_400_000)
    expect((await store.partners.report('orbit-show')).totals.payable.amount).toBe(14837)

    // A code without a partner discounts but attributes nothing.
    const plain = await placeOrder(store, { discountCode: 'TENOFF' })
    expect([plain.discount.amount, plain.partner]).toEqual([1000, null])
    expect(plain.appliedDiscount).toEqual({ type: 'code', label: '$10 off', percentOff: null })
  })

  it('refuses a code that is not valid rather than dropping it', async () => {
    const { store } = rig({}, withCodes)
    await seed(store)
    await expect(placeOrder(store, { discountCode: 'OFF' })).rejects.toMatchObject({ details: { discount_code: 'is not a valid code' } })
    const none = await placeOrder(store, { discountCode: '  ' })
    expect(none.discount.amount).toBe(0)
  })

  it('signs partner report links with SESSION_SECRET', async () => {
    const { store } = rig({ SESSION_SECRET: 'test-secret' }, withCodes)
    const key = await store.partners.reportKey('orbit-show')
    expect(key).toMatch(/^[0-9a-f]{32}$/)
    expect(await store.partners.verifyReportKey('orbit-show', key)).toBe(true)
    expect(await store.partners.verifyReportKey('orbit-show', key.replace(/.$/, '0') === key ? key.replace(/.$/, '1') : key.replace(/.$/, '0'))).toBe(false)
    expect(await store.partners.verifyReportKey('someone-else', key)).toBe(false)
    expect(store.partners.lookupCode('podcast')).toEqual({ code: 'PODCAST', label: '10% off', percentOff: 10, amountOff: null })
  })

  it('prices quantity tiers, never stacked with a code, and keeps the partner on the order', async () => {
    const { store } = rig({}, withCodes)
    await seed(store)
    const one = await placeOrder(store, { items: [{ sku: 'VDCTOYTAC9504', quantity: 1 }] })
    expect(one.discount.amount).toBe(0)
    expect(one.appliedDiscount).toBeNull()
    const two = await placeOrder(store, { items: [{ sku: 'VDCTOYTAC9504', quantity: 2 }] })
    expect(two.discount.amount).toBe(Math.round(219800 * 0.05))
    // No code: the tier names the discount, so an operations system can show more than a bare amount.
    expect(two.discountCode).toBeNull()
    expect(two.appliedDiscount).toEqual({ type: 'quantity', label: 'Buy 2+, save 5%', percentOff: 5 })
    expect(serializeOrder(two).applied_discount).toEqual({ type: 'quantity', label: 'Buy 2+, save 5%', percent_off: 5 })
    // 2 units: the 10% code beats the 5% tier.
    const twoCode = await placeOrder(store, { items: [{ sku: 'VDCTOYTAC9504', quantity: 2 }], discountCode: 'PODCAST' })
    expect(twoCode.discount.amount).toBe(21980)
    expect(twoCode.appliedDiscount?.type).toBe('code')
    // 3 units: the 20% tier beats the code, but the partner still gets the order — on what was charged.
    const three = await placeOrder(store, { items: [{ sku: 'VDCTOYTAC9504', quantity: 3 }], discountCode: 'PODCAST' })
    expect(three.discount.amount).toBe(65940)
    expect(three.discountCode).toBe('PODCAST')
    // The code stays for attribution, but the tier priced it.
    expect(three.appliedDiscount).toEqual({ type: 'quantity', label: 'Buy 3+, save 20%', percentOff: 20 })
    expect(three.partner?.commission.amount).toBe(Math.round((329700 - 65940) * 0.15))
  })

  it('backfills the discount type on orders placed before 0012 from the created event', async () => {
    const { store, db } = rig({}, withCodes)
    await seed(store)
    const tier = await placeOrder(store, { items: [{ sku: 'VDCTOYTAC9504', quantity: 3 }], discountCode: 'PODCAST' })
    const code = await placeOrder(store, { discountCode: 'TENOFF' })
    const none = await placeOrder(store, { items: [{ sku: 'VDCTOYTAC9504', quantity: 1 }] })
    // Roll the database back to before the migration, then apply it again.
    for (const c of ['discount_type', 'discount_label', 'discount_percent']) db.raw.exec(`ALTER TABLE orders DROP COLUMN ${c}`)
    db.raw.prepare(`DELETE FROM _storefront_migrations WHERE name = '0012_order_discount_detail.sql'`).run()
    expect(migrateSqlite(db.raw, storefrontMigrations())).toEqual(['0012_order_discount_detail.sql'])
    expect((await store.orders.get(tier.id))?.appliedDiscount).toEqual({ type: 'quantity', label: null, percentOff: null })
    expect((await store.orders.get(code.id))?.appliedDiscount).toEqual({ type: 'code', label: null, percentOff: null })
    expect((await store.orders.get(none.id))?.appliedDiscount).toBeNull()
  })

  it('validates quantity tiers', () => {
    const base = { name: 'X', url: 'https://x.test', currency: 'usd', shipping: config.shipping, shipToCountries: ['US'] }
    expect(() => defineStorefront({ ...base, quantityDiscounts: [{ minQuantity: 1, percentOff: 5 }] })).toThrow(/>= 2/)
    expect(() => defineStorefront({ ...base, quantityDiscounts: [{ minQuantity: 2, percentOff: 0 }] })).toThrow(/percentOff/)
  })

  it('records visits once per visitor per half hour, without storing the IP, and reports the funnel', async () => {
    const { store, db, clock } = rig({ SESSION_SECRET: 's' }, withCodes)
    await seed(store)
    const visit = (ip: string, source?: string) => store.partners.recordVisit({ partner: 'orbit-show', code: 'podcast', ip, userAgent: 'UA', source, landingPath: '/', country: 'us' })
    expect(await visit('1.1.1.1', 'YouTube')).toBe(true)
    expect(await visit('1.1.1.1', 'YouTube')).toBe(false) // same visitor, inside the window
    expect(await visit('2.2.2.2')).toBe(true)
    expect(await store.partners.recordVisit({ partner: 'nobody', code: 'x', ip: '3.3.3.3', userAgent: null })).toBe(false)
    // Link previews and crawlers are not visitors: pasting the link in a chat must not count.
    for (const ua of ['WhatsApp/2.23.20.0 A', 'facebookexternalhit/1.1', 'Twitterbot/1.0', 'TelegramBot (like TwitterBot)', 'Mozilla/5.0 (compatible; Discordbot/2.0)', 'Slackbot-LinkExpanding 1.0', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'curl/8.4.0', null]) {
      expect(await store.partners.recordVisit({ partner: 'orbit-show', code: 'podcast', ip: '4.4.4.4', userAgent: ua })).toBe(false)
    }
    // People in in-app browsers are.
    for (const ua of ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Instagram 300.0', 'Mozilla/5.0 (iPhone) [FBAN/FBIOS;FBAV/440.0]', 'Mozilla/5.0 (Macintosh) Chrome/129.0 Safari/537.36']) {
      expect(isAutomatedVisit(ua)).toBe(false)
    }
    const raw = JSON.stringify(db.prepare('SELECT * FROM referral_visits').all())
    expect(raw).not.toContain('1.1.1.1')

    // One of the two visitors buys, from the YouTube link.
    const order = await placeOrder(store, { discountCode: 'PODCAST', metadata: { ref_source: 'youtube' } })
    await store.orders.markPaid(order.id, { provider: 'manual', reference: null })
    await placeOrder(store, { discountCode: 'PODCAST' }) // a checkout started, never paid

    const t = await store.partners.traffic('orbit-show', { days: 7 })
    expect(t.totals).toMatchObject({ visits: 2, visitors: 2, checkouts: 2, orders: 1, conversion: 0.5, commission: { amount: 14837 } })
    expect(t.bySource.find((s) => s.source === 'youtube')).toMatchObject({ visits: 1, orders: 1 })
    expect(t.byDay).toHaveLength(7)
    expect(t.byDay.at(-1)).toMatchObject({ visits: 2, checkouts: 2, orders: 1 })
    expect(t.byCountry[0]).toEqual({ country: 'US', visits: 2 })

    clock.tick(31 * 60_000)
    expect(await visit('1.1.1.1', 'YouTube')).toBe(true) // a later visit counts again
  })

  it('signs a partner in by emailed link, once, and never for an unknown address', async () => {
    const { store, mail } = rig({ SESSION_SECRET: 's' }, withCodes)
    expect(await store.partners.sendSignInLink('stranger@example.com')).toBe(false)
    expect(mail.sent).toHaveLength(0)
    expect(await store.partners.sendSignInLink(' HOST@example.com ')).toBe(true)
    const url = mail.sent[0]!.text.match(/https?:\/\/\S+/)![0]
    expect(mail.sent[0]!.to).toBe('host@example.com')
    expect(mail.sent[0]!.html).toContain('Hi Dana') // the person, not the show
    const token = new URL(url).searchParams.get('token')!
    const session = await store.partners.exchange(token)
    expect(session.partner).toBe('orbit-show')
    expect(await store.partners.resolveSession(session.token)).toBe('orbit-show')
    await expect(store.partners.exchange(token)).rejects.toMatchObject({ code: 'not_found' })
    await store.partners.signOut(session.token)
    expect(await store.partners.resolveSession(session.token)).toBeNull()
  })

  it('describes a referral for the welcome banner', () => {
    const { store } = rig({}, withCodes)
    expect(store.partners.referral('podcast')).toEqual({
      partner: { id: 'orbit-show', name: 'The Orbit Show', contact: 'Dana Host', welcome: 'Tune in.' },
      discount: { code: 'PODCAST', label: '10% off', percentOff: 10, amountOff: null },
    })
    expect(store.partners.referral('TENOFF')).toBeNull() // a code with no partner is not a referral
  })
})
