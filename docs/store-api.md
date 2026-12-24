# Store API v1 — the contract between a store and its operations system

Base URL: `https://<store>/api/store/v1` — or `https://<store>/api/skuio/v1`, the same API at the
path SKU.io's Storefront integration calls (both are permanent) · Auth: `Authorization: Bearer <key>` — a connection key issued by the
owner-approved connect flow below, or the `STORE_API_KEY` secret as a break-glass
· JSON in and out · money is `{ "amount": <integer minor units>, "currency": "USD" }` ·
timestamps are ISO-8601 UTC · errors are `{ "error": { "code", "message", "details" } }`.

Machine-readable: `docs/api/store-api-v1.openapi.yaml`. The SKU.io "Storefront" integration
is the first consumer; anything that can speak this contract can run the store.

| Method | Path | Purpose |
|---|---|---|
| POST | `/connect/token` | Trade an approved connect code for a per-connection key. The one unauthenticated endpoint. |
| GET | `/connect` | The connection behind this key (`null` for the secret). |
| DELETE | `/connect` | Revoke the connection behind this key. |
| GET | `/health` | Store identity, counts, whether an owner exists, which connection is calling, server time, and `payments.<processor>.livemode` / `account_id` (0.13.0+). Used by "Test connection". |
| GET | `/orders` | Orders changed since a watermark, oldest first, keyset-paged. |
| GET | `/orders/{id}` | One order with lines, payment, addresses, fulfilments. |
| PATCH | `/orders/{id}` | Stamp `external_reference`, record a payment status, or cancel. |
| POST | `/orders/{id}/fulfillments` | Push a shipment (idempotent per `external_id`); the store emails the buyer. |
| POST | `/orders/{id}/refunds` | Refund the buyer through the store's payment processor (idempotent per `idempotency_key`). 0.12.0+. |
| GET | `/orders/{id}/refunds` | The order's refunds, oldest first. |
| GET | `/orders/{id}/refunds/{refund_id}` | One refund (a `pending` one is re-checked with the processor). |
| PUT | `/inventory` | Batch upsert of available quantities per SKU. |
| GET | `/products` | The catalog the store holds, oldest-updated first, keyset-paged. |
| GET | `/products/{sku}` | One product, active or not. |
| PUT | `/products` | Batch upsert of products (≤ 200 per call). |
| DELETE | `/products/{sku}` | Deactivate a product (it stays for order history). |
| GET | `/categories` | The category tree as a flat list, parents before children. |
| PUT | `/categories` | Batch upsert of the category tree. |
| GET | `/quotes` | Quote requests and offers changed since a watermark, oldest first, keyset-paged. |
| GET | `/quotes/{id}` | One quote with its lines. |
| PATCH | `/quotes/{id}` | Price it (`offer`), stamp `external_reference`, or withdraw it. |
| GET | `/payouts` | Stripe payouts (PayPal is booked per order), oldest first, keyset-paged. |
| GET | `/payouts/{provider}/{id}` | One payout, with its line count. |
| GET | `/payouts/{provider}/{id}/lines` | What the payout is made of: charges, refunds, disputes, fees, … |

## Connecting from SKU.io

The store is its own authorization server. Nobody pastes a key: the owner approves the
consumer in the browser, and the consumer trades a one-time code for a key it alone holds.

1. **Owner exists.** The merchant runs `npm run owner:create -- --email … --name …` once
   against the deployed store. `GET /health` reports `owner_configured: true` from then on;
   until it does, there is nobody to approve anything and the consumer should say so.
2. **Browser step.** The consumer sends the owner's browser to
   `https://<store>/admin/connect?client_id=<your system>&redirect_uri=<https url>&state=<opaque>&tenant=<account name>&scope=orders,payments,refunds,fulfillments,inventory,catalog,quotes`
   (SKU.io sends `client_id=skuio`).
   The store asks the owner to sign in (password, or an emailed reset if forgotten), then shows who
   is asking, what it may do, and the host the browser will be sent to. Approve → `302 <redirect_uri>?code=…&state=…`.
   Deny → `302 <redirect_uri>?error=access_denied&state=…`. `state` is opaque to the store and
   echoed untouched; the consumer must sign it and check it on return.
3. **Token step, server to server.** `POST /connect/token` with `{ "code", "redirect_uri" }` (no auth)
   → `201 { "data": { "api_key": "sk_store_…", "connection": { … } } }`. The key appears exactly
   once; store it encrypted. A replay is `400 invalid_grant`, and so is a `redirect_uri` that differs
   from the one used in step 2. Codes live 10 minutes.
4. **Use it.** `Authorization: Bearer sk_store_…` on every other endpoint. `GET /connect` says which
   connection is calling; `DELETE /connect` revokes it (204), after which the key is a 401.

