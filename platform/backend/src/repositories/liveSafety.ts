/**
 * Persistence for the live-safety layer: durable order intent, risk controls,
 * the realised-P&L ledger, the single-emitter lease and feed health.
 *
 * Every function here is a thin wrapper over one statement. The decisions live
 * in `engine/riskControls.ts` and `data/feedHealth.ts`, which are pure and
 * tested; this file exists so that only one place writes SQL.
 */
import { query } from "../db/pool";
import type { AccountAutomationControls, RiskLimits, HaltSource } from "../engine/riskControls";
import { DEFAULT_RISK_LIMITS } from "../engine/riskControls";
import type { FeedState } from "../data/feedHealth";
import {
  issueCounts, type CandleIntegrityReport, type CandleIntegrityState,
  type CandleIntegrityIssueCode,
} from "../data/candleIntegrity";
import type { DeliveryRow } from "../engine/deliveryHealth";

// ── Order intent (BE-13, BE-16) ─────────────────────────────────────────────

export type IntentState =
  | "pending"
  | "delivered"
  | "duplicate"
  | "blocked"
  | "rejected"
  | "failed"
  | "stale";

export interface OrderIntent {
  id: number;
  deploymentId: string;
  alertId: number | null;
  dedupeKey: string;
  action: "buy" | "sell";
  barTime: number;
  exitLeg: string | null;
  state: IntentState;
  resolvedAt: number | null;
  detail: string | null;
  emitterId: string | null;
  createdAt: number;
}

interface DbIntent {
  id: number;
  deployment_id: string;
  alert_id: number | null;
  dedupe_key: string;
  action: "buy" | "sell";
  bar_time: Date;
  exit_leg: string | null;
  state: IntentState;
  resolved_at: Date | null;
  detail: string | null;
  emitter_id: string | null;
  created_at: Date;
}

const toIntent = (r: DbIntent): OrderIntent => ({
  id: r.id,
  deploymentId: r.deployment_id,
  alertId: r.alert_id,
  dedupeKey: r.dedupe_key,
  action: r.action,
  barTime: r.bar_time.getTime(),
  exitLeg: r.exit_leg,
  state: r.state,
  resolvedAt: r.resolved_at ? r.resolved_at.getTime() : null,
  detail: r.detail,
  emitterId: r.emitter_id,
  createdAt: r.created_at.getTime(),
});

export type ClaimResult =
  | { claimed: true; intent: OrderIntent }
  | { claimed: false; existing: OrderIntent };

/**
 * Claim the right to attempt one logical order, BEFORE delivering it.
 *
 * `INSERT … ON CONFLICT DO NOTHING RETURNING` makes the unique index the
 * authority, so two processes racing on the same bar cannot both proceed. The
 * previous guard was a read (`dedupeKeyExists`) followed by a write, which is a
 * TOCTOU against that same index — and it reported a skip to the caller as
 * "accepted", advancing runtime state with no order placed (BE-16).
 *
 * When the claim fails, the caller gets the EXISTING row and can see what
 * happened to it. That distinction — "already delivered" versus "key exists but
 * delivery failed" — is what BE-16 asked for and what the old boolean could not
 * express.
 */
export async function claimIntent(input: {
  deploymentId: string;
  dedupeKey: string;
  action: "buy" | "sell";
  barTime: number;
  exitLeg?: string | null;
  emitterId?: string | null;
}): Promise<ClaimResult> {
  const { rows } = await query<DbIntent>(
    `INSERT INTO order_intents
       (deployment_id, dedupe_key, action, bar_time, exit_leg, emitter_id, state)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending')
     ON CONFLICT (deployment_id, dedupe_key) DO NOTHING
     RETURNING *`,
    [
      input.deploymentId,
      input.dedupeKey,
      input.action,
      new Date(input.barTime),
      input.exitLeg ?? null,
      input.emitterId ?? null,
    ]
  );
  if (rows[0]) return { claimed: true, intent: toIntent(rows[0]) };

  const { rows: existing } = await query<DbIntent>(
    "SELECT * FROM order_intents WHERE deployment_id = $1 AND dedupe_key = $2",
    [input.deploymentId, input.dedupeKey]
  );
  // The conflicting row must exist — the index is what refused the insert.
  return { claimed: false, existing: toIntent(existing[0]!) };
}

