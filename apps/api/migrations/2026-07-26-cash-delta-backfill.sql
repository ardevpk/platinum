-- Backfill credit_ledger.cash_delta_cents for historical rows, so orgs that
-- ALREADY paid qualify for automatic tier upgrades without paying again.
--
-- IDEMPOTENT: every statement is guarded by `cash_delta_cents IS NULL`, so a
-- re-run touches nothing. EXPAND-ONLY: it only fills an existing nullable column
-- and adds an index, never drops or rewrites data. NOT run by `bun run db:migrate`
-- (that runner owns only drizzle/migrations/*). Apply manually, once per env:
--   psql "$DATABASE_URL" -f apps/api/migrations/2026-07-26-cash-delta-backfill.sql
--
-- cash_delta_cents = the REAL Stripe cash (in cents) that moved for the row,
-- signed the same way as amount_micros: positive = money in (purchase, topup,
-- dispute reinstated), negative = money out (refund, dispute withdrawn). Bonus/
-- trial/promotion/admin/usage rows moved no cash and stay NULL (readers treat
-- NULL as 0). The tier engine does NOT depend on this backfill for correctness;
-- it only improves recall for existing customers. CRUCIALLY, the refund/dispute
-- side must be backfilled SYMMETRICALLY with the purchase side (each payment's
-- cash rows net to its true cash) — otherwise a historically-refunded org would
-- show full positive cash with no offset and over-qualify the moment the flag is
-- flipped on. So refund/dispute cash comes from metadata.amount_cents (the Stripe
-- cash), NOT amount_micros (credit, which is bonus-inclusive / clamped).

-- Cash IN — purchase + topup carry the exact charge in metadata.charge_cents.
UPDATE credit_ledger
   SET cash_delta_cents = (metadata->>'charge_cents')::int
 WHERE cash_delta_cents IS NULL
   AND type IN ('purchase','topup')
   AND metadata ? 'charge_cents'
   AND (metadata->>'charge_cents') ~ '^-?[0-9]+$';

-- Cash IN fallback — any legacy purchase/topup row without charge_cents metadata.
-- 1:1 credit → amount_micros/10000 cents. (10000 µ$ = 1 cent.)
UPDATE credit_ledger
   SET cash_delta_cents = ROUND(amount_micros / 10000.0)::int
 WHERE cash_delta_cents IS NULL
   AND type IN ('purchase','topup');

-- Cash OUT — refunds. metadata.amount_cents is the Stripe cash returned (positive);
-- record it negative. Distinct from amount_micros (the clamped credit clawback).
UPDATE credit_ledger
   SET cash_delta_cents = -((metadata->>'amount_cents')::int)
 WHERE cash_delta_cents IS NULL
   AND type = 'refund'
   AND metadata ? 'amount_cents'
   AND (metadata->>'amount_cents') ~ '^[0-9]+$';

-- Chargebacks — dispute rows are tagged metadata.kind. withdrawn = cash out
-- (negative), reinstated = cash in (positive); each uses the same amount_cents so
-- a withdrawn+reinstated pair nets to zero.
UPDATE credit_ledger
   SET cash_delta_cents = CASE metadata->>'kind'
                            WHEN 'reinstated' THEN  (metadata->>'amount_cents')::int
                            ELSE                    -((metadata->>'amount_cents')::int)
                          END
 WHERE cash_delta_cents IS NULL
   AND type = 'dispute'
   AND metadata ? 'amount_cents'
   AND (metadata->>'amount_cents') ~ '^[0-9]+$';

-- The tier evaluator sums cash per org (cumulative + rolling-30d). A partial index
-- keeps both sums cheap and skips the (large) usage/grant rows entirely.
-- CONCURRENTLY because credit_ledger is a hot table: a plain CREATE INDEX takes a
-- write-blocking lock for the whole build. This file is applied by psql outside a
-- transaction (autocommit), which is exactly what CONCURRENTLY requires.
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_cash_org_idx
    ON credit_ledger (org_id, created_at)
 WHERE cash_delta_cents IS NOT NULL;