Redirect rules: `redirect_uri` must be absolute `https` (plain `http` is allowed only for
`localhost`, `*.localhost` and `*.test`, so a developer's SKU.io works), must not carry a fragment
or credentials, and `client_id` is any 2–63 lowercase letters, digits, dots, dashes or underscores
naming your system (`skuio` is shown as "SKU.io"; others are shown as sent). Scopes are the seven listed;
a scope the store does not know (a consumer built for a newer SDK) is **dropped, not rejected** (0.12.0+):
the owner sees it listed as not supported by this store version, and only the known ones are granted.
A request with no known scope at all is refused. `GET /health` reports `sdk_version` (`"0.12.0"`) so a
consumer can tell what the store supports before asking. Scopes
are shown to the owner, travel with the connection and are **enforced per endpoint**:
`orders` for `GET`/`PATCH /orders…`, `payments` additionally for a `PATCH` that carries `payment`
(marking an order paid, refunded or failed), `refunds` for `POST /orders/{id}/refunds` (moving money
back to a buyer through the processor; reading refunds needs only `orders`), `fulfillments` for `POST /orders/{id}/fulfillments`,
`inventory` for `PUT /inventory`, `catalog` for `/products…` and `/categories…`, `quotes` for `/quotes…`. A connection that
lacks one gets `403 forbidden`. The `STORE_API_KEY` secret is not scoped.

**There is no endpoint that creates an order.** Orders come only from the store's own checkout,
which prices every line from the store's database, or from a buyer accepting a quote; the API can
read orders, stamp a reference, record a payment, cancel and add shipments — never invent a sale or
change what was bought. A key with `quotes` can put a price in front of a buyer; only the buyer can
turn it into an order.

The owner can see every connection at `/admin/connections` (name, tenant, key prefix, last used) and
revoke any of them. Revoking in the store and `DELETE /connect` from the consumer are the same
operation.

The owner's order list is `/admin/orders` (search by number, email or name; status and source filters; paged), backed by
`store.orders.search()`. Orders copied in from an earlier platform at cutover carry `metadata.imported_from` (e.g.
`"woocommerce"`) and `metadata.original_number`: the list tags them, and search finds them by the old number. Keep
their `updated_at` before the consumer's import start date so the Store API's `updated_since` never hands them out as
new.

Every checkout also stamps the order's `metadata` with where the buyer came from (the `attribution` block):
`src_first` / `src_last` (e.g. `"google / cpc / pmax"`) with `src_first_at` / `src_last_at` and `src_last_click`, and
the ad click ids themselves: at most one of `gclid` / `gbraid` / `wbraid`, plus `fbclid`, `msclkid`, `ttclid`. A key is
present only when the buyer arrived through that channel. The store sets them server-side and drops any a client sends.

### Connecting an operations system other than SKU.io

Nothing in the store is specific to SKU.io. Any ERP, OMS or integration platform (NetSuite, Odoo,
Cin7, an n8n or Make workflow, a script) connects the same way:

1. Get a key: run the connect flow above with your own `client_id`, or have the owner set
   `STORE_API_KEY` for a quick start.
2. Poll `GET /orders?updated_since=<last cursor>` (every few minutes) and create the order in your
   system; `PATCH /orders/{id}` with `external_reference` so both sides share the number.
3. Push shipments with `POST /orders/{id}/fulfillments` (the store emails tracking to the buyer).
4. Push stock with `PUT /inventory`.
5. Optionally own the catalog: `PUT /products`, `PUT /categories` (or read the store's with
   `GET /products`, `GET /categories` to import and map it first).

Several systems can be connected at once, each with its own revocable key — useful for running an
old and a new ERP side by side during a switch.

**Break-glass.** The `STORE_API_KEY` Worker secret still authenticates every endpoint, so a store
whose owner is unreachable can be operated, and a brand-new store can be seeded before an owner
exists. It is not a connection: `GET /connect` returns `null` for it and `DELETE /connect` is a 409.
Rotate it on the Worker. Both sign-in and code exchange lock an address after repeated failures
(`429 rate_limited`).

## Orders

`GET /orders?updated_since=2026-09-13T00:00:00Z&limit=100&cursor=…` returns
`{ "data": [Order…], "next_cursor": "…"|null }`. Ordering is `updated_at, id` ascending so
a consumer can keep a watermark; `updated_since` is inclusive, so overlap the previous
watermark by a minute and de-duplicate by `id`.

```json
{
  "id": "ord_01J9…", "number": "1042",
  "status": "paid",
  "payment": {
    "status": "paid", "provider": "stripe", "reference": "pi_3UF…", "method_label": "Card", "paid_at": "…",
    "amount_received": { "amount": 98910, "currency": "USD" },
    "fee": { "amount": 2898, "currency": "USD" },
    "net": { "amount": 96012, "currency": "USD" },
    "transaction_id": "ch_3UF…",
    "fee_reported_at": "…",
    "livemode": true
  },
  "currency": "USD", "subtotal": {…}, "shipping": {…}, "tax": {…}, "discount": {…}, "total": {…},
  "discount_code": null,
  "applied_discount": { "type": "quantity", "label": "Two-miner pack — save 5%", "percent_off": 5 },
  "customer": { "id": "cus_…", "email": "…", "name": "…", "phone": "…" },
  "shipping_address": { "name", "line1", "line2", "city", "state", "postal_code", "country" },
  "billing_address": null,
  "address_review": null,
  "shipping_method": { "code": "us", "name": "Free shipping (United States)" },
  "lines": [{ "id": "lin_…", "sku": "VDCANSX9005", "name": "…", "quantity": 1, "unit_amount": {…}, "total_amount": {…}, "fulfilled_quantity": 0 }],
  "fulfillments": [],
  "external_reference": null, "notes": null, "metadata": {},
  "created_at": "…", "updated_at": "…", "paid_at": "…", "cancelled_at": null
}
```

`number` is the human order number the buyer sees, with the store's `orders.numberPrefix` (`"VLD4200"`;
plain `"1042"` without a prefix). New numbers start at `orders.numberStart` (default 1001) or one above the
highest order on file, whichever is larger. Address orders by `id`, never by `number`.

`applied_discount` (0.14.0+) says which discount priced `discount`, so an operations system can name it instead of
showing a bare amount: `type` is `code` (a discount code) or `quantity` (a quantity tier, applied with no code),
`label` is what the buyer saw, and `percent_off` is the percent off the merchandise subtotal (`null` for a
fixed-amount code). It is `null` when nothing was taken off. A code and a tier never stack, and `discount_code`
stays set for attribution even when the tier won, so read the type from here, not from `discount_code`. Orders
placed before 0.14.0 carry the `type` with `label` and `percent_off` null.

