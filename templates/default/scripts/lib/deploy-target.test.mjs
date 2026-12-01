/**
 * npm run test:scripts (node --test scripts/lib/*.test.mjs) — the deploy checks' decisions, without wrangler,
 * Stripe or the network: those are injected. Needs the SDK built (`npm run build` in the kit).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { stripeKeyProblems } from '@skuio/storefront/payments'
import { deployTarget, parseJsonc, paymentsVerdict, requiredSecrets, routeHost, targetEnv } from './deploy-target.mjs'

// Assembled at runtime so nothing in the repo looks like a real Stripe key to a secret scanner.
const ACCT = '1AbCdEfGhIjKlMnO'
const key = (kind, mode, acct = ACCT) => [kind, mode, `5${acct}${'x'.repeat(80)}`].join('_')

const PROD_WRANGLER = `{
  // production
  "name": "lambo",
  "routes": [
    { "pattern": "www.lambo.example", "custom_domain": true },
    { "pattern": "lambo.example/*", "zone_name": "lambo.example" }, // trailing comma next
  ],
  "d1_databases": [{ "binding": "DB", "database_name": "lambo", "database_id": "p" }],
  "env": {
    "staging": {
      "name": "lambo-staging",
      "vars": { "STORE_PREVIEW": "1" },
      "routes": [{ "pattern": "new.lambo.example", "custom_domain": true }],
      "d1_databases": [{ "binding": "DB", "database_name": "lambo-staging", "database_id": "s" }]
    }
  }
}`

function store(wrangler = PROD_WRANGLER) {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-target-'))
  writeFileSync(join(dir, 'wrangler.jsonc'), wrangler)
  return dir
}

const fullSecrets = (over = {}) => ({
  SESSION_SECRET: 's',
  PUBLIC_SITE_URL: 'https://www.lambo.example',
  PAYMENT_PROVIDER: 'stripe',
  STRIPE_SECRET_KEY: key('sk', 'live'),
  STRIPE_WEBHOOK_SECRET: 'whsec_x',
  MAIL_PROVIDER: 'cloudflare',
  MAIL_FROM: 'orders@lambo.example',
  ...over,
})

const io = (over = {}) => ({
  secrets: fullSecrets(),
  secretsFileName: '.prod-secrets.json',
  stripeKeyProblems,
  workerSecretNames: () => Object.keys(fullSecrets()),
  probe: async (k) => ({ livemode: k.startsWith('sk_live') || k.startsWith('rk_live'), accountId: `acct_${ACCT}` }),
  health: async () => ({ status: 200, body: { ok: true, payments: { stripe: { livemode: true } } } }),
  resolve: (name, secrets) => secrets?.[name] ?? null,
  ...over,
})

describe('wrangler config', () => {
  it('parses JSONC with comments, trailing commas and URLs inside strings', () => {
    assert.deepEqual(parseJsonc('{ "a": "https://x.example//y", /* c */ "b": [1,], // d\n }'), { a: 'https://x.example//y', b: [1] })
  })

  it('reads route hosts from patterns and custom domains', () => {
    assert.equal(routeHost({ pattern: 'www.example.com/*', zone_name: 'example.com' }), 'www.example.com')
    assert.equal(routeHost('example.com/*'), 'example.com')
    assert.equal(routeHost({ pattern: 'new.example.com', custom_domain: true }), 'new.example.com')
  })

  it('production and staging are separate Workers with their own routes, database and secrets file', () => {
    const dir = store()
    const prod = deployTarget(dir, null)
    const staging = deployTarget(dir, 'staging')
    assert.equal(prod.name, 'lambo')
    assert.deepEqual(prod.realHosts, ['www.lambo.example', 'lambo.example'])
    assert.equal(prod.d1.database_name, 'lambo')
    assert.ok(prod.secretsFile.endsWith('.prod-secrets.json'))
    assert.equal(staging.name, 'lambo-staging')
    assert.deepEqual(staging.realHosts, ['new.lambo.example'])
    assert.equal(staging.d1.database_name, 'lambo-staging')
    assert.equal(staging.vars.STORE_PREVIEW, '1')
    assert.ok(staging.secretsFile.endsWith('.staging-secrets.json'))
    assert.deepEqual(staging.wranglerArgs, ['--env', 'staging'])
    assert.throws(() => deployTarget(dir, 'qa'), /no env.qa/)
  })

  it('the template ships a staging Worker distinct from production', () => {
    const t = deployTarget(new URL('../..', import.meta.url).pathname, 'staging')
    assert.equal(t.name, 'my-store-staging')
    assert.equal(t.vars.STORE_PREVIEW, '1')
    assert.notEqual(t.d1.database_name, deployTarget(new URL('../..', import.meta.url).pathname, null).d1.database_name)
  })

  it('--env, --env=, CLOUDFLARE_ENV; production is null', () => {
    assert.equal(targetEnv(['--env', 'staging']), 'staging')
    assert.equal(targetEnv(['--env=staging']), 'staging')
    assert.equal(targetEnv(['--env', 'production']), null)
    assert.equal(targetEnv([]), process.env.CLOUDFLARE_ENV && process.env.CLOUDFLARE_ENV !== 'production' ? process.env.CLOUDFLARE_ENV : null)
  })
})

