/**
 * Chart state: a user's drawings, and the studies applied to each pane.
 *
 * ── The one rule ───────────────────────────────────────────────────────────
 *
 * Every write carries the version the client last read. If the stored version
 * has moved on, the write is refused and the caller is handed what is actually
 * stored. That single rule is what makes a second device safe:
 *
 *   the first device deletes a trendline and saves      → version 2, no line
 *   the second device still holds version 1 and saves   → refused, given v2
 *   the second device adopts v2                         → the line stays gone
 *
 * Without it, "last write wins" would let the stale device resurrect a drawing
 * its user had already deleted — silently, and on the device they were not
 * looking at.
 *
 * ── Why the payloads are opaque ────────────────────────────────────────────
 *
 * A drawing's shape is `frontend/lib/drawings`' and a study's is the native
 * registry's. Re-declaring either here would create a second definition that
 * is always one release behind the real one, and the failure mode is a save
 * that silently drops the field the server had not heard of yet. What IS
 * checked is the shape the storage depends on — that the payload is a list —
 * and that check lives in the schema as well as here.
 */
import { query } from "../db/pool";
import { DEFAULT_VENUE, resolveInstrument } from "../types/instrument";
import { normalizeCanonicalInstrumentId } from "../market/model";

export interface DrawingState {
  venue: string;
  symbol: string;
  drawings: unknown[];
  version: number;
  updatedAt: string;
}

export interface PaneStudyState {
  scope: string;
  pine: unknown[];
  native: unknown[];
  version: number;
  updatedAt: string;
  /**
   * Whether each half has ever been written.
   *
   * Not derivable from `version`: the two halves share it, so once either one
   * created the row `version > 0` was true for both. A client asking "has MY
   * half ever existed" was being answered "does this row exist", and the two
   * stopped meaning the same thing the moment the halves were written
   * separately. See migration 031.
   */
  pineWritten: boolean;
  nativeWritten: boolean;
}

/** A write refused because the stored version had moved on. */
export interface VersionConflict<T> {
  conflict: true;
  current: T;
}

export function isConflict<T>(v: T | VersionConflict<T>): v is VersionConflict<T> {
  return (v as VersionConflict<T>).conflict === true;
}

/** How many drawings or studies one row may hold. */
export const MAX_ITEMS = 2_000;

interface DrawingRow {
  venue: string;
  symbol: string;
  drawings: unknown[];
  version: string | number;
  updated_at: Date;
}

const toDrawingState = (r: DrawingRow): DrawingState => ({
  venue: r.venue,
  symbol: r.symbol,
  drawings: Array.isArray(r.drawings) ? r.drawings : [],
  // pg returns bigint as a string to preserve precision; these versions are
  // counters that will never approach 2^53, so Number is safe and keeps the
  // API shape numeric.
  version: Number(r.version),
  updatedAt: r.updated_at.toISOString(),
});

function drawingIdentity(rawSymbol: string): { venue: string; ticker: string } {
  const canonical = normalizeCanonicalInstrumentId(rawSymbol);
  if (canonical) return { venue: canonical.split(":")[2]!, ticker: canonical };
  return resolveInstrument(rawSymbol);
}

/**
 * One instrument's drawings.
 *
 * An instrument with nothing stored is `version: 0` rather than an error: "no
 * row yet" and "an empty list" are the same thing to a chart, and making the
 * caller distinguish them would put that decision in three places.
 */