### `address_review`: check the address before shipping (0.15.0+)

```json
"address_review": null | {
  "reasons": [ { "code": "billing_country_mismatch" | "billing_postcode_mismatch" | "address_unconfirmed", "message": "<human sentence>" } ],
  "flagged_at": "<ISO 8601>"
}
```

`null` means there is nothing to review. Otherwise each reason says, in a sentence meant for the person who ships
the order, why its shipping address should be confirmed with the buyer first. **Hold the shipment until someone
has.** `flagged_at` is when the newest reason was added. The field is on every order the Store API returns
(`GET /orders`, `GET /orders/{id}`, the answers of `PATCH`, on both `/api/store/v1` and `/api/skuio/v1`).

Why it exists: order SXC15034 (2026-12-02) was placed with the address "77 oak run ct, Byron, Georgia, 31008" and
the country set to United Kingdom (one row above United States in the list; or browser autofill). The buyer paid
international shipping, the card's billing address was US / 31008, and the parcel went to the UK and came back.
The checkout now **refuses** what is clearly wrong: a postcode that does not fit the country's format, or a state or
postcode that belongs to another country (a US state or ZIP, a Canadian province or `A1A 1A1` postal code) answers
422 on `shipping_address.country`: *"This looks like a United States address. Did you mean United States?"*.
`address_review` **flags** what only looks wrong, and never stops an order:

| `code` | When |
|---|---|
| `billing_country_mismatch` | The processor's billing address for the payer (Stripe: the charge's `billing_details.address`, else the card's country; PayPal: the payer's country) is in another country than the shipping address. |
| `billing_postcode_mismatch` | Also: the billing postcode **equals** the shipping postcode while the countries differ. That is the SXC15034 signature: almost always the buyer picked the wrong country. A different postcode in the same country is never a reason (people ship to work and family). |
| `address_unconfirmed` | The store runs Google Address Validation (`GOOGLE_ADDRESS_VALIDATION_KEY`) and it could not confirm the address: incomplete (unless USPS confirms the US address and Google would accept it), not deliverable as entered (USPS DPV for US addresses), a state, city or postcode that does not match the rest, or Google placing the address in a different country with confidence. `metadata.address_validation` is `confirmed`, `unconfirmed` (with `metadata.address_validation_notes`) or `unavailable` (the call failed or took over 2.5 s; the order went through unchecked). |

The billing reasons are written **in the same database batch that marks the order paid**, so a consumer never reads
a paid order whose review is still to come. `address_unconfirmed` is written when the order is placed. Manual,
bitcoin and BTCPay payments carry no billing address and add no billing reasons. A consumer should treat an unknown
`code` as a reason to review too: more may be added. The store also shows the review on its own `/admin/orders/`
page and puts *"⚠ Address needs review before shipping: …"* at the top of the merchant's new-order email.

Order status: `pending_payment | paid | processing | partially_fulfilled | fulfilled | cancelled | refunded`.

`pending_payment` means the buyer completed the store's checkout (contact, address, shipping
method, priced lines) and payment has not been confirmed. For a processor adapter (`stripe`)
that is a hosted checkout the buyer may still be on — or may have abandoned. **A processor
checkout still unpaid 24 hours after `created_at` is expired**: the store moves it to
`cancelled` (with `cancelled_at`) the next time it does housekeeping, which happens lazily
at the start of `GET /orders` and of every checkout, so no cron is involved and a consumer
never sees an abandoned checkout as live for longer than a day. Lines are kept for the
record. `manual` orders never expire: they wait until the operations system marks them paid.
If the processor reports a payment for an order that was already expired, the store marks it
`paid` and reopens it (`cancelled_at` back to null, `updated_at` bumped) — money arrived, and
a paid order is never lost — so a consumer that mirrors `cancelled` must accept a later
`paid`. `payment.provider` is set as soon as the adapter starts (`stripe`, `manual`), before
`payment.status` becomes `paid`.

`payment.method_label` names the method the buyer actually paid with — `Card`, `Link`, `Affirm`,
`Klarna`, `Afterpay / Clearpay`, `Cash App Pay`, `ACH bank debit`, … — read from the Stripe charge's
`payment_method_details`, or `null` when the processor did not say. (Before 0.11.0 a Stripe order
named the first method Checkout *allowed*, so most read `Card` whatever was used; those labels are not
rewritten.)

### What the processor captured and kept

`payment` carries what the processor actually took, so an operations system never has to call
Stripe or PayPal itself. Money values are the same `{ amount, currency }` (integer minor units)
as every other amount:

| Field | Meaning | Stripe | PayPal |
|---|---|---|---|
| `amount_received` | What the processor captured for this order | PaymentIntent `amount_received`, in the charge currency | capture `seller_receivable_breakdown.gross_amount` |
| `fee` | What the processor kept, **in its settlement currency** (may differ from the order's) | `balance_transaction.fee` / `.currency` | `paypal_fee` |
| `net` | `amount_received` − `fee`, in the settlement currency | `balance_transaction.net` | `net_amount` |
| `transaction_id` | The processor's charge / capture id | `ch_…` (the intent's `latest_charge`) | capture id (also `reference`) |
| `fee_reported_at` | When the store recorded the fee (ISO 8601) | | |
| `livemode` (0.13.0+) | `true` live, `false` **test / sandbox: no money moved**, `null` unknown (manual, bitcoin, btcpay, or paid before 0.13.0) | the session / PaymentIntent `livemode` | `PAYPAL_ENV=live` |

