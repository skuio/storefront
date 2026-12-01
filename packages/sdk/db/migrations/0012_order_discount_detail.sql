-- Which discount priced the order's `discount`, so an operations system can name it instead of showing a bare
-- amount: `discount_type` is 'code' (a discount code) or 'quantity' (a quantity tier, applied with no code);
-- `discount_label` is what the buyer saw ("Two-miner pack — save 5%", "15% off — We Are Satoshi");
-- `discount_percent` is the percent off the merchandise subtotal, NULL for a fixed-amount code.
-- Served on the Store API as `applied_discount` (0.14.0+). A code and a tier never stack, and an order keeps the
-- buyer's code for attribution even when the tier won, so `discount_code` alone cannot say which one priced it.
ALTER TABLE orders ADD COLUMN discount_type TEXT NULL;
ALTER TABLE orders ADD COLUMN discount_label TEXT NULL;
ALTER TABLE orders ADD COLUMN discount_percent REAL NULL;

-- Orders placed before this migration: the `created` event records `quantity_tier` when the tier won. Their label
-- and percent were never stored, so they stay NULL.
UPDATE orders SET discount_type = CASE
    WHEN EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = orders.id AND e.type = 'created' AND json_extract(e.data_json, '$.quantity_tier') IS NOT NULL) THEN 'quantity'
    WHEN discount_code IS NOT NULL THEN 'code'
  END
WHERE discount > 0;
