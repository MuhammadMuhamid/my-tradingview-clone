/**
 * Owner decision item 6 (R20-08): the account's personal stock-screening
 * methodology and its own equity facts (migration 095).
 *
 * Every read and write is keyed by ONE account (`userId`); no function here
 * reads or writes another account's rows. Selecting or clearing a methodology
 * changes nothing else: no decision is re-approved, crypto Mode/decisions are
 * untouched, nothing is sold. The gate (`gate.ts`) re-evaluates each new BUY.
 */
import { pool, query } from "../db/pool";
import {
  AAOIFI_SS21_PROFILE, evaluateAaoifiSs21, isEquityMethodology,
  type AaoifiEvaluation, type EquityMethodologyId,
} from "./aaoifi";
import { EQUITY_FACTS_SCHEMA, equityFactsHash, parseEquityFacts, type EquityFactsV1 } from "./equityFacts";

/** Fact documents one account may hold in total (the plain-refusal bound every account write has). */
export const MAX_EQUITY_FACT_SETS_PER_ACCOUNT = 1_000;

export class EquityMethodologyError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "EquityMethodologyError";
  }
}

export const PROFILES = { [AAOIFI_SS21_PROFILE.id]: AAOIFI_SS21_PROFILE } as const;

export async function getEquityMethodology(userId: string): Promise<EquityMethodologyId | null> {
  const { rows } = await query<{ methodology: string }>(
    "SELECT methodology FROM shariah_account_equity_methodology WHERE user_id = $1", [userId]);
  const value = rows[0]?.methodology;
  return isEquityMethodology(value) ? value : null;
}