All five are `null` until known. The Stripe and PayPal adapters record them when they confirm the
payment (webhook or the buyer's return). Stripe can create the balance transaction a moment after
the charge, so `fee` may still be `null` then; `GET /orders/{id}` fills it in: for a paid (or
since refunded) `stripe`/`paypal` order whose `fee` is `null`, the store asks the processor first,
stores the answer and returns it. If the processor is unreachable the GET still succeeds, with
`fee: null`. The list endpoint never calls a processor. Recording a fee bumps the order's
`updated_at`, so the next `GET /orders?updated_since=` returns it. `manual`, `bitcoin` and `btcpay`
orders always have all five `null`; a fee is never invented, and a processor-side refund does not
change them.

**`livemode: false` is never money received.** A store that went live still holding a Stripe test key
took test-mode "paid" orders that an operations system then shipped (SKU-9165). A consumer must hold a
`livemode: false` order from fulfilment and not record it as paid; `null` is not test mode and is
treated as before. The kit's checkout also refuses a test key on the live domain, so on a correctly
deployed store `false` only appears on staging.

`GET /health` (0.13.0+) carries `payments`: for each adapter that can tell, whether its credentials
reach the processor's live mode and which account — `{"stripe": {"livemode": true, "account_id": "acct_…"}}`
(`livemode: null` with an `error` when the processor could not be asked). Manual and bitcoin are left out.
The template also serves a public, unauthenticated `GET /api/health` for monitors (503 when payments are
not fit for the host); it is not part of the Store API.

`PATCH /orders/{id}` accepts any of `external_reference` (string), `status: "cancelled"`,
`payment: { "status": "paid"|"refunded"|"failed", "provider"?, "reference"?, "paid_at"? }`
(how a `manual` order gets marked paid from the operations system).

`POST /orders/{id}/fulfillments` body:
```json
{ "external_id": "sof_812", "carrier": "UPS", "service": "Ground", "tracking_number": "1Z…",
  "tracking_url": "https://…", "shipped_at": "…", "lines": [{ "sku": "VDCANSX9005", "quantity": 1 }],
  "notify_customer": true }
```
Returns `201` with the fulfilment the first time and `200` with the same one on redelivery.
The store raises `fulfilled_quantity` on the lines, moves the order to `partially_fulfilled`
or `fulfilled`, and emails the buyer once per fulfilment. Optional `notify_copy_to` (0.16.0+) is an email
address that gets the same shipping email as a separate message, so the buyer never sees it; it is ignored
when `notify_customer` is `false`, and a failed copy never affects the buyer's email.

A quantity above what is still unfulfilled is refused with `422`. When one sold unit ships in several boxes (a
bundle), report it once as usual, and send each later box with `"extra_parcel": true` on that line (0.17.0+; older
stores ignore the flag and answer `422`). Its `quantity` is the units the parcel belongs to, which must already be
fulfilled. The store records the shipment and emails its tracking, but raises nothing: `fulfilled_quantity` and the
order status stay as they are. A box can mix extra-parcel lines with newly shipped ones, for different SKUs.

### Refunds (0.12.0+)

The store refunds through the processor that took the payment, so an operations system never holds
processor credentials. Built in: `stripe` (`POST /v1/refunds` against the PaymentIntent, or the charge)
and `paypal` (`POST /v2/payments/captures/{capture}/refund`). `manual`, `bitcoin` and `btcpay` cannot
refund (their `PaymentAdapter` has no `refund()`): money taken outside the store goes back outside it.

Every order carries:

```jsonc
"payment": {
  …,
  "refundable": true,                                   // the provider can refund, the payment is paid, something is left
  "refunded": { "amount": 1500, "currency": "USD" },    // pending + succeeded refunds
  "refundable_amount": { "amount": 108400, "currency": "USD" } // amount_received (or total) − refunded; 0 unless paid
},
"refunds": [Refund, …]                                   // oldest first (newest last)
```

A store older than 0.12.0 has none of these fields. A partly refunded order stays `payment.status: "paid"`;
once the succeeded refunds reach what was received the payment becomes `refunded` (and, as with every
refund, the order status `refunded`), and `updated_at` moves on every refund change.

A refund:

```jsonc
{
  "id": "rf_…", "order_id": "ord_…",
  "status": "pending" | "succeeded" | "failed",
  "amount": { "amount": 1500, "currency": "USD" },
  "shipping": { "amount": 0, "currency": "USD" } | null,           // part of amount that is shipping (informational)
  "lines": [{ "sku": "X", "quantity": 1, "amount": {…} }],         // informational, may be []
  "reason": "…" | null, "note": "…" | null,
  "provider": "stripe", "reference": "re_…" | null,                // the processor's refund id
  "failure_reason": "…" | null,
  "idempotency_key": "sku-crr-123-1",
  "source": "api" | "processor",                                   // processor: made in the Stripe/PayPal dashboard
  "created_at": "…", "updated_at": "…"
}
```

`POST /orders/{id}/refunds` (scope `refunds`):

```json
{ "idempotency_key": "sku-crr-123-1", "amount": { "amount": 1500, "currency": "USD" },
  "shipping": { "amount": 0, "currency": "USD" }, "lines": [{ "sku": "X", "quantity": 1, "amount": { "amount": 1500, "currency": "USD" } }],
  "reason": "Damaged", "note": "internal", "notify_customer": true }
```

`idempotency_key` (1–100 characters) and `amount` (> 0, the order currency) are required; `shipping` ≤
`amount`; each line's `sku` must be on the order and its `quantity` at most what was ordered; `reason` ≤ 255,
`note` ≤ 1000 characters. With `notify_customer: true` the store emails the buyer a refund notice (not for a
failed refund).

- `201 { "data": Refund }` — made; `status` is `succeeded` or `pending`.
- `200 { "data": Refund }` — this `idempotency_key` was already used on this order: the existing refund,
  whatever its status. **The processor is never called twice for one key** — retry a failed refund with a new key.
- `409 refund_unsupported` — the order's provider cannot refund, or the order is not paid (or already fully refunded).
- `422 validation_failed` — the amount is more than `refundable_amount`, a currency or line does not match, …
  The amount is reserved by one conditional insert that sums the order's pending and succeeded refunds in the same
  statement, so concurrent requests can never refund more than was received; the loser gets this 422.
- `502 { "error": { "code": "processor_error", "message" }, "data": Refund }` — the processor answered and refused;
  the refund is kept with `status: "failed"` and `failure_reason`.
- When the processor does **not** answer (timeout, network, 5xx) the money may have moved, so the refund is kept
  `pending` (`201`, amount still reserved), never `failed`. A later `GET` replays the same processor idempotency
  key to learn the outcome — only within 23 hours of creation, inside Stripe's 24-hour key window; after that the
  processor webhook settles it.

The processor call carries an idempotency key of its own (`Idempotency-Key: storefront-refund-<refund id>` for
Stripe, `PayPal-Request-Id` for PayPal) and the store's refund id (Stripe `metadata.refund_id`, PayPal
`custom_id`), so a later webhook updates the row it belongs to — including a refund recorded as failed because
the processor could not be reached.