/**
 * OWNER17:ACCT-E review M1: `claimIntent` for the live runner, only while the
 * automation is still active and its account not deleted. One statement: the
 * row is read `FOR SHARE`, so a stop or account deletion holding it (`FOR
 * UPDATE` / `UPDATE`) is waited for, and the row is then re-checked as it is
 * after that commit (READ COMMITTED) — a signal evaluated just before the
 * automation was stopped is never claimed, and so never delivered, after it.
 * A claim that wins the lock first leaves a pending intent, which account
 * deletion then refuses on (`signal_unresolved`).
 */
export async function claimIntentWhileActive(input: Parameters<typeof claimIntent>[0]):
  Promise<ClaimResult | { claimed: false; inactive: true }> {
  const { rows } = await query<DbIntent>(
    `WITH live AS (SELECT id FROM deployments WHERE id = $1 AND status = 'active' AND owner_deleted_at IS NULL
                    FOR SHARE)
     INSERT INTO order_intents (deployment_id, dedupe_key, action, bar_time, exit_leg, emitter_id, state)
     SELECT live.id, $2, $3, $4, $5, $6, 'pending' FROM live
     ON CONFLICT (deployment_id, dedupe_key) DO NOTHING
     RETURNING *`,
    [input.deploymentId, input.dedupeKey, input.action, new Date(input.barTime), input.exitLeg ?? null,
      input.emitterId ?? null]);
  if (rows[0]) return { claimed: true, intent: toIntent(rows[0]) };
  const { rows: existing } = await query<DbIntent>(
    "SELECT * FROM order_intents WHERE deployment_id = $1 AND dedupe_key = $2", [input.deploymentId, input.dedupeKey]);
  return existing[0] ? { claimed: false, existing: toIntent(existing[0]) } : { claimed: false, inactive: true };
}

/**
 * OWNER17:ACCT-E review M1, for a delivery with no claim (3Commas carries no
 * idempotency key): read the automation `FOR SHARE` AFTER its pending alert is
 * written. A stop or deletion holding the row is waited for and then seen; a
 * deletion that locked first sees the pending alert and refuses instead.
 */
export async function deploymentStillActive(deploymentId: string): Promise<boolean> {
  const { rows } = await query<{ id: string }>(
    "SELECT id FROM deployments WHERE id = $1 AND status = 'active' AND owner_deleted_at IS NULL FOR SHARE",
    [deploymentId]);
  return rows.length === 1;
}

/** Attach the alert row once it has been created, for the audit trail. */
export async function linkIntentAlert(intentId: number, alertId: number): Promise<void> {
  await query("UPDATE order_intents SET alert_id = $2 WHERE id = $1", [intentId, alertId]);
}

/** Resolve an intent after delivery. Only a pending intent may be resolved. */
export async function resolveIntent(
  intentId: number,
  state: Exclude<IntentState, "pending">,
  detail?: string
): Promise<void> {
  await query(
    `UPDATE order_intents
        SET state = $2, detail = $3, resolved_at = now()
      WHERE id = $1 AND state = 'pending'`,
    [intentId, state, detail ?? null]
  );
}

/**
 * Intents left pending by a process that died mid-delivery.
 *
 * On restart these are orders whose outcome is UNKNOWN: the request may have
 * reached the receiver and placed an order, or it may not. Re-firing is the one
 * thing that must not happen, which is why the row exists at all.
 */
export async function listUnresolvedIntents(deploymentId?: string): Promise<OrderIntent[]> {
  const { rows } = await query<DbIntent>(
    deploymentId
      ? "SELECT * FROM order_intents WHERE state = 'pending' AND deployment_id = $1 ORDER BY created_at"
      : "SELECT * FROM order_intents WHERE state = 'pending' ORDER BY created_at",
    deploymentId ? [deploymentId] : []
  );
  return rows.map(toIntent);
}

/** Newest durable intents for one deployment, bounded for read projections. */
export async function listOrderIntents(deploymentId: string, limit = 50): Promise<OrderIntent[]> {
  const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
  const { rows } = await query<DbIntent>(
    "SELECT * FROM order_intents WHERE deployment_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
    [deploymentId, bounded]
  );
  return rows.map(toIntent);
}

// ── Risk controls (BE-11) ───────────────────────────────────────────────────

interface DbRisk {
  trading_halted: boolean;
  halted_reason: string | null;
  halted_by: HaltSource | null;
  max_total_exposure_quote: string | number | null;
  max_concurrent_positions: number | null;
  max_daily_loss_quote: string | number | null;
  daily_loss_window_hours: number;
  entries_paused: boolean;
  entries_paused_at: Date | null;
  entries_paused_by: string | null;
  entries_paused_reason: string | null;
}

