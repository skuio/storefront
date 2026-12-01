import { expect, test } from '@playwright/test'

/**
 * GET /api/health (SKU-9165): public, no secrets, says whether payments are live. The e2e server runs
 * on localhost with manual payments, so it is not the live domain and has no processor to ask; the
 * live-domain refusals themselves are unit-tested in the SDK (packages/sdk/test/livemode.test.ts)
 * and the deploy checks in scripts/lib/deploy-target.test.mjs.
 */
test('health answers ok, off the live domain, with no key values', async ({ request }) => {
  const res = await request.get('/api/health')
  expect(res.status()).toBe(200)
  expect(res.headers()['cache-control']).toBe('no-store')
  const body = await res.json()
  expect(body).toMatchObject({ ok: true, live_host: false, expected_mode: null, problems: [] })
  expect(body.payments).toEqual({})
  expect(JSON.stringify(body)).not.toMatch(/sk_(live|test)_|rk_(live|test)_|whsec_/)
})

test('checkout on a non-live host is not refused by the live-mode guard', async ({ request }) => {
  const res = await request.post('/api/checkout', { data: { items: [] } })
  // Validation (empty cart) answers, not the guard's 503 payments_unavailable.
  expect(res.status()).not.toBe(503)
})
