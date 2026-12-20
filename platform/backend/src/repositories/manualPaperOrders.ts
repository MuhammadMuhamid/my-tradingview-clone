/**
 * Manual PAPER orders, per account (migration 096). Simulated outcomes only:
 * this module writes to the Platform database and reaches nothing that can
 * place an order (tests/paperIsolation.test.ts).
 *
 * Every read and write is keyed by the session's account; there is no
 * by-id read that could return another account's row.
 */
import { pool, query } from "../db/pool";
import { FLAT, type PaperPosition } from "../engine/paperBroker";
import type { ManualPaperOutcome, ManualPaperReference, ManualPaperOrder } from "../engine/manualPaper";

export interface ManualPaperOrderRow {
  id: number;
  instrumentId: string;
  instrumentType: string;
  providerId: string;
  side: "BUY" | "SELL";
  orderType: "MARKET" | "LIMIT";
  quantity: number;
  limitPrice: number | null;
  reference: ManualPaperReference;
  feeRatePct: number;
  status: "filled" | "not_filled";
  fillPrice: number | null;
  fillQuantity: number | null;
  quoteAmount: number | null;
  fee: number | null;
  realisedPnl: number | null;
  positionQtyAfter: number;
  costBasisAfter: number;
  entryPriceAfter: number | null;
  detail: string | null;
  createdAt: number;
}

export interface ManualPaperPositionRow {
  instrumentId: string;
  qty: number;
  costBasis: number;
  entryPrice: number | null;
  openedAt: number | null;
}

type Db = { query: typeof pool.query };

const COLUMNS = `id, instrument_id, instrument_type, provider_id, side, order_type, quantity, limit_price,
  reference_price, reference_basis, reference_bar_open_at, reference_bar_close_at, reference_age_ms,
  reference_source, fee_rate_pct, status, fill_price, fill_quantity, quote_amount, fee, realised_pnl,
  position_qty_after, cost_basis_after, entry_price_after, detail, created_at, terms_hash`;

const n = (v: unknown): number | null => v === null || v === undefined ? null : Number(v);

function mapRow(r: Record<string, unknown>): ManualPaperOrderRow & { termsHash: string } {
  return {
    id: Number(r.id), instrumentId: String(r.instrument_id), instrumentType: String(r.instrument_type),
    providerId: String(r.provider_id), side: r.side as "BUY" | "SELL", orderType: r.order_type as "MARKET" | "LIMIT",
    quantity: Number(r.quantity), limitPrice: n(r.limit_price),
    reference: { price: Number(r.reference_price), basis: r.reference_basis as ManualPaperReference["basis"],
      barOpenAt: (r.reference_bar_open_at as Date).getTime(), barCloseAt: (r.reference_bar_close_at as Date).getTime(),
      ageMs: Number(r.reference_age_ms), source: String(r.reference_source) },
    feeRatePct: Number(r.fee_rate_pct), status: r.status as "filled" | "not_filled",
    fillPrice: n(r.fill_price), fillQuantity: n(r.fill_quantity), quoteAmount: n(r.quote_amount), fee: n(r.fee),
    realisedPnl: n(r.realised_pnl), positionQtyAfter: Number(r.position_qty_after),
    costBasisAfter: Number(r.cost_basis_after), entryPriceAfter: n(r.entry_price_after),
    detail: r.detail === null ? null : String(r.detail), createdAt: (r.created_at as Date).getTime(),
    termsHash: String(r.terms_hash),
  };
}

