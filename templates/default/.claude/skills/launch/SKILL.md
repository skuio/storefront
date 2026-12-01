---
name: launch
description: Take a new store (no previous site) from preview to open for orders — the go-live checklist covering payments, email, catalog facts, SKU.io, crawl surface and the first real order.
---

# Launch a new store

For a store replacing a live WooCommerce site, use `.claude/skills/cutover`
instead (it includes everything here plus the migration). Work top to bottom;
each item says how to prove it. Commands assume Cloudflare Workers, the
default host.

## Two Workers, always

Every store runs a **production** Worker (top level of `wrangler.jsonc`: the live
domain's routes only, live keys, the production D1) and a **staging** Worker
(`env.staging`: `new.<domain>` / previews, `STORE_PREVIEW=1`, test keys, its own
D1). Production secrets live only on the production Worker, in
`.prod-secrets.json`; staging's in `.staging-secrets.json`. Both are gitignored
and hold values or `op://` references; `npm run secrets:push [-- --env staging]`
sends them and refuses a Stripe key in the wrong mode. A store once went live on
a single shared Worker still holding September's test key: real cards were
declined and test-mode "paid" orders shipped (SKU-9165). The scripts below are
what stops that; a checkbox ticked by hand does not.

## Before the domain points at the store

Items marked **[script]** are checked by `npm run launch:check`; the rest need a
person's judgement and say what proves them.

1. **Preview on staging.** `npm run deploy:staging` (refuses live keys) and share
   `new.<domain>` for review: banner on every page, `x-robots-tag: noindex`,
   robots.txt disallows everything.
2. **The processor will keep you.** Read the processor's restricted-business
   list and acceptable-use policy against the actual products (see
   `CLAUDE.md` → "Choosing a payment processor"). Note any new-account fund
   hold in the plan. Proof: the owner has read the relevant clause, or the
   processor confirmed in writing.
3. **Catalog facts are sourced.** Every product's specs, photos and claims
   trace to the manufacturer or the owner; nothing left marked `CONFIRM`.
   Prices are integer cents and match the owner's list.
4. **Policies are real.** Shipping, returns, terms and privacy pages say what
   the business actually does, and the shipping options in
   `storefront.config.ts` match the shipping page.
5. **Email delivers.** `MAIL_PROVIDER` is `cloudflare` or `sendgrid`, never
   `console` **[script]**, and a sign-in link sent to a real inbox arrives with
   DKIM passing (`CLAUDE.md` → **Email**).
6. **Checkout is proven in test mode on staging** for every method offered:
   `.claude/skills/verify-checkout` → "Against the live store", run against
   `new.<domain>`.
7. **SKU.io is connected** to the production Worker and a test order on staging
   never reaches it (staging has its own database). Seed stock is gone
   (`.claude/skills/connect-skuio`).
8. **Measurement is in place.** Analytics and pixels verified with test event codes.

## The gate: live keys, one real order, one refund — then the domain

1. **Production secrets [script].** Fill `.prod-secrets.json` from
   `.prod-secrets.example.json` with the **live** keys (prefer `op://`
   references), then `npm run secrets:push`. The live webhook endpoint points at
   `https://<domain>/api/payments/webhook`; its secret is `STRIPE_WEBHOOK_SECRET`.
2. **Deploy production unrouted.** `npm run deploy` with no `routes` yet: the
   Worker answers only on its `*.workers.dev` URL. `postdeploy` runs
   `verify-live`; pass the URL to check it: `npm run verify:live -- --url https://<worker>.<account>.workers.dev`.
3. **One real order and its refund [script].** On the workers.dev URL, buy the
   cheapest product with a **real card** (and a real PayPal account if PayPal is
   offered) and finish on the success page: before the domain is routed the
   live webhook cannot reach this Worker, so the success page's return check is
   what marks it paid (with `payment.livemode: true`). Check the emails arrive
   and SKU.io creates the sales order. **Refund it through SKU.io** (the Store
   API refund answers `succeeded` synchronously; a refund made in the Stripe
   dashboard would only reach the store through the webhook).
4. **Run the gate.**
   ```
   npm run launch:check -- --url https://<worker>.<account>.workers.dev --record
   ```
   It checks, and exits non-zero on any failure:
   - the production Worker is not a preview, staging is a separate Worker, and they share no route
   - every required production secret is in `.prod-secrets.json` and on the Worker
   - **the live key is verified by Stripe's API** (`/v1/balance` livemode true; publishable key live and of the same account); PayPal `PAYPAL_ENV=live`
   - the running Worker's `/api/health` reports `payments.stripe.livemode: true`
   - **a real order paid in live mode, with a succeeded refund**, is in the production database, per live processor
   - that order reached SKU.io (when the store is connected)

   Commit `docs/launch-check.json` (it holds no secrets). **Do not route the
   domain until it passes.**
5. **Switch the domain.** Add the live domain to the production Worker's
   `routes` (apex and www; the non-canonical one 301s via the middleware) and
   `npm run deploy`. `predeploy` now treats the Worker as live: it refuses a
   test-mode key by API, a missing required secret, or a Worker already on the
   domain that answers test mode; `verify-live` then asks the running Worker.
6. Register the live domain(s) for Apple Pay / wallets in the processor's
   **live** mode, if offered.
7. Run the deploy skill's **After every deploy** checks against the real domain.
8. Submit `https://<domain>/sitemap.xml` in Search Console (and Bing).
9. Point the payments monitor at `https://<domain>/api/health` (503 when not live).

## The first week

- `https://<domain>/api/health` answers 200 with `payments.stripe.livemode: true`.
  A `LIVEMODE_GUARD` line in `wrangler tail` means checkout refused a payment on
  the live domain: fix the keys (`npm run secrets:push`), never the guard.
- Watch `npx wrangler tail` (or the dashboard's logs) for 5xx after each deploy.
- Check every paid order in the store appears in SKU.io; investigate any that
  do not before the next one ships.
- Look at the site on a real iPhone, inside the Instagram/Facebook in-app
  browser too if the store advertises there.
