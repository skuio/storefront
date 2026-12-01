/**
 * Live-mode safety (SKU-9165). A store that went live still holding the Stripe test key declined
 * every real card and imported test-mode "paid" orders into operations, which shipped them. These
 * helpers let the checkout, the health endpoint and the predeploy check refuse that state.
 *
 * Pure functions over strings: no processor SDK, no network. Never put a key's value in a message;
 * messages name the key and its mode only.
 */

export type KeyMode = 'live' | 'test'

/** What a processor says about the account its credentials reach. */
export interface PaymentModeReport {
  provider: string
  /** The processor answered in live mode (true), test / sandbox mode (false), or could not be asked (null). */
  livemode: boolean | null
  /** The processor's account id (Stripe `acct_…`), when it reported one. */
  accountId: string | null
  /** Why `livemode` is null (a network error, a restricted key without the permission). */
  error?: string
}

const STRIPE_KEY = /^(sk|rk|pk)_(live|test)_/
/**
 * Keys Stripe has issued since 2020 embed the account they belong to: `sk_live_51AbC…` is account
 * `acct_1AbC…` (the 16 characters after the `5`). Older keys do not, and then the account check is
 * skipped rather than guessed.
 */
const STRIPE_KEY_ACCOUNT = /^(?:sk|rk|pk)_(?:live|test)_5(1[A-Za-z0-9]{15})/

/**
 * Replace anything shaped like a Stripe key or webhook secret in a message with its prefix alone.
 * Stripe's own errors echo the key masked but with its last characters ("Invalid API Key provided:
 * sk_test_****…abcd"); a public health page must not carry even that.
 */
export function redactKeys(message: string): string {
  return message.replace(/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9*]+/g, '$1_$2_[redacted]').replace(/\bwhsec_[A-Za-z0-9*]+/g, 'whsec_[redacted]')
}

/** `live` for sk_live_/rk_live_/pk_live_, `test` for the _test_ ones, null for anything else. */
export function stripeKeyMode(key: string | null | undefined): KeyMode | null {
  const m = key ? STRIPE_KEY.exec(key.trim()) : null
  return m ? (m[2] as KeyMode) : null
}

/** The `acct_…` a Stripe key embeds, or null for an older key that does not carry one. */
export function stripeKeyAccount(key: string | null | undefined): string | null {
  const m = key ? STRIPE_KEY_ACCOUNT.exec(key.trim()) : null
  return m ? `acct_${m[1]}` : null
}

export interface StripeKeyCheck {
  secretKey: string | null | undefined
  /** STRIPE_PUBLISHABLE_KEY, when the store uses one (Express Checkout, Elements). */
  publishableKey?: string | null
  /** The mode the keys must be in; null checks only that they agree with each other. */
  expect: KeyMode | null
  /** The account the API reported for the secret key, when known. */
  apiAccountId?: string | null
  /** What the API reported for the secret key, when known. */
  apiLivemode?: boolean | null
}

/**
 * Everything wrong with a store's Stripe keys, as messages that name keys and modes but never
 * values. Empty when the keys are fit for `expect`.
 */
export function stripeKeyProblems(check: StripeKeyCheck): string[] {
  const problems: string[] = []
  const secret = check.secretKey?.trim() || null
  const publishable = check.publishableKey?.trim() || null
  if (!secret) return ['STRIPE_SECRET_KEY is not set']
  const secretMode = stripeKeyMode(secret)
  if (!secretMode || secret.startsWith('pk_')) problems.push('STRIPE_SECRET_KEY is not a Stripe secret or restricted key (sk_/rk_)')
  else if (check.expect && secretMode !== check.expect) problems.push(`STRIPE_SECRET_KEY is a ${secretMode}-mode key; this host needs a ${check.expect}-mode key`)
  if (typeof check.apiLivemode === 'boolean' && check.expect && check.apiLivemode !== (check.expect === 'live')) {
    problems.push(`Stripe answered in ${check.apiLivemode ? 'live' : 'test'} mode for STRIPE_SECRET_KEY; this host needs ${check.expect} mode`)
  }
  if (publishable) {
    const publishableMode = stripeKeyMode(publishable)
    if (!publishableMode || !publishable.startsWith('pk_')) problems.push('STRIPE_PUBLISHABLE_KEY is not a Stripe publishable key (pk_)')
    else if (secretMode && publishableMode !== secretMode) problems.push(`STRIPE_PUBLISHABLE_KEY is ${publishableMode}-mode but STRIPE_SECRET_KEY is ${secretMode}-mode`)
    const a = stripeKeyAccount(secret)
    const b = stripeKeyAccount(publishable)
    if (a && b && a !== b) problems.push(`STRIPE_PUBLISHABLE_KEY belongs to ${b} but STRIPE_SECRET_KEY belongs to ${a}`)
  }
  const embedded = stripeKeyAccount(secret)
  if (embedded && check.apiAccountId && embedded !== check.apiAccountId) {
    problems.push(`STRIPE_SECRET_KEY embeds ${embedded} but Stripe reports ${check.apiAccountId}`)
  }
  return problems
}

/**
 * The hosts the store is live on: the canonical host, the host of the public site URL and of
 * `storefront.config` `url`, each with its www / apex sibling. Empty strings and non-URLs are skipped.
 */
export function liveHosts(sources: { canonicalHost?: string | null; siteUrl?: string | null; configUrl?: string | null }): string[] {
  const hosts = new Set<string>()
  const add = (host: string | null | undefined) => {
    const h = host?.trim().toLowerCase().replace(/\.$/, '')
    if (!h || isPreviewHost(h)) return
    hosts.add(h)
    hosts.add(h.startsWith('www.') ? h.slice(4) : `www.${h}`)
  }
  add(sources.canonicalHost)
  for (const url of [sources.siteUrl, sources.configUrl]) {
    if (!url) continue
    try {
      add(new URL(url).hostname)
    } catch {
      /* not a URL: nothing to add */
    }
  }
  return [...hosts]
}

/** Hosts that are never a live storefront: local, workers.dev / pages.dev previews. */
export function isPreviewHost(host: string): boolean {
  const h = host.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost') || h.endsWith('.workers.dev') || h.endsWith('.pages.dev')
}

/** A request on one of `hosts`, on a store that is not a `STORE_PREVIEW=1` preview. */
export function isLiveHost(host: string, hosts: readonly string[], preview = false): boolean {
  if (preview) return false
  const h = host.toLowerCase().replace(/\.$/, '')
  return !isPreviewHost(h) && hosts.includes(h)
}

export interface LiveCheckoutCheck {
  /** The adapter the buyer is paying with. */
  provider: string
  stripeSecretKey?: string | null
  stripePublishableKey?: string | null
  /** PAYPAL_ENV: `live` or anything else (sandbox). */
  paypalEnv?: string | null
}

/**
 * Why a checkout on the live host must be refused, or [] when it may proceed. Only the processor
 * being paid with is judged: a store whose PayPal is fine keeps taking PayPal while its Stripe key is wrong.
 */
export function liveCheckoutProblems(check: LiveCheckoutCheck): string[] {
  if (check.provider === 'stripe') return stripeKeyProblems({ secretKey: check.stripeSecretKey, publishableKey: check.stripePublishableKey, expect: 'live' })
  if (check.provider === 'paypal' && check.paypalEnv !== 'live') return [`PAYPAL_ENV is ${check.paypalEnv ? `"${check.paypalEnv}"` : 'unset (sandbox)'}; the live host needs PAYPAL_ENV=live`]
  return []
}
