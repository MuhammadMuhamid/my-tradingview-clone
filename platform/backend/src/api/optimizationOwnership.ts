/**
 * RES-01 — who may see an optimization run and its tested combinations.
 *
 * A run belongs to the account that started it (`optimization_runs.owner_user_id`,
 * from the session, never from a body). A row from before ownership existed
 * (owner NULL) is the administrator's. Kept apart from the route files so the
 * Backtest routes can apply the same rule without importing the Optimize routes.
 */
import type { FastifyRequest } from "fastify";
import { query } from "../db/pool";
import { isAdmin, userIdOf } from "../security/requestUser";

/**
 * The SQL condition for "a run this request may see", with its two parameters.
 * Owned by the requester; a row from before ownership existed (owner NULL) is
 * the administrator's.
 */
export function ownedBy(req: FastifyRequest, first: number): { sql: string; params: [string, boolean] } {
  return {
    sql: `(owner_user_id = $${first} OR (owner_user_id IS NULL AND $${first + 1}::boolean))`,
    params: [userIdOf(req), isAdmin(req)],
  };
}

/**
 * Whether this request may read, cancel or delete a backtest row through the
 * Backtest routes. A combination of someone else's search, or (RESFIN-01)
 * someone else's own backtest, is not this account's to read, even for the
 * administrator: the answer is the same 404 as "no such row". An ordinary row
 * is judged by its own `owner_user_id` (migration 072), a combination by its
 * search's; NULL on either is the administrator's, as before.
 */
export async function backtestVisibleTo(req: FastifyRequest, backtestId: string): Promise<boolean> {
  const own = ownedBy(req, 2);
  const { rows } = await query<{ visible: boolean }>(
    // COALESCE: `owner = $2` is NULL on an unowned row, and NULL OR false is
    // NULL, which the `?? true` below (for a missing row) would read as visible.
    `SELECT COALESCE(CASE WHEN b.optimization_run_id IS NULL THEN ${own.sql.replace(/owner_user_id/g, "b.owner_user_id")}
                  ELSE ${own.sql.replace(/owner_user_id/g, "r.owner_user_id")} END, false) AS visible
       FROM backtests b LEFT JOIN optimization_runs r ON r.id = b.optimization_run_id
      WHERE b.id = $1`,
    [backtestId, ...own.params],
  );
  return rows[0]?.visible ?? true;
}