`GET /orders/{id}/refunds` and `GET /orders/{id}/refunds/{refund_id}` (scope `orders`): a `pending` refund is
re-checked with the processor first (bounded; a processor error never fails the read).

**Refunds made in the processor.** Stripe `charge.refunded` / `charge.refund.updated` / `refund.*` and PayPal
`PAYMENT.CAPTURE.REFUNDED` webhooks — partial refunds included — update the matching row, or insert one with
`source: "processor"` for a refund made in the processor's dashboard (counted against `refundable_amount` like
any other).

## Quotes (request for quote)

A buyer asks for a price instead of checking out — a volume order, a lead-time question, a
purchase-order buyer. **No account is needed:** a guest gives a name and an email, the store files
the request under a customer keyed by that email (exactly as a guest checkout does) and emails them
a link back to the quote. A signed-in buyer also finds it at `/account/quotes/`.

```
buyer (guest or signed in) ─▶ POST /api/quotes ─▶ quote(requested) ─▶ emails buyer + merchant
SKU.io GET /quotes (updated_since) ─▶ prices it ─▶ PATCH /quotes/{id} { offer } ─▶ quote(quoted) ─▶ "your quote is ready"
buyer accepts on /quotes/{id}/ ─▶ quote(accepted) + order(pending_payment, manual) ─▶ GET /orders (metadata.quote_id)
                       declines ─▶ quote(declined)        offer passes expires_at ─▶ quote(expired) ─▶ re-offer to renew
```

`GET /quotes?updated_since=…&cursor=…&limit=50` returns `{ "data": [Quote…], "next_cursor" }` with
the same watermark discipline as orders (`updated_at, id` ascending, inclusive, de-duplicate by `id`).
Offers past their `expires_at` become `expired` before the page is read, so no cron is involved.

```json
{
  "id": "quo_01J9…", "number": "Q1001", "status": "requested", "currency": "USD",
  "customer": { "id": "cus_…", "email": "buyer@agency.gov", "name": "Sam Procurement", "phone": null },
  "company": "Field Office 7", "message": "Need delivery before the end of the fiscal year.",
  "shipping_address": null,
  "lines": [{ "id": "qln_…", "sku": "BAG-40L", "name": "40L patrol pack", "quantity": 40,
              "list_amount": { "amount": 24900, "currency": "USD" }, "unit_amount": null, "total_amount": null }],
  "subtotal": null, "shipping": null, "tax": null, "total": null, "note": null, "expires_at": null,
  "external_reference": null, "order_id": null, "decline_reason": null, "metadata": {},
  "created_at": "…", "updated_at": "…", "quoted_at": null, "accepted_at": null, "declined_at": null, "cancelled_at": null
}
```

Quote status: `requested | quoted | accepted | declined | expired | cancelled`. `list_amount` is the
catalog price when the buyer asked, for reference; the priced fields stay `null` until an offer.
Sold-out products can be requested — lead time is part of the answer.

`PATCH /quotes/{id}` accepts any of `external_reference`, `status: "cancelled"` (withdraw; an
accepted quote is a `409` — cancel its order), and `offer`:

```json
{ "offer": {
    "lines": [{ "sku": "BAG-40L", "quantity": 40, "unit_amount": { "amount": 19900, "currency": "USD" } },
              { "sku": "CUSTOM-PATCH", "name": "Embroidered unit patch", "quantity": 40, "unit_amount": { "amount": 450, "currency": "USD" } }],
    "shipping": { "amount": 6500, "currency": "USD" }, "tax": null,
    "expires_at": "2026-11-30T00:00:00Z", "note": "Ships in 3 weeks. Net 30 on PO.",
    "notify_customer": true } }
```

The offer **replaces** the lines: change a quantity, drop a line, or add an alternative (a SKU the
store does not list needs a `name`). Currency must be the store's; `expires_at` must be in the
future (or `null`, open-ended). It moves the quote to `quoted` and, unless `notify_customer` is
`false`, emails the buyer a link to accept. Re-offering a `quoted` or `expired` quote revises it;
`accepted`, `declined` and `cancelled` are final (`409`).

