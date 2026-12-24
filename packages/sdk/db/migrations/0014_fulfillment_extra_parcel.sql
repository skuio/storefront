-- 1 when the line is another parcel of units an earlier shipment already counted, such as the second box of a
-- bundle that ships in two (SKU-9891). It never raised `order_lines.fulfilled_quantity`, so summing shipment lines
-- must skip it. Sent and served on the Store API as `extra_parcel` (0.17.0+).
ALTER TABLE fulfillment_lines ADD COLUMN extra_parcel INTEGER NOT NULL DEFAULT 0;
