import type { APIContext } from 'astro'
import { applyPaymentEvents, PaymentWebhookError } from '@skuio/storefront/payments'
import { paymentContext, paymentMethods, store } from '../../../lib/store'
import { liveGuard } from '../../../lib/live-guard'

export const prerender = false

/**
 * Processor callback, adapter-neutral. The adapter verifies the signature and
 * decodes what happened; the store applies it. A paid order is born here —
 * the success page is a courtesy the buyer can skip by closing the tab.
 *
 * A store with several processors gives each its own endpoint URL:
 * /api/payments/webhook?provider=paypal. Without the parameter the default
 * (first) adapter answers, which keeps single-processor stores unchanged.
 *
 * Every store method underneath is idempotent, so a redelivered event is
 * harmless. A 5xx makes the processor retry, which is what we want when the
 * database is briefly unavailable.
 */
export async function POST(context: APIContext): Promise<Response> {
  const provider = context.url.searchParams.get('provider')
  const methods = paymentMethods(context)
  const adapter = provider ? methods.find((m) => m.id === provider) : methods[0]
  if (!adapter) return new Response(`unknown provider ${provider}`, { status: 404 })
  let events
  try {
    events = await adapter.handleWebhook(context.request, paymentContext(context))
  } catch (error) {
    if (error instanceof PaymentWebhookError) {
      console.warn('webhook: rejected', error.message)
      return new Response(error.message, { status: error.status })
    }
    console.error('webhook: failed to decode', error)
    return new Response('error', { status: 500 })
  }

  // SKU-9165: a test-mode payment on the live domain moved no money. It is still recorded (with
  // payment.livemode false, so SKU.io holds it from fulfilment), and said out loud.
  const testPaid = events.filter((e) => e.type === 'paid' && e.livemode === false)
  if (testPaid.length && liveGuard(context).live) {
    console.error('LIVEMODE_GUARD: a test-mode payment arrived on the live domain', JSON.stringify({ provider: adapter.id, orders: testPaid.map((e) => (e.type === 'paid' ? e.orderId : null)) }))
  }

  try {
    const touched = await applyPaymentEvents(store(context), events)
    console.log('webhook: applied', JSON.stringify({ provider: adapter.id, events: events.map((e) => e.type), orders: touched.map((o) => `${o.number}:${o.status}`) }))
    return new Response('ok', { status: 200 })
  } catch (error) {
    console.error('webhook: failed to apply events', error)
    return new Response('handler failed', { status: 500 })
  }
}