**Acceptance is the buyer's.** It places an order at exactly the offered lines, shipping and tax —
pay-later (`payment.provider: "manual"`, never expired as an abandoned checkout), shipping method
`{ "code": "quote" }`, `metadata.quote_id`, `metadata.quote_number`, `metadata.po_number` when the
buyer gave one, and `metadata.quote_external_reference` when you stamped one. It arrives through
`GET /orders` like any other order; mark it paid with `PATCH /orders/{id}` when the invoice is paid.

The store's merchant address hears about every request and answer (`QUOTE_NOTIFICATION_EMAIL`, else
`ORDER_NOTIFICATION_EMAIL`). One email address may send `quotes.maxRequestsPerHour` requests an hour
(default 5); quote numbers take `quotes.numberPrefix` (default `Q`) from `quotes.numberStart` (1001).

## Reading the catalog

The write endpoints alone make the operations system the only possible source of truth. The
read endpoints are what let it **import** a store that already has a catalog, map those
products to its own, and notice drift afterwards — the same import-then-map shape every other
sales channel uses.

`GET /products?updated_since=…&cursor=…&limit=50&active=true` returns
`{ "data": [Product…], "next_cursor": "…"|null }`. Ordering is `updated_at, sku` ascending, so
the same watermark discipline as orders applies: overlap the previous watermark and
de-duplicate by `sku`. `limit` is 1–200 (default 50). `active` is optional — **omit it and
inactive products come back too**, which is how a withdrawal becomes visible. A product's
`updated_at` also moves when its stock changes (a `PUT /inventory` with a new quantity, or a
paid or cancelled order), so polling `updated_since` picks up stock drift without a full sweep. A `limit`,
`updated_since`, `active` or `cursor` the store did not issue is a `422`, never a silent clamp.

```json
{
  "sku": "VDCANSX9005",
  "name": "Acura NSX 1990-2005 Vertical Lambo Doors",
  "slug": "acura-nsx-1990-2005-vertical-lambo-doors",
  "description_html": "…", "short_description_html": null,
  "price": { "amount": 119900, "currency": "USD" },
  "compare_at": null,
  "attributes": { "Fits": "1990-2005" },
  "active": true, "position": 0, "legacy_path": "/shop/acura/nsx-1990-2005/…/",
  "categories": [{ "id": "11", "slug": "nsx-1990-2005", "name": "NSX 1990-2005" }],
  "images": [{ "url": "https://cdn.example.com/nsx.jpg", "alt": "NSX", "position": 0 }],
  "inventory": { "available": 12, "allow_backorder": false, "updated_at": "2026-09-14T01:20:00.000Z" },
  "created_at": "2026-09-10T22:03:11.000Z",
  "updated_at": "2026-09-14T01:20:00.000Z"
}
```

`images[].url` is **always an absolute URL** the consumer can load as-is. A store may keep
images as bare filenames or paths (`"civic.jpg"`, served by the site at a fingerprinted
`/_astro/civic.<hash>.jpg`); the API resolves each through the store's `imageUrl` option of
`handleStoreApi` — the reference template passes its `resolveImage()` against the site URL —
and otherwise passes an absolute URL through unchanged and resolves a relative one against the
request origin. That last fallback is only a guess at where the file lives: a store whose
assets are fingerprinted must pass `imageUrl`, or the URL will 404. URLs pushed through
`PUT /products` (hosted images) come back exactly as sent.

Two shapes to handle rather than assume away. `inventory` is `null` when the store holds no
stock row for that SKU, which is **not** the same as `available: 0`. And a `categories` entry
carries `slug: null, name: null` when the product links to a category id the store never
received — the link is reported rather than dropped, so the importer can see the gap.

`GET /products/{sku}` returns one product in the same shape, `404 not_found` when unknown.
Inactive products are readable.

`GET /categories?cursor=…&limit=500` returns `{ "data": [Category…], "next_cursor": … }`,
ordered by `(parent_id, position, id)` with a null parent sorting first, so parents arrive
before their children within a branch. Each row carries `product_count`. `limit` is 1–1000
(default 500).

## Inventory, products, categories

`PUT /inventory` `{ "items": [{ "sku", "available": 12, "allow_backorder": false }] }` (`available` is a non-negative integer) →
`{ "data": { "updated": 12, "unknown_skus": [] } }`. Status is derived: `available <= 0`
→ `out_of_stock` (or `backorder` when allowed), `<= low_stock_threshold` → `low_stock`,
else `in_stock`.

`PUT /products` `{ "products": [{ "sku", "name", "slug"?, "description_html"?, "short_description_html"?,
"price": {…}, "compare_at_price": {…}|null, "images": [{ "url", "alt"? }], "category_ids": ["…"],
"attributes": { "Fits": "…" }, "active": true, "position"? }] }` → `{ "data": { "upserted": n } }`.

`PUT /categories` `{ "categories": [{ "id", "name", "slug"?, "parent_id", "description_html"?,
"image": { "url", "alt"? }|null, "position" }] }` → `{ "data": { "upserted": n } }`. Ids are the
operations system's ids as strings; slugs default to a slugified name and stay stable once set.

