/**
 * Pine scripts authored in the chart's editor. Source is the only stored
 * artefact — `kind` is refreshed from the compiler on every write so the
 * script list can badge indicators and strategies without recompiling.
 */
import { query } from "../db/pool";

export interface PineScriptRow {
  id: string;
  name: string;
  source: string;
  kind: "indicator" | "strategy";
  createdAt: string;
  updatedAt: string;
  /** Opaque decimal string: never round a PostgreSQL bigint through JS. */
  revision: string;
  owned: boolean;
  /**
   * Who put this script here.
   *
   * `builtin` means the shipped library installed it; `user` means somebody
   * wrote it in the editor or imported it. Every row that existed before
   * migration 030 is `user`, which is the safe direction — an unknown script
   * is never overwritten by a re-seed.
   */
  origin: "user" | "builtin";
  /** The library version that installed it, for a `builtin` row. */
  builtinVersion: string | null;
  /**
   * The source AS SHIPPED.
   *
   * Compared against the stored source to answer "has the user edited this",
   * which a timestamp cannot: a re-seed would look exactly like an edit.
   */
  builtinHash: string | null;
  /**
   * OWNER17:SHARE-02: present only on a copy adopted from a shared research
   * file — the file's source label, for the "Imported" badge.
   */
  importedFrom?: string;
}

interface DbPineScript {
  id: string;
  name: string;
  source: string;
  kind: "indicator" | "strategy";
  created_at: Date;
  updated_at: Date;
  user_id: string | null;
  revision_text: string;
  origin?: "user" | "builtin";
  builtin_version?: string | null;
  builtin_hash?: string | null;
  import_source?: { sourceLabel?: unknown } | null;
}

function toRow(r: DbPineScript): PineScriptRow {
  return {
    id: r.id,
    name: r.name,
    source: r.source,
    kind: r.kind,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    revision: r.revision_text,
    owned: r.user_id !== null,
    // A row read before migration 030 has no ownership columns at all. `user`
    // is the safe default: it means the seed will not touch the script.
    origin: r.origin ?? "user",
    builtinVersion: r.builtin_version ?? null,
    builtinHash: r.builtin_hash ?? null,
    ...(r.import_source ? { importedFrom: String(r.import_source.sourceLabel ?? "another account").slice(0, 60) } : {}),
  };
}

const SCRIPT_COLUMNS = "*, revision::text AS revision_text";

/**
 * A user's scripts, and the shared library.
 *
 * Library rows have no owner (`user_id IS NULL`) and every account reads them;
 * an account's own scripts are theirs alone. OWNER17:ACCT-B (owner decision
 * 2026-12-18): the library is READ-ONLY built-ins for every account — nobody
 * edits or deletes one through the app. Saving under a library name makes the
 * account's own copy; only the shipped-library seed changes a built-in.
 */
export async function listScripts(userId: string): Promise<PineScriptRow[]> {
  const { rows } = await query<DbPineScript>(
    `SELECT ${SCRIPT_COLUMNS} FROM pine_scripts WHERE user_id = $1 OR user_id IS NULL ORDER BY updated_at DESC`,
    [userId]
  );
  return rows.map(toRow);
}

/** The shared library only, for the seed. */
export async function listBuiltinScripts(): Promise<PineScriptRow[]> {
  const { rows } = await query<DbPineScript>(
    `SELECT ${SCRIPT_COLUMNS} FROM pine_scripts WHERE user_id IS NULL ORDER BY updated_at DESC`
  );
  return rows.map(toRow);
}

