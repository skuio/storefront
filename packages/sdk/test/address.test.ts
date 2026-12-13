import { describe, expect, it } from 'vitest'
import { addressFormat, checkAddressCountry, checkAddressFormat, lookalikeCountry } from '../src/address'
import { billingReviewReasons, mergeAddressReview, validationReviewReasons } from '../src/address-review'
import { googleAddressValidation, interpretGoogleValidation, type AddressValidator, type FetchLike } from '../src/address-validation'
import { applyPaymentEvents } from '../src/payments'
import { serializeOrder } from '../src/api/serialize'
import { merchantNewOrderMail } from '../src/mail/templates'
import { createStore } from '../src/store'
import { config, placeOrder, rig, seed, usAddress } from './helpers'

/** SXC15034 (2026-12-02): a US address with the country set to United Kingdom. Shipped abroad and came back. */
const SXC15034 = { name: 'Buyer', line1: '77 oak run ct', city: 'Byron', state: 'Georgia', postalCode: '31008', country: 'GB' }

describe('postcode formats', () => {
  const ok: [string, string][] = [
    ['GB', 'SW1A 1AA'], ['GB', 'm1 1ae'], ['GB', 'EC1A1BB'], ['GB', 'GIR 0AA'], ['IE', 'D02 X285'], ['IE', 'A65F4E2'], ['IE', 'D6W 1234'],
    ['FR', '75001'], ['IT', '00184'], ['ES', '28013'], ['NL', '1012 AB'], ['NL', '1012ab'], ['BE', '1000'], ['AT', '1010'], ['CH', '8001'],
    ['SE', '114 55'], ['SE', '11455'], ['NO', '0150'], ['DK', '1050'], ['FI', '00100'], ['PL', '00-950'], ['PT', '1000-001'], ['NZ', '6011'],
  ]
  it.each(ok)('%s accepts %s', (country, postalCode) => {
    expect(checkAddressFormat({ country, postalCode })).toEqual({})
  })
  const bad: [string, string][] = [['GB', '31008'], ['GB', 'SW1A'], ['IE', '31008'], ['NL', '1012'], ['PL', '00950x'], ['PT', '1000'], ['SE', '1145'], ['FR', '7500']]
  it.each(bad)('%s refuses %s', (country, postalCode) => {
    expect(checkAddressFormat({ country, postalCode })['shipping_address.postal_code']).toMatch(/doesn't look like/)
  })
  it('gives every listed country an example matching its own pattern', () => {
    for (const c of ['US', 'CA', 'AU', 'GB', 'IE', 'NZ', 'MX', 'BR', 'JP', 'DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'CH', 'SE', 'NO', 'DK', 'FI', 'PL', 'PT']) {
      const f = addressFormat(c)
      expect(f.postalPattern, c).toBeTruthy()
      expect(new RegExp(f.postalPattern!).test(f.postalExample!), c).toBe(true)
    }
  })
  it('keeps the Eircode optional', () => {
    expect(checkAddressFormat({ country: 'IE' })).toEqual({})
  })
})

describe('wrong-country addresses', () => {
  it('refuses SXC15034 and asks whether the buyer meant the United States', () => {
    expect(checkAddressCountry({ ...SXC15034 }, { shipToCountries: ['US', 'GB'] })).toEqual({
      'shipping_address.country': 'This looks like a United States address. Did you mean United States?',
    })
  })
  it('says so without naming a country the store does not ship to', () => {
    expect(checkAddressCountry({ ...SXC15034 }, { shipToCountries: ['GB'] })['shipping_address.country']).toBe(
      "This address doesn't look like it is in the country chosen (Georgia is a US state). Please check the country."
    )
  })
  it('reads each signal on its own', () => {
    expect(lookalikeCountry({ country: 'GB', state: 'Georgia' })?.country).toBe('US')
    expect(lookalikeCountry({ country: 'GB', state: 'GA' })?.country).toBe('US')
    expect(lookalikeCountry({ country: 'GB', postalCode: '31008' })?.country).toBe('US')
    expect(lookalikeCountry({ country: 'FR', state: 'new york' })?.country).toBe('US')
    expect(lookalikeCountry({ country: 'CA', state: 'GA', postalCode: '31008' })?.country).toBe('US')
  })
  it('leaves real addresses alone', () => {
    expect(lookalikeCountry({ country: 'GE', state: 'Georgia', postalCode: '0105' })).toBeNull() // Tbilisi, Georgia the country
    expect(lookalikeCountry({ country: 'UY', state: 'Florida', postalCode: '94000' })).toBeNull()
    expect(lookalikeCountry({ country: 'DE', postalCode: '31008' })).toBeNull() // Elze: German postcodes are five digits too
    expect(lookalikeCountry({ country: 'IT', state: 'CA', postalCode: '09100' })).toBeNull() // Cagliari's province code
    expect(lookalikeCountry({ country: 'AU', state: 'WA', postalCode: '6000' })).toBeNull() // Western Australia
    expect(lookalikeCountry({ country: 'GB', state: 'Kent', postalCode: 'CT1 1AA' })).toBeNull()
    expect(lookalikeCountry({ country: 'US', state: 'GA', postalCode: '31008' })).toBeNull()
    expect(lookalikeCountry({ country: 'SV', postalCode: '01101' })).toBeNull() // no known format: a bare number proves nothing
    expect(lookalikeCountry({ country: 'CA', state: 'ON', postalCode: 'K1A 0B1' })).toBeNull()
  })
  it('spots a Canadian address under another country', () => {
    expect(checkAddressCountry({ country: 'US', state: 'ON', postalCode: 'K1A 0B1' }, { shipToCountries: ['US', 'CA'] })).toEqual({
      'shipping_address.country': 'This looks like a Canadian address. Did you mean Canada?',
    })
    expect(lookalikeCountry({ country: 'GB', state: 'British Columbia' })?.country).toBe('CA')
    expect(lookalikeCountry({ country: 'GB', postalCode: 'v6b 1a1' })?.country).toBe('CA')
  })
  it('refuses SXC15034 at checkout, and takes the same address with the right country', async () => {
    const { store } = rig()
    await seed(store)
    const err = await placeOrder(store, { shippingAddress: SXC15034, shippingOptionId: 'intl' }).catch((e) => e)
    expect(err).toMatchObject({ code: 'validation_failed' })
    expect(err.details).toEqual({
      'shipping_address.country': 'This looks like a United States address. Did you mean United States?',
      'shipping_address.postal_code': "doesn't look like a Postcode (e.g. SW1A 1AA)",
    })
    const order = await placeOrder(store, { shippingAddress: { ...SXC15034, country: 'US' }, shippingOptionId: 'us' })
    expect(order.shippingAddress).toMatchObject({ state: 'GA', postalCode: '31008', country: 'US' })
    expect(order.addressReview).toBeNull()
  })
})

describe('billing comparison', () => {
  it('flags the SXC15034 signature: billing postcode equals the ship-to postcode, countries differ', () => {
    const reasons = billingReviewReasons({ country: 'GB', postalCode: '31008' }, { country: 'US', postalCode: '31008' })
    expect(reasons.map((r) => r.code)).toEqual(['billing_country_mismatch', 'billing_postcode_mismatch'])
    expect(reasons[0]!.message).toBe("The payment's billing address is in United States, but the order ships to United Kingdom.")
    expect(reasons[1]!.message).toContain('The billing postcode 31008 (United States) is the same as the shipping postcode')
  })
  it('never flags a different postcode in the same country (gifts, work addresses)', () => {
    expect(billingReviewReasons({ country: 'US', postalCode: '78701' }, { country: 'US', postalCode: '31008' })).toEqual([])
    expect(billingReviewReasons({ country: 'us', postalCode: '78701' }, { country: 'US' })).toEqual([])
  })
  it('flags a different country alone, and reads ZIP+4 as its ZIP', () => {
    expect(billingReviewReasons({ country: 'CA', postalCode: 'K1A 0B1' }, { country: 'US', postalCode: '10001' }).map((r) => r.code)).toEqual(['billing_country_mismatch'])
    expect(billingReviewReasons({ country: 'GB', postalCode: '31008' }, { country: 'US', postalCode: '31008-1234' }).map((r) => r.code)).toContain('billing_postcode_mismatch')
  })
  it('says nothing without a billing country', () => {
    expect(billingReviewReasons({ country: 'GB' }, null)).toEqual([])
    expect(billingReviewReasons({ country: 'GB' }, { postalCode: '31008' })).toEqual([])
  })
  it('merges without repeating a code and keeps flagged_at when nothing was added', () => {
    const first = mergeAddressReview(null, [{ code: 'address_unconfirmed', message: 'a' }], '2026-12-02T00:00:00.000Z')!
    expect(mergeAddressReview(first, [{ code: 'address_unconfirmed', message: 'b' }], '2026-12-03T00:00:00.000Z')).toEqual(first)
    const both = mergeAddressReview(first, [{ code: 'billing_country_mismatch', message: 'c' }], '2026-12-03T00:00:00.000Z')!
    expect(both.reasons.map((r) => r.code)).toEqual(['address_unconfirmed', 'billing_country_mismatch'])
    expect(both.flaggedAt).toBe('2026-12-03T00:00:00.000Z')
    expect(mergeAddressReview(null, [], 'x')).toBeNull()
  })
})

describe('address review on paid orders', () => {
  it('is written in the batch that marks the order paid, served on the Store API and in the merchant email', async () => {
    const { store, mail, db } = rig({ ORDER_NOTIFICATION_EMAIL: 'owner@store.test' })
    await seed(store)
    // A GB order with a valid GB postcode, paid with a US card: the review comes with the payment.
    const order = await placeOrder(store, { shippingAddress: { ...usAddress, state: undefined, city: 'London', postalCode: 'SW1A 1AA', country: 'GB' }, shippingOptionId: 'intl' })
    expect(order.addressReview).toBeNull()
    const batches: number[] = []
    const realBatch = db.batch.bind(db)
    db.batch = async (statements) => {
      batches.push(statements.length)
      return realBatch(statements)
    }
    const [paid] = await applyPaymentEvents(store, [
      { type: 'paid', orderId: order.id, provider: 'stripe', reference: 'pi_1', billingAddress: { country: 'US', postalCode: 'SW1A 1AA' } },
    ])
    db.batch = realBatch
    expect(paid!.payment.status).toBe('paid')
    expect(paid!.addressReview!.reasons.map((r) => r.code)).toEqual(['billing_country_mismatch', 'billing_postcode_mismatch'])
    // One batch carried the payment and the review: nothing can read the paid order before the review exists.
    const row = db.raw.prepare(`SELECT payment_status, address_review_json FROM orders WHERE id = ?`).get(order.id) as { payment_status: string; address_review_json: string }
    expect(row.payment_status).toBe('paid')
    expect(JSON.parse(row.address_review_json)).toMatchObject({ reasons: [{ code: 'billing_country_mismatch' }, { code: 'billing_postcode_mismatch' }], flagged_at: expect.any(String) })
    expect(batches[0]).toBeGreaterThan(1)

    const api = serializeOrder(paid!)
    expect(api.address_review).toEqual({
      reasons: [
        { code: 'billing_country_mismatch', message: "The payment's billing address is in United States, but the order ships to United Kingdom." },
        { code: 'billing_postcode_mismatch', message: expect.stringContaining('the buyer probably picked the wrong country') },
      ],
      flagged_at: paid!.addressReview!.flaggedAt,
    })
    const merchant = mail.sent.find((m) => m.to === 'owner@store.test')!
    expect(merchant.subject).toMatch(/^⚠ Check address: New order/)
    expect(merchant.text).toContain("⚠ Address needs review before shipping: The payment's billing address is in United States")
    expect(merchant.html).toContain('Address needs review before shipping')
  })

  it('stays null when the billing country matches, and when the processor gives none', async () => {
    const { store } = rig()
    await seed(store)
    const a = await placeOrder(store)
    const [paidA] = await applyPaymentEvents(store, [{ type: 'paid', orderId: a.id, provider: 'stripe', reference: 'pi_a', billingAddress: { country: 'US', postalCode: '10001' } }])
    expect(paidA!.addressReview).toBeNull()
    expect(serializeOrder(paidA!).address_review).toBeNull()
    const b = await placeOrder(store)
    const [paidB] = await applyPaymentEvents(store, [{ type: 'paid', orderId: b.id, provider: 'manual', reference: null }])
    expect(paidB!.addressReview).toBeNull()
  })

  it('renders no warning in the merchant email without a review', () => {
    const mailed = merchantNewOrderMail(fakeOrder(), { config, siteUrl: 'https://store.test' })
    expect(mailed.text).not.toContain('Address needs review')
  })
})

function fakeOrder() {
  const m = (amount: number) => ({ amount, currency: 'usd' })
  return {
    id: 'ord_1', number: '1001', status: 'paid' as const, currency: 'usd', subtotal: m(100), shipping: m(0), tax: m(0), discount: m(0), discountCode: null,
    partner: null, total: m(100), customer: { id: 'c', email: 'a@b.c', name: null, phone: null }, shippingAddress: {}, billingAddress: null, shippingMethod: null,
    lines: [], fulfillments: [], externalReference: null, notes: null, metadata: {}, accessKey: 'k', createdAt: '', updatedAt: '', paidAt: null, cancelledAt: null,
    payment: { status: 'paid' as const, provider: null, reference: null, methodLabel: null, paidAt: null, amountReceived: null, fee: null, net: null, transactionId: null, feeReportedAt: null, livemode: null },
  }
}

function validator(answer: (address: unknown) => Promise<Awaited<ReturnType<AddressValidator['validate']>>>, seen: unknown[] = []): AddressValidator {
  return { id: 'google', supports: (c) => c === 'US' || c === 'GB', validate: (a) => (seen.push(a), answer(a)) }
}

describe('server-side address validation', () => {
  it('flags an address Google cannot confirm, records it in metadata, and never refuses the order', async () => {
    const seen: unknown[] = []
    const { store } = rigWith(validator(async () => ({ provider: 'google', confirmed: false, problems: ['USPS cannot deliver to it'], otherCountry: null }), seen))
    await seed(store)
    const order = await placeOrder(store)
    expect(order.status).toBe('pending_payment')
    expect(order.addressReview!.reasons).toEqual([
      { code: 'address_unconfirmed', message: 'Google Address Validation could not confirm this address: USPS cannot deliver to it.' },
    ])
    expect(order.metadata).toMatchObject({ address_validation: 'unconfirmed', address_validation_notes: 'USPS cannot deliver to it' })
    // Only the address fields leave the store: no name, email or phone.
    expect(seen).toEqual([{ line1: '1 Analytical Way', line2: undefined, city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' }])
    // The billing reasons join it when the order is paid.
    const [paid] = await applyPaymentEvents(store, [{ type: 'paid', orderId: order.id, provider: 'stripe', reference: 'pi', billingAddress: { country: 'CA' } }])
    expect(paid!.addressReview!.reasons.map((r) => r.code)).toEqual(['address_unconfirmed', 'billing_country_mismatch'])
  })

  it('flags a different country Google is sure of', async () => {
    const { store } = rigWith(validator(async () => ({ provider: 'google', confirmed: false, problems: [], otherCountry: 'US' })))
    await seed(store)
    const order = await placeOrder(store, { shippingAddress: { ...usAddress, state: undefined, city: 'London', postalCode: 'SW1A 1AA', country: 'GB' }, shippingOptionId: 'intl' })
    expect(order.addressReview!.reasons[0]!.message).toBe(
      'Google Address Validation could not confirm this address: it places this address in United States, not United Kingdom.'
    )
  })

  it('fails open: an error or a timeout takes the order with no review', async () => {
    const { store } = rigWith(validator(async () => { throw new Error('timed out') }))
    await seed(store)
    const order = await placeOrder(store)
    expect(order.addressReview).toBeNull()
    expect(order.metadata.address_validation).toBe('unavailable')
  })

  it('skips countries the service does not cover, and confirmed addresses add nothing', async () => {
    const seen: unknown[] = []
    const { store } = rigWith({ id: 'google', supports: () => false, validate: async (a) => (seen.push(a), { provider: 'google', confirmed: true, problems: [], otherCountry: null }) })
    await seed(store)
    const order = await placeOrder(store)
    expect(seen).toEqual([])
    expect(order.metadata.address_validation).toBeUndefined()
    const ok = rigWith(validator(async () => ({ provider: 'google', confirmed: true, problems: [], otherCountry: null })))
    await seed(ok.store)
    const confirmed = await placeOrder(ok.store)
    expect(confirmed.addressReview).toBeNull()
    expect(confirmed.metadata.address_validation).toBe('confirmed')
  })
})

describe('Google Address Validation adapter', () => {
  it('sends only the address and reads the verdict', async () => {
    const calls: { url: string; body: unknown }[] = []
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ result: { verdict: { addressComplete: true }, address: { postalAddress: { regionCode: 'US' } }, uspsData: { dpvConfirmation: 'Y' } } }) }
    }
    const v = googleAddressValidation({ apiKey: 'k-1', fetch })
    expect(v.supports('gb')).toBe(true)
    expect(v.supports('GE')).toBe(false)
    expect(await v.validate({ line1: '1 Way', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' })).toEqual({ provider: 'google', confirmed: true, problems: [], otherCountry: null })
    expect(calls[0]!.url).toBe('https://addressvalidation.googleapis.com/v1:validateAddress?key=k-1')
    expect(calls[0]!.body).toEqual({
      address: { regionCode: 'US', addressLines: ['1 Way'], locality: 'Austin', administrativeArea: 'TX', postalCode: '78701' },
      enableUspsCass: true,
    })
  })

  it('times out', async () => {
    const fetch: FetchLike = () => new Promise(() => {})
    await expect(googleAddressValidation({ apiKey: 'k', fetch, timeoutMs: 20 }).validate({ line1: 'x', country: 'GB' })).rejects.toThrow(/timed out/)
  })

  it('throws on an HTTP error, so the store fails open', async () => {
    const fetch: FetchLike = async () => ({ ok: false, status: 403, json: async () => ({}) })
    await expect(googleAddressValidation({ apiKey: 'k', fetch }).validate({ line1: 'x', country: 'GB' })).rejects.toThrow(/403/)
  })

  it('reads incomplete, undeliverable, suspicious and corrected components', () => {
    const r = interpretGoogleValidation(
      {
        result: {
          verdict: { addressComplete: false, possibleNextAction: 'FIX' },
          address: {
            postalAddress: { regionCode: 'GB' },
            missingComponentTypes: ['postal_code'],
            addressComponents: [
              { componentType: 'administrative_area_level_1', confirmationLevel: 'UNCONFIRMED_AND_SUSPICIOUS', componentName: { text: 'Georgia' } },
              { componentType: 'locality', replaced: true, componentName: { text: 'Bryn' } },
              { componentType: 'country', confirmationLevel: 'CONFIRMED', componentName: { text: 'United Kingdom' } },
            ],
          },
        },
      },
      'GB'
    )
    expect(r.confirmed).toBe(false)
    expect(r.otherCountry).toBeNull()
    expect(r.problems).toEqual([
      'the address is incomplete (no postal code)',
      'it may not be deliverable as entered',
      'the state or region looks wrong',
      'the city does not match the rest of the address (Google suggests "Bryn")',
    ])
    expect(validationReviewReasons(r, { country: 'GB' })[0]!.code).toBe('address_unconfirmed')
  })

  it('trusts a USPS-confirmed address Google would accept, even when it is not marked complete', () => {
    // Google's answer for VLD4212: "201 College Blvd E Unit 10" with "Unit 10" again on line 2.
    const answer = (dpvConfirmation: string, possibleNextAction: string, missingComponentTypes?: string[]) => ({
      result: {
        verdict: { hasUnconfirmedComponents: true, hasInferredComponents: true, possibleNextAction },
        address: {
          postalAddress: { regionCode: 'US' },
          unconfirmedComponentTypes: ['subpremise', 'route'],
          ...(missingComponentTypes ? { missingComponentTypes } : {}),
          addressComponents: [{ componentType: 'country', confirmationLevel: 'CONFIRMED' }],
        },
        uspsData: { dpvConfirmation },
      },
    })
    expect(interpretGoogleValidation(answer('Y', 'ACCEPT'), 'US')).toEqual({ provider: 'google', confirmed: true, problems: [], otherCountry: null })
    expect(interpretGoogleValidation(answer('Y', 'CONFIRM'), 'US').problems).toEqual(['the address is incomplete'])
    expect(interpretGoogleValidation(answer('S', 'ACCEPT'), 'US').problems).toEqual(['the address is incomplete'])
    expect(interpretGoogleValidation(answer('Y', 'ACCEPT', ['postal_code']), 'US').problems).toEqual(['the address is incomplete (no postal code)'])
  })

  it('names another country only when Google confirmed it', () => {
    const answer = (level: string) => ({
      result: { verdict: { addressComplete: true }, address: { postalAddress: { regionCode: 'US' }, addressComponents: [{ componentType: 'country', confirmationLevel: level }] } },
    })
    expect(interpretGoogleValidation(answer('CONFIRMED'), 'GB').otherCountry).toBe('US')
    expect(interpretGoogleValidation(answer('UNCONFIRMED_BUT_PLAUSIBLE'), 'GB').otherCountry).toBeNull()
    expect(() => interpretGoogleValidation({}, 'GB')).toThrow()
  })
})

/** The test rig's database, clock and mail, with an address validator. */
function rigWith(addressValidator: AddressValidator) {
  const r = rig()
  const store = createStore({ db: r.db, config, env: r.env, mail: r.mail, clock: () => (r.clock.tick(1), r.clock.now), catalogCacheTtlMs: 0, log: () => {}, addressValidator })
  return { ...r, store }
}
