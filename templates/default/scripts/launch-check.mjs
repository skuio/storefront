#!/usr/bin/env node
/**
 * The go-live gate (SKU-9165): run it before the live domain is routed to the production Worker,
 * and again before every cutover. Each line is checked by this script, not ticked by hand.
 *
 *   npm run launch:check -- --url https://<worker>.<account>.workers.dev
 *   npm run launch:check -- --url … --record       # also write docs/launch-check.json (no secrets)
 *
 *   1. The production Worker is not a preview: STORE_PREVIEW unset, staging is a separate Worker.
 *   2. Every required production secret is in .prod-secrets.json and set on the production Worker.
 *   3. The live key is verified by Stripe's API: GET /v1/balance answers livemode true; the publishable
 *      key is live and of the same account. PayPal: PAYPAL_ENV=live.
 *   4. The running production Worker (at --url, or its routed host) reports live payments on /api/health.
 *   5. A real-card order: the production database holds an order paid in LIVE mode through each live
 *      processor the store offers, with a SUCCEEDED refund (made through SKU.io or the processor).
 *   6. When the store is connected to SKU.io, that order reached it (SKU.io stamped external_reference).
 *
 * Exit 0 only when every check passes. Place the real-card order on the production Worker's
 * workers.dev URL (checkout takes live keys there), refund it, then run this, then switch the domain.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  deployTarget, fetchHealth, npx, readSecretsFile, readWranglerConfig, requiredSecrets, resolveSecret, stripeProbe, workerSecretNames, wranglerEnv,
} from './lib/deploy-target.mjs'

const argv = process.argv.slice(2)
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)
const results = []
const check = (name, pass, detail) => {
  results.push({ check: name, pass, detail })
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const t = deployTarget(root, null)
if (!t) {
  console.error('launch-check: no wrangler.jsonc; on another host walk .claude/skills/launch by hand')
  process.exit(1)
}
const secrets = readSecretsFile(t.secretsFile) ?? {}
const req = requiredSecrets(secrets, { production: true })

// 1. not a preview; staging separate
const staging = readWranglerConfig(root).config.env?.staging
check('production Worker is not a preview', t.vars.STORE_PREVIEW !== '1' && secrets.STORE_PREVIEW !== '1', t.vars.STORE_PREVIEW === '1' ? 'STORE_PREVIEW=1 in production vars' : '')
check('staging is a separate Worker', !!staging && (staging.name ?? `${t.name}-staging`) !== t.name, staging ? `env.staging → "${staging.name ?? `${t.name}-staging`}"` : 'wrangler.jsonc has no env.staging')
// No env.staging yet (a store from before the two-Worker layout): the check above already failed; nothing to compare.
const stagingHosts = staging ? deployTarget(root, 'staging').realHosts : []
const shared = t.realHosts.filter((h) => stagingHosts.includes(h))
if (shared.length) check('production and staging share no route', false, shared.join(', '))

// 2. secrets present
const missingFile = req.required.filter((k) => !(k in secrets) && !process.env[k])
check('required production secrets are in .prod-secrets.json', missingFile.length === 0 && req.problems.length === 0, [missingFile.length ? `missing ${missingFile.join(', ')}` : '', ...req.problems].filter(Boolean).join('; '))
try {
  const names = workerSecretNames(root, t)
  const absent = req.required.filter((k) => !names.includes(k) && !(k in t.vars))
  check(`required secrets are set on the production Worker "${t.name}"`, absent.length === 0, absent.length ? `absent: ${absent.join(', ')} (npm run secrets:push)` : '')
} catch (e) {
  check(`required secrets are set on the production Worker "${t.name}"`, false, `wrangler secret list failed: ${(e.stderr ?? e.message ?? '').toString().trim().split('\n').pop()}`)
}

// 3. live keys by API
const require = createRequire(join(root, 'package.json'))
const sdkDir = dirname(require.resolve('@skuio/storefront/package.json'))
const sdkPkg = require('@skuio/storefront/package.json')
const { stripeKeyProblems } = await import(pathToFileURL(join(sdkDir, sdkPkg.exports['./payments'].import)).href)
const live = req.providers.filter((p) => p === 'stripe' || p === 'paypal')
if (req.providers.includes('stripe')) {
  const secretKey = resolveSecret('STRIPE_SECRET_KEY', secrets)
  const publishableKey = resolveSecret('STRIPE_PUBLISHABLE_KEY', secrets)
  if (!secretKey) check('Stripe live key verified by API', false, 'STRIPE_SECRET_KEY could not be read from the env or .prod-secrets.json (op:// reference)')
  else {
    try {
      const probe = await stripeProbe(secretKey)
      const problems = stripeKeyProblems({ secretKey, publishableKey, expect: 'live', apiLivemode: probe.livemode, apiAccountId: probe.accountId })
      check('Stripe live key verified by API', problems.length === 0, problems.length ? problems.join('; ') : `livemode true${probe.accountId ? `, ${probe.accountId}` : ''}`)
    } catch (e) {
      check('Stripe live key verified by API', false, e.message)
    }
  }
}
if (req.providers.includes('paypal')) check('PayPal is live', (process.env.PAYPAL_ENV ?? secrets.PAYPAL_ENV) === 'live', `PAYPAL_ENV=${process.env.PAYPAL_ENV ?? secrets.PAYPAL_ENV ?? 'unset'}`)

// 4. the running Worker agrees, on every host it serves (or --url before the domain is routed)
const url = flag('--url')
const hosts = url ? [new URL(url).hostname] : t.realHosts
if (!hosts.length) check('the running production Worker reports live payments', false, 'pass --url https://<worker>.<account>.workers.dev (the domain is not routed yet)')
for (const host of hosts) {
  const h = await fetchHealth(host)
  const stripe = h?.body?.payments?.stripe
  const fine = !!h && h.body?.ok !== false && (!req.providers.includes('stripe') || stripe?.livemode === true)
  check(`the running production Worker reports live payments on ${host}`, fine, h ? `${stripe ? `stripe.livemode=${stripe.livemode}${stripe.account_id ? ` ${stripe.account_id}` : ''}` : 'no stripe'}${h.body?.problems?.length ? `; ${h.body.problems.join('; ')}` : ''}` : `${host}/api/health did not answer (deploy the health block)`)
}

// 5 + 6. a real order, refunded, that reached SKU.io
const d1 = (sql) => {
  const out = execFileSync(npx, ['wrangler', 'd1', 'execute', 'DB', '--remote', '--json', '--command', sql], { cwd: root, env: wranglerEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return JSON.parse(out).flatMap((r) => r.results ?? [])
}
try {
  for (const provider of live) {
    const rows = d1(
      `SELECT o.number, o.external_reference FROM orders o WHERE o.payment_provider = '${provider}' AND o.payment_livemode = 1 AND EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_id = o.id AND r.status = 'succeeded') ORDER BY o.paid_at DESC LIMIT 1`
    )
    check(`a real ${provider} order was paid in live mode and refunded`, rows.length > 0, rows.length ? `order ${rows[0].number}` : `none in the production database: buy the cheapest product with a real ${provider === 'stripe' ? 'card' : 'PayPal account'} at ${url ?? 'the workers.dev URL'}, then refund it`)
    const connected = d1('SELECT COUNT(*) AS n FROM connections WHERE revoked_at IS NULL AND key_hash IS NOT NULL')[0]?.n > 0
    if (rows.length && connected) check(`order ${rows[0].number} reached SKU.io`, !!rows[0].external_reference, rows[0].external_reference ? `SKU.io ${rows[0].external_reference}` : 'no external_reference: SKU.io has not created its sales order yet')
  }
} catch (e) {
  check('the production database answers', false, (e.stderr ?? e.message ?? '').toString().trim().split('\n').pop())
}

const passed = results.every((r) => r.pass)
if (argv.includes('--record')) {
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', 'launch-check.json'), JSON.stringify({ worker: t.name, checked_at: new Date().toISOString(), passed, results }, null, 2) + '\n')
  console.log('launch-check: wrote docs/launch-check.json')
}
console.log(passed ? '\nlaunch-check: ✓ every check passed — the live domain may be routed to the production Worker' : '\nlaunch-check: ✗ do NOT route the live domain yet')
process.exit(passed ? 0 : 1)