**Migration-safe identity.** A category is identified by `id`. When an `id` is unknown to the
store but a category with the same slug under the same `parent_id` already exists (a seeded
tree, an earlier system's ids), the store **adopts** that row: it is re-keyed to the incoming
`id` and its products and child categories move with it — no suffixed duplicate is created.
When the `id` is known and a same-parent row owns the natural slug, that duplicate is merged
into the incoming category. Parents are resolved within the batch first (by id, then by the
same rule), so a whole tree pushed with new ids over a seeded tree lands on the existing
nodes. A slug is only suffixed (`<slug>-<id>`) when it is owned by a category under a
*different* parent, or when the batch itself claims the same slug twice. Products are always
keyed by SKU and are unaffected by category re-keying. A second identical push changes nothing.

## Payouts

A payout is money a processor sent to (or pulled from) the merchant's bank. The store reads its
processor with the key it already holds and itemises each payout, so an operations system can post
one accounting document per payout and match the bank deposit to the cent, without ever holding
processor credentials. Read with the `orders` scope (or the `STORE_API_KEY` secret). **Stripe is the
only built-in payout provider**; `paypal`, `manual`, `bitcoin` and `btcpay` have none.

**PayPal is not a payout provider.** The PayPal balance is the merchant's own account, not money in
transit to a bank: each PayPal order lands in it as its own deposit. So there is nothing to group
into payouts — each order's money and PayPal's fee are reported on the order itself
(`payment.amount_received`, `fee`, `net`; see [What the processor captured and
kept](#what-the-processor-captured-and-kept)), and the operations system books them per order. Moving
money from PayPal to the bank is a transfer between two of the merchant's accounts, booked there.

| Method | Path | Returns |
|---|---|---|
| GET | `/payouts?provider=stripe&created_since=2026-10-01T00:00:00Z&cursor=…&limit=50` | `{ "data": [Payout…], "next_cursor": "…"\|null, "providers": ["stripe"], "accounts": [{ "provider": "stripe", "account_id": "acct_…" }] }` |
| GET | `/payouts/{provider}/{id}` | `{ "data": Payout }` |
| GET | `/payouts/{provider}/{id}/lines?cursor=…&limit=100` | `{ "data": [PayoutLine…], "next_cursor": "…"\|null }` |

**List.** Ordered by `created_at, provider, id` ascending. `provider` is optional: without it the
list merges every payout-capable processor on the store (`providers` names them; empty when there
are none) — with the built-in adapters that is Stripe alone; a store that adds its own payout-capable
adapter is merged with it. `created_since` is inclusive and defaults to 90 days ago. `limit` is 1–100
(default 50). An unknown provider, or one without payouts (`paypal` included), is `404 not_found`.

The cursor is opaque: echo it back. It freezes three things from the first page, so later pages
never recompute them from the clock: the lower bound (`created_since`, or 90 days before the first
page); **the run's clock**, so every page reads the processor as of the same moment and a payout
created after the first page waits for the next run instead of landing behind the cursor; and, for a
merged list, one upper cutoff — now minus the largest reporting lag among the merged processors
(Stripe has none; a custom adapter may declare `reportingLagMs`) — so a processor that reports late
can never have a payout appear behind a cursor another processor already moved past. Because a
merged list fails as a whole when one processor refuses, a consumer that records per-processor sync
errors should page each provider separately (`?provider=stripe`).

**`accounts`** names the processor account of every payout-capable provider on the store (not only
the one `provider` asks for): `[{ "provider": "stripe", "account_id": "acct_1ExAmPlE00000000" }]`,
ordered by provider. It is the same id the payouts carry in `account_id`, read once and cached, so a
consumer can notice the store switched processor accounts even when no new payout has arrived. A
provider whose account cannot be read (a Stripe restricted key without account read) is left out,
never an error.

**Payout:**
```json
{ "id": "po_1ExAmPlE0000000000Payout", "provider": "stripe", "account_id": "acct_1ExAmPlE00000000",
  "status": "paid", "amount": { "amount": 49688, "currency": "usd" },
  "arrival_date": "2026-11-03", "created_at": "2026-11-03T00:08:09Z",
  "method": "standard", "destination_label": "Bank ••6789", "line_count": 2 }
```

| Field | Meaning |
|---|---|
| `account_id` | The processor account that paid out: Stripe `acct_…`. Two stores on one Stripe account report the same id. |
| `status` | `pending \| in_transit \| paid \| failed \| canceled`. Only `paid` payouts are final; `failed` and `canceled` never settle anything (Stripe puts their transactions in a later payout). |
| `amount` | What reached the bank, integer minor units, **negative for a debit** (Stripe pulling money to cover a negative balance). |
| `arrival_date` | `YYYY-MM-DD` the bank receives it. |
| `created_at` | ISO 8601 UTC, second precision. |
| `method` | Stripe `standard` / `instant`. |
| `destination_label` | e.g. `Bank ••6789` when the key may read the bank account; else `null`. |
| `line_count` | How many lines `/lines` returns. **`null` in the list** (counting a Stripe payout costs extra calls). `GET /payouts/{provider}/{id}` fills it, except for a Stripe payout of more than 1,000 lines (counting it would take more than ten Stripe calls), where it is `null`. **Page `/lines` to exhaustion rather than trusting `line_count`** (SKU.io does). |

**PayoutLine:**
```json
{ "id": "txn_1ExAmPlE000000000Charge1", "type": "charge", "category": "charge",
  "source_id": "ch_1ExAmPlE00000000000Charge1", "order_id": "ord_example0000000000001", "order_number": "15000",
  "payment_reference": "pi_…", "payment_method": { "type": "card", "label": "Card" },
  "gross": { "amount": 17078, "currency": "usd" }, "fee": { "amount": 525, "currency": "usd" },
  "net": { "amount": 16553, "currency": "usd" },
  "fee_details": [{ "type": "stripe_fee", "amount": 525, "description": "Stripe processing fees" }],
  "created_at": "2026-10-27T12:53:15Z", "available_on": "2026-11-03", "description": "Example Store order EX15000" }
```

| Field | Meaning |
|---|---|
| `id` | Stripe balance transaction `txn_…`. |
| `type` | Stripe's balance transaction `type`. |
| `category` | Normalised, table below. |
| `source_id` | The object behind it (`ch_…`, `py_…`, `re_…`, `du_…`, or `null` for a billing fee). For a charge it equals the order's `payment.transaction_id`. |
| `order_id`, `order_number` | The store order, from the charge's `metadata.order_id` / `order_number` (a refund or dispute reads the charge it is for). When only one of the two is known, the store fills the other from its own orders. `null` for lines no order owns (fees, test charges). `order_number` has no prefix (`"15000"`). |
| `payment_reference` | The order's `payment.reference` when known: the PaymentIntent `pi_…`. |
| `payment_method` | The method the money was paid with: `{ "type", "label" }`, e.g. `{ "type": "affirm", "label": "Affirm" }`. `type` is Stripe's payment method type (`card`, `link`, `affirm`, `klarna`, `afterpay_clearpay`, `cashapp`, `us_bank_account`, …), read from the charge's `payment_method_details` (a refund or dispute: the charge it is for); `label` is for people. `null` when Stripe does not say (fees, transfers) — and absent from stores older than 0.11.0, so read a missing field as `null`. |
| `gross`, `fee`, `net` | Integer minor units **in the payout currency** (Stripe has already converted a charge taken in another currency). Always `gross − fee = net`. |
| `fee_details` | Stripe's breakdown (`stripe_fee`, `tax`, `application_fee`, …); `amount` is integer minor units in the payout currency. |
| `available_on` | `YYYY-MM-DD` the funds became available. |

**`charge` or `payment`?** Both are a customer paying, and both are category `charge`. Stripe calls a
card payment a `charge` (`ch_…`) and a payment made with any other method — buy now, pay later
(Affirm, Klarna, Afterpay), Link, Cash App Pay, bank debits — a `payment` (often `py_…`). Which
method it was is `payment_method`; don't infer it from `type`.

**Sign conventions.** The signs are Stripe's balance: money in is positive, money out negative, and
`fee` is what Stripe kept (negative when it gave a fee back). So a refund is `gross −3000, fee 0,
net −3000`; a lost dispute `gross −5000, fee 1500, net −6500`; its reversal when won `gross 5000,
fee −1500, net 6500`; a standalone billing fee `gross −200, fee 0, net −200`. **The `net` of a
payout's lines sums to its `amount`** (Stripe's own `payout` row is left out of the lines; the kit's
tests assert this on a real payout).

| Stripe `reporting_category` (else `type`) | `category` |
|---|---|
| `charge`, `payment`, `charge_failure` | `charge` |
| `refund`, `payment_refund`, `refund_failure`, `payment_failure_refund` | `refund` |
| `dispute` | `dispute` |
| `dispute_reversal` | `dispute_reversal` |
| `fee`, `stripe_fee`, `tax`, `network_cost` | `fee` |
| `risk_reserved_funds`, `risk_reserve_released`, `reserve_transaction`, `reserved_funds` | `reserve` |
| `adjustment`, `other_adjustment` | `adjustment` |
| `transfer`, `transfer_reversal`, `topup`, `topup_reversal` | `transfer` |
| anything else | `other` |

**Stripe.** A payout is a Stripe payout; its lines are `balance_transactions?payout=` (Stripe only
itemises automatic payouts: a payout sent by hand from the Dashboard has `line_count: 0` and no
lines). The list walks Stripe newest-first back to `created_since` and serves the result oldest
first; a range with more than 2,000 payouts is refused with 422 (use a later `created_since`).

**A paged list reflects live statuses.** The cursor fixes which payouts a run reads, not a snapshot
of them: Stripe can move a payout from `in_transit` to `paid` (or `failed`) between two pages, or
between the list and a later read. Re-read each payout by id (`GET /payouts/{provider}/{id}`, then
its `/lines`) before relying on it — SKU.io does — and post only what that read says is `paid`.

### Processor permissions

When Stripe refuses the store's key (HTTP 401/403), the Store API answers **424**:
```json
{ "error": { "code": "processor_permission_missing",
  "message": "Stripe refused the store's key: …. Grant \"Balance: Read\" on the restricted key.",
  "details": { "provider": "stripe", "permission": "Balance: Read" } } }
```
`details.permission` is one of:

| Provider | `permission` | How the merchant grants it |
|---|---|---|
| `stripe` | `Payouts: Read` | Stripe Dashboard → Developers → API keys → the store's restricted key → ⋯ → Edit → **Payouts: Read** → Update key. (A standard secret key already has it.) |
| `stripe` | `Balance: Read` | Same screen → **Balance: Read** (needed for the lines). |
| `stripe` | `Balance transaction sources: Read` | Same screen → **Balance transaction sources: Read** (the lines read the charge, refund or dispute behind each row; Stripe names it `rak_balance_transaction_source_read` in the error). |
| `stripe` | `Account: Read` | Rare: a restricted key that cannot read its own account (`GET /v1/account`); same screen → give the key read access to the account. |

Nothing is written on a 424, and a consumer should keep what it already has for that provider.
Stripe lines cost one Stripe request per page: each row's source, and a refund's or dispute's
charge, come expanded in that request. Expanding the charge needs **Charges: Read**; a key without
it gets the lines anyway (one retry without the charge), and a refund or dispute whose charge is
not on the same page comes back with `order_id: null` instead of failing.

## Errors

`401 unauthorized` (missing/wrong key) · `404 not_found` · `422 validation_failed` (with
`details` per field) · `409 conflict` (e.g. cancelling a fulfilled order) · `400 invalid_grant` (code
exchange) · `429 rate_limited` (repeated sign-in or exchange failures from one address) ·
`424 processor_permission_missing` (payouts: the processor refused the store's key; `details`
names the provider and permission) · `409 refund_unsupported` (refunds: the order's processor cannot refund, or
it is not paid) · `502 processor_error` (refunds: the processor refused; the body also carries the failed refund as `data`).