export async function getScript(userId: string, id: string): Promise<PineScriptRow | null> {
  const { rows } = await query<DbPineScript>(
    `SELECT ${SCRIPT_COLUMNS} FROM pine_scripts WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)`,
    [id, userId]
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** Create, or overwrite the user's own script that already owns this name. */
export async function upsertScript(userId: string, input: {
  name: string;
  source: string;
  kind: "indicator" | "strategy";
}): Promise<PineScriptRow> {
  const { rows } = await query<DbPineScript>(
    `INSERT INTO pine_scripts (user_id, name, source, kind)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, lower(name)) WHERE user_id IS NOT NULL DO UPDATE
       SET source = EXCLUDED.source, kind = EXCLUDED.kind, updated_at = now(),
           revision = pine_scripts.revision + 1
     RETURNING ${SCRIPT_COLUMNS}`,
    [userId, input.name, input.source, input.kind]
  );
  return toRow(rows[0]!);
}

export type ScriptBase = { scriptId: string; revision: string } | null;

/** null expects an unused private name; an edit expects the same owned row and revision. */
export async function saveScriptAtRevision(
  sql: typeof query, userId: string,
  input: { name: string; source: string; kind: PineScriptRow["kind"] }, base: ScriptBase,
): Promise<PineScriptRow | null> {
  const { name, source, kind } = input;
  const { rows } = base === null
    ? await sql<DbPineScript>(
      `INSERT INTO pine_scripts (user_id, name, source, kind) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, lower(name)) WHERE user_id IS NOT NULL DO NOTHING
       RETURNING ${SCRIPT_COLUMNS}`, [userId, name, source, kind])
    : await sql<DbPineScript>(
      `UPDATE pine_scripts SET source = $4, kind = $5, updated_at = now(), revision = revision + 1
       WHERE user_id = $1 AND id = $2 AND revision = $3 AND lower(name) = lower($6)
       RETURNING ${SCRIPT_COLUMNS}`, [userId, base.scriptId, base.revision, source, kind, name]);
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * Install or refresh a script the shipped library owns.
 *
 * Separate from `upsertScript` because it writes the ownership columns, and
 * because the two have different rights: a user's save may overwrite anything
 * of theirs, and this may only overwrite what the library itself installed.
 * `librarySeed` decides which case applies; this just performs the write.
 *
 * An existing row is claimed as `builtin` only through this path, so a script
 * somebody wrote cannot become the library's by being saved under a shipped
 * name — the seed checks `origin` before calling.
 */
export async function upsertBuiltinScript(input: {
  name: string;
  source: string;
  kind: "indicator" | "strategy";
  builtinVersion: string;
  builtinHash: string;
}): Promise<PineScriptRow> {
  const { rows } = await query<DbPineScript>(
    `INSERT INTO pine_scripts (name, source, kind, origin, builtin_version, builtin_hash)
     VALUES ($1, $2, $3, 'builtin', $4, $5)
     ON CONFLICT (lower(name)) WHERE user_id IS NULL DO UPDATE
       SET source = EXCLUDED.source, kind = EXCLUDED.kind,
           origin = 'builtin',
           builtin_version = EXCLUDED.builtin_version,
           builtin_hash = EXCLUDED.builtin_hash,
           updated_at = now(),
           revision = pine_scripts.revision + 1
     RETURNING ${SCRIPT_COLUMNS}`,
    [input.name, input.source, input.kind, input.builtinVersion, input.builtinHash]
  );
  return toRow(rows[0]!);
}

/**
 * Move a shipped library row to the name the library now gives it. Same row,
 * same id, so anything pointing at it still does. Only an ownerless 'builtin'
 * row is touched; the seed decides whether it is still unedited.
 */
export async function renameBuiltinScript(id: string, name: string): Promise<boolean> {
  const res = await query(
    `UPDATE pine_scripts SET name = $2, updated_at = now(), revision = revision + 1
     WHERE id = $1 AND user_id IS NULL AND origin = 'builtin'`,
    [id, name]);
  return (res.rowCount ?? 0) > 0;
}

/** Remove a stale shipped copy (ownerless, 'builtin' only; the seed checks it is unedited). */
export async function deleteBuiltinScript(id: string): Promise<boolean> {
  const res = await query(
    "DELETE FROM pine_scripts WHERE id = $1 AND user_id IS NULL AND origin = 'builtin'", [id]);
  return (res.rowCount ?? 0) > 0;
}

export async function updateScript(
  userId: string,
  id: string,
  patch: { name?: string; source?: string; kind?: "indicator" | "strategy" },
): Promise<PineScriptRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [id, userId];
  const push = (col: string, v: unknown): void => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.name !== undefined) push("name", patch.name);
  if (patch.source !== undefined) push("source", patch.source);
  if (patch.kind !== undefined) push("kind", patch.kind);
  if (sets.length === 0) return getScript(userId, id);

  const { rows } = await query<DbPineScript>(
    `UPDATE pine_scripts SET ${sets.join(", ")}, updated_at = now(), revision = revision + 1
     WHERE id = $1 AND user_id = $2 RETURNING ${SCRIPT_COLUMNS}`,
    params
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** Only the account's own script; a built-in (ownerless) row is never deleted here. */
export async function deleteScript(userId: string, id: string): Promise<boolean> {
  const res = await query("DELETE FROM pine_scripts WHERE id = $1 AND user_id = $2", [id, userId]);
  return (res.rowCount ?? 0) > 0;
}
