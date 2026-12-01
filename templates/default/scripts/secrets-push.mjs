#!/usr/bin/env node
/**
 * Send a Worker its secrets from its secrets file, in one `wrangler secret bulk` over stdin: nothing
 * is written to disk and no value is printed (names only).
 *
 *   npm run secrets:push                       # production Worker  ← .prod-secrets.json
 *   npm run secrets:push -- --env staging      # staging Worker     ← .staging-secrets.json
 *   … --only STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET
 *   … --dry-run                                # resolve and check, send nothing
 *
 * `op://vault/item/field` values are read with `op read` here and only here. Refuses (SKU-9165) to
 * send a Stripe key in the wrong mode: production routed on a real domain takes live keys only, and
 * the staging Worker takes test keys only — production secrets live on the production Worker alone.
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deployTarget, isOpRef, isWorkerOnly, npx, readSecretsFile, resolveSecret, wranglerEnv, WORKER_ONLY } from './lib/deploy-target.mjs'

const argv = process.argv.slice(2)
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const die = (msg) => {
  console.error(`secrets: ✗ ${msg}`)
  process.exit(1)
}

const t = deployTarget(root)
if (!t) die('no wrangler.jsonc')
const rel = t.secretsFile.slice(root.length + 1)
const secrets = readSecretsFile(t.secretsFile)
if (!secrets) die(`${rel} does not exist`)
const onlyArg = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null
const names = (onlyArg ? onlyArg.split(',').map((s) => s.trim()) : Object.keys(secrets)).filter((n) => n && !n.startsWith('_'))

const values = {}
const unreadable = []
const workerOnly = []
for (const name of names) {
  if (!(name in secrets)) die(`${name} is not in ${rel}`)
  if (isWorkerOnly(secrets[name])) {
    // Never send the marker: it would overwrite the real secret on the Worker.
    if (onlyArg) die(`${name} is "${WORKER_ONLY}" in ${rel}: it lives only on the Worker; put a value or op:// reference in the file to push it`)
    workerOnly.push(name)
    continue
  }
  const value = resolveSecret(name, secrets)
  if (value === null) unreadable.push(`${name}${isOpRef(secrets[name]) ? ' (op read failed)' : ''}`)
  else values[name] = value
}
if (unreadable.length) die(`could not read: ${unreadable.join(', ')}`)
if (workerOnly.length) console.log(`secrets: left alone (${WORKER_ONLY}, kept on the Worker only): ${workerOnly.join(', ')}`)

if ('STRIPE_SECRET_KEY' in values || 'STRIPE_PUBLISHABLE_KEY' in values) {
  const require = createRequire(join(root, 'package.json'))
  const sdkDir = dirname(require.resolve('@skuio/storefront/package.json'))
  const sdkPkg = require('@skuio/storefront/package.json')
  const { stripeKeyProblems } = await import(pathToFileURL(join(sdkDir, sdkPkg.exports['./payments'].import)).href)
  const expect = t.production ? (t.realHosts.length ? 'live' : null) : 'test'
  const problems = stripeKeyProblems({
    secretKey: values.STRIPE_SECRET_KEY ?? resolveSecret('STRIPE_SECRET_KEY', secrets),
    publishableKey: values.STRIPE_PUBLISHABLE_KEY ?? resolveSecret('STRIPE_PUBLISHABLE_KEY', secrets),
    expect,
  })
  if (problems.length) die(`refusing to send Stripe keys to the ${t.production ? 'production' : t.env} Worker "${t.name}":\n  - ${problems.join('\n  - ')}`)
}

const label = `${t.production ? 'production' : t.env} Worker "${t.name}"`
if (argv.includes('--dry-run')) {
  console.log(`secrets: would set ${Object.keys(values).length} on ${label}: ${Object.keys(values).join(', ')}`)
  process.exit(0)
}
execFileSync(npx, ['wrangler', 'secret', 'bulk', ...t.wranglerArgs], { cwd: root, env: wranglerEnv(), input: JSON.stringify(values), stdio: ['pipe', 'ignore', 'inherit'] })
console.log(`secrets: ✓ set ${Object.keys(values).length} on ${label}: ${Object.keys(values).join(', ')}`)
console.log('secrets: a new secret can take about a minute to reach every location; `npm run verify:live` checks the Worker afterwards')