describe('required production secrets', () => {
  it('follow the payment and mail providers', () => {
    const { required, problems } = requiredSecrets(fullSecrets({ PAYMENT_PROVIDER: 'stripe,paypal', MAIL_PROVIDER: 'sendgrid' }), { production: true })
    for (const k of ['SESSION_SECRET', 'PUBLIC_SITE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'PAYPAL_CLIENT_ID', 'PAYPAL_ENV', 'SENDGRID_API_KEY']) assert.ok(required.includes(k), k)
    assert.deepEqual(problems, [])
  })

  it('production refuses console mail, a PayPal sandbox and the preview flag', () => {
    const { problems } = requiredSecrets(fullSecrets({ MAIL_PROVIDER: 'console', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', STORE_PREVIEW: '1' }), { production: true })
    assert.equal(problems.length, 3)
  })
})

describe('predeploy payments verdict', () => {
  const prod = () => deployTarget(store(), null)

  it('a routed production Worker with live keys, every secret, and a live running Worker passes', async () => {
    const v = await paymentsVerdict(prod(), io())
    assert.deepEqual(v.problems, [])
    assert.equal(v.routed, true)
  })

  it('the incident: a routed production Worker on a Stripe test key fails, by prefix and by API', async () => {
    const v = await paymentsVerdict(prod(), io({ secrets: fullSecrets({ STRIPE_SECRET_KEY: key('sk', 'test') }) }))
    assert.ok(v.problems.some((p) => p.includes('test-mode key; this host needs a live-mode key')))
    assert.ok(v.problems.some((p) => p.includes('Stripe answered in test mode')))
    assert.ok(!v.problems.join('\n').includes(key('sk', 'test')), 'never prints the key')
  })

  it('fails when the Worker already on the domain answers test mode, even if the file is right', async () => {
    const v = await paymentsVerdict(prod(), io({ health: async () => ({ status: 503, body: { ok: false, payments: { stripe: { livemode: false } } } }) }))
    assert.ok(v.problems.some((p) => p.includes('answers Stripe TEST mode')))
  })

  it('fails on missing secrets in the file and on the Worker, and on a missing secrets file', async () => {
    const { STRIPE_WEBHOOK_SECRET: _, ...partial } = fullSecrets()
    const v = await paymentsVerdict(prod(), io({ secrets: partial, workerSecretNames: () => ['SESSION_SECRET'] }))
    assert.ok(v.problems.some((p) => p.includes('missing required production secrets: STRIPE_WEBHOOK_SECRET')))
    assert.ok(v.problems.some((p) => p.includes('has no') && p.includes('PUBLIC_SITE_URL')))
    const none = await paymentsVerdict(prod(), io({ secrets: null }))
    assert.match(none.problems[0], /does not exist/)
  })

  it('fails closed when Stripe cannot be asked or the key cannot be read', async () => {
    const down = await paymentsVerdict(prod(), io({ probe: async () => Promise.reject(new Error('timeout')) }))
    assert.ok(down.problems.some((p) => p.includes('could not ask Stripe')))
    const unreadable = await paymentsVerdict(prod(), io({ resolve: () => null }))
    assert.ok(unreadable.problems.some((p) => p.includes('could not be read')))
  })

  it('"@worker" counts as present but is never readable; a Stripe key cannot be "@worker"', async () => {
    const declared = await paymentsVerdict(prod(), io({ secrets: fullSecrets({ SESSION_SECRET: '@worker', STRIPE_WEBHOOK_SECRET: '@worker' }), resolve: undefined }))
    assert.deepEqual(declared.problems.filter((p) => p.includes('SESSION_SECRET') || p.includes('WEBHOOK')), [])
    const stripe = await paymentsVerdict(prod(), io({ secrets: fullSecrets({ STRIPE_SECRET_KEY: '@worker' }), resolve: undefined }))
    assert.ok(stripe.problems.some((p) => p.includes('STRIPE_SECRET_KEY is "@worker"')))
    const mailUnknown = requiredSecrets(fullSecrets({ MAIL_PROVIDER: '@worker', PAYMENT_PROVIDER: 'stripe,paypal', PAYPAL_ENV: '@worker' }), { production: true })
    assert.deepEqual(mailUnknown.problems, [])
    const absent = await paymentsVerdict(prod(), io({ secrets: fullSecrets({ SESSION_SECRET: '@worker' }), workerSecretNames: () => Object.keys(fullSecrets()).filter((k) => k !== 'SESSION_SECRET') }))
    assert.ok(absent.problems.some((p) => p.includes('has no SESSION_SECRET')))
  })

  it("a staging env without its own routes inherits production's, and is refused", async () => {
    const noRoutes = PROD_WRANGLER.replace(/"routes": \[\{ "pattern": "new\.lambo\.example", "custom_domain": true \}\],\n/, '')
    const staging = deployTarget(store(noRoutes), 'staging')
    assert.equal(staging.inheritedRoutes, true)
    assert.deepEqual(staging.hosts, ['www.lambo.example', 'lambo.example'])
    const v = await paymentsVerdict(staging, io({ secrets: { ...fullSecrets({ STRIPE_SECRET_KEY: key('sk', 'test') }), MAIL_PROVIDER: 'console' } }))
    assert.ok(v.problems.some((p) => p.includes('declares no "routes"')))
    const shared = deployTarget(store(PROD_WRANGLER.replace('"pattern": "new.lambo.example"', '"pattern": "www.lambo.example"')), 'staging')
    const v2 = await paymentsVerdict(shared, io({ secrets: { ...fullSecrets({ STRIPE_SECRET_KEY: key('sk', 'test') }), MAIL_PROVIDER: 'console' } }))
    assert.ok(v2.problems.some((p) => p.includes('share www.lambo.example')))
  })

  it('the staging Worker must hold test keys only', async () => {
    const staging = deployTarget(store(), 'staging')
    const testKeys = { ...fullSecrets({ STRIPE_SECRET_KEY: key('sk', 'test') }), MAIL_PROVIDER: 'console' }
    assert.deepEqual((await paymentsVerdict(staging, io({ secrets: testKeys }))).problems, [])
    const live = await paymentsVerdict(staging, io({ secrets: fullSecrets() }))
    assert.ok(live.problems.some((p) => p.includes('live-mode key; this host needs a test-mode key')))
  })

  it('a production Worker not routed yet may deploy with consistent keys (before launch)', async () => {
    const unrouted = deployTarget(store(PROD_WRANGLER.replace(/"routes": \[[\s\S]*?\],\n  "d1/, '"d1')), null)
    assert.deepEqual(unrouted.realHosts, [])
    const v = await paymentsVerdict(unrouted, io({ secrets: fullSecrets({ STRIPE_SECRET_KEY: key('sk', 'test') }) }))
    assert.deepEqual(v.problems, [])
  })
})
