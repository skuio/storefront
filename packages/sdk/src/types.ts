/**
 * Shared types for the store platform.
 *
 * Money is always integer minor units: `{ amount: 109900, currency: 'usd' }`
 * is $1,099.00. Nothing in this package ever holds a float price.
 */
export interface Money {
  amount: number
  currency: string
}

export interface ProductImage {
  /** Absolute URL or a basename a store resolves against its own assets. */
  src: string
  alt?: string
}

export type AvailabilityStatus = 'in_stock' | 'low_stock' | 'out_of_stock' | 'backorder' | 'preorder'

export interface Availability {
  status: AvailabilityStatus
  /** Units available when the store tracks stock for this SKU; undefined when it does not. */
  quantity?: number
  expectedAt?: string
  updatedAt?: string
}

export interface Product {
  /** Same value as `sku` in the store database; kept for backwards compatibility with blocks keyed on `id`. */
  id: string
  sku: string
  name: string
  slug: string
  /** HTML. */
  description?: string
  /** HTML. */
  shortDescription?: string
  price: Money
  compareAtPrice?: Money
  categoryIds: string[]
  images: ProductImage[]
  /** Purchasable right now. Derived from availability. */
  available: boolean
  availability?: Availability
  attributes?: Record<string, string>
  position?: number
  /** URL the product had on a previous platform, when a store reproduces it. */
  legacyPath?: string
}

export interface Category {
  id: string
  name: string
  slug: string
  parentId: string | null
  description?: string
  image?: ProductImage
  position?: number
}

export interface CategoryNode extends Category {
  children: CategoryNode[]
  /** Slugs from the root to this node. */
  path: string[]
  depth: number
  /** Distinct products in this node and every descendant. */
  productCount: number
}

export interface Address {
  name?: string
  line1?: string
  line2?: string
  city?: string
  state?: string
  postalCode?: string
  country?: string
}

export type OrderStatus =
  | 'pending_payment'
  | 'paid'
  | 'processing'
  | 'partially_fulfilled'
  | 'fulfilled'
  | 'cancelled'
  | 'refunded'

export type PaymentStatus = 'unpaid' | 'paid' | 'refunded' | 'failed'

export interface OrderPayment {
  status: PaymentStatus
  /** Adapter id: `stripe`, `manual`, … */
  provider: string | null
  /** Processor reference (a PaymentIntent id, a bank transfer note, …). */
  reference: string | null
  methodLabel: string | null
  paidAt: string | null
  /** What the processor captured for this order. Null until a processor adapter reports it. */
  amountReceived: Money | null
  /** What the processor kept, in its settlement currency. Null until known. */
  fee: Money | null
  /** Received minus fee, in the settlement currency. Null until known. */
  net: Money | null
  /** The processor's charge / capture id (Stripe `ch_…`, PayPal capture id). */
  transactionId: string | null
  /** When the store recorded the fee. */
  feeReportedAt: string | null
  /**
   * The processor took the payment in live mode (true), in test / sandbox mode (false), or did not
   * say (null: manual, bitcoin, btcpay, and orders paid before kit 0.13.0). A test-mode payment moved
   * no money: an operations system must never ship it as paid.
   */
  livemode: boolean | null
}

export type RefundStatus = 'pending' | 'succeeded' | 'failed'

/** A refund line: informational, what the operations system says the refund is for. */
export interface RefundLine {
  sku: string
  quantity: number
  amount: Money
}

/** Money given back to the buyer through the processor that took the payment. */
export interface OrderRefund {
  /** `rf_…` */
  id: string
  orderId: string
  status: RefundStatus
  /** Integer minor units in the order currency. */
  amount: Money
  /** The part of `amount` that is shipping (informational). */
  shipping: Money | null
  lines: RefundLine[]
  reason: string | null
  note: string | null
  provider: string
  /** The processor's refund id (Stripe `re_…`, PayPal refund id). */
  reference: string | null
  failureReason: string | null
  idempotencyKey: string
  /** `api`: asked for through the Store API. `processor`: found in a webhook (made in the processor's dashboard). */
  source: 'api' | 'processor'
  createdAt: string
  updatedAt: string
}

/** What a processor reports about a settled payment: captured amount, fee, net, charge id. Every field optional. */
export interface PaymentSettlement {
  amountReceived?: Money | null
  fee?: Money | null
  net?: Money | null
  transactionId?: string | null
}

export interface OrderCustomer {
  id: string
  email: string
  name: string | null
  phone: string | null
}

export interface OrderLine {
  id: string
  sku: string
  name: string
  quantity: number
  unitAmount: Money
  totalAmount: Money
  fulfilledQuantity: number
  /** Snapshot of the product's primary image at order time, for the portal. */
  image?: string
}

export interface FulfillmentLine {
  sku: string
  quantity: number
  /** Another parcel of units an earlier shipment already counted, such as the second box of one bundle. */
  extraParcel?: boolean
}

export interface Fulfillment {
  id: string
  /** The operations system's shipment id; makes a push idempotent. */
  externalId: string
  carrier: string | null
  service: string | null
  trackingNumber: string | null
  trackingUrl: string | null
  shippedAt: string | null
  lines: FulfillmentLine[]
  createdAt: string
}

export interface ShippingMethod {
  code: string
  name: string
}

