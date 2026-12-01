import { isLiveHost, liveCheckoutProblems, liveHosts } from '@skuio/storefront/payments'
import { config, readEnv, type StoreContext } from './store'

/**
 * The live-mode guard (SKU-9165). On the store's live domain, checkout refuses to start a payment
 * through a processor whose credentials are not live: a Stripe test key (sk_test_ / rk_test_), a
 * publishable key in the other mode or of another account, PayPal on the sandbox. A store once went
 * live holding the test key from staging: every real card was declined and test-mode "paid" orders
 * reached operations and shipped.
 *
 * "Live domain": the request's host is CANONICAL_HOST, the host of PUBLIC_SITE_URL or of
 * storefront.config `url` (each with its www / apex sibling), and the store is not a STORE_PREVIEW=1
 * preview. localhost, *.workers.dev and staging hosts (new.<domain>) are not live: test keys work there.
 *
 * Reads only key prefixes, so it costs nothing per request. Whether Stripe itself answers in live mode
 * is checked by `GET /api/health` and `scripts/predeploy.mjs`, which call the API.
 */
export function liveGuard(ctx: StoreContext): { live: boolean; problems: (provider: string) => string[] } {
  const hosts = liveHosts({ canonicalHost: readEnv(ctx, 'CANONICAL_HOST'), siteUrl: readEnv(ctx, 'PUBLIC_SITE_URL'), configUrl: config.url })
  const live = isLiveHost(ctx.url.hostname, hosts, readEnv(ctx, 'STORE_PREVIEW') === '1')
  return {
    live,
    problems: (provider) =>
      live
        ? liveCheckoutProblems({
            provider,
            stripeSecretKey: readEnv(ctx, 'STRIPE_SECRET_KEY'),
            stripePublishableKey: readEnv(ctx, 'STRIPE_PUBLISHABLE_KEY'),
            paypalEnv: readEnv(ctx, 'PAYPAL_ENV'),
          })
        : [],
  }
}

/**
 * Refuse a payment on the live domain with credentials that are not live, loudly: one
 * `console.error` line tagged LIVEMODE_GUARD that names the problem (never a key value), readable in
 * `wrangler tail` and Workers Logs. Returns the problems; empty means go ahead.
 */
export function refuseNonLivePayment(ctx: StoreContext, provider: string, where: string): string[] {
  const problems = liveGuard(ctx).problems(provider)
  if (problems.length) {
    console.error(
      'LIVEMODE_GUARD: refused a payment on the live domain',
      JSON.stringify({ where, host: ctx.url.hostname, provider, problems, fix: 'set live processor credentials on the production Worker; see .claude/skills/launch' })
    )
  }
  return problems
}
