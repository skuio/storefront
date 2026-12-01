/**
 * What a deploy targets, and whether its payments are live (SKU-9165). Shared by predeploy.mjs,
 * secrets-push.mjs, verify-live.mjs and launch-check.mjs. Node built-ins only.
 *
 * Wrangler environments do NOT inherit vars or bindings, but they DO inherit `routes` / `route` when the
 * environment omits them. A staging block without its own routes therefore deploys onto production's
 * routes (2026-12-01: a staging deploy moved a custom domain off a production Worker and only failed on
 * the zone routes because production held them). deployTarget mirrors that inheritance, and the
 * payments verdict refuses a non-production Worker that inherits routes or shares a host with production.
 *
 * Two Workers per store (wrangler.jsonc):
 *   production  top level        the live domain's routes only, live processor keys, the production D1
 *   staging     env.staging      new.<domain> / preview, STORE_PREVIEW=1, test keys, its own D1
 * Pick one with `--env staging` (or CLOUDFLARE_ENV=staging, which wrangler reads too); default production.
 *
 * Secrets files (gitignored, one per Worker): `.prod-secrets.json` and `.staging-secrets.json`, a flat
 * JSON object NAME → value. A value may be an `op://vault/item/field` 1Password reference, resolved with
 * `op read` only when needed and never printed; keeping references there means the file holds no secret.
 * `OP_BIN` names another `op` (a vault's own wrapper). A value of "@worker" declares a secret that
 * lives only on the Worker (set before this file existed, kept nowhere else): it counts as present,
 * predeploy still requires it on the Worker, and secrets-push never sends it. A Stripe key cannot be
 * "@worker": its mode must be verifiable. `npm run secrets:push` sends the resolved values.
 *
 * Nothing here ever prints a secret value. Messages name keys and modes.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'

/** wrangler's own login, not the machine-wide CF_API_KEY / CF_API_EMAIL pair (they make D1 calls fail with code 10000). */
export function wranglerEnv() {
  const env = { ...process.env }
  delete env.CF_API_KEY
  delete env.CF_API_EMAIL
  return env
}

/** `--env <name>` / `--env=<name>` / CLOUDFLARE_ENV; null is production (the top-level Worker). */
export function targetEnv(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--env')
  const flag = i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith('--env='))?.slice(6)
  const name = (flag ?? process.env.CLOUDFLARE_ENV ?? '').trim()
  return name && name !== 'production' ? name : null
}

/** Strip // and /* *\/ comments and trailing commas from JSONC, leaving strings (https://…) alone. */
export function parseJsonc(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (inString) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (c === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
    } else out += c
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}

export function readWranglerConfig(root) {
  const file = ['wrangler.jsonc', 'wrangler.json'].map((f) => join(root, f)).find(existsSync)
  if (!file) return null
  return { file, config: parseJsonc(readFileSync(file, 'utf8')) }
}

/** A route's host: `{ pattern: 'www.example.com/*', zone_name }` or `'example.com/*'` → `www.example.com`. */
export function routeHost(route) {
  const pattern = typeof route === 'string' ? route : route?.pattern
  if (!pattern) return null
  return pattern.replace(/^https?:\/\//, '').replace(/^\*\.?/, '').split('/')[0].toLowerCase() || null
}

/** Never a live storefront: local, workers.dev / pages.dev. */
export function isPreviewHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host.endsWith('.workers.dev') || host.endsWith('.pages.dev')
}

/**
 * The Worker a deploy targets: its name, routed hosts, D1 database, and which secrets file holds its
 * values. Wrangler environments do not inherit routes, vars or d1_databases, so they are read from
 * the env block alone.
 */
export function deployTarget(root, envName = targetEnv()) {
  const read = readWranglerConfig(root)
  if (!read) return null
  const top = read.config
  const block = envName ? top.env?.[envName] : top
  if (!block) throw new Error(`${read.file} has no env.${envName}; add it (see the template's wrangler.jsonc) or deploy without --env`)
  const name = block.name ?? (envName ? `${top.name}-${envName}` : top.name)
  const own = block.routes ?? (block.route ? [block.route] : null)
  const inheritedRoutes = envName !== null && own === null && !!(top.routes ?? top.route)
  const routes = own ?? (envName ? (top.routes ?? (top.route ? [top.route] : [])) : [])
  const hosts = [...new Set(routes.map(routeHost).filter(Boolean))]
  const productionHosts = envName ? [...new Set((top.routes ?? (top.route ? [top.route] : [])).map(routeHost).filter(Boolean))] : null
  return {
    env: envName,
    production: envName === null,
    name,
    file: read.file,
    hosts,
    /** Hosts a buyer can reach: anything routed that is not a workers.dev / local preview. */
    realHosts: hosts.filter((h) => !isPreviewHost(h)),
    /** An environment with no routes of its own runs on the top level's (wrangler inherits them). */
    inheritedRoutes,
    /** For an environment: the production Worker's hosts, which it must never share. */
    productionHosts,
    vars: block.vars ?? {},
    d1: (block.d1_databases ?? [])[0] ?? null,
    secretsFile: join(root, envName ? `.${envName}-secrets.json` : '.prod-secrets.json'),
    wranglerArgs: envName ? ['--env', envName] : [],
  }
}