/** The discount that priced an order. */
export interface AppliedDiscount {
  /** `code`: a discount code the buyer entered. `quantity`: a quantity tier, applied with no code. */
  type: 'code' | 'quantity'
  /** What the buyer saw, e.g. "Two-miner pack — save 5%". Null on an order placed before 0.14.0. */
  label: string | null
  /** Percent off the merchandise subtotal; null for a fixed-amount code (and on orders placed before 0.14.0). */
  percentOff: number | null
}

/** Why an order's address needs a person to look at it before it ships. */
export type AddressReviewCode = 'billing_country_mismatch' | 'billing_postcode_mismatch' | 'address_unconfirmed'

export interface AddressReviewReason {
  code: AddressReviewCode
  /** A sentence for the person who ships it. */
  message: string
}

/**
 * Reasons to check an order's shipping address before shipping it (0.15.0+). Checkout still took the order: the
 * format checks refuse what is clearly wrong, and these flag what only looks wrong.
 */
export interface AddressReview {
  reasons: AddressReviewReason[]
  /** ISO 8601: when the newest reason was added. */
  flaggedAt: string
}

export interface Order {
  id: string
  /** Human order number, e.g. "1042". Sequential from 1001. */
  number: string
  status: OrderStatus
  payment: OrderPayment
  currency: string
  subtotal: Money
  shipping: Money
  tax: Money
  discount: Money
  /** The store discount code priced into this order (upper case), or null. */
  discountCode: string | null
  /**
   * Which discount priced `discount` and what the buyer saw it called; null when nothing was taken off. A code and a
   * quantity tier never stack, and `discountCode` stays set for attribution even when the tier won. Filled by every
   * store read; optional so an Order built by hand still type-checks.
   */
  appliedDiscount?: AppliedDiscount | null
  /** The partner the code attributes this order to, and the commission owed at the rate in force when it was placed. */
  partner: { id: string; commission: Money } | null
  total: Money
  customer: OrderCustomer
  shippingAddress: Address
  billingAddress: Address | null
  /**
   * Reasons to check the shipping address before shipping, or null when there is nothing to check. Written with the
   * payment (billing comparison) and at checkout (address validation). Filled by every store read; optional so an
   * Order built by hand still type-checks.
   */
  addressReview?: AddressReview | null
  shippingMethod: ShippingMethod | null
  lines: OrderLine[]
  fulfillments: Fulfillment[]
  /**
   * Refunds made through the Store API or reported by the processor, oldest first. Filled by every
   * store read; optional so an Order built by hand (a test, a custom adapter) still type-checks.
   */
  refunds?: OrderRefund[]
  /** The operations system's own order number, stamped back through the Store API. */
  externalReference: string | null
  notes: string | null
  metadata: Record<string, string>
  /**
   * Random secret that lets the buyer who placed the order see its confirmation
   * page without signing in. Never exposed through the Store API.
   */
  accessKey: string
  createdAt: string
  updatedAt: string
  paidAt: string | null
  cancelledAt: string | null
}

export interface Customer {
  id: string
  email: string
  name: string | null
  phone: string | null
  createdAt: string
  updatedAt: string
}

export interface OrderEvent {
  id: number
  orderId: string
  type: string
  data: Record<string, unknown> | null
  createdAt: string
}

/**
 * requested → quoted → accepted (an order exists) | declined | expired → (re-quoted).
 * `cancelled` is the merchant or the operations system withdrawing it.
 */
export type QuoteStatus = 'requested' | 'quoted' | 'accepted' | 'declined' | 'expired' | 'cancelled'

export interface QuoteLine {
  id: string
  sku: string
  name: string
  quantity: number
  /** The catalog price when the buyer asked, for reference; null for a line the offer added off-catalog. */
  listAmount: Money | null
  /** The offered price; null until the quote is priced. */
  unitAmount: Money | null
  totalAmount: Money | null
  image?: string
}

/**
 * A request for quote and, once priced, the offer. The buyer needs no account: a guest's quote is reached
 * through the access-key link emailed to them, a signed-in buyer's also through /account.
 */
export interface StoreQuote {
  id: string
  /** Human quote number without the prefix, e.g. "1001" (shown as Q1001). */
  number: string
  status: QuoteStatus
  currency: string
  customer: OrderCustomer
  company: string | null
  /** What the buyer wrote with the request: lead time, use, delivery constraints. */
  message: string | null
  shippingAddress: Address | null
  lines: QuoteLine[]
  /** Null until priced. */
  subtotal: Money | null
  shipping: Money | null
  tax: Money | null
  total: Money | null
  /** The merchant's note with the offer (terms, lead time). */
  offerNote: string | null
  /** When the offer lapses; null for an open-ended offer or an unpriced request. */
  expiresAt: string | null
  /** The operations system's own quote number, stamped back through the Store API. */
  externalReference: string | null
  /** The order placed when the buyer accepted. */
  orderId: string | null
  declineReason: string | null
  metadata: Record<string, string>
  /** Secret in the buyer's emailed link; never exposed through the Store API. */
  accessKey: string
  createdAt: string
  updatedAt: string
  quotedAt: string | null
  acceptedAt: string | null
  declinedAt: string | null
  cancelledAt: string | null
}