const num = (v: string | number | null): number | null =>
  v === null ? null : typeof v === "number" ? v : Number(v);

export async function getRiskLimits(): Promise<RiskLimits> {
  const { rows } = await query<DbRisk>("SELECT * FROM risk_controls WHERE id = 1");
  const r = rows[0];
  if (!r) return { ...DEFAULT_RISK_LIMITS };
  return toRiskLimits(r);
}

interface DbAccountAutomation {
  acct_halted: boolean | null; acct_halted_reason: string | null; acct_halted_at: Date | null;
  acct_entries_paused: boolean | null; acct_entries_paused_reason: string | null; acct_entries_paused_at: Date | null;
}

const toAccountControls = (r: Partial<DbAccountAutomation> | undefined): AccountAutomationControls => ({
  halted: r?.acct_halted === true, haltedReason: r?.acct_halted_reason ?? null,
  haltedAt: r?.acct_halted_at ? r.acct_halted_at.toISOString() : null,
  entriesPaused: r?.acct_entries_paused === true, entriesPausedReason: r?.acct_entries_paused_reason ?? null,
  entriesPausedAt: r?.acct_entries_paused_at ? r.acct_entries_paused_at.toISOString() : null,
});

const ACCOUNT_COLUMNS = `ac.deliveries_halted AS acct_halted, ac.halted_reason AS acct_halted_reason,
  ac.halted_at AS acct_halted_at, ac.entries_paused AS acct_entries_paused,
  ac.entries_paused_reason AS acct_entries_paused_reason, ac.entries_paused_at AS acct_entries_paused_at`;

/**
 * R21 item 8: the installation limits AND one account's own automation
 * switches, in ONE read — what the live runner checks before every emission.
 * No row for the account (it never set a switch) reads as both off.
 */
export async function getRiskLimitsForAccount(account: string):
  Promise<{ limits: RiskLimits; account: AccountAutomationControls }> {
  const { rows } = await query<DbRisk & Partial<DbAccountAutomation>>(
    `SELECT rc.*, ${ACCOUNT_COLUMNS} FROM risk_controls rc
       LEFT JOIN account_automation_controls ac ON ac.user_id = $1
      WHERE rc.id = 1`, [account]);
  const r = rows[0];
  return { limits: r ? toRiskLimits(r) : { ...DEFAULT_RISK_LIMITS }, account: toAccountControls(r) };
}

/** One account's own automation switches (both off when it never set one). */
export async function getAccountAutomationControls(account: string): Promise<AccountAutomationControls> {
  const { rows } = await query<DbAccountAutomation>(
    `SELECT ${ACCOUNT_COLUMNS} FROM account_automation_controls ac WHERE ac.user_id = $1`, [account]);
  return toAccountControls(rows[0]);
}

/**
 * Set one account's own halt or entries pause for its automations' deliveries,
 * as a TARGET state: asking for the state it is already in changes nothing
 * (`changed: false`) and keeps the original time and reason. Never touches the
 * installation row or another account.
 */
export async function setAccountAutomationSwitch(account: string, which: "halt" | "entries", on: boolean,
  opts: { reason?: string | null; by: string }): Promise<AccountAutomationControls & { changed: boolean }> {
  const [flag, reason, at, by] = which === "halt"
    ? ["deliveries_halted", "halted_reason", "halted_at", "halted_by"]
    : ["entries_paused", "entries_paused_reason", "entries_paused_at", "entries_paused_by"];
  // Switching on creates the row if needed; switching off only ever updates one that is on.
  const updated = on
    ? await query(
      `INSERT INTO account_automation_controls AS c (user_id, ${flag}, ${reason}, ${at}, ${by})
       VALUES ($1, true, $2, now(), $3)
       ON CONFLICT (user_id) DO UPDATE
          SET ${flag} = true, ${reason} = EXCLUDED.${reason}, ${at} = now(), ${by} = EXCLUDED.${by},
              updated_at = now()
        WHERE c.${flag} = false
       RETURNING user_id`, [account, opts.reason ?? null, opts.by])
    : await query(
      `UPDATE account_automation_controls
          SET ${flag} = false, ${reason} = NULL, ${at} = NULL, ${by} = NULL, updated_at = now()
        WHERE user_id = $1 AND ${flag} = true
       RETURNING user_id`, [account]);
  return { ...(await getAccountAutomationControls(account)), changed: (updated.rowCount ?? 0) > 0 };
}

