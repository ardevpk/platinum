// Prepaid credit engine. The org's balance is held in micro-dollars (µ$), the
// SAME unit billing.ts emits, so usage debits need no conversion.
//
// Correctness invariants:
//   - Every balance change is one ATOMIC transaction: append a signed ledger
//     row + move the balance, never one without the other.
//   - Grants are IDEMPOTENT on stripe_event_id (UNIQUE). A redelivered Stripe
//     webhook re-runs addCredits with the same event id; the ledger INSERT
//     conflicts and the balance is left untouched. This is the single guard
//     that stops double-grants — Stripe WILL redeliver.
//   - SELECT … FOR UPDATE serializes concurrent changes to the same org's row.

import { db } from './db/client';
import { creditAccounts, creditLedger } from './db/schema';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';

export type LedgerType = 'purchase' | 'usage' | 'grant' | 'refund' | 'topup';

export interface CreditAccount {
  orgId: string;
  balanceMicros: number;
  autoTopupEnabled: boolean;
  autoTopupThresholdMicros: number | null;
  autoTopupAmountMicros: number | null;
}

// Read an org's account, defaulting a missing row to a zero balance.
export async function getAccount(orgId: string): Promise<CreditAccount> {
  const [row] = await db.select().from(creditAccounts).where(sql`${creditAccounts.orgId} = ${orgId}`).limit(1);
  if (!row) {
    return { orgId, balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null };
  }
  return {
    orgId,
    balanceMicros: Number(row.balanceMicros),
    autoTopupEnabled: row.autoTopupEnabled,
    autoTopupThresholdMicros: row.autoTopupThresholdMicros == null ? null : Number(row.autoTopupThresholdMicros),
    autoTopupAmountMicros: row.autoTopupAmountMicros == null ? null : Number(row.autoTopupAmountMicros),
  };
}

export interface AddCreditsArgs {
  orgId: string;
  amountMicros: number;       // positive
  type: LedgerType;           // 'purchase' | 'grant' | 'refund' | 'topup'
  description?: string;
  stripeEventId?: string;     // idempotency key for Stripe-driven grants
  metadata?: Record<string, unknown>;
}

// Grant credits atomically + idempotently. Returns the resulting balance and
// whether this call actually applied (false == duplicate event, no-op).
export async function addCredits(args: AddCreditsArgs): Promise<{ applied: boolean; balanceMicros: number }> {
  const { orgId, amountMicros, type, description, stripeEventId, metadata } = args;
  if (!(amountMicros > 0)) throw new Error(`addCredits: amountMicros must be > 0 (got ${amountMicros})`);

  return db.transaction(async (tx) => {
    // Idempotency gate: claim the ledger row first. ON CONFLICT DO NOTHING on
    // the UNIQUE stripe_event_id means a redelivered event inserts 0 rows.
    if (stripeEventId) {
      const claimed = await tx.execute(sql`
        INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description, stripe_event_id, metadata, created_at)
        VALUES (${'cl_' + ulid()}, ${orgId}, ${amountMicros}, 0, ${type}, ${description ?? null}, ${stripeEventId}, ${JSON.stringify(metadata ?? {})}::jsonb, now())
        ON CONFLICT (stripe_event_id) DO NOTHING
        RETURNING id
      `) as any[];
      if (claimed.length === 0) {
        // Duplicate event — already granted. Return the current balance.
        const cur = await getBalanceForUpdate(tx, orgId);
        return { applied: false, balanceMicros: cur };
      }
      const ledgerId = claimed[0].id;
      const balance = await bumpBalance(tx, orgId, amountMicros);
      // Backfill the snapshot now that we hold the post-change balance.
      await tx.execute(sql`UPDATE credit_ledger SET balance_after_micros = ${balance} WHERE id = ${ledgerId}`);
      return { applied: true, balanceMicros: balance };
    }

    // No idempotency key (manual grant) — straightforward append + bump.
    const balance = await bumpBalance(tx, orgId, amountMicros);
    await tx.execute(sql`
      INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description, metadata, created_at)
      VALUES (${'cl_' + ulid()}, ${orgId}, ${amountMicros}, ${balance}, ${type}, ${description ?? null}, ${JSON.stringify(metadata ?? {})}::jsonb, now())
    `);
    return { applied: true, balanceMicros: balance };
  });
}

// Debit credits for usage. Signed-negative ledger row + balance decrement, in
// one transaction. No-op for amountMicros <= 0. The balance is ALLOWED to go
// slightly negative within a sampling cycle — the POST /v1/sandboxes gate is
// what blocks new spend, not this debit.
export async function useCredits(args: { orgId: string; amountMicros: number; description?: string; metadata?: Record<string, unknown> }): Promise<number> {
  const { orgId, amountMicros, description, metadata } = args;
  if (!(amountMicros > 0)) return (await getAccount(orgId)).balanceMicros;

  return db.transaction(async (tx) => {
    const balance = await bumpBalance(tx, orgId, -amountMicros);
    await tx.execute(sql`
      INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description, metadata, created_at)
      VALUES (${'cl_' + ulid()}, ${orgId}, ${-amountMicros}, ${balance}, ${'usage'}, ${description ?? null}, ${JSON.stringify(metadata ?? {})}::jsonb, now())
    `);
    return balance;
  });
}

// Recent ledger rows for an org (newest first).
export async function getLedger(orgId: string, limit = 50): Promise<any[]> {
  const lim = Math.min(Math.max(1, limit), 500);
  const rows = await db.execute(sql`
    SELECT id, amount_micros, balance_after_micros, type, description, created_at
      FROM credit_ledger
     WHERE org_id = ${orgId}
     ORDER BY created_at DESC
     LIMIT ${lim}
  `) as any[];
  return rows.map((r) => ({
    id: r.id,
    amount_micros: Number(r.amount_micros),
    amount_usd: Number(r.amount_micros) / 1_000_000,
    balance_after_micros: Number(r.balance_after_micros),
    balance_after_usd: Number(r.balance_after_micros) / 1_000_000,
    type: r.type,
    description: r.description,
    created_at: r.created_at,
  }));
}

// Persist auto-topup settings (the off-session recharge itself is phase 2).
export async function setAutoTopup(orgId: string, enabled: boolean, thresholdMicros: number | null, amountMicros: number | null): Promise<void> {
  await db.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, auto_topup_enabled, auto_topup_threshold_micros, auto_topup_amount_micros, updated_at)
    VALUES (${orgId}, 0, ${enabled}, ${thresholdMicros}, ${amountMicros}, now())
    ON CONFLICT (org_id) DO UPDATE SET
      auto_topup_enabled = ${enabled},
      auto_topup_threshold_micros = ${thresholdMicros},
      auto_topup_amount_micros = ${amountMicros},
      updated_at = now()
  `);
}

// ── internals ─────────────────────────────────────────────────────────────

// UPSERT-then-return the org's balance after applying delta (signed), holding a
// row lock for the duration of the enclosing transaction.
async function bumpBalance(tx: any, orgId: string, deltaMicros: number): Promise<number> {
  const rows = await tx.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, updated_at)
    VALUES (${orgId}, ${deltaMicros}, now())
    ON CONFLICT (org_id) DO UPDATE SET
      balance_micros = credit_accounts.balance_micros + ${deltaMicros},
      updated_at = now()
    RETURNING balance_micros
  `) as any[];
  return Number(rows[0].balance_micros);
}

async function getBalanceForUpdate(tx: any, orgId: string): Promise<number> {
  const rows = await tx.execute(sql`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId} FOR UPDATE`) as any[];
  return rows.length ? Number(rows[0].balance_micros) : 0;
}