export function readSecretsFile(path) {
  if (!existsSync(path)) return null
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path} must be a JSON object of NAME → value or op:// reference`)
  return parsed
}

export const isOpRef = (v) => typeof v === 'string' && v.startsWith('op://')

/** "Set on the Worker only; this file does not hold or manage it." */
export const WORKER_ONLY = '@worker'
export const isWorkerOnly = (v) => v === WORKER_ONLY

/**
 * A secret's value: the process environment first (e.g. under `op run`), then the secrets file — a
 * literal, or an `op://` reference read with `op read`. Null when unavailable. Never logged.
 */
export function resolveSecret(name, secrets) {
  const fromEnv = process.env[name]
  if (fromEnv) return fromEnv
  const raw = secrets?.[name]
  if (typeof raw !== 'string' || !raw || isWorkerOnly(raw)) return null
  if (!isOpRef(raw)) return raw
  try {
    return execFileSync(process.env.OP_BIN || 'op', ['read', '--no-newline', raw], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) || null
  } catch {
    return null
  }
}

/**
 * The secrets a Worker must have before it serves a real domain: what checkout, mail and the SKU.io
 * connection need, per PAYMENT_PROVIDER and MAIL_PROVIDER. STORE_API_KEY is optional (a connection
 * issued through /admin/connect replaces it), so it is not required.
 */
export function requiredSecrets(secrets, { production }) {
  // A "@worker" value is unknown here (it lives on the Worker): never judged as a wrong value.
  const get = (k) => {
    const v = (process.env[k] ?? secrets?.[k] ?? '').toString().trim()
    return isWorkerOnly(v) ? '' : v
  }
  const required = ['SESSION_SECRET', 'PUBLIC_SITE_URL', 'PAYMENT_PROVIDER', 'MAIL_PROVIDER', 'MAIL_FROM']
  const providers = get('PAYMENT_PROVIDER').split(',').map((p) => p.trim()).filter(Boolean)
  if (providers.includes('stripe')) required.push('STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET')
  if (providers.includes('paypal')) required.push('PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID', 'PAYPAL_ENV')
  if (providers.includes('btcpay')) required.push('BTCPAY_URL', 'BTCPAY_STORE_ID', 'BTCPAY_API_KEY', 'BTCPAY_WEBHOOK_SECRET')
  if (providers.includes('bitcoin')) required.push('BITCOIN_XPUB')
  if (get('MAIL_PROVIDER') === 'sendgrid') required.push('SENDGRID_API_KEY')
  const problems = []
  if (production) {
    if (get('MAIL_PROVIDER') === 'console') problems.push('MAIL_PROVIDER is console: a production store must send real email (cloudflare or sendgrid)')
    if (providers.includes('paypal') && get('PAYPAL_ENV') && get('PAYPAL_ENV') !== 'live') problems.push(`PAYPAL_ENV is "${get('PAYPAL_ENV')}"; production needs live`)
    if (get('STORE_PREVIEW') === '1') problems.push('STORE_PREVIEW=1 is set for production: that is the staging Worker\'s flag')
  }
  return { required: [...new Set(required)], providers, problems }
}

/** Secret names set on the Worker (`wrangler secret list`); names only, wrangler never returns values. */
export function workerSecretNames(root, target) {
  const out = execFileSync(npx, ['wrangler', 'secret', 'list', '--format', 'json', ...target.wranglerArgs], {
    cwd: root,
    env: wranglerEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(out.slice(out.indexOf('['))).map((s) => s.name)
}

/**
 * Ask Stripe which mode and account a secret key reaches: GET /v1/balance (`livemode`, readable by a
 * restricted key with Balance read) and GET /v1/account (the id, when the key may read it).
 */
export async function stripeProbe(secretKey) {
  const headers = { authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}` }
  const get = async (path) => {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, { headers, signal: AbortSignal.timeout(15_000) })
    const body = await res.json().catch(() => ({}))
    // Stripe echoes the key masked but with its last characters; keep only the prefix.
    if (!res.ok) throw new Error(`Stripe ${path}: HTTP ${res.status} ${(body?.error?.message ?? '').replace(/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9*]+/g, '$1_$2_[redacted]')}`.trim())
    return body
  }
  const balance = await get('balance')
  const account = await get('account').catch(() => null)
  return { livemode: balance.livemode === true, accountId: account?.id ?? null }
}

/** GET https://<host>/api/health from the deployed Worker; null when it does not answer JSON (older code, not routed yet). */
export async function fetchHealth(host) {
  try {
    const res = await fetch(`https://${host}/api/health`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(15_000) })
    const body = await res.json()
    return { status: res.status, body }
  } catch {
    return null
  }
}

