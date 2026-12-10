import { checkAddressCountry, checkAddressFormat } from '../address'
import { mergeAddressReview, validationReviewReasons } from '../address-review'
import { MAX_CART_LINES } from '../cart'
import { commissionAmount, discountAmount, findDiscount, normalizeDiscountCode, publicDiscount, quantityLabel, quantityTier, type DiscountCode, type QuantityDiscount } from '../discounts'
import type { DbStatement } from '../db/driver'
import { regionForCountry, shippingForRegion, type ShippingOption } from '../shipping'
import type { Address, AddressReview, AppliedDiscount, Order } from '../types'
import type { CatalogService } from './catalog'
import type { StoreContext } from './context'
import { newId, randomToken } from './crypto'
import { normalizeEmail } from './customers'
import { invalid } from './errors'
import type { EventsService } from './events'
import type { OrdersService } from './orders'
import { addressReviewJson, cleanAddress } from './rows'

export interface CheckoutItem {
  sku: string
  quantity: number
}

export interface CheckoutInput {
  items: CheckoutItem[]
  email: string
  name?: string | null
  phone?: string | null
  shippingAddress: Address
  billingAddress?: Address | null
  shippingOptionId: string
  /** A discount code the buyer entered or arrived with; validated against the store's configuration. */
  discountCode?: string | null
  notes?: string | null
  metadata?: Record<string, string>
  /**
   * The contact and address came from a wallet (PayPal express): the buyer typed nothing, so a phone
   * the store would normally require is optional — wallets share one only if the buyer allows it.
   */
  walletContact?: boolean
}

export interface PricedLine {
  sku: string
  name: string
  quantity: number
  unitAmount: number
  totalAmount: number
  image: string | null
}

export interface Quote {
  lines: PricedLine[]
  subtotal: number
  /** Minor units off the merchandise subtotal; 0 without a code. */
  discount: number
  /** The code the buyer used, or null. Kept for attribution even when a quantity tier saved more. */
  discountCode: DiscountCode | null
  /** The quantity tier that priced `discount` instead of the code, or null. */
  quantityTier: QuantityDiscount | null
  /** What the code's partner is owed for this order, minor units; 0 without a partner. */
  commission: number
  shipping: number
  total: number
  currency: string
  option: ShippingOption
}