export async function findByIdempotencyKey(userId: string, key: string, db: Db = pool):
  Promise<(ManualPaperOrderRow & { termsHash: string }) | null> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM manual_paper_orders WHERE user_id = $1 AND idempotency_key = $2`, [userId, key]);
  return rows[0] ? mapRow(rows[0]) : null;
}

async function positionWithin(db: Db, userId: string, instrumentId: string): Promise<PaperPosition> {
  const { rows } = await db.query(
    `SELECT position_qty_after, cost_basis_after, entry_price_after,
            (SELECT o.created_at FROM manual_paper_orders o
              WHERE o.user_id = m.user_id AND o.instrument_id = m.instrument_id
                AND o.status = 'filled' AND o.side = 'BUY' AND o.id <= m.id
              ORDER BY o.id DESC LIMIT 1) AS opened_at
       FROM manual_paper_orders m WHERE m.user_id = $1 AND m.instrument_id = $2
      ORDER BY m.id DESC LIMIT 1`, [userId, instrumentId]);
  const row = rows[0];
  if (!row || !(Number(row.position_qty_after) > 0)) return { ...FLAT };
  return { qty: Number(row.position_qty_after), costBasis: Number(row.cost_basis_after),
    entryPrice: n(row.entry_price_after), entryBarTime: row.opened_at ? (row.opened_at as Date).getTime() : null };
}

export interface RecordManualPaperInput {
  userId: string;
  idempotencyKey: string;
  termsHash: string;
  instrumentId: string;
  instrumentType: string;
  providerId: string;
  order: ManualPaperOrder;
  reference: ManualPaperReference;
  feeRatePct: number;
  /** Decides the order against the position read under the lock. */
  simulate: (position: PaperPosition) => ManualPaperOutcome;
}

export type RecordManualPaperResult =
  | { kind: "recorded"; order: ManualPaperOrderRow; replayed: boolean }
  | { kind: "conflict" }
  | { kind: "refused"; reason: string };

/**
 * Decide and record one order atomically. One account's orders in one
 * instrument are serialised by an advisory lock, so two concurrent tickets
 * cannot both open (or both sell) the same paper position. The idempotency
 * key is re-checked under the lock: a concurrent retry returns the stored row.
 */
export async function recordManualPaperOrder(input: RecordManualPaperInput): Promise<RecordManualPaperResult> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtext('manual-paper:' || $1 || ':' || $2))", [input.userId, input.instrumentId]);
    const existing = await findByIdempotencyKey(input.userId, input.idempotencyKey, db);
    if (existing) {
      await db.query("ROLLBACK");
      return existing.termsHash === input.termsHash ? { kind: "recorded", order: withoutTermsHash(existing), replayed: true } : { kind: "conflict" };
    }
    const position = await positionWithin(db, input.userId, input.instrumentId);
    const outcome = input.simulate(position);
    if (outcome.kind === "refused") { await db.query("ROLLBACK"); return { kind: "refused", reason: outcome.reason }; }
    const filled = outcome.kind === "filled" ? outcome : null;
    const after = outcome.positionAfter;
    const { rows } = await db.query(
      `INSERT INTO manual_paper_orders
         (user_id, idempotency_key, terms_hash, instrument_id, instrument_type, provider_id, side, order_type,
          quantity, limit_price, reference_price, reference_basis, reference_bar_open_at, reference_bar_close_at,
          reference_age_ms, reference_source, fee_rate_pct, status, fill_price, fill_quantity, quote_amount, fee,
          realised_pnl, position_qty_after, cost_basis_after, entry_price_after, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,to_timestamp($13/1000.0),to_timestamp($14/1000.0),
               $15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
       RETURNING ${COLUMNS}`,
      [input.userId, input.idempotencyKey, input.termsHash, input.instrumentId, input.instrumentType, input.providerId,
        input.order.side, input.order.orderType, input.order.quantity, input.order.limitPrice,
        input.reference.price, input.reference.basis, input.reference.barOpenAt, input.reference.barCloseAt,
        Math.round(input.reference.ageMs), input.reference.source, input.feeRatePct,
        filled ? "filled" : "not_filled", filled?.price ?? null, filled?.quantity ?? null, filled?.quote ?? null,
        filled?.fee ?? null, filled?.realisedPnl ?? null, after.qty, after.costBasis, after.entryPrice,
        outcome.kind === "not_filled" ? outcome.detail : null]);
    await db.query("COMMIT");
    return { kind: "recorded", order: withoutTermsHash(mapRow(rows[0])), replayed: false };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    // The same key raced in for ANOTHER instrument (another lock): its terms differ.
    if ((error as { code?: string }).code === "23505") return { kind: "conflict" };
    throw error;
  } finally {
    db.release();
  }
}

/** A row as the API returns it (the terms hash is an internal idempotency check). */
export const withoutTermsHash = ({ termsHash: _hash, ...row }: ManualPaperOrderRow & { termsHash: string }): ManualPaperOrderRow => row;
const strip = withoutTermsHash;

/** The account's newest orders, optionally for one instrument. */
export async function listOrders(userId: string, instrumentId: string | null, limit = 50): Promise<ManualPaperOrderRow[]> {
  const { rows } = await query(
    `SELECT ${COLUMNS} FROM manual_paper_orders
      WHERE user_id = $1 AND ($2::text IS NULL OR instrument_id = $2)
      ORDER BY id DESC LIMIT $3`, [userId, instrumentId, Math.min(200, Math.max(1, limit))]);
  return rows.map((r) => strip(mapRow(r)));
}

/** The account's open paper positions (newest row per instrument with a quantity). */
export async function listPositions(userId: string, instrumentId: string | null): Promise<ManualPaperPositionRow[]> {
  const { rows } = await query(
    `SELECT DISTINCT ON (instrument_id) instrument_id, position_qty_after, cost_basis_after, entry_price_after,
            (SELECT o.created_at FROM manual_paper_orders o
              WHERE o.user_id = m.user_id AND o.instrument_id = m.instrument_id
                AND o.status = 'filled' AND o.side = 'BUY' AND o.id <= m.id
              ORDER BY o.id DESC LIMIT 1) AS opened_at
       FROM manual_paper_orders m
      WHERE user_id = $1 AND ($2::text IS NULL OR instrument_id = $2)
      ORDER BY instrument_id, id DESC`, [userId, instrumentId]);
  return rows.filter((r) => Number(r.position_qty_after) > 0).map((r) => ({
    instrumentId: String(r.instrument_id), qty: Number(r.position_qty_after), costBasis: Number(r.cost_basis_after),
    entryPrice: n(r.entry_price_after), openedAt: r.opened_at ? (r.opened_at as Date).getTime() : null,
  }));
}

/** Journal evidence: the account's manual paper orders in range, each SELL with the BUY that opened it. */
export interface ManualPaperJournalEvidence extends ManualPaperOrderRow {
  entry: { occurredAt: number; price: number; quantity: number; fee: number } | null;
}

export async function listForJournal(filter: { userId: string; from: Date; toExclusive: Date; limit: number }):
  Promise<ManualPaperJournalEvidence[]> {
  const { rows } = await query(
    `SELECT ${COLUMNS.split(",").map((c) => `m.${c.trim()}`).join(", ")},
            entry.created_at AS entry_at, entry.fill_price AS entry_price,
            entry.fill_quantity AS entry_quantity, entry.fee AS entry_fee
       FROM manual_paper_orders m
       LEFT JOIN LATERAL (
         SELECT b.created_at, b.fill_price, b.fill_quantity, b.fee FROM manual_paper_orders b
          WHERE b.user_id = m.user_id AND b.instrument_id = m.instrument_id
            AND b.side = 'BUY' AND b.status = 'filled' AND b.id < m.id
          ORDER BY b.id DESC LIMIT 1
       ) entry ON m.side = 'SELL' AND m.status = 'filled'
      WHERE m.user_id = $1 AND m.created_at >= $2 AND m.created_at < $3
      ORDER BY m.created_at DESC, m.id DESC LIMIT $4`,
    [filter.userId, filter.from, filter.toExclusive, filter.limit]);
  return rows.map((r) => ({
    ...strip(mapRow(r)),
    entry: r.entry_at && r.entry_price !== null && r.entry_quantity !== null && r.entry_fee !== null
      ? { occurredAt: (r.entry_at as Date).getTime(), price: Number(r.entry_price),
        quantity: Number(r.entry_quantity), fee: Number(r.entry_fee) } : null,
  }));
}
