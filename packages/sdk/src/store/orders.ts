import type { DbStatement } from '../db/driver'
import { merchantNewOrderMail, orderConfirmationMail, refundIssuedMail, shippingConfirmationMail } from '../mail/templates'
import type { Address, Fulfillment, Money, Order, OrderRefund, OrderStatus, PaymentSettlement } from '../types'
import { chunk, placeholders, type StoreContext } from './context'
import { newId } from './crypto'
import { normalizeEmail } from './customers'
import { billingReviewReasons, mergeAddressReview } from '../address-review'
import { conflict, invalid, notFound } from './errors'
import type { EventsService } from './events'
import type { InventoryService } from './inventory'
import { addressReviewJson, ORDER_SELECT, rowToFulfillment, rowToOrder, rowToRefund, type FulfillmentLineRow, type FulfillmentRow, type OrderLineRow, type OrderRow, type RefundRow } from './rows'

export interface PaymentRecord {
  provider: string
  reference?: string | null
  methodLabel?: string | null
  paidAt?: string | null
  /** What the processor actually charged, when it may differ from the order (promotion codes). */
  amount?: Money
  adjustments?: { discount?: Money; tax?: Money; total?: Money }
  /** What the processor captured and kept, when the adapter knows it at confirmation time. */
  settlement?: PaymentSettlement
  /** Live mode (true), test / sandbox mode (false), or unknown (null / omitted). */
  livemode?: boolean | null
  /** The processor's billing address for the payer (country and postcode are what is read); compared with the ship-to. */
  billingAddress?: Address | null
}

export interface FulfillmentInput {
  external_id: string
  carrier?: string | null
  service?: string | null
  tracking_number?: string | null
  tracking_url?: string | null
  shipped_at?: string | null
  /**
   * `extra_parcel`: this parcel carries more of units an earlier shipment already counted (the second box of one
   * bundle). It is recorded and emailed, and counts nothing towards the order.
   */
  lines: { sku: string; quantity: number; extra_parcel?: boolean }[]
  notify_customer?: boolean
  /** Sent the same shipping email as a separate message (the buyer never sees it), only when the buyer is emailed. */
  notify_copy_to?: string | null
}

/** Processor checkouts still unpaid after this long are treated as abandoned. */
export const ABANDONED_AFTER_MINUTES = 1440

export interface ChangedPage {
  orders: Order[]
  nextCursor: string | null
}

const encodeCursor = (updatedAt: string, id: string) => btoa(`${updatedAt}|${id}`).replace(/=+$/, '')
const decodeCursor = (cursor: string): { updatedAt: string; id: string } | null => {
  try {
    const raw = atob(cursor)
    const i = raw.lastIndexOf('|')
    if (i < 0) return null
    return { updatedAt: raw.slice(0, i), id: raw.slice(i + 1) }
  } catch {
    return null
  }
}

export class OrdersService {
  constructor(
    private readonly ctx: StoreContext,
    private readonly events: EventsService,
    private readonly inventory: InventoryService
  ) {}

  // ---- reads -------------------------------------------------------------

  async get(id: string): Promise<Order | null> {
    const [order] = await this.hydrate(`${ORDER_SELECT} WHERE o.id = ?`, [id])
    return order ?? null
  }

  async require(id: string): Promise<Order> {
    const order = await this.get(id)
    if (!order) throw notFound('Order')
    return order
  }

  /** The confirmation page's lookup: id plus the access key issued at checkout. */
  async getWithKey(id: string, key: string): Promise<Order | null> {
    const order = await this.get(id)
    return order && key && order.accessKey === key ? order : null
  }

  /** Guest order status: number plus the email it was placed with. */
  async byNumberAndEmail(number: string, email: string): Promise<Order | null> {
    const digits = number.replace(/^\D+/, '')
    if (!/^\d+$/.test(digits)) return null
    const [order] = await this.hydrate(`${ORDER_SELECT} WHERE o.number = ? AND o.email = ?`, [Number(digits), normalizeEmail(email)])
    return order ?? null
  }

