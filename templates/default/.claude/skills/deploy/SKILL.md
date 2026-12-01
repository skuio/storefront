---
name: deploy
description: Create the database, apply the schema, set secrets, deploy this store (Cloudflare Workers by default) and check the live site afterwards. Refuses to ship with pending migrations or a stale linked SDK.
---

# Deploy

The steps below are for Cloudflare Workers + D1, the default host. On another
host the same order holds — schema first, then secrets, then code, then the
post-deploy checks — with that host's commands.

## First time

1. `npx wrangler login`
2. Set `name` in `wrangler.jsonc` to the Worker name you want.
3. Create the database and paste its id into `wrangler.jsonc` → `d1_databases[0].database_id`:
   ```
   npx wrangler d1 create <name>
   ```
4. Apply the schema and seed the catalog:
   ```
   npm run db:migrate
   npm run seed:remote
   ```
   Seed data is demo data. Never seed a store that SKU.io will feed — see
   `.claude/skills/connect-skuio`.
5. Set secrets. Each Worker has its own gitignored secrets file:
   `.prod-secrets.json` (production) and `.staging-secrets.json` (staging), copied
   from the `*.example.json` next to them. Put values or, better, `op://`
   references (then the file holds no secret), and push:
   ```
   npm run secrets:push -- --dry-run          # resolve + check, send nothing
   npm run secrets:push                       # production Worker
   npm run secrets:push -- --env staging      # staging Worker
   ```
   A secret that exists only on the Worker (set long ago, in no vault) is declared
   as `"@worker"`: it counts as present, predeploy still requires it on the
   Worker, and `secrets:push` never sends it. Stripe keys can't be `@worker`.
   `OP_BIN=<path>` picks a vault's own `op` wrapper.
   It sends everything in one `wrangler secret bulk` over stdin, prints names
   only, and **refuses a Stripe key in the wrong mode**: live keys on a routed
   production Worker, test keys on staging. Generate `STORE_API_KEY` and
   `SESSION_SECRET` with `openssl rand -hex 32`, different per Worker. Email setup
   (Cloudflare Email Service binding, DKIM, Google Workspace; SendGrid's 403) is
   in `CLAUDE.md` → **Email**.
6. Stripe only: add a webhook endpoint for `https://<your-domain>/api/payments/webhook`
   on `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed` and `charge.refunded`; its signing
   secret is `STRIPE_WEBHOOK_SECRET`.

**Staging is its own Worker** (`env.staging` in `wrangler.jsonc`): `new.<domain>`
or previews, `STORE_PREVIEW=1`, test keys, its own D1 (`npx wrangler d1 create
<name>-staging`, then `npm run db:migrate:staging`). Deploy it with
`npm run deploy:staging`. Never route a staging host on the production Worker or
the live domain on staging: the production Worker's secrets are the only live
ones. Going live is `.claude/skills/launch`; its `npm run launch:check` must pass
before the live domain is routed.

## Every time

```
npm run e2e                     # guardrail
node scripts/predeploy.mjs      # rebuilds a linked SDK, checks its exports, payments (below), refuses pending migrations
npm run db:migrate              # only when predeploy says the database is behind
npm run deploy                  # astro build && wrangler deploy; then verify-live asks the running Worker
```

**Never deploy a live domain on test keys.** When the production Worker has a
real domain in `routes`, `predeploy` refuses unless: every required secret is in
`.prod-secrets.json` *and* on the Worker; Stripe's API answers **live** for
`STRIPE_SECRET_KEY` (and the publishable key is live and of the same account);
PayPal is `live`; mail is not `console`; and the Worker already on the domain
does not report test mode on `/api/health`. `npm run deploy:staging` refuses live
keys. After a deploy, `postdeploy` runs `verify-live`, which polls
`https://<domain>/api/health` until the running Worker reports live payments. If
Stripe's API is down during an emergency deploy, `--allow-unverified-stripe` skips
only the API call; the key-prefix checks still run.

**Never deploy with pending migrations.** New code against an old schema fails
on every page that reads a new column: a staging store went 502 right after an
SDK bump because the deploy shipped before `db:migrate`. `predeploy.mjs`
compares the migrations the installed SDK ships with the remote database's
`d1_migrations` table and exits non-zero if any are missing. Migrate first;
the SDK's migrations are additive, so the old Worker keeps serving on the new
schema until the new one replaces it. `npm run deploy` runs it first on its own
(`predeploy` in `package.json`).

**A linked SDK must be rebuilt.** When `@skuio/storefront` is a `file:`
dependency or a workspace link, the store bundles the SDK's compiled `dist/`,
and nothing rebuilds it for you: a deploy once failed with `Rollup failed to
resolve import "@skuio/storefront/payments/paypal"` because the adapter was in
`src/` but not `dist/` on the machine that deployed. `predeploy.mjs` rebuilds a
linked SDK and asserts every export it declares exists.

If the global `CF_API_KEY` / `CF_API_EMAIL` environment variables are set on
your machine, D1 commands may fail with "Authentication error [code: 10000]";
run wrangler as `env -u CF_API_KEY -u CF_API_EMAIL npx wrangler …` so its own
login is used (`scripts/db-migrate.mjs` and `scripts/predeploy.mjs` already do this).

Two Cloudflare specifics the template already handles, so you know why they exist:
- `public/.assetsignore` lists `_worker.js` — without it wrangler refuses to deploy,
  because the server bundle would otherwise be uploaded as a public asset.
- `public/_redirects` may only use status 200/301/302/303/307/308. There is no
  410; let dead endpoints 404 from the Worker instead.

Then attach the custom domain to the Worker in the Cloudflare dashboard (or
`wrangler`), and confirm `public/_redirects` behaves on the live domain.

## After every deploy: check the live site

A green `wrangler deploy` proves the upload, not the store. Against the live
domain (`SITE=https://<your-domain>`):

1. **Pages render styled.** Open the home page and a product page in a fresh
   browser. `curl -sI $SITE/ | grep -i cache-control` must say `no-cache`; the
   middleware sets it on HTML so a browser never shows a page from the last
   deploy pointing at deleted `/_astro/*.css`. On Cloudflare Workers (the
   default host), an unstyled page after a deploy means something cached the
   HTML: purge the zone cache and look for a Cache Rule that caches HTML.
2. **The schema matches.** `node scripts/predeploy.mjs --skip-build` reports
   every migration applied; any 5xx in `npx wrangler tail` mentioning
   `no such column` / `no such table` means a migration was skipped.
3. **Secrets took.** A secret set seconds ago may not be everywhere yet. Wait
   about a minute after any `secret put`, then exercise what uses it (a
   checkout reaches the processor, a sign-in email arrives, `/health` answers
   with the new `STORE_API_KEY`).
4. **Payments are live.** `npm run verify:live` (postdeploy ran it): every routed
   host's `/api/health` answers 200 with `payments.stripe.livemode: true`.
4b. **The Store API answers.**
   `curl -H "Authorization: Bearer $KEY" $SITE/api/skuio/v1/health` → 200;
   without the header → 401.
5. **Crawl surface.** `curl $SITE/robots.txt` names `Sitemap: $SITE/sitemap.xml`
   and that URL returns XML; a production store must **not** return
   `x-robots-tag: noindex` (that is `STORE_PREVIEW=1`, previews only).
6. **Canonical host.** If `CANONICAL_HOST` is set, `curl -sI` the other host
   and expect `301` to the same path on the canonical one.
7. **Checkout.** Walk `.claude/skills/verify-checkout` → "Against the live
   store" when the deploy touched checkout, payments, `src/lib/` or the config.