function toRiskLimits(r: DbRisk): RiskLimits {
  return {
    tradingHalted: r.trading_halted,
    haltedReason: r.halted_reason,
    haltedBy: r.halted_by,
    maxTotalExposureQuote: num(r.max_total_exposure_quote),
    maxConcurrentPositions: r.max_concurrent_positions,
    // This repository does not receive authoritative exchange fills. Keeping a
    // configured number active against an always-empty ledger is misleading;
    // the execution bot owns and enforces daily realised-loss protection.
    maxDailyLossQuote: null,
    dailyLossWindowHours: r.daily_loss_window_hours,
    entriesPaused: r.entries_paused,
    entriesPausedAt: r.entries_paused_at ? r.entries_paused_at.toISOString() : null,
    entriesPausedBy: r.entries_paused_by,
    entriesPausedReason: r.entries_paused_reason,
  };
}

export interface EntriesPauseState {
  paused: boolean;
  pausedAt: string | null;
  pausedBy: string | null;
  reason: string | null;
}

/**
 * Pause or resume new entries (OD-3), as a target state: asking for the state
 * it is already in changes nothing (`changed: false`) and keeps the original
 * time, account and reason. Persisted, so a restart keeps it.
 */
export async function setEntriesPaused(
  paused: boolean, opts: { reason?: string | null; by?: string | null } = {}
): Promise<EntriesPauseState & { changed: boolean }> {
  type Row = { entries_paused: boolean; entries_paused_at: Date | null; entries_paused_by: string | null;
    entries_paused_reason: string | null };
  const toState = (r: Row): EntriesPauseState => ({
    paused: r.entries_paused, pausedAt: r.entries_paused_at ? r.entries_paused_at.toISOString() : null,
    pausedBy: r.entries_paused_by, reason: r.entries_paused_reason,
  });
  const updated = await query<Row>(
    `UPDATE risk_controls
        SET entries_paused = $1,
            entries_paused_at = CASE WHEN $1 THEN now() ELSE NULL END,
            entries_paused_by = CASE WHEN $1 THEN $3 ELSE NULL END,
            entries_paused_reason = CASE WHEN $1 THEN $2 ELSE NULL END,
            updated_at = now()
      WHERE id = 1 AND entries_paused IS DISTINCT FROM $1
      RETURNING entries_paused, entries_paused_at, entries_paused_by, entries_paused_reason`,
    [paused, opts.reason ?? null, opts.by ?? null]);
  if (updated.rows[0]) return { ...toState(updated.rows[0]), changed: true };
  const current = await query<Row>(
    "SELECT entries_paused, entries_paused_at, entries_paused_by, entries_paused_reason FROM risk_controls WHERE id = 1");
  if (!current.rows[0]) throw new Error("risk_controls has no row: the entries switch cannot be set");
  return { ...toState(current.rows[0]), changed: false };
}

/** Set the kill switch. `reason` is required when halting, for the audit trail. */
export async function setTradingHalted(
  halted: boolean,
  opts: { reason?: string; by?: HaltSource } = {}
): Promise<void> {
  await query(
    `UPDATE risk_controls
        SET trading_halted = $1,
            halted_reason  = CASE WHEN $1 THEN $2 ELSE NULL END,
            halted_by      = CASE WHEN $1 THEN $3 ELSE NULL END,
            halted_at      = CASE WHEN $1 THEN now() ELSE NULL END,
            updated_at     = now()
      WHERE id = 1`,
    [halted, opts.reason ?? null, opts.by ?? null]
  );
}

export async function updateRiskLimits(patch: {
  maxTotalExposureQuote?: number | null;
  maxConcurrentPositions?: number | null;
  maxDailyLossQuote?: number | null;
  dailyLossWindowHours?: number;
}): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (column: string, value: unknown): void => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.maxTotalExposureQuote !== undefined) push("max_total_exposure_quote", patch.maxTotalExposureQuote);
  if (patch.maxConcurrentPositions !== undefined) push("max_concurrent_positions", patch.maxConcurrentPositions);
  if (patch.maxDailyLossQuote !== undefined) push("max_daily_loss_quote", patch.maxDailyLossQuote);
  if (patch.dailyLossWindowHours !== undefined) push("daily_loss_window_hours", patch.dailyLossWindowHours);
  if (sets.length === 0) return;
  await query(
    `UPDATE risk_controls SET ${sets.join(", ")}, updated_at = now() WHERE id = 1`,
    params
  );
}

