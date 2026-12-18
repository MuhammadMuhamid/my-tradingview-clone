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
 * When nothing is left (review M2: the one irreversible step, the Bot's, sits
 * between two Platform transactions, so a failure anywhere is truthful and a
 * retry finishes; see `accountDeletion.deleteAccount`):
 *   1. `stopAutomations` (committed first): every automation of the account is
 *      stopped and its webhook secret and 3Commas bot id removed, so nothing
 *      can be emitted for it whatever happens next (the runner re-checks the
 *      row under lock before it claims or sends, review M1);
 *   2. the Bot retires the account (signed `POST /control/account/retire`):
 *      bots paused, webhook secrets replaced, exchange keys erased from its
 *      live database, enrollment links failed, every later signed request
 *      refused. Idempotent;
 *   3. `retirePlatformTrading`, in the transaction that deletes the users row:
 *      the automations are marked `owner_deleted_at` (migration 086), so they
 *      are never claimable or startable as ownerless ones; the Platform's
 *      stored copies of the account's Bot webhook secrets go; one audit row.
 * Sessions, step-up grants, AI/MCP and compute-device tokens go with the users
 * row (foreign keys). The automations' signal history stays as bookkeeping.
 *
 * Review M3: with no Bot control channel configured, deletion is refused when
 * the account shows any sign of having used the Bot (a Bot-linked automation,
 * a Bot command it sent, a Bot execution delivered to it) — the Bot's answer
 * must be definite. An account with no such sign never had anything there.
 */
import type { PoolClient } from "pg";
import { botControlCommand, isManualControlChannelConfigured } from "../manualTrading/client";
import { appendAdminAudit } from "./adminAudit";

export interface TradingBlocker { code: string; count: number; message: string }

const BOT_BASE = "/api/manual-trading/control";

/** The Platform's own blockers. `client` may be inside the deleting transaction. */
export async function platformTradingBlockers(client: PoolClient, userId: string): Promise<TradingBlocker[]> {
  const { rows } = await client.query<{ packaged: string; holding: string; pending: string; sending: string;
    botEvidence: string }>(
    `SELECT
       (SELECT count(*) FROM package_deployments pd JOIN deployments d ON d.id = pd.deployment_id
         WHERE d.owner_user_id = $1)::text AS packaged,
       (SELECT count(*) FROM deployments d WHERE d.owner_user_id = $1 AND d.delivery IN ('3commas', 'custom')
         AND d.runtime_state->>'position' = 'long')::text AS holding,
       (SELECT count(*) FROM order_intents oi JOIN deployments d ON d.id = oi.deployment_id
         WHERE d.owner_user_id = $1 AND oi.state = 'pending')::text AS pending,
       -- Review M1/R2: a live signal still being delivered, or a BUY sent so recently that the
       -- runner may not have recorded the position yet (delivery, then saveRuntimeState).
       (SELECT count(*) FROM alerts a JOIN deployments d ON d.id = a.deployment_id
         WHERE d.owner_user_id = $1 AND d.delivery IN ('3commas', 'custom')
           AND (a.delivery_status = 'pending' OR (a.delivery_status = 'sent' AND a.action = 'buy'))
           AND a.fired_at > now() - interval '10 minutes')::text AS sending,
       ((SELECT count(*) FROM deployments d WHERE d.owner_user_id = $1 AND d.bot_id IS NOT NULL)
        + (SELECT count(*) FROM admin_audit au WHERE au.actor = $1 AND au.action LIKE 'bot.%')
        + (SELECT count(*) FROM bot_execution_deliveries bd WHERE bd.user_id = $1))::text AS "botEvidence"`, [userId]);
  const n = { packaged: Number(rows[0]!.packaged), holding: Number(rows[0]!.holding), pending: Number(rows[0]!.pending)
    + Number(rows[0]!.sending), botEvidence: Number(rows[0]!.botEvidence) };
  const out: TradingBlocker[] = [];
  if (n.packaged > 0) out.push({ code: "package_automation", count: n.packaged, message:
    `${n.packaged} automation(s) still trade for a package. Ask the operator to settle or unlink the package first.` });
  if (n.holding > 0) out.push({ code: "automation_in_position", count: n.holding, message:
    `${n.holding} automation(s) delivering to 3Commas or a webhook are tracking an open position. Close that `
    + "position where it is held (or delete the automation, knowing its position stays open there) first." });
  if (n.pending > 0) out.push({ code: "signal_unresolved", count: n.pending, message:
    `${n.pending} automation signal(s) are still being delivered or recorded. Wait a few minutes and try again.` });
  if (n.botEvidence > 0 && !isManualControlChannelConfigured()) out.push(BOT_UNCONFIGURED);
  return out;
}

