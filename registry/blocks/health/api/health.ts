import type { APIContext } from 'astro'
import { redactKeys, stripeKeyMode, stripeKeyProblems, type KeyMode, type PaymentModeReport } from '@skuio/storefront/payments'
import { config, paymentMethods, readEnv } from '../../lib/store'
import { liveGuard } from '../../lib/live-guard'

export const prerender = false

/**
 * Public health for monitors (SKU-9165): is this store's money live? No auth, no secrets: key
 * *modes*, the processor account id, and what is wrong, never a key value.
 *
 *   GET /api/health → 200 { ok: true, … }   or   503 { ok: false, problems: [...], … }
 *
 *   payments.stripe.livemode    what Stripe answered for STRIPE_SECRET_KEY (GET /v1/balance)
 *   payments.stripe.account_id  the acct_… that key reaches (GET /v1/account), null for a restricted key without Account read
 *   payments.stripe.key_mode / publishable_key_mode   the keys' prefixes
 *   payments.paypal.livemode    PAYPAL_ENV=live
 *
 * Expected mode: `live` on the live domain, `test` on a STORE_PREVIEW=1 store (staging must never
 * hold production keys), and only "the keys agree" anywhere else (a workers.dev URL before launch).
 * The answer is cached in the isolate for a minute so a monitor never rate-limits the processor.
 */
const CACHE_MS = 60_000
let cached: { at: number; key: string; status: number; body: string } | null = null

export async function GET(context: APIContext): Promise<Response> {
  const guard = liveGuard(context)
  const preview = readEnv(context, 'STORE_PREVIEW') === '1'
  const expect: KeyMode | null = guard.live ? 'live' : preview ? 'test' : null
  const cacheKey = `${context.url.hostname}|${expect}`
  if (cached && cached.key === cacheKey && Date.now() - cached.at < CACHE_MS) return respond(cached.status, cached.body)

  const problems: string[] = []
  const payments: Record<string, unknown> = {}
  let adapters: Awaited<ReturnType<typeof paymentMethods>> = []
  try {
    adapters = paymentMethods(context)
  } catch (e) {
    problems.push(redactKeys(`payments: ${e instanceof Error ? e.message : String(e)}`))
  }
  const reports = await Promise.all(adapters.map(async (a) => [a.id, a.mode ? await a.mode().catch(failed(a.id)) : null] as const))
  for (const [id, report] of reports) {
    if (id === 'stripe') {
      const secretKey = readEnv(context, 'STRIPE_SECRET_KEY')
      const publishableKey = readEnv(context, 'STRIPE_PUBLISHABLE_KEY')
      const stripeProblems = stripeKeyProblems({ secretKey, publishableKey, expect, apiAccountId: report?.accountId, apiLivemode: report?.livemode })
      if (report?.livemode === null) stripeProblems.push(`Stripe could not be asked which mode the key reaches: ${report.error ?? 'unknown error'}`)
      problems.push(...stripeProblems)
      payments.stripe = {
        livemode: report?.livemode ?? null,
        account_id: report?.accountId ?? null,
        key_mode: stripeKeyMode(secretKey),
        publishable_key_mode: stripeKeyMode(publishableKey),
        problems: stripeProblems,
      }
    } else if (report) {
      const wrong = expect && report.livemode !== null && report.livemode !== (expect === 'live')
      const p = wrong ? [`${id} is in ${report.livemode ? 'live' : 'sandbox'} mode; this host needs ${expect}`] : []
      problems.push(...p)
      payments[id] = { livemode: report.livemode, account_id: report.accountId, problems: p }
    }
  }

  const ok = problems.length === 0
  if (!ok && guard.live) console.error('LIVEMODE_GUARD: /api/health on the live domain is failing', JSON.stringify({ host: context.url.hostname, problems }))
  const body = JSON.stringify({
    ok,
    store: config.name,
    host: context.url.hostname,
    live_host: guard.live,
    expected_mode: expect,
    payments,
    problems,
    time: new Date().toISOString(),
  })
  const status = ok ? 200 : 503
  cached = { at: Date.now(), key: cacheKey, status, body }
  return respond(status, body)
}

const failed = (provider: string) => (e: unknown): PaymentModeReport => ({ provider, livemode: null, accountId: null, error: redactKeys(e instanceof Error ? e.message : String(e)) })

const respond = (status: number, body: string) => new Response(body, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