// ── Realised P&L ledger ─────────────────────────────────────────────────────

export async function recordRealisedPnl(input: {
  deploymentId: string;
  alertId?: number | null;
  pnlQuote: number;
  entryPrice?: number | null;
  exitPrice?: number | null;
  quantity?: number | null;
  reason?: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO realised_pnl
       (deployment_id, alert_id, pnl_quote, entry_price, exit_price, quantity, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      input.deploymentId, input.alertId ?? null, input.pnlQuote,
      input.entryPrice ?? null, input.exitPrice ?? null,
      input.quantity ?? null, input.reason ?? null,
    ]
  );
}

export async function listRealisedPnl(
  windowHours: number
): Promise<{ closedAt: number; pnlQuote: number }[]> {
  const { rows } = await query<{ closed_at: Date; pnl_quote: string | number }>(
    `SELECT closed_at, pnl_quote FROM realised_pnl
      WHERE closed_at >= now() - ($1 || ' hours')::interval
      ORDER BY closed_at DESC`,
    [String(windowHours)]
  );
  return rows.map((r) => ({
    closedAt: r.closed_at.getTime(),
    pnlQuote: typeof r.pnl_quote === "number" ? r.pnl_quote : Number(r.pnl_quote),
  }));
}

/**
 * Recent delivery outcomes, for the operator surface's signal-delivery health.
 *
 * Read-only and bounded: the newest `limit` rows inside the window, so a busy
 * day cannot turn a status poll into a table scan.
 */
export async function listDeliveryOutcomes(
  windowHours: number,
  limit = 500
): Promise<DeliveryRow[]> {
  const { rows } = await query<{
    delivery_status: DeliveryRow["status"];
    fired_at: Date;
    sent_at: Date | null;
    attempts: number;
    http_status: number | null;
  }>(
    `SELECT delivery_status, fired_at, sent_at, attempts, http_status
       FROM alerts
      WHERE fired_at >= now() - ($1 || ' hours')::interval
      ORDER BY fired_at DESC
      LIMIT $2`,
    [String(windowHours), limit]
  );
  return rows.map((r) => ({
    status: r.delivery_status,
    firedAt: r.fired_at.getTime(),
    sentAt: r.sent_at === null ? null : r.sent_at.getTime(),
    attempts: r.attempts,
    httpStatus: r.http_status,
  }));
}

// ── Single-emitter lease (X-06, BE-18) ──────────────────────────────────────

export interface LeaseState {
  holder: string;
  hostname: string | null;
  pid: number | null;
  acquiredAt: number;
  expiresAt: number;
}

/**
 * Take or renew the emitter lease.
 *
 * The row is claimed only when it is absent, already held by this holder, or
 * expired. Two processes cannot both hold it, and the DATABASE decides — which
 * is the point: single-emitter was previously enforced by an in-memory `Set`
 * and a comment, so a laptop launch agent and the cloud deployment could both
 * emit against the same production bot with their runtime state in different
 * databases (X-06, BE-18).
 */
export async function acquireEmitterLease(
  holder: string,
  ttlMs: number,
  meta: { hostname?: string; pid?: number } = {}
): Promise<boolean> {
  const { rows } = await query<{ holder: string }>(
    `INSERT INTO emitter_lease (id, holder, hostname, pid, acquired_at, expires_at)
     VALUES (1, $1, $2, $3, now(), now() + ($4 || ' milliseconds')::interval)
     ON CONFLICT (id) DO UPDATE
       SET holder      = EXCLUDED.holder,
           hostname    = EXCLUDED.hostname,
           pid         = EXCLUDED.pid,
           acquired_at = CASE WHEN emitter_lease.holder = EXCLUDED.holder
                              THEN emitter_lease.acquired_at ELSE now() END,
           expires_at  = EXCLUDED.expires_at
       WHERE emitter_lease.holder = EXCLUDED.holder
          OR emitter_lease.expires_at <= now()
     RETURNING holder`,
    [holder, meta.hostname ?? null, meta.pid ?? null, String(ttlMs)]
  );
  return rows.length > 0;
}

export async function getEmitterLease(): Promise<LeaseState | null> {
  const { rows } = await query<{
    holder: string; hostname: string | null; pid: number | null;
    acquired_at: Date; expires_at: Date;
  }>("SELECT * FROM emitter_lease WHERE id = 1");
  const r = rows[0];
  if (!r) return null;
  return {
    holder: r.holder,
    hostname: r.hostname,
    pid: r.pid,
    acquiredAt: r.acquired_at.getTime(),
    expiresAt: r.expires_at.getTime(),
  };
}

