-- SEC-02: Enforce global uniqueness of non-null Order.paymentReference values
-- while continuing to permit multiple orders with NULL paymentReference.
--
-- Preflight check before deployment:
--   SELECT "paymentReference", COUNT(*)
--   FROM "Order"
--   WHERE "paymentReference" IS NOT NULL
--   GROUP BY "paymentReference"
--   HAVING COUNT(*) > 1;
CREATE UNIQUE INDEX "Order_paymentReference_key"
  ON "Order"("paymentReference")
  WHERE "paymentReference" IS NOT NULL;

-- Drop redundant non-unique index now superseded by Order_paymentReference_key.
DROP INDEX IF EXISTS "Order_paymentReference_idx";