/**
 * Whether a Worker's payments are fit for where it is routed — predeploy's step 3, with every outside
 * call injected so it can be tested. Never throws for a check that fails; returns its problems.
 *
 *   production routed on a real domain → secrets file has every required name, the Worker has them,
 *     Stripe answers LIVE by API with matching publishable key and account, PayPal live, mail real,
 *     and the Worker already on the domain does not answer test mode on /api/health
 *   staging (--env staging)            → Stripe TEST keys only
 *   production, not routed yet         → the keys agree with each other
 *
 * @param {ReturnType<typeof deployTarget>} t
 * @param {{ secrets: Record<string,string>|null, secretsFileName: string, stripeKeyProblems: Function,
 *           workerSecretNames: () => string[], probe: ((key: string) => Promise<{livemode: boolean, accountId: string|null}>)|null,
 *           health: (host: string) => Promise<{status: number, body: any}|null>, resolve?: typeof resolveSecret }} io
 */
export async function paymentsVerdict(t, io) {
  const resolve = io.resolve ?? resolveSecret
  const label = t.production ? `production Worker "${t.name}"` : `${t.env} Worker "${t.name}"`
  const routed = t.production && t.realHosts.length > 0
  const secrets = io.secrets
  const rel = io.secretsFileName
  const problems = []
  const notes = []

  if (!t.production) {
    if (t.inheritedRoutes) problems.push(`env.${t.env} declares no "routes", so wrangler would deploy it onto production's routes (${t.hosts.join(', ')}); give it its own routes (or "routes": [])`)
    const shared = t.hosts.filter((h) => (t.productionHosts ?? []).includes(h))
    if (!t.inheritedRoutes && shared.length) problems.push(`env.${t.env} and production share ${shared.join(', ')}; one host belongs to one Worker`)
  }

  if (routed) {
    if (!secrets) {
      return { label, routed, notes, summary: '', problems: [`${label} is routed on ${t.realHosts.join(', ')} but ${rel} does not exist; create it (NAME → value or op:// reference), see .claude/skills/deploy`] }
    }
    const req = requiredSecrets(secrets, { production: true })
    const missing = req.required.filter((k) => !(k in secrets) && !process.env[k])
    if (missing.length) problems.push(`${rel} is missing required production secrets: ${missing.join(', ')}`)
    problems.push(...req.problems)
    try {
      const names = io.workerSecretNames()
      const absent = req.required.filter((k) => !names.includes(k) && !(k in t.vars))
      if (absent.length) problems.push(`${label} has no ${absent.join(', ')} secret(s); run \`npm run secrets:push\``)
    } catch (e) {
      problems.push(`could not list the secrets on ${label} (\`wrangler secret list\`): ${(e.stderr ?? e.message ?? '').toString().trim().split('\n').pop()}`)
    }
  }

  const providerList = (process.env.PAYMENT_PROVIDER ?? secrets?.PAYMENT_PROVIDER ?? '').split(',').map((p) => p.trim()).filter(Boolean)
  const usesStripe = providerList.includes('stripe') || (providerList.length === 0 && !!secrets?.STRIPE_SECRET_KEY)
  if (usesStripe) {
    const expect = routed ? 'live' : t.production ? null : 'test'
    const secretKey = resolve('STRIPE_SECRET_KEY', secrets)
    const publishableKey = resolve('STRIPE_PUBLISHABLE_KEY', secrets)
    if (!secretKey) {
      const why = isWorkerOnly(secrets?.STRIPE_SECRET_KEY) ? `is "${WORKER_ONLY}" in ${rel}; a Stripe key must be an op:// reference or value so its mode can be verified` : `could not be read (env, ${rel}, or its op:// reference), so its mode cannot be verified`
      if (routed || !t.production) problems.push(`STRIPE_SECRET_KEY ${why}`)
    } else {
      let api = {}
      if (io.probe) {
        try {
          const probe = await io.probe(secretKey)
          api = { apiLivemode: probe.livemode, apiAccountId: probe.accountId }
          notes.push(`Stripe answers in ${probe.livemode ? 'LIVE' : 'TEST'} mode for ${label}${probe.accountId ? ` (${probe.accountId})` : ''}`)
        } catch (e) {
          problems.push(`could not ask Stripe which mode STRIPE_SECRET_KEY reaches: ${e.message}`)
        }
      }
      problems.push(...io.stripeKeyProblems({ secretKey, publishableKey, expect, ...api }))
    }
  }

  if (routed) {
    // Every routed host: one Worker may serve several, and the first route is often a staging host.
    for (const host of t.realHosts) {
      const health = await io.health(host)
      if (health?.body?.payments?.stripe?.livemode === false) {
        problems.push(`the Worker now serving ${host} answers Stripe TEST mode: its STRIPE_SECRET_KEY secret is a test key; run \`npm run secrets:push\` with the live key first`)
      } else if (!health) notes.push(`${host}/api/health did not answer (first deploy, or code older than the health block); \`npm run verify:live\` checks it after the deploy`)
    }
  }

  const summary = routed
    ? `${label} on ${t.realHosts.join(', ')}: required secrets present, payments live`
    : `${label}: payment keys fit for ${t.production ? 'an unrouted production Worker' : 'staging (test mode)'}`
  return { label, routed, notes, summary, problems }
}
