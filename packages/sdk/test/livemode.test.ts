import { describe, expect, it } from 'vitest'
import type Stripe from 'stripe'
import { handleStoreApi } from '../src/api'
import {
  applyPaymentEvents, isLiveHost, liveCheckoutProblems, liveHosts, redactKeys, stripeKeyAccount, stripeKeyMode, stripeKeyProblems, type PaymentAdapter,
} from '../src/payments'
import { serializeOrder } from '../src/api/serialize'
import { eventsFromStripe, stripeAccountMode } from '../src/payments/stripe'
import { paypalPayments } from '../src/payments/paypal'
import { placeOrder, rig, seed } from './helpers'

// Fake keys are assembled at runtime so no literal in the repo looks like a real Stripe key to a secret scanner.
const ACCT_A = '1AbCdEfGhIjKlMnO'
const ACCT_B = '1ZyXwVuTsRqPoNmL'
const key = (kind: 'sk' | 'rk' | 'pk', mode: 'live' | 'test', acct = ACCT_A) => [kind, mode, `5${acct}${'x'.repeat(80)}`].join('_')

describe('stripe key mode and account', () => {
  it('reads the mode from the prefix and the account the key embeds', () => {
    expect(stripeKeyMode(key('sk', 'live'))).toBe('live')
    expect(stripeKeyMode(key('rk', 'test'))).toBe('test')
    expect(stripeKeyMode(key('pk', 'live'))).toBe('live')
    expect(stripeKeyMode('whsec_abc')).toBeNull()
    expect(stripeKeyMode(undefined)).toBeNull()
    expect(stripeKeyAccount(key('sk', 'live'))).toBe(`acct_${ACCT_A}`)
    // An older key carries no account: the check is skipped, never guessed.
    expect(stripeKeyAccount(['sk', 'test', '4eC39HqLyjWDarjtT1zdp7dc'].join('_'))).toBeNull()
  })

  it('passes a matching pair of live keys', () => {
    expect(stripeKeyProblems({ secretKey: key('sk', 'live'), publishableKey: key('pk', 'live'), expect: 'live', apiAccountId: `acct_${ACCT_A}`, apiLivemode: true })).toEqual([])
    expect(stripeKeyProblems({ secretKey: key('rk', 'live'), expect: 'live' })).toEqual([])
  })

  it('refuses a test key where live is needed — the verticallambodoors incident', () => {
    const problems = stripeKeyProblems({ secretKey: key('sk', 'test'), expect: 'live' })
    expect(problems).toEqual(['STRIPE_SECRET_KEY is a test-mode key; this host needs a live-mode key'])
  })

  it('refuses mismatched modes, mismatched accounts, and an API that answers in the wrong mode', () => {
    expect(stripeKeyProblems({ secretKey: key('sk', 'live'), publishableKey: key('pk', 'test'), expect: 'live' })).toContain(
      'STRIPE_PUBLISHABLE_KEY is test-mode but STRIPE_SECRET_KEY is live-mode'
    )
    expect(stripeKeyProblems({ secretKey: key('sk', 'live'), publishableKey: key('pk', 'live', ACCT_B), expect: 'live' })).toContain(
      `STRIPE_PUBLISHABLE_KEY belongs to acct_${ACCT_B} but STRIPE_SECRET_KEY belongs to acct_${ACCT_A}`
    )
    expect(stripeKeyProblems({ secretKey: key('sk', 'live'), expect: 'live', apiLivemode: false })).toContain(
      'Stripe answered in test mode for STRIPE_SECRET_KEY; this host needs live mode'
    )
    expect(stripeKeyProblems({ secretKey: key('sk', 'live'), expect: 'live', apiAccountId: `acct_${ACCT_B}` })).toContain(
      `STRIPE_SECRET_KEY embeds acct_${ACCT_A} but Stripe reports acct_${ACCT_B}`
    )
    expect(stripeKeyProblems({ secretKey: key('pk', 'live'), expect: 'live' })).toContain('STRIPE_SECRET_KEY is not a Stripe secret or restricted key (sk_/rk_)')
    expect(stripeKeyProblems({ secretKey: '', expect: 'live' })).toEqual(['STRIPE_SECRET_KEY is not set'])
  })

  it('never puts a key value in a message', () => {
    const secret = key('sk', 'test')
    const publishable = key('pk', 'live', ACCT_B)
    const text = stripeKeyProblems({ secretKey: secret, publishableKey: publishable, expect: 'live', apiLivemode: false }).join('\n')
    expect(text).not.toContain(secret)
    expect(text).not.toContain(publishable)
    expect(text).not.toContain('x'.repeat(20))
  })

  it('a staging host may hold test keys but must not hold live ones', () => {
    expect(stripeKeyProblems({ secretKey: key('sk', 'test'), expect: 'test' })).toEqual([])
    expect(stripeKeyProblems({ secretKey: key('sk', 'live'), expect: 'test' })).toEqual(['STRIPE_SECRET_KEY is a live-mode key; this host needs a test-mode key'])
  })
})