const isBlockerList = (value: unknown): value is TradingBlocker[] => Array.isArray(value) && value.every((b) =>
  typeof b === "object" && b !== null && typeof (b as TradingBlocker).code === "string"
  && typeof (b as TradingBlocker).message === "string");

export const BOT_UNCONFIGURED: TradingBlocker = { code: "bot_unconfigured", count: 1, message:
  "This account has used the Execution Bot, but this installation's connection to the Bot isn't configured right "
  + "now, so Trading Scene can't confirm its bots are stopped and its keys removed. Nothing was deleted. Ask the "
  + "operator to restore the Bot connection, then try again." };

export const BOT_UNCONFIRMED: TradingBlocker = { code: "bot_unconfirmed", count: 1, message:
  "Trading Scene could not confirm with the Execution Bot that this account has no open positions or "
  + "working orders there, so nothing was deleted. Try again in a few minutes." };

/**
 * The Execution Bot's blockers for this account; `[BOT_UNCONFIRMED]` when it gave
 * no definite answer. `retired`: the Bot side was already retired by an earlier,
 * unfinished deletion. With no channel, `platformTradingBlockers` decides (M3).
 */
export async function botTradingBlockers(userId: string): Promise<{ blockers: TradingBlocker[]; retired: boolean }> {
  if (!isManualControlChannelConfigured()) return { blockers: [], retired: false };
  const outcome = await botControlCommand({ method: "GET", path: `${BOT_BASE}/account/deletion-check`,
    account: userId, accept: (b) => typeof b.ready === "boolean" && isBlockerList(b.blockers) });
  if (outcome.outcome === "ok") {
    return { blockers: outcome.body.blockers as TradingBlocker[], retired: outcome.body.retired === true };
  }
  return { blockers: [BOT_UNCONFIRMED], retired: false };
}

/** `unknown`: no definite answer — the Bot may or may not have retired the account. */
export type BotRetirement = { ok: true; botIds: string[] } | { ok: false; refused: TradingBlocker } | { ok: false; unknown: true };

/** Retire the account on the Bot. Idempotent there; anything but a definite yes refuses deletion. */
export async function retireOnBot(userId: string, stepUp: { method: "totp" | "password" | "session"; at: string }):
  Promise<BotRetirement> {
  if (!isManualControlChannelConfigured()) return { ok: true, botIds: [] };
  const outcome = await botControlCommand({ method: "POST", path: `${BOT_BASE}/account/retire`,
    body: { confirmation: "DELETE_ACCOUNT", actor: { platformUserId: userId, stepUp } }, timeoutMs: 30_000,
    accept: (b) => b.retired === true && Array.isArray(b.botIds) && b.botIds.every((id) => typeof id === "string") });
  if (outcome.outcome === "ok") return { ok: true, botIds: outcome.body.botIds as string[] };
  if (outcome.outcome === "refused" && outcome.fault === "business") {
    return { ok: false, refused: { code: "bot_not_clear", count: 1, message: outcome.message } };
  }
  return { ok: false, unknown: true };
}

/** Step 1, committed before the Bot is asked: nothing can be emitted for the account any more. */
export async function stopAutomations(client: PoolClient, userId: string): Promise<number> {
  const stopped = await client.query(
    `UPDATE deployments SET status = 'stopped', secret = NULL, bot_uuid = NULL, updated_at = now()
      WHERE owner_user_id = $1 AND (status <> 'stopped' OR secret IS NOT NULL OR bot_uuid IS NOT NULL)`, [userId]);
  return stopped.rowCount ?? 0;
}

/** Step 3, inside the deleting transaction, after the Bot said yes and before the users row goes. */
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