export async function getDrawings(userId: string, rawSymbol: string, sql = query): Promise<DrawingState> {
  const id = drawingIdentity(rawSymbol);
  const { rows } = await sql<DrawingRow>(
    "SELECT * FROM chart_drawings WHERE user_id = $3 AND venue = $1 AND symbol = $2",
    [id.venue, id.ticker, userId]
  );
  const row = rows[0];
  if (!row) {
    return {
      venue: id.venue, symbol: id.ticker, drawings: [], version: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }
  return toDrawingState(row);
}

/**
 * Replace one instrument's drawings, if `baseVersion` is still current.
 *
 * `baseVersion: 0` means "I believe nothing is stored", which is how a first
 * write and a one-time import both arrive. It conflicts if a row already
 * exists — which is exactly the protection the import needs, so a device that
 * has never synced cannot flatten a chart another device already populated.
 */
export async function putDrawings(
  userId: string, rawSymbol: string, drawings: unknown[], baseVersion: number, sql = query,
): Promise<DrawingState | VersionConflict<DrawingState>> {
  const id = drawingIdentity(rawSymbol);
  if (!Array.isArray(drawings)) throw new Error("drawings must be a list");
  if (drawings.length > MAX_ITEMS) {
    throw new Error(`a chart may hold at most ${MAX_ITEMS} drawings`);
  }
  const payload = JSON.stringify(drawings);

  if (baseVersion <= 0) {
    // First write. `ON CONFLICT DO NOTHING` rather than an upsert: a row that
    // already exists means somebody else got there first, and this write was
    // made in ignorance of them.
    const { rows } = await sql<DrawingRow>(
      `INSERT INTO chart_drawings (user_id, venue, symbol, drawings, version)
       VALUES ($4, $1, $2, $3::jsonb, 1)
       ON CONFLICT (user_id, venue, symbol) DO NOTHING
       RETURNING *`,
      [id.venue, id.ticker, payload, userId]
    );
    if (rows[0]) return toDrawingState(rows[0]);
    return { conflict: true, current: await getDrawings(userId, rawSymbol, sql) };
  }

  const { rows } = await sql<DrawingRow>(
    `UPDATE chart_drawings
        SET drawings = $3::jsonb, version = version + 1, updated_at = now()
      WHERE user_id = $5 AND venue = $1 AND symbol = $2 AND version = $4
      RETURNING *`,
    [id.venue, id.ticker, payload, baseVersion, userId]
  );
  if (rows[0]) return toDrawingState(rows[0]);
  return { conflict: true, current: await getDrawings(userId, rawSymbol, sql) };
}

interface StudyRow {
  scope: string;
  pine: unknown[];
  native: unknown[];
  version: string | number;
  updated_at: Date;
  pine_written?: boolean;
  native_written?: boolean;
}

const toStudyState = (r: StudyRow): PaneStudyState => ({
  scope: r.scope,
  pine: Array.isArray(r.pine) ? r.pine : [],
  native: Array.isArray(r.native) ? r.native : [],
  version: Number(r.version),
  updatedAt: r.updated_at.toISOString(),
  // A row read before migration 031 has neither column. Falling back to the
  // CONTENT is the same rule the migration backfills with, and it errs toward
  // re-uploading a client's work rather than discarding it.
  pineWritten: r.pine_written ?? (Array.isArray(r.pine) && r.pine.length > 0),
  nativeWritten: r.native_written ?? (Array.isArray(r.native) && r.native.length > 0),
});

export const isPaneScope = (scope: string): boolean => /^[a-z][a-z0-9_-]{0,31}$/.test(scope);

function assertScope(scope: string): string {
  if (!isPaneScope(scope)) throw new Error(`invalid pane scope: ${JSON.stringify(scope)}`);
  return scope;
}

export async function getPaneStudies(userId: string, scope: string, sql = query): Promise<PaneStudyState> {
  const id = assertScope(scope);
  const { rows } = await sql<StudyRow>(
    "SELECT * FROM chart_pane_studies WHERE user_id = $2 AND scope = $1", [id, userId]);
  const row = rows[0];
  if (!row) {
    return {
      scope: id, pine: [], native: [], version: 0,
      updatedAt: new Date(0).toISOString(),
      pineWritten: false, nativeWritten: false,
    };
  }
  return toStudyState(row);
}

/** Every pane that has anything stored — what a client restores on load. */
export async function listPaneStudies(userId: string): Promise<PaneStudyState[]> {
  const { rows } = await query<StudyRow>(
    "SELECT * FROM chart_pane_studies WHERE user_id = $1 ORDER BY scope", [userId]);
  return rows.map(toStudyState);
}

/**
 * Replace one pane's studies, if `baseVersion` is still current.
 *
 * ── Why either half may be omitted ─────────────────────────────────────────
 *
 * A pane's Pine studies and its built-in studies are one row, because they are
 * one list to the user and writing them separately would let a save land half
 * applied. But they are owned by two different hooks, and a writer that has
 * nothing to say about the other half must not be able to erase it: passing
 * `undefined` leaves that column exactly as it is.
 *
 * This is not a convenience. The native hook sent `pine: []` on every save,
 * and the write replaced both columns — so the moment Pine studies were also
 * persisted, every native edit would have silently deleted them. An omitted
 * half is `COALESCE`d to the stored one in SQL, so the guarantee holds even
 * for a caller that has not read this comment.
 *
 * Both halves still share one version, so two writers race the same way two
 * devices do: the second one conflicts, re-reads, and writes again.
 */
export async function putPaneStudies(
  userId: string,
  scope: string,
  pine: unknown[] | undefined,
  native: unknown[] | undefined,
  baseVersion: number,
  sql = query,
): Promise<PaneStudyState | VersionConflict<PaneStudyState>> {
  const id = assertScope(scope);
  if (pine !== undefined && !Array.isArray(pine)) throw new Error("pine must be a list");
  if (native !== undefined && !Array.isArray(native)) throw new Error("native must be a list");
  if (pine === undefined && native === undefined) {
    throw new Error("a write must carry pine, native, or both");
  }
  if ((pine?.length ?? 0) + (native?.length ?? 0) > MAX_ITEMS) {
    throw new Error(`a pane may hold at most ${MAX_ITEMS} studies`);
  }
  const pinePayload = pine === undefined ? null : JSON.stringify(pine);
  const nativePayload = native === undefined ? null : JSON.stringify(native);

  if (baseVersion <= 0) {
    // First write. An omitted half starts empty, because there is no stored
    // value to leave alone.
    const { rows } = await sql<StudyRow>(
      `INSERT INTO chart_pane_studies
         (user_id, scope, pine, native, version, pine_written, native_written)
       VALUES ($4, $1, COALESCE($2::jsonb, '[]'::jsonb), COALESCE($3::jsonb, '[]'::jsonb), 1,
               $2::jsonb IS NOT NULL, $3::jsonb IS NOT NULL)
       ON CONFLICT (user_id, scope) DO NOTHING
       RETURNING *`,
      [id, pinePayload, nativePayload, userId]
    );
    if (rows[0]) return toStudyState(rows[0]);
    return { conflict: true, current: await getPaneStudies(userId, id, sql) };
  }

  // A write that changes nothing keeps the version. Every chart load writes
  // its studies back unchanged; bumping the version for that made a change
  // the person had just reloaded to see (an MCP study_apply) impossible to
  // undo, and any base_version read before the reload stale (JOURNEYS-B).
  // jsonb equality ignores key order, so the same studies compare equal.
  const UNCHANGED = `(COALESCE($2::jsonb, pine) = pine AND COALESCE($3::jsonb, native) = native
                      AND (pine_written OR $2::jsonb IS NOT NULL) = pine_written
                      AND (native_written OR $3::jsonb IS NOT NULL) = native_written)`;
  const { rows } = await sql<StudyRow>(
    `UPDATE chart_pane_studies
        SET pine = COALESCE($2::jsonb, pine),
            native = COALESCE($3::jsonb, native),
            -- Written means written, including written EMPTY: a user who
            -- removed every study of one kind has made a decision, and the
            -- next client must not read that as "never uploaded".
            pine_written = pine_written OR $2::jsonb IS NOT NULL,
            native_written = native_written OR $3::jsonb IS NOT NULL,
            -- (right-hand sides read the row as it was before this UPDATE)
            version = CASE WHEN ${UNCHANGED} THEN version ELSE version + 1 END,
            updated_at = CASE WHEN ${UNCHANGED} THEN updated_at ELSE now() END
      WHERE user_id = $5 AND scope = $1 AND version = $4
      RETURNING *`,
    [id, pinePayload, nativePayload, baseVersion, userId]
  );
  if (rows[0]) return toStudyState(rows[0]);
  return { conflict: true, current: await getPaneStudies(userId, id, sql) };
}

/** Instruments that have any drawings stored, newest first. */
export async function listDrawnInstruments(userId: string, limit = 200): Promise<
  { venue: string; symbol: string; count: number; updatedAt: string }[]
> {
  const { rows } = await query<{
    venue: string; symbol: string; count: string | number; updated_at: Date;
  }>(
    `SELECT venue, symbol, jsonb_array_length(drawings) AS count, updated_at
       FROM chart_drawings
      WHERE user_id = $2 AND jsonb_array_length(drawings) > 0
      ORDER BY updated_at DESC
      LIMIT $1`,
    [Math.max(1, Math.min(limit, 1000)), userId]
  );
  return rows.map((r) => ({
    venue: r.venue, symbol: r.symbol, count: Number(r.count),
    updatedAt: r.updated_at.toISOString(),
  }));
}

export { DEFAULT_VENUE };

/*
 * ── The account's chart symbol (JOURNEYS-C) ─────────────────────────────────
 *
 * Studies and drawings already followed the account to a new browser; the
 * symbol did not, so every new session opened on the built-in default. It is
 * one value per account, last write wins: it is a preference, and the newest
 * choice is the one the reader means.
 */

/** A symbol the chart can open: a canonical id or a ticker the instrument parser accepts; else null. */
export function chartSymbolOrNull(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 200) return null;
  try { drawingIdentity(value); return normalizeCanonicalInstrumentId(value) ?? value; } catch { return null; }
}

export async function getChartSymbol(userId: string): Promise<string | null> {
  const { rows } = await query<{ chart_symbol: string | null }>(
    "SELECT chart_symbol FROM users WHERE id = $1", [userId]);
  return rows[0]?.chart_symbol ?? null;
}

export async function setChartSymbol(userId: string, symbol: string): Promise<boolean> {
  const { rowCount } = await query("UPDATE users SET chart_symbol = $2 WHERE id = $1", [userId, symbol]);
  return (rowCount ?? 0) > 0;
}