describe('live hosts', () => {
  const hosts = liveHosts({ canonicalHost: 'www.example.com', siteUrl: 'https://www.example.com', configUrl: 'https://example.com' })

  it('the canonical host, the site URL and the config URL, each with its www / apex sibling', () => {
    expect(hosts.sort()).toEqual(['example.com', 'www.example.com'])
  })

  it('a request on the live domain is live; staging, workers.dev, localhost and previews are not', () => {
    expect(isLiveHost('www.example.com', hosts)).toBe(true)
    expect(isLiveHost('EXAMPLE.com', hosts)).toBe(true)
    expect(isLiveHost('new.example.com', hosts)).toBe(false)
    expect(isLiveHost('my-store.acct.workers.dev', hosts)).toBe(false)
    expect(isLiveHost('localhost', hosts)).toBe(false)
    expect(isLiveHost('www.example.com', hosts, true)).toBe(false)
    expect(liveHosts({ siteUrl: 'http://localhost:4321', configUrl: 'not a url' })).toEqual([])
  })

  it('judges only the processor the buyer pays with', () => {
    expect(liveCheckoutProblems({ provider: 'stripe', stripeSecretKey: key('sk', 'test') })).toHaveLength(1)
    expect(liveCheckoutProblems({ provider: 'paypal', paypalEnv: 'sandbox', stripeSecretKey: key('sk', 'live') })).toEqual([
      'PAYPAL_ENV is "sandbox"; the live host needs PAYPAL_ENV=live',
    ])
    expect(liveCheckoutProblems({ provider: 'paypal', paypalEnv: 'live', stripeSecretKey: key('sk', 'test') })).toEqual([])
    expect(liveCheckoutProblems({ provider: 'manual' })).toEqual([])
  })
})

const event = (livemode: boolean | undefined, orderId: string): Stripe.Event =>
  ({
    id: 'evt_1',
    type: 'checkout.session.completed',
    ...(livemode === undefined ? {} : { livemode }),
    data: {
      object: {
        id: 'cs_1',
        object: 'checkout.session',
        client_reference_id: orderId,
        metadata: { order_id: orderId },
        payment_status: 'paid',
        payment_intent: 'pi_1',
        currency: 'usd',
        amount_total: null,
        total_details: null,
        payment_method_types: ['card'],
        ...(livemode === undefined ? {} : { livemode }),
      },
    },
  }) as unknown as Stripe.Event