/** An order with every amount already decided, ready to insert. Amounts are minor units in `currency`. */
export interface PricedOrderSpec {
  email: string
  name: string | null
  phone: string | null
  currency: string
  lines: PricedLine[]
  subtotal: number
  shipping: number
  tax: number
  discount: number
  total: number
  shippingAddress: Address
  billingAddress: Address | null
  shippingMethod: { code: string; name: string } | null
  notes: string | null
  metadata: Record<string, string>
  discountCode: string | null
  discountPartner: string | null
  commission: number
  /** Which discount priced `discount`; null when nothing was taken off. */
  appliedDiscount: AppliedDiscount | null
  /** Extra fields for the order's `created` event. */
  createdEvent: Record<string, unknown>
  /** Reasons to check the address before shipping, found at checkout (address validation); null for none. */
  addressReview?: AddressReview | null
}

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export class CheckoutService {
  constructor(
    private readonly ctx: StoreContext,
    private readonly catalog: CatalogService,
    private readonly orders: OrdersService,
    private readonly events: EventsService
  ) {}

  /** Shipping options a destination may choose from. */
  optionsForCountry(country: string): ShippingOption[] {
    const region = regionForCountry(this.ctx.config.shipping, this.ctx.config.shipToCountries, country)
    return region ? shippingForRegion(this.ctx.config.shipping, this.ctx.config.shipToCountries, region).options : []
  }

  /**
   * Price a set of lines from the catalog. Quantities are clamped to the
   * store's per-line maximum; unknown or unavailable SKUs fail validation.
   */
  async quote(items: CheckoutItem[], country: string, shippingOptionId: string, discountCode?: string | null): Promise<Quote> {
    const details: Record<string, string> = {}
    if (!items.length) details.items = 'is empty'
    if (items.length > MAX_CART_LINES) details.items = `has more than ${MAX_CART_LINES} lines`
    const catalog = await this.catalog.load()
    const merged = new Map<string, number>()
    for (const item of items) merged.set(item.sku, (merged.get(item.sku) ?? 0) + clampQuantity(item.quantity, this.ctx.config.checkout.maxQuantity))
    const lines: PricedLine[] = []
    for (const [sku, quantity] of merged) {
      const product = catalog.product(sku)
      if (!product) {
        details[`items.${sku}`] = 'is not a product in this store'
        continue
      }
      if (!product.available) {
        details[`items.${sku}`] = 'is sold out'
        continue
      }
      if (product.price.currency.toLowerCase() !== this.ctx.config.currency.toLowerCase()) {
        details[`items.${sku}`] = 'is priced in another currency'
        continue
      }
      const q = clampQuantity(quantity, this.ctx.config.checkout.maxQuantity)
      lines.push({ sku, name: product.name, quantity: q, unitAmount: product.price.amount, totalAmount: product.price.amount * q, image: product.images[0]?.src ?? null })
    }
    const options = this.optionsForCountry(country)
    if (!options.length) details['shipping_address.country'] = 'is not a country this store ships to'
    const option = options.find((o) => o.id === shippingOptionId)
    if (options.length && !option) details.shipping_option = 'is not available for this destination'
    // A code the buyer sees as applied must still be valid when the order is priced; never drop it silently.
    const code = discountCode && normalizeDiscountCode(discountCode) ? findDiscount(this.ctx.config.discounts, discountCode, new Date(this.ctx.now())) : null
    if (discountCode && normalizeDiscountCode(discountCode) && !code) details.discount_code = 'is not a valid code'
    if (Object.keys(details).length || !option) throw invalid('Checkout could not be priced', details)
    const subtotal = lines.reduce((sum, l) => sum + l.totalAmount, 0)
    const codeOff = code ? discountAmount(code, subtotal) : 0
    const tier = quantityTier(this.ctx.config.quantityDiscounts, lines.reduce((n, l) => n + l.quantity, 0))
    const tierOff = tier ? Math.min(subtotal, Math.round((subtotal * tier.percentOff) / 100)) : 0
    // Never stacked: the larger saving wins. The code still attributes the order either way.
    const discount = Math.max(codeOff, tierOff)
    const commission = code ? commissionAmount(code, subtotal, discount) : 0
    return {
      lines,
      subtotal,
      discount,
      discountCode: code,
      quantityTier: tierOff > codeOff ? tier : null,
      commission,
      shipping: option.price.amount,
      total: subtotal - discount + option.price.amount,
      currency: this.ctx.config.currency,
      option,
    }
  }

  /**
   * Price items for a destination using its first shipping option, for flows where the buyer never
   * picks one (express checkout: the address arrives from PayPal). Same rules and errors as quote().
   */
  async quoteDefault(items: CheckoutItem[], country: string, discountCode?: string | null): Promise<Quote> {
    return this.quote(items, country, this.optionsForCountry(country)[0]?.id ?? '', discountCode)
  }

  /** Create a pending order the payment adapter can take from here. */
  async createOrder(input: CheckoutInput): Promise<Order> {
    const details: Record<string, string> = {}
    const email = normalizeEmail(input.email ?? '')
    if (!EMAIL.test(email)) details.email = 'must be a valid email address'
    const shipTo = checkShippingAddress(input.shippingAddress, details, { shipToCountries: this.ctx.config.shipToCountries })
    if (this.ctx.config.checkout.collectPhone && !input.walletContact && !input.phone?.trim()) details.phone = 'is required'
    let quote: Quote | null = null
    try {
      quote = await this.quote(input.items, shipTo.country ?? '', input.shippingOptionId, input.discountCode)
    } catch (error) {
      // The address checks speak first: "did you mean United States?" beats "is not a country this store ships to".
      if (error instanceof Error && 'details' in error) for (const [k, v] of Object.entries((error as { details: Record<string, string> | null }).details ?? {})) details[k] ??= v
      else throw error
    }
    if (Object.keys(details).length || !quote) throw invalid('Checkout is incomplete', details)

    const metadata: Record<string, string> = Object.fromEntries(Object.entries(input.metadata ?? {}).filter(([, v]) => typeof v === 'string').slice(0, 20))
    const validation = await this.validateAddress(shipTo)
    if (validation.metadata) Object.assign(metadata, validation.metadata)
    return this.placePricedOrder({
      email,
      name: input.name?.trim() || shipTo.name || null,
      phone: input.phone?.trim() || null,
      currency: quote.currency,
      lines: quote.lines,
      subtotal: quote.subtotal,
      shipping: quote.shipping,
      tax: 0,
      discount: quote.discount,
      total: quote.total,
      shippingAddress: shipTo,
      billingAddress: input.billingAddress ? cleanAddress(input.billingAddress) : null,
      shippingMethod: { code: quote.option.id, name: quote.option.label },
      notes: input.notes ?? null,
      metadata,
      discountCode: quote.discountCode ? normalizeDiscountCode(quote.discountCode.code) : null,
      discountPartner: quote.discountCode?.partner ?? null,
      commission: quote.commission,
      appliedDiscount: appliedDiscount(quote),
      addressReview: validation.review,
      createdEvent: {
        ...(quote.discountCode ? { discount_code: normalizeDiscountCode(quote.discountCode.code) } : {}),
        ...(quote.quantityTier ? { quantity_tier: quote.quantityTier.minQuantity } : {}),
        ...(quote.discount ? { discount: quote.discount } : {}),
      },
    })
  }

  /**
   * Ask the store's address validator (if any, and if it covers the country) about the ship-to. Never refuses and
   * never throws: a verdict that cannot confirm the address becomes an `address_unconfirmed` review reason, and a
   * timeout or error is logged and recorded as `address_validation: unavailable`. Only the address is sent.
   */
  private async validateAddress(shipTo: Address): Promise<{ review: AddressReview | null; metadata: Record<string, string> | null }> {
    const validator = this.ctx.addressValidator
    const country = shipTo.country ?? ''
    if (!validator || !country || !validator.supports(country)) return { review: null, metadata: null }
    const address: Address = { line1: shipTo.line1, line2: shipTo.line2, city: shipTo.city, state: shipTo.state, postalCode: shipTo.postalCode, country }
    try {
      const result = await validator.validate(address)
      const reasons = validationReviewReasons(result, shipTo)
      return {
        review: mergeAddressReview(null, reasons, this.ctx.now()),
        metadata: {
          address_validation: result.confirmed ? 'confirmed' : 'unconfirmed',
          ...(result.confirmed ? {} : { address_validation_notes: [result.otherCountry ? `country ${result.otherCountry}` : '', ...result.problems].filter(Boolean).join('; ').slice(0, 450) }),
        },
      }
    } catch (error) {
      this.ctx.log('checkout: address validation unavailable; taking the order without it', { provider: validator.id, error: error instanceof Error ? error.message : String(error) })
      return { review: null, metadata: { address_validation: 'unavailable' } }
    }
  }

  /**
   * Insert an order whose every amount is already decided. The checkout prices from the catalog first; an accepted
   * store quote (QuotesService.accept) passes the offered prices. Nothing on the Store API reaches this: an order is
   * only ever placed by a buyer.
   */
  async placePricedOrder(spec: PricedOrderSpec): Promise<Order> {
    const db = this.ctx.db
    const now = this.ctx.now()
    const orderId = newId('ord')
    const statements: DbStatement[] = [
      db
        .prepare(
          `INSERT INTO customers (id, email, name, phone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (email) DO UPDATE SET name = COALESCE(excluded.name, customers.name), phone = COALESCE(excluded.phone, customers.phone), updated_at = excluded.updated_at`
        )
        .bind(newId('cus'), spec.email, spec.name, spec.phone, now, now),
      db
        .prepare(
          `INSERT INTO orders (id, number, status, payment_status, currency, subtotal, shipping, tax, discount, total, customer_id, email,
             shipping_address_json, billing_address_json, shipping_method_code, shipping_method_name, notes, metadata_json, access_key, created_at, updated_at,
             discount_code, discount_partner, partner_commission, discount_type, discount_label, discount_percent, address_review_json)
           VALUES (?, (SELECT MAX(COALESCE(MAX(number), 0) + 1, ?) FROM orders), 'pending_payment', 'unpaid', ?, ?, ?, ?, ?, ?, (SELECT id FROM customers WHERE email = ?), ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          orderId,
          this.ctx.config.orders.numberStart,
          spec.currency,
          spec.subtotal,
          spec.shipping,
          spec.tax,
          spec.discount,
          spec.total,
          spec.email,
          spec.email,
          JSON.stringify(spec.shippingAddress),
          spec.billingAddress ? JSON.stringify(spec.billingAddress) : null,
          spec.shippingMethod?.code ?? null,
          spec.shippingMethod?.name ?? null,
          spec.notes?.trim().slice(0, 2000) || null,
          JSON.stringify(spec.metadata),
          randomToken(16),
          now,
          now,
          spec.discountCode,
          spec.discountPartner,
          spec.commission,
          spec.appliedDiscount?.type ?? null,
          spec.appliedDiscount?.label ?? null,
          spec.appliedDiscount?.percentOff ?? null,
          addressReviewJson(spec.addressReview ?? null)
        ),
      ...spec.lines.map((l, i) =>
        db
          .prepare(`INSERT INTO order_lines (id, order_id, sku, name, quantity, unit_amount, total_amount, fulfilled_quantity, image_url, position) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
          .bind(newId('lin'), orderId, l.sku, l.name, l.quantity, l.unitAmount, l.totalAmount, l.image, i)
      ),
      this.events.statement(orderId, 'created', { lines: spec.lines.length, total: spec.total, ...spec.createdEvent }),
      ...(spec.addressReview ? [this.events.statement(orderId, 'address_review_flagged', { codes: spec.addressReview.reasons.map((r) => r.code) })] : []),
    ]
    await db.batch(statements)
    return this.orders.require(orderId)
  }
}