/** Sets (or clears, with null) THIS account's methodology and records the change. */
export async function setEquityMethodology(
  userId: string, methodology: EquityMethodologyId | null, changedBy: string,
): Promise<{ from: EquityMethodologyId | null; to: EquityMethodologyId | null }> {
  if (methodology !== null && !isEquityMethodology(methodology)) {
    throw new EquityMethodologyError(`unknown methodology: ${JSON.stringify(methodology)}`);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ methodology: string }>(
      "SELECT methodology FROM shariah_account_equity_methodology WHERE user_id = $1 FOR UPDATE", [userId]);
    const from = isEquityMethodology(rows[0]?.methodology) ? rows[0]!.methodology as EquityMethodologyId : null;
    if (from === methodology) {
      await client.query("COMMIT");
      return { from, to: methodology };
    }
    if (methodology === null) {
      await client.query("DELETE FROM shariah_account_equity_methodology WHERE user_id = $1", [userId]);
    } else {
      await client.query(
        `INSERT INTO shariah_account_equity_methodology (user_id, methodology) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET methodology = EXCLUDED.methodology, selected_at = now()`,
        [userId, methodology]);
    }
    await client.query(
      `INSERT INTO shariah_equity_methodology_changes (user_id, from_methodology, to_methodology, changed_by)
       VALUES ($1, $2, $3, $4)`, [userId, from, methodology, changedBy]);
    await client.query("COMMIT");
    return { from, to: methodology };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export interface MethodologyChange {
  from: string | null; to: string | null; changedBy: string; changedAt: string;
}

export async function listMethodologyChanges(userId: string): Promise<MethodologyChange[]> {
  const { rows } = await query<{ from_methodology: string | null; to_methodology: string | null; changed_by: string; changed_at: Date }>(
    `SELECT from_methodology, to_methodology, changed_by, changed_at FROM shariah_equity_methodology_changes
      WHERE user_id = $1 ORDER BY changed_at DESC, change_id DESC LIMIT 50`, [userId]);
  return rows.map((r) => ({ from: r.from_methodology, to: r.to_methodology, changedBy: r.changed_by,
    changedAt: r.changed_at.toISOString() }));
}

export interface EquityFactSetRow {
  factSetId: string;
  instrumentId: string;
  facts: EquityFactsV1;
  factsSha256: string;
  sourceLabel: string | null;
  importedBy: string; importedAt: string;
  adoptedBy: string | null; adoptedAt: string | null;
  supersededAt: string | null;
  state: "imported" | "adopted" | "superseded";
}

type FactRow = {
  fact_set_id: string; instrument_id: string; facts: unknown; facts_sha256: string; source_label: string | null;
  imported_by: string; imported_at: Date; adopted_by: string | null; adopted_at: Date | null; superseded_at: Date | null;
};
const FACT_COLUMNS = `fact_set_id::text, instrument_id, facts, facts_sha256, source_label, imported_by, imported_at,
  adopted_by, adopted_at, superseded_at`;

function toRow(r: FactRow): EquityFactSetRow {
  return {
    factSetId: r.fact_set_id, instrumentId: r.instrument_id, facts: r.facts as EquityFactsV1,
    factsSha256: r.facts_sha256, sourceLabel: r.source_label,
    importedBy: r.imported_by, importedAt: r.imported_at.toISOString(),
    adoptedBy: r.adopted_by, adoptedAt: r.adopted_at?.toISOString() ?? null,
    supersededAt: r.superseded_at?.toISOString() ?? null,
    state: r.superseded_at ? "superseded" : r.adopted_at ? "adopted" : "imported",
  };
}

/**
 * Validates and stores a fact document for THIS account, NOT in force until
 * adopted. Importing the same document twice returns the existing row.
 */
export async function importEquityFacts(
  userId: string, input: unknown, importedBy: string, sourceLabel: string | null = null, now = new Date(),
): Promise<EquityFactSetRow> {
  const facts = parseEquityFacts(input, now);
  const sha = equityFactsHash(facts);
  const label = sourceLabel === null ? null : String(sourceLabel).trim().slice(0, 200) || null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialise this account's imports so the bound and the duplicate check are exact.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('shariah_equity_facts:' || $1))", [userId]);
    const existing = await client.query<FactRow>(
      `SELECT ${FACT_COLUMNS} FROM shariah_equity_fact_sets
        WHERE user_id = $1 AND instrument_id = $2 AND facts_sha256 = $3 AND superseded_at IS NULL
        ORDER BY fact_set_id DESC LIMIT 1`, [userId, facts.security.instrumentId, sha]);
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return toRow(existing.rows[0]);
    }
    const count = await client.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM shariah_equity_fact_sets WHERE user_id = $1", [userId]);
    if (Number(count.rows[0]!.n) >= MAX_EQUITY_FACT_SETS_PER_ACCOUNT) {
      throw new EquityMethodologyError(`this account already holds ${MAX_EQUITY_FACT_SETS_PER_ACCOUNT} equity fact documents`, 409);
    }
    const { rows } = await client.query<FactRow>(
      `INSERT INTO shariah_equity_fact_sets (user_id, instrument_id, schema_version, facts, facts_sha256, source_label, imported_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${FACT_COLUMNS}`,
      [userId, facts.security.instrumentId, EQUITY_FACTS_SCHEMA, JSON.stringify(facts), sha, label, importedBy]);
    await client.query("COMMIT");
    return toRow(rows[0]!);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Puts one of THIS account's imported documents in force for its listing,
 * superseding the previously adopted one. Explicit; never automatic. A
 * document older (by balance-sheet date) than the one in force is refused, so
 * a stale import cannot replace a newer adopted fact set by accident.
 */
export async function adoptEquityFacts(userId: string, factSetId: string, adoptedBy: string): Promise<EquityFactSetRow> {
  if (!/^[0-9]{1,18}$/.test(factSetId)) throw new EquityMethodologyError("fact set id is invalid");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One adoption at a time per account, so two concurrent adoptions for one listing cannot race the supersede.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('shariah_equity_facts:' || $1))", [userId]);
    const { rows } = await client.query<FactRow>(
      `SELECT ${FACT_COLUMNS} FROM shariah_equity_fact_sets WHERE fact_set_id = $1 AND user_id = $2 FOR UPDATE`,
      [factSetId, userId]);
    const target = rows[0];
    if (!target) throw new EquityMethodologyError("no such fact document for this account", 404);
    if (target.superseded_at) {
      throw new EquityMethodologyError("this fact document was superseded by later adopted facts for the same listing; "
        + "to change them, import and adopt a document whose balance sheet is at least as recent", 409);
    }
    if (target.adopted_at) {
      await client.query("COMMIT");
      return toRow(target);
    }
    const current = await client.query<FactRow>(
      `SELECT ${FACT_COLUMNS} FROM shariah_equity_fact_sets
        WHERE user_id = $1 AND instrument_id = $2 AND adopted_at IS NOT NULL AND superseded_at IS NULL FOR UPDATE`,
      [userId, target.instrument_id]);
    const inForce = current.rows[0];
    if (inForce) {
      const newer = (target.facts as EquityFactsV1).financials.balanceSheetDate;
      const older = (inForce.facts as EquityFactsV1).financials.balanceSheetDate;
      if (newer < older) {
        throw new EquityMethodologyError(
          `the adopted facts use a newer balance sheet (${older}) than this document (${newer}); an older document cannot replace them`, 409);
      }
      await client.query("UPDATE shariah_equity_fact_sets SET superseded_at = now() WHERE fact_set_id = $1", [inForce.fact_set_id]);
    }
    const adopted = await client.query<FactRow>(
      `UPDATE shariah_equity_fact_sets SET adopted_at = now(), adopted_by = $2 WHERE fact_set_id = $1 RETURNING ${FACT_COLUMNS}`,
      [factSetId, adoptedBy]);
    await client.query("COMMIT");
    return toRow(adopted.rows[0]!);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listEquityFacts(userId: string): Promise<EquityFactSetRow[]> {
  const { rows } = await query<FactRow>(
    `SELECT ${FACT_COLUMNS} FROM shariah_equity_fact_sets WHERE user_id = $1
      ORDER BY instrument_id, fact_set_id DESC LIMIT $2`, [userId, MAX_EQUITY_FACT_SETS_PER_ACCOUNT]);
  return rows.map(toRow);
}

/** The account's adopted, in-force facts for one exact listing — what the gate evaluates. */
export async function getAdoptedEquityFacts(
  instrumentId: string, userId: string,
): Promise<{ factSetId: string; facts: EquityFactsV1 } | null> {
  const { rows } = await query<{ fact_set_id: string; facts: unknown }>(
    `SELECT fact_set_id::text, facts FROM shariah_equity_fact_sets
      WHERE user_id = $1 AND instrument_id = $2 AND adopted_at IS NOT NULL AND superseded_at IS NULL`,
    [userId, instrumentId]);
  return rows[0] ? { factSetId: rows[0].fact_set_id, facts: rows[0].facts as EquityFactsV1 } : null;
}

/** The evaluation of one fact document under a methodology (preview or in-force). */
export function evaluateUnder(methodology: EquityMethodologyId, facts: EquityFactsV1 | null, now = new Date()): AaoifiEvaluation {
  switch (methodology) {
    case "AAOIFI_SS21_TS1": return evaluateAaoifiSs21(facts, now);
  }
}
