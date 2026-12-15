import { query } from "../db/pool";

export interface WatchlistRow {
  id: string;
  name: string;
  symbols: string[];
  position: number;
  updatedAt: string;
  /** Counts every edit (migration 067). An AI connection names it to change the list. */
  revision: string;
}

interface DbRow {
  id: string;
  name: string;
  symbols: string[];
  position: number;
  updated_at: Date;
  revision?: string | number;
}

const toRow = (r: DbRow): WatchlistRow => ({
  id: r.id,
  name: r.name,
  symbols: r.symbols ?? [],
  position: r.position,
  updatedAt: r.updated_at.toISOString(),
  revision: String(r.revision ?? "1"),
});

/** Every function takes the owner first: no watchlist is reachable without one. */
export async function listWatchlists(userId: string): Promise<WatchlistRow[]> {
  const { rows } = await query<DbRow>(
    "SELECT * FROM watchlists WHERE user_id = $1 ORDER BY position, created_at", [userId]
  );
  return rows.map(toRow);
}

/** Create or update by case-insensitive name, mirroring layout semantics. */
export async function upsertByName(
  userId: string, name: string, symbols: string[], position = 0
): Promise<WatchlistRow> {
  const { rows } = await query<DbRow>(
    `INSERT INTO watchlists (user_id, name, symbols, position)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, upper(btrim(name))) DO UPDATE
       SET symbols = EXCLUDED.symbols, position = EXCLUDED.position, updated_at = now(),
           revision = watchlists.revision + 1
     RETURNING *`,
    [userId, name.trim() || "Watchlist", symbols, position]
  );
  return toRow(rows[0]!);
}

/**
 * Create a NEW watchlist, placed after the account's others; null when the
 * account already has one with this name (case-insensitive). Never replaces
 * an existing list: an AI connection creates with this and changes an
 * existing list only at a revision it read (MCP-03).
 */
export async function createWatchlist(
  userId: string, name: string, symbols: string[], sql = query,
): Promise<WatchlistRow | null> {
  const { rows } = await sql<DbRow>(
    `INSERT INTO watchlists (user_id, name, symbols, position)
     VALUES ($1, $2, $3, COALESCE((SELECT max(position) + 1 FROM watchlists WHERE user_id = $1), 0))
     ON CONFLICT (user_id, upper(btrim(name))) DO NOTHING
     RETURNING *`,
    [userId, name.trim() || "Watchlist", symbols]);
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * Edit one of the account's lists. With `baseRevision` the edit applies only
 * if the list is still at that revision; otherwise the answer is `"stale"`
 * (it exists at another revision) or null (no such list for this account).
 */
export async function updateWatchlist(
  userId: string, id: string, patch: { name?: string; symbols?: string[]; position?: number },
  opts: { baseRevision?: string; sql?: typeof query } = {},
): Promise<WatchlistRow | null | "stale"> {
  const sql = opts.sql ?? query;
  const sets: string[] = [];
  const params: unknown[] = [id, userId];
  const push = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
  if (patch.name !== undefined) push("name", patch.name.trim() || "Watchlist");
  if (patch.symbols !== undefined) push("symbols", patch.symbols);
  if (patch.position !== undefined) push("position", patch.position);
  const current = async () => (await sql<DbRow>(
    "SELECT * FROM watchlists WHERE id = $1 AND user_id = $2", [id, userId])).rows[0];
  if (sets.length === 0) {
    const row = await current();
    if (!row) return null;
    return opts.baseRevision !== undefined && String(row.revision) !== opts.baseRevision ? "stale" : toRow(row);
  }
  let guard = "";
  if (opts.baseRevision !== undefined) {
    params.push(opts.baseRevision);
    guard = ` AND revision = $${params.length}::bigint`;
  }
  const { rows } = await sql<DbRow>(
    `UPDATE watchlists SET ${sets.join(", ")}, updated_at = now(), revision = revision + 1
     WHERE id = $1 AND user_id = $2${guard} RETURNING *`,
    params
  );
  if (rows[0]) return toRow(rows[0]);
  return opts.baseRevision !== undefined && await current() ? "stale" : null;
}

export async function deleteWatchlist(userId: string, id: string): Promise<boolean> {
  const { rowCount } = await query(
    "DELETE FROM watchlists WHERE id = $1 AND user_id = $2", [id, userId]);
  return (rowCount ?? 0) > 0;
}