  async forCustomer(customerId: string): Promise<Order[]> {
    return this.hydrate(`${ORDER_SELECT} WHERE o.customer_id = ? ORDER BY o.created_at DESC, o.number DESC`, [customerId])
  }

  async getForCustomer(id: string, customerId: string): Promise<Order | null> {
    const [order] = await this.hydrate(`${ORDER_SELECT} WHERE o.id = ? AND o.customer_id = ?`, [id, customerId])
    return order ?? null
  }

  async byPaymentReference(provider: string, reference: string): Promise<Order | null> {
    const [order] = await this.hydrate(`${ORDER_SELECT} WHERE o.payment_provider = ? AND o.payment_reference = ?`, [provider, reference])
    return order ?? null
  }

  /** The order `provider` took payment for under `reference`: its payment reference (`pi_…`) or transaction id (`ch_…`). */
  async byPaymentOrTransaction(provider: string, reference: string): Promise<Order | null> {
    const byReference = await this.byPaymentReference(provider, reference)
    if (byReference) return byReference
    const [order] = await this.hydrate(`${ORDER_SELECT} WHERE o.payment_provider = ? AND o.payment_transaction_id = ?`, [provider, reference])
    return order ?? null
  }

  /**
   * Just id, number and payment reference of the orders named by id or by `provider`'s payment
   * reference — what a payout line needs — in a bounded number of queries (one per 80 keys of each
   * kind). Missing orders are simply absent; a database error is thrown, never swallowed.
   */
  async paymentLinks(provider: string, ids: string[], references: string[]): Promise<{ id: string; number: string; reference: string | null }[]> {
    type Row = { id: string; number: number; payment_reference: string | null }
    const out = new Map<string, { id: string; number: string; reference: string | null }>()
    const add = (rows: Row[]) => {
      for (const r of rows) out.set(r.id, { id: r.id, number: String(r.number), reference: r.payment_reference })
    }
    for (const part of chunk([...new Set(ids)])) {
      add((await this.ctx.db.prepare(`SELECT id, number, payment_reference FROM orders WHERE id IN (${placeholders(part.length)})`).bind(...part).all<Row>()).results)
    }
    for (const part of chunk([...new Set(references)])) {
      const sql = `SELECT id, number, payment_reference FROM orders WHERE payment_provider = ? AND payment_reference IN (${placeholders(part.length)})`
      add((await this.ctx.db.prepare(sql).bind(provider, ...part).all<Row>()).results)
    }
    return [...out.values()]
  }