/**
 * Clean a shipping address and report what it is missing into `details` (keys `shipping_address.*`). The country is
 * upper-cased, the country's own format (state, postal code) is checked, and an address that looks like it belongs to
 * another country (a US state and ZIP with United Kingdom chosen) is refused on `shipping_address.country`, naming the
 * likely country when it is in `shipToCountries`.
 */
export function checkShippingAddress(address: Address | null | undefined, details: Record<string, string>, options: { shipToCountries?: string[] } = {}): Address {
  const shipTo = cleanAddress(address) ?? {}
  if (!shipTo.name) details['shipping_address.name'] = 'is required'
  if (!shipTo.line1) details['shipping_address.line1'] = 'is required'
  if (!shipTo.city) details['shipping_address.city'] = 'is required'
  if (!shipTo.country || shipTo.country.length !== 2) details['shipping_address.country'] = 'is required'
  else shipTo.country = shipTo.country.toUpperCase()
  if (shipTo.country) Object.assign(details, checkAddressFormat(shipTo), checkAddressCountry(shipTo, options))
  return shipTo
}

/** The discount that priced a quote, as the order records it: the tier when it won, else the code. */
function appliedDiscount(quote: Quote): AppliedDiscount | null {
  if (quote.discount <= 0) return null
  if (quote.quantityTier) return { type: 'quantity', label: quantityLabel(quote.quantityTier), percentOff: quote.quantityTier.percentOff }
  if (quote.discountCode) {
    return { type: 'code', label: publicDiscount(quote.discountCode, quote.currency).label, percentOff: quote.discountCode.percentOff ?? null }
  }
  return null
}

function clampQuantity(n: number, max: number): number {
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), max) : 1
}
