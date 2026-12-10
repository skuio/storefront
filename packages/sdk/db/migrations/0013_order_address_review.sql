-- Reasons to check an order's shipping address before it ships (SKU-9450), as JSON:
--   {"reasons":[{"code":"billing_country_mismatch"|"billing_postcode_mismatch"|"address_unconfirmed","message":"…"}],"flagged_at":"<ISO 8601>"}
-- NULL means nothing to review. Written at checkout (address validation) and in the same batch that marks the order
-- paid (the processor's billing address against the shipping address), so a paid order is never read without it.
-- Served on the Store API as `address_review` (0.15.0+). Order SXC15034 is why: a US address (Byron, Georgia 31008)
-- with the country set to United Kingdom, a US card billing address, shipped abroad and returned.
ALTER TABLE orders ADD COLUMN address_review_json TEXT NULL;