/** Release the lease on a clean shutdown, so a restart does not wait it out. */
export async function releaseEmitterLease(holder: string): Promise<void> {
  await query("DELETE FROM emitter_lease WHERE id = 1 AND holder = $1", [holder]);
}

// ── Feed health ─────────────────────────────────────────────────────────────

function feedStateForIntegrity(report: CandleIntegrityReport): FeedState {
  if (report.state === "healthy") return "live";
  if (report.state === "invalid") return "error";
  const codes = new Set(report.issues.map((issue) => issue.code));
  if (codes.has("missing_completed_interval") || codes.has("backfill_live_discontinuity")) return "gap";
  if (codes.has("stale_latest_completed_bar")) return "delayed";
  return "error";
}

/** Persist one incremental/bounded integrity report on the existing health row. */
export async function recordFeedIntegrity(report: CandleIntegrityReport): Promise<void> {
  const codes = report.issues.map((issue) => issue.code);
  const missingBars = issueCounts(report).missing_completed_interval ?? 0;
  const detail = codes.length === 0 ? "candle integrity healthy" : codes.join(", ");
  await query(
    `INSERT INTO feed_health
       (symbol, interval, state, last_bar_time, missing_bars, detail, last_checked_at,
        integrity_state, issue_codes, issue_counts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
     ON CONFLICT (symbol, interval) DO UPDATE
       SET state = EXCLUDED.state,
           last_bar_time = EXCLUDED.last_bar_time,
           missing_bars = EXCLUDED.missing_bars,
           detail = EXCLUDED.detail,
           last_checked_at = EXCLUDED.last_checked_at,
           integrity_state = EXCLUDED.integrity_state,
           issue_codes = EXCLUDED.issue_codes,
           issue_counts = EXCLUDED.issue_counts`,
    [
      report.symbol, report.interval, feedStateForIntegrity(report),
      report.latestCompletedBarOpenTime === null ? null : new Date(report.latestCompletedBarOpenTime),
      missingBars, detail, new Date(report.checkedAt), report.state, codes,
      JSON.stringify(issueCounts(report)),
    ]
  );
}

export async function recordFeedHealth(input: {
  symbol: string;
  interval: string;
  state: FeedState;
  lastBarOpenTime: number | null;
  missingBars: number;
  detail: string;
}): Promise<void> {
  await query(
    `INSERT INTO feed_health (symbol, interval, state, last_bar_time, missing_bars, detail, last_checked_at)
     VALUES ($1,$2,$3,$4,$5,$6, now())
     ON CONFLICT (symbol, interval) DO UPDATE
       SET state = EXCLUDED.state,
           last_bar_time = EXCLUDED.last_bar_time,
           missing_bars = EXCLUDED.missing_bars,
           detail = EXCLUDED.detail,
           last_checked_at = now()`,
    [
      input.symbol, input.interval, input.state,
      input.lastBarOpenTime === null ? null : new Date(input.lastBarOpenTime),
      input.missingBars, input.detail,
    ]
  );
}

export async function listFeedHealth(): Promise<
  {
    symbol: string; interval: string; state: FeedState;
    lastBarTime: number | null; missingBars: number; detail: string | null;
    lastCheckedAt: number; integrityState: CandleIntegrityState | null;
    issueCodes: CandleIntegrityIssueCode[]; issueCounts: Record<string, number>;
  }[]
> {
  const { rows } = await query<{
    symbol: string; interval: string; state: FeedState;
    last_bar_time: Date | null; missing_bars: number; detail: string | null;
    last_checked_at: Date; integrity_state: CandleIntegrityState | null;
    issue_codes: CandleIntegrityIssueCode[]; issue_counts: Record<string, number>;
  }>("SELECT * FROM feed_health ORDER BY symbol, interval");
  return rows.map((r) => ({
    symbol: r.symbol,
    interval: r.interval,
    state: r.state,
    lastBarTime: r.last_bar_time ? r.last_bar_time.getTime() : null,
    missingBars: r.missing_bars,
    detail: r.detail,
    lastCheckedAt: r.last_checked_at.getTime(),
    integrityState: r.integrity_state,
    issueCodes: r.issue_codes ?? [],
    issueCounts: r.issue_counts ?? {},
  }));
}
