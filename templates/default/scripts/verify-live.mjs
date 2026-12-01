#!/usr/bin/env node
/**
 * After a deploy (npm runs it as `postdeploy`): ask the Worker itself, on every host it is routed on,
 * whether its payments are fit — GET https://<host>/api/health, retried while new secrets propagate.
 * Predeploy checks the secrets file; this checks what the running Worker actually holds (SKU-9165).
 *
 *   node scripts/verify-live.mjs                     # production Worker's routed hosts
 *   node scripts/verify-live.mjs --env staging       # staging Worker's hosts (must answer test mode)
 *   node scripts/verify-live.mjs --url https://my-store.acct.workers.dev   # a host that is not routed yet
 *   --wait <seconds>   how long to keep retrying (default 90)
 *
 * Exits 1 when any host answers ok:false, or (production) Stripe livemode is not true.
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deployTarget, fetchHealth } from './lib/deploy-target.mjs'

const argv = process.argv.slice(2)
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)
const t = deployTarget(root)
const urlFlag = flag('--url')
const hosts = urlFlag ? [new URL(urlFlag).hostname] : (t?.realHosts ?? [])
if (!hosts.length) {
  console.log('verify-live: the Worker is not routed on a real domain yet; nothing to check (pass --url to check its workers.dev URL)')
  process.exit(0)
}
const waitMs = Number(flag('--wait') ?? 90) * 1000
const production = !t || t.production

const verdict = (h) => {
  if (!h) return { done: false, why: 'no JSON answer from /api/health' }
  const stripe = h.body?.payments?.stripe
  if (h.body?.ok === false) return { done: false, why: (h.body.problems ?? []).join('; ') || `HTTP ${h.status}` }
  if (stripe && production && stripe.livemode !== true) return { done: false, why: `Stripe livemode is ${stripe.livemode}` }
  if (stripe && !production && stripe.livemode !== false) return { done: false, why: `the ${t.env} Worker reaches Stripe LIVE mode; it must hold test keys only` }
  return { done: true, why: stripe ? `Stripe ${stripe.livemode ? 'live' : 'test'}${stripe.account_id ? ` ${stripe.account_id}` : ''}` : 'no Stripe' }
}

let failed = false
for (const host of hosts) {
  const until = Date.now() + waitMs
  let last
  for (;;) {
    last = verdict(await fetchHealth(host))
    if (last.done || Date.now() > until) break
    await new Promise((r) => setTimeout(r, 10_000))
  }
  if (last.done) console.log(`verify-live: ✓ ${host}: ${last.why}`)
  else {
    failed = true
    console.error(`verify-live: ✗ ${host}: ${last.why}`)
  }
}
if (failed) {
  console.error('verify-live: LIVEMODE_GUARD — the running Worker is not fit to take payments on this domain. Checkout refuses card payments there until it is fixed: set the right keys with `npm run secrets:push` and re-run.')
  process.exit(1)
}
