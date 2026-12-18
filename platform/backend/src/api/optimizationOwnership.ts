/**
 * RES-01 — who may see an optimization run and its tested combinations.
 *
 * A run belongs to the account that started it (`optimization_runs.owner_user_id`,
 * from the session, never from a body). OWNER17:ACCT-A: there is no exception
 * for any account. A row from before ownership was given its owner by
 * migration 083 (the installation owner account, audited in
 * `owner_assignments`); a row with no owner now is nobody's (a deleted
 * account's) and every account reads it as "not found". Kept apart from the
 * route files so the Backtest, Stress and history routes apply the same rule.
 */
import type { FastifyRequest } from "fastify";
import { query } from "../db/pool";
import { userIdOf } from "../security/requestUser";

/** The SQL condition for "a run this request may see", with its one parameter: the requester owns it. */
export function ownedBy(req: FastifyRequest, first: number): { sql: string; params: [string] } {
  return { sql: `owner_user_id = $${first}`, params: [userIdOf(req)] };
}

/**
 * Whether this request may read, cancel or delete a backtest row through the
 * Backtest routes. A combination of someone else's search, or (RESFIN-01)
 * someone else's own backtest or Stress window, is not this account's to
 * read: the answer is the same 404 as "no such row". An ordinary row (a Stress
 * window included) is judged by its own `owner_user_id` (072, 083), a
 * combination by its search's.
 */
export async function backtestVisibleTo(req: FastifyRequest, backtestId: string): Promise<boolean> {
  const { rows } = await query<{ visible: boolean }>(
    // COALESCE: `owner = $2` is NULL on an unowned row, which the `?? true` below (for a missing row) would read as visible.
    `SELECT COALESCE(CASE WHEN b.optimization_run_id IS NULL THEN b.owner_user_id = $2
                  ELSE r.owner_user_id = $2 END, false) AS visible
       FROM backtests b LEFT JOIN optimization_runs r ON r.id = b.optimization_run_id
      WHERE b.id = $1`,
    [backtestId, userIdOf(req)],
  );
  return rows[0]?.visible ?? true;
}
