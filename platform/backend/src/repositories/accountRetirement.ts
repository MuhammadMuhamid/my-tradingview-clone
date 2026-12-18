/**
 * OWNER17:ACCT-E — the trading half of deleting an account (mission §8.1,
 * owner addendum 2026-12-18 §2). `accountDeletion.ts` calls it.
 *
 * Deletion is REFUSED, with a plain reason, while the account still has
 * something only it can resolve. Nothing is ever closed, cancelled or
 * liquidated to make deletion possible.
 *   Here (Platform):
 *     - an automation linked to a package (a pooled-money obligation; Packages
 *       are retired, but a remaining link is still an obligation);
 *     - a live-delivery automation (3Commas or custom webhook) that is tracking
 *       an open position — the position lives outside Trading Scene and only
 *       the user can close it there (or delete that automation knowingly);
 *     - a signal whose delivery outcome is still being resolved.
 *   On the Execution Bot (signed `GET /control/account/deletion-check`): open
 *     positions, working orders, unresolved strategy orders, unfinished Spot /
 *     derivatives orders, results not yet delivered here.
 *   Packages memberships stay `packages.membershipBlocksDeletion`.
 *
 * When nothing is left, in the deleting transaction:
 *   1. the Bot retires the account (signed `POST /control/account/retire`):
 *      bots paused, webhook secrets replaced, exchange keys erased, enrollment
 *      links failed, and every later signed request for it refused;
 *   2. here, every automation of the account is stopped, its webhook secret and
 *      3Commas bot id removed, and marked `owner_deleted_at` (migration 086), so
 *      it is never claimable or startable as an ownerless automation; the
 *      Platform's stored copies of the account's Bot webhook secrets are
 *      deleted; one audit row records the counts.
 * The users row then goes, and with it (foreign keys) sessions' accounts,
 * step-up grants, AI/MCP and compute-device tokens and the rest
 * (`accountDeletion.ts`). The automations' signal history stays as bookkeeping.
 *
 * With no Bot control channel configured, this Platform has never been able to
 * create anything for an account on a Bot, so there is nothing to check there.
 * A configured channel that does not give a definite answer refuses deletion.
 */
import type { PoolClient } from "pg";
import { botControlCommand, isManualControlChannelConfigured } from "../manualTrading/client";
import { appendAdminAudit } from "./adminAudit";

export interface TradingBlocker { code: string; count: number; message: string }

const BOT_BASE = "/api/manual-trading/control";

/** The Platform's own blockers. `client` may be inside the deleting transaction. */
export async function platformTradingBlockers(client: PoolClient, userId: string): Promise<TradingBlocker[]> {
  const { rows } = await client.query<{ packaged: string; holding: string; pending: string }>(
    `SELECT
       (SELECT count(*) FROM package_deployments pd JOIN deployments d ON d.id = pd.deployment_id
         WHERE d.owner_user_id = $1)::text AS packaged,
       (SELECT count(*) FROM deployments d WHERE d.owner_user_id = $1 AND d.delivery IN ('3commas', 'custom')
         AND d.runtime_state->>'position' = 'long')::text AS holding,
       (SELECT count(*) FROM order_intents oi JOIN deployments d ON d.id = oi.deployment_id
         WHERE d.owner_user_id = $1 AND oi.state = 'pending')::text AS pending`, [userId]);
  const n = { packaged: Number(rows[0]!.packaged), holding: Number(rows[0]!.holding), pending: Number(rows[0]!.pending) };
  const out: TradingBlocker[] = [];
  if (n.packaged > 0) out.push({ code: "package_automation", count: n.packaged, message:
    `${n.packaged} automation(s) still trade for a package. Ask the operator to settle or unlink the package first.` });
  if (n.holding > 0) out.push({ code: "automation_in_position", count: n.holding, message:
    `${n.holding} automation(s) delivering to 3Commas or a webhook are tracking an open position. Close that `
    + "position where it is held (or delete the automation, knowing its position stays open there) first." });
  if (n.pending > 0) out.push({ code: "signal_unresolved", count: n.pending, message:
    `${n.pending} automation signal(s) are still being delivered. Wait a few minutes and try again.` });
  return out;
}

const isBlockerList = (value: unknown): value is TradingBlocker[] => Array.isArray(value) && value.every((b) =>
  typeof b === "object" && b !== null && typeof (b as TradingBlocker).code === "string"
  && typeof (b as TradingBlocker).message === "string");

export const BOT_UNCONFIRMED: TradingBlocker = { code: "bot_unconfirmed", count: 1, message:
  "Trading Scene could not confirm with the Execution Bot that this account has no open positions or "
  + "working orders there, so nothing was deleted. Try again in a few minutes." };

/** The Execution Bot's blockers for this account; `[BOT_UNCONFIRMED]` when it gave no definite answer. */
export async function botTradingBlockers(userId: string): Promise<TradingBlocker[]> {
  if (!isManualControlChannelConfigured()) return [];
  const outcome = await botControlCommand({ method: "GET", path: `${BOT_BASE}/account/deletion-check`,
    account: userId, accept: (b) => typeof b.ready === "boolean" && isBlockerList(b.blockers) });
  if (outcome.outcome === "ok") return outcome.body.blockers as TradingBlocker[];
  return [BOT_UNCONFIRMED];
}

export type BotRetirement = { ok: true; botIds: string[] } | { ok: false; blocker: TradingBlocker };

/** Retire the account on the Bot. Idempotent there; anything but a definite yes refuses deletion. */
export async function retireOnBot(userId: string, stepUp: { method: "totp" | "password" | "session"; at: string }):
  Promise<BotRetirement> {
  if (!isManualControlChannelConfigured()) return { ok: true, botIds: [] };
  const outcome = await botControlCommand({ method: "POST", path: `${BOT_BASE}/account/retire`,
    body: { confirmation: "DELETE_ACCOUNT", actor: { platformUserId: userId, stepUp } }, timeoutMs: 30_000,
    accept: (b) => b.retired === true && Array.isArray(b.botIds) && b.botIds.every((id) => typeof id === "string") });
  if (outcome.outcome === "ok") return { ok: true, botIds: outcome.body.botIds as string[] };
  if (outcome.outcome === "refused" && outcome.code === "account_not_clear") {
    return { ok: false, blocker: { code: "bot_not_clear", count: 1, message: outcome.message } };
  }
  return { ok: false, blocker: BOT_UNCONFIRMED };
}

/** The Platform half, inside the deleting transaction, after the Bot said yes and before the users row goes. */
export async function retirePlatformTrading(client: PoolClient, userId: string, botIds: string[]): Promise<void> {
  const stopped = await client.query<{ bot_id: string | null }>(
    `UPDATE deployments SET status = 'stopped', secret = NULL, bot_uuid = NULL, owner_deleted_at = now(),
            updated_at = now()
      WHERE owner_user_id = $1 RETURNING bot_id`, [userId]);
  const ids = [...new Set([...botIds, ...stopped.rows.map((r) => r.bot_id).filter((id): id is string => !!id)])];
  const secrets = ids.length
    ? await client.query("DELETE FROM bot_webhook_secrets WHERE bot_id = ANY($1::text[])", [ids]) : { rowCount: 0 };
  await appendAdminAudit(userId, "account.delete.trading_retired", `user:${userId}`, {
    automationsStopped: stopped.rowCount ?? 0, botSecretsRemoved: secrets.rowCount ?? 0, botsRetired: botIds.length,
  }, client);
}
