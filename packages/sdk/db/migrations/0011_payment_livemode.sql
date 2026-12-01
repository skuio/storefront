-- Whether the processor took the payment in live mode (1), test / sandbox mode (0), or did not say (NULL:
-- manual, bitcoin, btcpay, and every order paid before this migration). Served on the Store API as
-- `payment.livemode`, so an operations system never treats a test-mode charge as money received
-- (SKU-9165: a store that went live holding a Stripe test key had test-mode orders shipped as paid).
ALTER TABLE orders ADD COLUMN payment_livemode INTEGER NULL;