describe('payment.livemode on the order', () => {
  it('a test-mode Stripe payment is recorded as livemode false and served on the Store API', async () => {
    const { store } = rig()
    await seed(store)
    const order = await placeOrder(store)
    const [paid] = await applyPaymentEvents(store, eventsFromStripe(event(false, order.id)))
    expect(paid!.payment).toMatchObject({ status: 'paid', livemode: false })
    expect(serializeOrder(paid!).payment.livemode).toBe(false)
  })

  it('a live payment reads true; a payment whose processor did not say reads null, never false', async () => {
    const { store } = rig()
    await seed(store)
    const live = await placeOrder(store)
    const [a] = await applyPaymentEvents(store, eventsFromStripe(event(true, live.id)))
    expect(a!.payment.livemode).toBe(true)
    const unknown = await placeOrder(store)
    const [b] = await applyPaymentEvents(store, [{ type: 'paid', orderId: unknown.id, provider: 'manual', reference: null }])
    expect(b!.payment.livemode).toBeNull()
    expect(serializeOrder(b!).payment.livemode).toBeNull()
    expect(serializeOrder(await placeOrder(store)).payment.livemode).toBeNull()
  })

  it('PayPal stamps live for PAYPAL_ENV=live and false for the sandbox', async () => {
    expect(await paypalPayments({ clientId: 'c', clientSecret: 's', webhookId: 'w', environment: 'live' }).mode!()).toEqual({ provider: 'paypal', livemode: true, accountId: null })
    expect((await paypalPayments({ clientId: 'c', clientSecret: 's', webhookId: 'w', environment: 'sandbox' }).mode!()).livemode).toBe(false)
  })
})

describe('stripeAccountMode', () => {
  it('reports the balance livemode and the account id', async () => {
    const stripe = { balance: { retrieve: async () => ({ livemode: false }) }, accounts: { retrieve: async () => ({ id: `acct_${ACCT_A}` }) } } as unknown as Stripe
    expect(await stripeAccountMode(stripe)).toEqual({ provider: 'stripe', livemode: false, accountId: `acct_${ACCT_A}` })
  })

  it('a restricted key without Account read still reports the mode', async () => {
    const stripe = {
      balance: { retrieve: async () => ({ livemode: true }) },
      accounts: { retrieve: async () => Promise.reject(new Error('permission')) },
    } as unknown as Stripe
    expect(await stripeAccountMode(stripe)).toEqual({ provider: 'stripe', livemode: true, accountId: null })
  })

  it('never throws: an unreachable Stripe is livemode null with the reason, the key Stripe echoes redacted', async () => {
    const masked = ['sk', 'test', '*'.repeat(40) + 'wxyz'].join('_')
    const stripe = { balance: { retrieve: async () => Promise.reject(new Error(`Invalid API Key provided: ${masked}`)) }, accounts: { retrieve: async () => Promise.reject(new Error('x')) } } as unknown as Stripe
    expect(await stripeAccountMode(stripe)).toEqual({ provider: 'stripe', livemode: null, accountId: null, error: 'balance: Invalid API Key provided: sk_test_[redacted]' })
  })

  it('redactKeys keeps only the prefix of anything key-shaped', () => {
    expect(redactKeys(`a ${key('sk', 'live')} b ${key('pk', 'test')} whsec_abc123`)).toBe('a sk_live_[redacted] b pk_test_[redacted] whsec_[redacted]')
  })
})

describe('GET /health payments', () => {
  const KEY = 'k'.repeat(64)
  const health = async (payments: PaymentAdapter[]) => {
    const { store } = rig()
    const res = await handleStoreApi(new Request('https://store.test/api/store/v1/health', { headers: { authorization: `Bearer ${KEY}` } }), { store, apiKey: KEY, payments: () => payments })
    return (await res.json()) as { data: { payments: Record<string, unknown> } }
  }
  const adapter = (id: string, mode?: PaymentAdapter['mode']): PaymentAdapter => ({ id, label: id, start: async () => ({ kind: 'instructions', html: '' }), handleWebhook: async () => [], ...(mode ? { mode } : {}) })

  it('reports each processor that can tell its mode and account; others are left out', async () => {
    const body = await health([
      adapter('stripe', async () => ({ provider: 'stripe', livemode: false, accountId: `acct_${ACCT_A}` })),
      adapter('manual'),
    ])
    expect(body.data.payments).toEqual({ stripe: { livemode: false, account_id: `acct_${ACCT_A}` } })
  })

  it('a processor that throws reads livemode null with the error, and health still answers', async () => {
    const body = await health([adapter('stripe', async () => Promise.reject(new Error('boom')))])
    expect(body.data.payments).toEqual({ stripe: { livemode: null, account_id: null, error: 'boom' } })
  })
})