  /** Newest first, for the owner's order list. Unpaid processor checkouts are left out unless asked for. */
  async recent(opts: { limit?: number; includeUnpaid?: boolean } = {}): Promise<Order[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500)
    const where = opts.includeUnpaid ? '' : ` WHERE o.payment_status != 'unpaid' OR COALESCE(o.payment_provider, 'manual') = 'manual'`
    return this.hydrate(`${ORDER_SELECT}${where} ORDER BY o.created_at DESC, o.number DESC LIMIT ?`, [limit])
  }

  /**
   * The owner's order list: newest first, filtered and paged, with the total for paging. `query` matches the
   * buyer's email or name, the order number with or without the store's prefix ("VLD4200", "4200", "#4200"), or an
   * imported order's original number. Orders copied from an earlier platform carry `metadata.imported_from` (e.g.
   * "woocommerce") and `metadata.original_number`; `source` separates them from the store's own. Unpaid processor
   * checkouts (abandoned) are left out unless `includeUnpaid`.
   */
  async search(
    opts: { query?: string; status?: OrderStatus; source?: 'store' | 'imported'; includeUnpaid?: boolean; limit?: number; offset?: number } = {}
  ): Promise<{ orders: Order[]; total: number }> {
    const where: string[] = []
    const args: (string | number)[] = []
    const query = opts.query?.trim()
    if (query) {
      const prefix = this.ctx.config.orders.numberPrefix.toLowerCase()
      let number = query.replace(/^#/, '').trim()
      if (prefix && number.toLowerCase().startsWith(prefix)) number = number.slice(prefix.length)
      where.push(`(o.email LIKE ? OR c.name LIKE ? OR CAST(o.number AS TEXT) = ? OR json_extract(o.metadata_json, '$.original_number') LIKE ?)`)
      args.push(`%${query.toLowerCase()}%`, `%${query}%`, number.trim(), `%${query}%`)
    }
    if (opts.status) {
      where.push('o.status = ?')
      args.push(opts.status)
    }
    if (opts.source === 'imported') where.push(`json_extract(o.metadata_json, '$.imported_from') IS NOT NULL`)
    if (opts.source === 'store') where.push(`json_extract(o.metadata_json, '$.imported_from') IS NULL`)
    if (!opts.includeUnpaid) where.push(`(o.payment_status != 'unpaid' OR COALESCE(o.payment_provider, 'manual') = 'manual')`)
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200)
    const offset = Math.max(Math.trunc(opts.offset ?? 0), 0)
    const counted = await this.ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id${clause}`)
      .bind(...args)
      .first<{ n: number }>()
    const orders = await this.hydrate(`${ORDER_SELECT}${clause} ORDER BY o.created_at DESC, o.number DESC LIMIT ? OFFSET ?`, [...args, limit, offset])
    return { orders, total: counted?.n ?? 0 }
  }

  async count(): Promise<number> {
    const row = await this.ctx.db.prepare(`SELECT COUNT(*) AS n FROM orders`).first<{ n: number }>()
    return row?.n ?? 0
  }

  /**
   * Orders changed since a watermark, oldest first, keyset-paged on
   * (updated_at, id). `updatedSince` is inclusive so a consumer can overlap.
   */
  async changedSince(updatedSince: string | null, cursor: string | null, limit: number): Promise<ChangedPage> {
    const size = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200)
    const where: string[] = []
    const args: (string | number)[] = []
    if (cursor) {
      const c = decodeCursor(cursor)
      if (!c) throw invalid('Invalid cursor', { cursor: 'is not a cursor this store issued' })
      where.push(`(o.updated_at, o.id) > (?, ?)`)
      args.push(c.updatedAt, c.id)
    } else if (updatedSince) {
      where.push(`o.updated_at >= ?`)
      args.push(updatedSince)
    }
    const sql = `${ORDER_SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY o.updated_at ASC, o.id ASC LIMIT ?`
    const orders = await this.hydrate(sql, [...args, size + 1])
    const page = orders.slice(0, size)
    const last = page[page.length - 1]
    return { orders: page, nextCursor: orders.length > size && last ? encodeCursor(last.updatedAt, last.id) : null }
  }

  private async hydrate(sql: string, args: (string | number)[]): Promise<Order[]> {
    const { results: rows } = await this.ctx.db.prepare(sql).bind(...args).all<OrderRow>()
    if (rows.length === 0) return []
    const ids = rows.map((r) => r.id)
    const lines = new Map<string, OrderLineRow[]>()
    const fulfillments = new Map<string, FulfillmentRow[]>()
    const fulfillmentLines = new Map<string, FulfillmentLineRow[]>()
    const refunds = new Map<string, RefundRow[]>()
    for (const part of chunk(ids)) {
      const ph = placeholders(part.length)
      const [l, f, fl, rf] = await Promise.all([
        this.ctx.db.prepare(`SELECT * FROM order_lines WHERE order_id IN (${ph}) ORDER BY position, id`).bind(...part).all<OrderLineRow>(),
        this.ctx.db.prepare(`SELECT * FROM fulfillments WHERE order_id IN (${ph}) ORDER BY created_at, id`).bind(...part).all<FulfillmentRow>(),
        this.ctx.db
          .prepare(`SELECT fl.* FROM fulfillment_lines fl JOIN fulfillments f ON f.id = fl.fulfillment_id WHERE f.order_id IN (${ph}) ORDER BY fl.sku`)
          .bind(...part)
          .all<FulfillmentLineRow>(),
        this.ctx.db.prepare(`SELECT * FROM order_refunds WHERE order_id IN (${ph}) ORDER BY created_at, id`).bind(...part).all<RefundRow>(),
      ])
      for (const r of l.results) (lines.get(r.order_id) ?? lines.set(r.order_id, []).get(r.order_id)!).push(r)
      for (const r of f.results) (fulfillments.get(r.order_id) ?? fulfillments.set(r.order_id, []).get(r.order_id)!).push(r)
      for (const r of fl.results) (fulfillmentLines.get(r.fulfillment_id) ?? fulfillmentLines.set(r.fulfillment_id, []).get(r.fulfillment_id)!).push(r)
      for (const r of rf.results) (refunds.get(r.order_id) ?? refunds.set(r.order_id, []).get(r.order_id)!).push(r)
    }
    return rows.map((r) =>
      rowToOrder(
        r,
        lines.get(r.id) ?? [],
        (fulfillments.get(r.id) ?? []).map((f) => rowToFulfillment(f, fulfillmentLines.get(f.id) ?? [])),
        (refunds.get(r.id) ?? []).map(rowToRefund)
      )
    )
  }

  // ---- writes ------------------------------------------------------------

  /**
   * Record which adapter took the order to payment. `provider` is what
   * `expireAbandoned` uses to tell a processor checkout (which can be
   * abandoned) from a `manual` order (which waits as long as it takes).
   */
  async startPayment(id: string, input: { provider: string; kind: 'redirect' | 'instructions' }): Promise<void> {
    const now = this.ctx.now()
    await this.ctx.db.batch([
      this.ctx.db.prepare(`UPDATE orders SET payment_provider = ?, updated_at = ? WHERE id = ? AND payment_status = 'unpaid'`).bind(input.provider, now, id),
      this.events.statement(id, 'payment_started', { provider: input.provider, kind: input.kind }),
    ])
  }

  /**
   * Cancel processor checkouts the buyer never finished: every
   * `pending_payment` order older than the window whose adapter is not
   * `manual`. Called lazily (Store API order list, checkout endpoint), so no
   * cron is needed; a payment that arrives later reopens the order (markPaid).
   */
  async expireAbandoned(opts: { olderThanMinutes?: number; limit?: number } = {}): Promise<number> {
    const minutes = opts.olderThanMinutes ?? ABANDONED_AFTER_MINUTES
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500)
    const now = this.ctx.now()
    const cutoff = new Date(new Date(now).getTime() - minutes * 60_000).toISOString()
    const { results } = await this.ctx.db
      .prepare(`SELECT id FROM orders WHERE status = 'pending_payment' AND COALESCE(payment_provider, '') != 'manual' AND created_at < ? ORDER BY created_at LIMIT ?`)
      .bind(cutoff, limit)
      .all<{ id: string }>()
    if (results.length === 0) return 0
    const statements = results.flatMap((r) => [
      this.ctx.db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_payment'`).bind(now, now, r.id),
      this.events.statement(r.id, 'abandoned', { after_minutes: minutes }),
    ])
    for (const part of chunk(statements, 250)) await this.ctx.db.batch(part)
    return results.length
  }

  /**
   * Record a successful payment. Idempotent: a second call for an order that
   * is already paid returns it unchanged, so webhook redelivery is harmless.
   * A cancelled order (abandoned and expired, or cancelled by operations) that
   * the processor reports paid is reopened as `paid` — money arrived, and a
   * paid order is never lost.
   */
  async markPaid(id: string, payment: PaymentRecord, opts: { notify?: boolean } = {}): Promise<Order> {
    const order = await this.require(id)
    // Already paid (webhook redelivery, or the return page beat the webhook): only fill in what the processor now knows.
    if (order.payment.status === 'paid') return payment.settlement ? this.recordSettlement(id, payment.settlement) : order
    if (order.payment.status === 'refunded') {
      this.ctx.log('orders: ignoring a payment for a refunded order', { id, provider: payment.provider, reference: payment.reference })
      return order
    }
    const reopened = order.status === 'cancelled'
    if (reopened) this.ctx.log('orders: payment arrived for a cancelled order; reopening it', { id, provider: payment.provider, reference: payment.reference })
    const now = this.ctx.now()
    const paidAt = payment.paidAt ?? now
    const discount = payment.adjustments?.discount?.amount ?? order.discount.amount
    const tax = payment.adjustments?.tax?.amount ?? order.tax.amount
    const total = payment.adjustments?.total?.amount ?? payment.amount?.amount ?? order.subtotal.amount + order.shipping.amount + tax - discount
    const nextStatus: OrderStatus = order.status === 'pending_payment' || reopened ? 'paid' : order.status
    const settled = settlementColumns(order, payment.settlement, now)
    // The billing comparison is written with the payment, in this batch: a consumer never reads a paid order without it.
    const billingReasons = billingReviewReasons(order.shippingAddress, payment.billingAddress)
    const review = mergeAddressReview(order.addressReview, billingReasons, now)
    const statements: DbStatement[] = [
      this.ctx.db
        .prepare(
          `UPDATE orders SET status = ?, payment_status = 'paid', payment_provider = ?, payment_reference = ?, payment_method_label = ?, paid_at = ?,
             payment_livemode = ?, discount = ?, tax = ?, total = ?, cancelled_at = ?, address_review_json = ?, ${SETTLEMENT_SET}, updated_at = ? WHERE id = ?`
        )
        .bind(
          nextStatus, payment.provider, payment.reference ?? null, payment.methodLabel ?? null, paidAt, livemodeColumn(payment.livemode), discount, tax, total,
          reopened ? null : order.cancelledAt, addressReviewJson(review), ...settled.values, now, id
        ),
      this.ctx.db
        .prepare(`INSERT INTO payments (id, order_id, provider, reference, status, amount, currency, method_label, created_at) VALUES (?, ?, ?, ?, 'paid', ?, ?, ?, ?)`)
        .bind(newId('pay'), id, payment.provider, payment.reference ?? null, total, order.currency, payment.methodLabel ?? null, now),
      ...this.inventory.adjustStatements(order.lines, -1),
      ...(reopened ? [this.events.statement(id, 'uncancelled', { reason: 'payment received', provider: payment.provider })] : []),
      this.events.statement(id, 'paid', { provider: payment.provider, reference: payment.reference ?? null, total, livemode: payment.livemode ?? null }),
      ...(billingReasons.length
        ? [this.events.statement(id, 'address_review_flagged', {
            codes: billingReasons.map((r) => r.code),
            billing_country: payment.billingAddress?.country ?? null,
            billing_postal_code: payment.billingAddress?.postalCode ?? null,
          })]
        : []),
    ]
    await this.ctx.db.batch(statements)
    const updated = await this.require(id)
    if (opts.notify !== false) await this.notifyPaid(updated)
    return updated
  }

  /**
   * Record what the processor captured and kept (fee, net, charge id). A field the processor did
   * not report keeps its stored value; `fee_reported_at` is stamped the first time a fee lands.
   * Bumps `updated_at` when anything changed, so `GET /orders?updated_since=` returns the order.
   * Idempotent: the same report twice changes nothing the second time.
   */
  async recordSettlement(id: string, settlement: PaymentSettlement): Promise<Order> {
    const order = await this.require(id)
    const now = this.ctx.now()
    const settled = settlementColumns(order, settlement, now)
    if (!settled.changed) return order
    await this.ctx.db.batch([
      this.ctx.db.prepare(`UPDATE orders SET ${SETTLEMENT_SET}, updated_at = ? WHERE id = ?`).bind(...settled.values, now, id),
      this.events.statement(id, 'payment_settlement_recorded', {
        transaction_id: settled.next.transactionId,
        fee: settled.next.fee?.amount ?? null,
        fee_currency: settled.next.fee?.currency ?? null,
        net: settled.next.net?.amount ?? null,
      }),
    ])
    return this.require(id)
  }

  async setPaymentStatus(id: string, input: { status: 'paid' | 'refunded' | 'failed'; provider?: string | null; reference?: string | null; paid_at?: string | null }): Promise<Order> {
    if (input.status === 'paid') {
      return this.markPaid(id, { provider: input.provider ?? 'manual', reference: input.reference ?? null, paidAt: input.paid_at ?? null })
    }
    const order = await this.require(id)
    const now = this.ctx.now()
    if (input.status === 'refunded') {
      if (order.payment.status === 'refunded') return order
      if (order.payment.status !== 'paid') throw conflict('Only a paid order can be refunded')
      // Refunds already recorded one by one (order_refunds) are in the ledger; book only the rest.
      const given = (order.refunds ?? []).filter((r) => r.status === 'succeeded').reduce((sum, r) => sum + r.amount.amount, 0)
      const remaining = Math.max(order.total.amount - given, 0)
      await this.ctx.db.batch([
        this.ctx.db
          .prepare(`UPDATE orders SET status = 'refunded', payment_status = 'refunded', payment_provider = COALESCE(?, payment_provider), payment_reference = COALESCE(?, payment_reference), updated_at = ? WHERE id = ?`)
          .bind(input.provider ?? null, input.reference ?? null, now, id),
        this.ctx.db
          .prepare(`INSERT INTO payments (id, order_id, provider, reference, status, amount, currency, method_label, created_at) VALUES (?, ?, ?, ?, 'refunded', ?, ?, ?, ?)`)
          .bind(newId('pay'), id, input.provider ?? order.payment.provider ?? 'manual', input.reference ?? order.payment.reference, -remaining, order.currency, order.payment.methodLabel, now),
        this.events.statement(id, 'refunded', { provider: input.provider ?? null, reference: input.reference ?? null }),
      ])
      return this.require(id)
    }
    // failed: the order stays open for another attempt.
    if (order.payment.status === 'paid') throw conflict('A paid order cannot be marked failed')
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(`UPDATE orders SET payment_status = 'failed', payment_provider = COALESCE(?, payment_provider), payment_reference = COALESCE(?, payment_reference), updated_at = ? WHERE id = ?`)
        .bind(input.provider ?? null, input.reference ?? null, now, id),
      this.events.statement(id, 'payment_failed', { provider: input.provider ?? null, reference: input.reference ?? null }),
    ])
    return this.require(id)
  }

  async cancel(id: string, reason: string | null = null): Promise<Order> {
    const order = await this.require(id)
    if (order.status === 'cancelled') return order
    if (order.status === 'fulfilled' || order.status === 'partially_fulfilled') throw conflict('An order that has shipped cannot be cancelled')
    const now = this.ctx.now()
    await this.ctx.db.batch([
      this.ctx.db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?`).bind(now, now, id),
      ...(order.payment.status === 'paid' ? this.inventory.adjustStatements(order.lines, 1) : []),
      this.events.statement(id, 'cancelled', reason ? { reason } : null),
    ])
    return this.require(id)
  }

  async setExternalReference(id: string, reference: string | null): Promise<Order> {
    const order = await this.require(id)
    if (order.externalReference === reference) return order
    const now = this.ctx.now()
    await this.ctx.db.batch([
      this.ctx.db.prepare(`UPDATE orders SET external_reference = ?, updated_at = ? WHERE id = ?`).bind(reference, now, id),
      this.events.statement(id, 'external_reference_set', { reference }),
    ])
    return this.require(id)
  }

  /**
   * Record a shipment. Idempotent per (order, external_id): a redelivery
   * returns the existing fulfilment with `created: false` and sends nothing.
   */
  async addFulfillment(id: string, input: FulfillmentInput): Promise<{ order: Order; fulfillment: Fulfillment; created: boolean }> {
    const order = await this.require(id)
    const existing = order.fulfillments.find((f) => f.externalId === input.external_id)
    if (existing) return { order, fulfillment: existing, created: false }
    if (order.status === 'cancelled') throw conflict('A cancelled order cannot be fulfilled')

    const details: Record<string, string> = {}
    const merged = new Map<string, number>()
    const extra = new Map<string, number>()
    input.lines.forEach((l, i) => {
      const line = order.lines.find((ol) => ol.sku === l.sku)
      if (!line) {
        details[`lines.${i}.sku`] = `is not on this order`
        return
      }
      if ((l.extra_parcel ? merged : extra).has(l.sku)) {
        details[`lines.${i}.extra_parcel`] = `must be the same on every line of ${l.sku}`
        return
      }
      if (l.extra_parcel) {
        extra.set(l.sku, (extra.get(l.sku) ?? 0) + l.quantity)
        if (extra.get(l.sku)! > line.fulfilledQuantity) details[`lines.${i}.quantity`] = `exceeds the ${line.fulfilledQuantity} fulfilled unit(s) of ${l.sku} an extra parcel can belong to`
        return
      }
      merged.set(l.sku, (merged.get(l.sku) ?? 0) + l.quantity)
      const remaining = line.quantity - line.fulfilledQuantity
      if (merged.get(l.sku)! > remaining) details[`lines.${i}.quantity`] = `exceeds the ${remaining} unfulfilled unit(s) of ${l.sku}`
    })
    if (Object.keys(details).length) throw invalid('Fulfilment lines do not match the order', details)

    const now = this.ctx.now()
    const fulfillmentId = newId('ful')
    const statements: DbStatement[] = [
      this.ctx.db
        .prepare(`INSERT INTO fulfillments (id, order_id, external_id, carrier, service, tracking_number, tracking_url, shipped_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(fulfillmentId, id, input.external_id, input.carrier ?? null, input.service ?? null, input.tracking_number ?? null, input.tracking_url ?? null, input.shipped_at ?? null, now),
    ]
    for (const [sku, quantity] of merged) {
      statements.push(this.ctx.db.prepare(`INSERT INTO fulfillment_lines (fulfillment_id, sku, quantity) VALUES (?, ?, ?)`).bind(fulfillmentId, sku, quantity))
      statements.push(this.ctx.db.prepare(`UPDATE order_lines SET fulfilled_quantity = fulfilled_quantity + ? WHERE order_id = ? AND sku = ?`).bind(quantity, id, sku))
    }
    for (const [sku, quantity] of extra) {
      statements.push(this.ctx.db.prepare(`INSERT INTO fulfillment_lines (fulfillment_id, sku, quantity, extra_parcel) VALUES (?, ?, ?, 1)`).bind(fulfillmentId, sku, quantity))
    }
    const allDone = order.lines.every((l) => l.fulfilledQuantity + (merged.get(l.sku) ?? 0) >= l.quantity)
    const nextStatus: OrderStatus = allDone ? 'fulfilled' : 'partially_fulfilled'
    statements.push(this.ctx.db.prepare(`UPDATE orders SET status = ?, updated_at = ? WHERE id = ?`).bind(nextStatus, now, id))
    statements.push(this.events.statement(id, 'fulfillment_added', { fulfillment: fulfillmentId, external_id: input.external_id, tracking_number: input.tracking_number ?? null }))
    await this.ctx.db.batch(statements)

    const updated = await this.require(id)
    const fulfillment = updated.fulfillments.find((f) => f.id === fulfillmentId)!
    if (input.notify_customer !== false) await this.notifyShipped(updated, fulfillment, input.notify_copy_to)
    return { order: updated, fulfillment, created: true }
  }

  // ---- notifications -----------------------------------------------------

  private mailContext() {
    return { config: this.ctx.config, siteUrl: this.ctx.siteUrl }
  }

  /** Buyer confirmation plus the merchant notification. Failures are logged, never thrown. */
  async notifyPaid(order: Order): Promise<void> {
    const buyer = orderConfirmationMail(order, this.mailContext())
    await this.send(order.id, 'order_confirmation', order.customer.email, buyer)
    const merchant = this.ctx.env.ORDER_NOTIFICATION_EMAIL
    if (merchant) await this.send(order.id, 'merchant_notification', merchant, merchantNewOrderMail(order, this.mailContext()), order.customer.email)
  }

  /** Order received but not yet paid (manual payment). */
  async notifyReceived(order: Order): Promise<void> {
    await this.send(order.id, 'order_received', order.customer.email, orderConfirmationMail(order, this.mailContext()))
  }

  /** The buyer's shipping email, plus the merchant's copy when the operations system asked for one. A failed copy never affects the buyer's. */
  async notifyShipped(order: Order, fulfillment: Fulfillment, copyTo?: string | null): Promise<void> {
    const mail = shippingConfirmationMail(order, fulfillment, this.mailContext())
    const sent = await this.send(order.id, 'shipping_confirmation', order.customer.email, mail)
    if (sent) await this.ctx.db.prepare(`UPDATE fulfillments SET notified_at = ? WHERE id = ?`).bind(this.ctx.now(), fulfillment.id).run()
    if (sent && copyTo) await this.send(order.id, 'shipping_confirmation_copy', copyTo, mail, order.customer.email)
  }

  /** The buyer's refund notice. Logged and recorded like every other email; never thrown. */
  async notifyRefunded(order: Order, refund: OrderRefund): Promise<boolean> {
    return this.send(order.id, 'refund_notice', order.customer.email, refundIssuedMail(order, refund, this.mailContext()))
  }

  private async send(orderId: string, kind: string, to: string, mail: { subject: string; html: string; text: string }, replyTo?: string): Promise<boolean> {
    try {
      await this.ctx.mail.send({ to, ...mail, ...(replyTo ? { replyTo } : {}) })
      await this.events.record(orderId, 'email_sent', { kind, to })
      return true
    } catch (error) {
      this.ctx.log(`orders: ${kind} email failed`, { orderId, to, error: error instanceof Error ? error.message : String(error) })
      await this.events.record(orderId, 'email_failed', { kind, to, error: error instanceof Error ? error.message : String(error) }).catch(() => {})
      return false
    }
  }
}

/** D1 binds no booleans: live 1, test 0, unknown NULL. */
function livemodeColumn(livemode: boolean | null | undefined): number | null {
  return livemode === true ? 1 : livemode === false ? 0 : null
}

const SETTLEMENT_SET = `payment_amount_received = ?, payment_amount_received_currency = ?, payment_fee = ?, payment_fee_currency = ?,
  payment_net = ?, payment_net_currency = ?, payment_transaction_id = ?, payment_fee_reported_at = ?`

/** The settlement columns after merging a processor report over what the order already has. */
function settlementColumns(order: Order, report: PaymentSettlement | undefined, now: string) {
  const p = order.payment
  const pick = <T>(reported: T | null | undefined, stored: T | null): T | null => (reported === undefined || reported === null ? stored : reported)
  const fee = pick(report?.fee, p.fee)
  const next = {
    amountReceived: pick(report?.amountReceived, p.amountReceived),
    fee,
    net: pick(report?.net, p.net),
    transactionId: pick(report?.transactionId, p.transactionId),
    feeReportedAt: p.feeReportedAt ?? (fee ? now : null),
  }
  const sameMoney = (a: Money | null, b: Money | null) => (a === null || b === null ? a === b : a.amount === b.amount && a.currency === b.currency)
  const changed =
    !sameMoney(next.amountReceived, p.amountReceived) ||
    !sameMoney(next.fee, p.fee) ||
    !sameMoney(next.net, p.net) ||
    next.transactionId !== p.transactionId ||
    next.feeReportedAt !== p.feeReportedAt
  const values: (string | number | null)[] = [
    next.amountReceived?.amount ?? null,
    next.amountReceived?.currency ?? null,
    next.fee?.amount ?? null,
    next.fee?.currency ?? null,
    next.net?.amount ?? null,
    next.net?.currency ?? null,
    next.transactionId,
    next.feeReportedAt,
  ]
  return { next, changed, values }
}
