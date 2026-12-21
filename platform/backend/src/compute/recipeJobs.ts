/**
 * OWNER17:D1 (owner decision 2026-12-20) — research recipes (search,
 * walk-forward, holdout, replay) on the account's own computers.
 *
 * On a hosted-control-only server a recipe run is a row of
 * `research_recipe_runs` (078/088) with a `device_state` (093): queued here,
 * taken by one of its starter's OWN connected computers (the compute-device
 * runner, `compute/recipeRunner.ts`), which creates it on that computer's own
 * Research service under the run id chosen here and runs it there. This
 * server runs none of it: it validates, stores, hands over and keeps the
 * bounded summary of the results (`research/recipeResults.ts`).
 *
 * Not a second scheduler. The recipe lifecycle mirrors the backtest queue's
 * computer safeguards (`deviceJobs.ts`) exactly where they apply:
 *  - a claim stamps the row with the computer's token id and a fresh attempt
 *    id under SKIP LOCKED, only for the token's own account;
 *  - every beat and the result must name both; a duplicate, late, replaced or
 *    expired attempt changes nothing;
 *  - the result is checked with the row and the token locked (a computer
 *    disconnected while it uploaded stores nothing), and must name the hash
 *    of the request it was handed and this server's engine;
 *  - a computer silent for `DEVICE_LEASE_MS` loses the attempt; after
 *    `MAX_DEVICE_ATTEMPTS` lost attempts the run fails in words;
 *  - disconnecting a computer releases what it held.
 * What differs, and why: a recipe keeps running in the computer's Research
 * service while the runner restarts, so a lost lease keeps the computer
 * named (only that computer re-takes it and reattaches to the run it already
 * created, never creating it twice); Stop keeps what the run already wrote
 * (as the Research service's own graceful stop does), so the holding attempt
 * may still deliver results after Stop and they are kept as "stopped".
 *
 * The request handed over holds only fields the site validated (tree id from
 * the computer's own reported catalog, symbols, budget, folds/topN, workers,
 * the account's own parent run, output scope "run") — never a command,
 * executable, script, credential or market data.
 */
import { createHash, randomBytes } from "node:crypto";
import { pool, query } from "../db/pool";
import * as aiTokens from "../repositories/aiTokens";
import { isComputeDevice, COMPUTE_DEVICE_SCOPE } from "../security/aiTokens";
import { DEVICE_LEASE_MS, MAX_DEVICE_ATTEMPTS } from "../engine/worker";
import { allResultFiles, MAX_RESULT_FILES, partialNote, summarise, type ArtifactPreview, type RecipeResults } from "../research/recipeResults";
import { engineMatches, ENGINE_MISMATCH, nodeProvenance, type Device, type EngineIdentity, type StopReason } from "./deviceJobs";

/** Recipe runs an account may have waiting or running on its computers at once. */
export const RECIPES_OPEN_CAP = 10;
/** A result upload: the run's own result previews (each at most 1 MB from the Research service). */
export const RECIPE_RESULT_BODY_LIMIT = 32 * 1024 * 1024;

const TREE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const SYMBOL = /^[A-Za-z0-9._:-]{1,120}$/;
const KINDS = new Set(["search", "walk-forward", "holdout", "replay"]);
const FINAL = new Set(["completed", "stopped", "failed"]);

/** A run id chosen here (the Research service's own form), so a restarted runner finds the same run again. */
export function newRecipeRunId(at = new Date()): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `bt-${stamp}Z-${randomBytes(6).toString("hex")}`;
}

/** What a computer is asked to create on its own Research service (only fields this server validated). */
export interface DeviceRecipeRequest {
  name: string;
  tree: string;
  symbols: string[];
  evaluationBudget?: number;
  /** A profile name is resolved by the computer's own Research service (its Low / Balanced / Maximum). */
  workers?: number | "low" | "balanced" | "maximum";
  algorithmOptions?: { folds?: string[]; topN?: number };
  outputScope: "run";
  parentRunId?: string;
}

export interface ClaimedRecipe {
  id: string;
  attemptId: string;
  kind: string;
  treeId: string;
  request: DeviceRecipeRequest;
  /** The result must name it: the request this attempt was handed. */
  requestSha256: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Review MEDIUM-1: the computer named by `col` still has a working key —
 * not disconnected, not expired, not ended by "sign out everywhere". A run
 * held for a computer whose key no longer works is held for nobody.
 */
const activeKey = (col: string): string =>
  `EXISTS (SELECT 1 FROM ai_tokens k JOIN users ku ON ku.id = k.user_id
            WHERE k.id = ${col} AND k.revoked_at IS NULL AND k.expires_at > now() AND k.session_version = ku.session_version)`;
const requestHash = (request: unknown): string => sha256(JSON.stringify(request));

type Log = { info: (o: object, m: string) => void; error: (o: object, m: string) => void };

// ── Plain words ─────────────────────────────────────────────────────────────

export const WAITING_FOR_RESEARCH_COMPUTER =
  "Waiting for one of your computers. Recipes run on the Research service of a computer you connected to this account, "
  + "with its compute runner on; none has taken this run yet. It starts as soon as one does.";
export const waitingForComputer = (name: string): string =>
  `Waiting for your computer "${name.slice(0, 60)}", whose Research service holds this run (it started it, or it ran the `
  + "search this re-tests). It continues there as soon as that computer is back. Stop it to run it again elsewhere.";
export const RECIPE_LOST_MESSAGE =
  `The computer running this recipe stopped reporting ${MAX_DEVICE_ATTEMPTS} times, so it was not taken again. `
  + "Results it wrote stay in that computer's Research service. Check that the computer stays awake and connected, then run it again.";
const RECIPE_REQUEUED_NOTE =
  "The computer running this stopped reporting; it continues when that computer takes it again.";
const releasedRecipeNote = (name: string): string =>
  `The compute runner on your computer "${name.slice(0, 60)}" was stopped; the recipe keeps running in that computer's `
  + "Research service and is followed again when the runner starts.";
const STOPPED_QUEUED = "Stopped before any computer took it.";
const STOPPED_SILENT = "Stopped. The computer running it had stopped reporting; it stops the run there when it reports again.";
const STOPPED_UNREACHABLE = "Stopped. The computer running it did not report back, so no results were kept here.";

/** A computer's words, bounded, one line. */
const words = (raw: unknown, max = 500): string => String(raw ?? "")
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  .replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// ── The computer's own catalog ──────────────────────────────────────────────

const short = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? words(v, max) : undefined;
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10_000_000 ? v : null);
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The recipes a computer's Research service offers, as that computer
 * reported them: only the fields the Research page reads, bounded and checked
 * here (its own statement; the computer's Research service checks the run
 * again when it creates it). Null when nothing usable was sent.
 */
export function parseRecipeCatalog(raw: unknown): { trees: Record<string, unknown>[] } | null {
  const trees = (raw as { trees?: unknown } | null)?.trees;
  if (!Array.isArray(trees)) return null;
  const out: Record<string, unknown>[] = [];
  for (const t of trees.slice(0, 200)) {
    if (!t || typeof t !== "object") continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
    const r = t as Record<string, any>;
    if (typeof r.id !== "string" || !TREE_ID.test(r.id) || !KINDS.has(r.kind)) continue;
    const strategy = short(r.strategy, 80); const timeframe = short(r.timeframe, 16); const label = short(r.label, 200);
    if (!strategy || !timeframe || !label) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
    const window = (r.configuredDateWindow && typeof r.configuredDateWindow === "object" ? r.configuredDateWindow : {}) as Record<string, any>;
    const dates = (o: unknown, keys: string[]) => {
      if (!o || typeof o !== "object") return undefined;
      const d: Record<string, string> = {};
      for (const k of keys) { const v = short((o as Record<string, unknown>)[k], 40); if (v) d[k] = v; }
      return d;
    };
    const opts = (r.algorithmOptions && typeof r.algorithmOptions === "object" ? r.algorithmOptions : {}) as Record<string, unknown>;
    const locked = (r.lockedConfig && typeof r.lockedConfig === "object" ? r.lockedConfig : {}) as Record<string, unknown>;
    out.push({
      id: r.id, kind: r.kind, strategy, timeframe, label,
      status: ["current", "historical", "not-comparable"].includes(r.status) ? r.status : "historical",
      ...(short(r.note, 2000) ? { note: short(r.note, 2000) } : {}),
      origin: r.origin === "custom" ? "custom" : "built-in",
      universe: (Array.isArray(r.universe) ? r.universe : []).filter((s: unknown) => typeof s === "string" && SYMBOL.test(s)).slice(0, 500),
      defaultEvaluationBudget: posInt(r.defaultEvaluationBudget),
      defaultWorkers: posInt(r.defaultWorkers),
      algorithmOptions: {
        ...(Array.isArray(opts.folds) ? { folds: opts.folds.filter((f) => typeof f === "string" && f.length > 0 && f.length <= 80).slice(0, 100) } : {}),
        ...(posInt(opts.topN) !== null ? { topN: posInt(opts.topN) } : {}),
      },
      configuredDateWindow: {
        ...(dates(window.range, ["start", "split", "end"]) ? { range: dates(window.range, ["start", "split", "end"]) } : {}),
        ...(dates(window.feedRange, ["start", "end"]) ? { feedRange: dates(window.feedRange, ["start", "end"]) } : {}),
        ...(dates(window, ["holdoutStart", "holdoutEnd", "splitDate"]) ?? {}),
      },
      lockedConfig: {
        ...(finite(locked.initialCapital) !== undefined ? { initialCapital: finite(locked.initialCapital) } : {}),
        ...(finite(locked.commissionPct) !== undefined ? { commissionPct: finite(locked.commissionPct) } : {}),
        ...(finite(locked.slippageTicks) !== undefined ? { slippageTicks: finite(locked.slippageTicks) } : {}),
      },
      ...(typeof r.sourceTree === "string" && TREE_ID.test(r.sourceTree) ? { sourceTree: r.sourceTree } : {}),
      outputScopes: (Array.isArray(r.outputScopes) ? r.outputScopes : []).filter((s: unknown) => s === "run" || s === "tree"),
    });
  }
  return { trees: out };
}

/** Store a computer's catalog (only when it sent one). A failure never costs the computer its claim. */
export async function recordRecipeCatalog(deviceId: string, raw: unknown): Promise<boolean> {
  const catalog = parseRecipeCatalog(raw);
  if (!catalog) return false;
  const text = JSON.stringify(catalog);
  if (text.length > 512 * 1024) return false;
  await query(
    `INSERT INTO compute_device_reports AS d (device_id, reported_at, recipe_catalog, recipe_catalog_at)
     VALUES ($1, now(), $2::jsonb, now())
     ON CONFLICT (device_id) DO UPDATE SET recipe_catalog = EXCLUDED.recipe_catalog, recipe_catalog_at = now()`,
    [deviceId, text]);
  return true;
}

/**
 * The recipes the account's own working computers reported (the first
 * computer to name a recipe wins its entry), and which computers said so.
 */
export async function accountRecipeCatalog(userId: string): Promise<{
  trees: Record<string, unknown>[]; computers: { name: string; reportedAt: string }[];
}> {
  const { rows } = await query<{ name: string; recipe_catalog: { trees?: Record<string, unknown>[] }; recipe_catalog_at: Date }>(
    `SELECT t.name, r.recipe_catalog, r.recipe_catalog_at
       FROM compute_device_reports r JOIN ai_tokens t ON t.id = r.device_id JOIN users u ON u.id = t.user_id
      WHERE t.user_id = $1 AND $2 = ANY(t.scopes) AND t.revoked_at IS NULL AND t.expires_at > now()
        AND t.session_version = u.session_version AND r.recipe_catalog IS NOT NULL
      ORDER BY r.recipe_catalog_at DESC`, [userId, COMPUTE_DEVICE_SCOPE]);
  const seen = new Set<string>();
  const trees: Record<string, unknown>[] = [];
  for (const row of rows) {
    for (const t of row.recipe_catalog.trees ?? []) {
      if (typeof t.id !== "string" || seen.has(t.id)) continue;
      seen.add(t.id);
      trees.push(t);
    }
  }
  return { trees, computers: rows.map((r) => ({ name: r.name, reportedAt: r.recipe_catalog_at.toISOString() })) };
}

// ── Queue ───────────────────────────────────────────────────────────────────

/** Open (waiting or running) recipe runs the account has on its computers. */
export async function openDeviceRecipes(userId: string): Promise<number> {
  const { rows: [row] } = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM research_recipe_runs WHERE owner_user_id = $1 AND device_state IN ('queued', 'running')", [userId]);
  return row?.n ?? 0;
}

/**
 * The still-connected computer whose Research service holds the account's own
 * parent run (a holdout/replay re-tests it there), or null.
 */
export async function parentComputer(userId: string, parentRunId: string): Promise<string | null> {
  const { rows: [row] } = await query<{ compute_device_id: string }>(
    `SELECT q.compute_device_id FROM research_recipe_runs q JOIN ai_tokens t ON t.id = q.compute_device_id AND t.user_id = q.owner_user_id
      WHERE q.run_id = $1 AND q.owner_user_id = $2 AND q.device_state IS NOT NULL AND ${activeKey("q.compute_device_id")}`,
    [parentRunId, userId]);
  return row?.compute_device_id ?? null;
}
export const PARENT_COMPUTER_GONE =
  "The search you chose was run on a computer that is no longer connected to this account, so its results cannot be re-tested "
  + "there. Run the search again on one of your connected computers, then re-test it.";

/** Queue a recipe run for the account's computers (output scope "run": never anyone's leaderboards). */
export async function queueDeviceRecipe(run: {
  runId: string; ownerId: string; treeId: string; kind: string; name: string; symbols: string[];
  settings: Record<string, unknown>; parentRunId: string | null; request: DeviceRecipeRequest; computer: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind, name, symbols, settings,
                                       output_scope, parent_run_id, device_state, device_request, compute_device_id)
     VALUES ($1, $2, true, $3, $4, $5, $6, $7, 'run', $8, 'queued', $9, $10)`,
    [run.runId, run.ownerId, run.treeId, run.kind, run.name, JSON.stringify(run.symbols), JSON.stringify(run.settings),
      run.parentRunId, JSON.stringify(run.request), run.computer]);
}

/**
 * A computer silent for the lease loses its lease. Stop asked: it ends
 * stopped. Otherwise it waits again for the SAME computer (whose Research
 * service is still running it), and keeps its attempt id: review HIGH-1 —
 * when that computer's runner was only cut off (asleep, offline), its next
 * beat resumes the run under the same attempt, and nothing is stopped there.
 * Review MEDIUM-3: `compute_attempts` counts claims in a row that never
 * reported (a beat resets it), so only a computer that keeps taking the run
 * and never reports ends it, after `MAX_DEVICE_ATTEMPTS`; blips never do.
 */
export async function sweepLostRecipeAttempts(leaseMs = DEVICE_LEASE_MS): Promise<void> {
  await query(
    `UPDATE research_recipe_runs SET
            device_state = CASE WHEN cancel_requested_at IS NOT NULL THEN 'stopped'
                                WHEN compute_attempts >= $2 THEN 'failed' ELSE 'queued' END,
            device_note = CASE WHEN cancel_requested_at IS NOT NULL THEN $5
                               WHEN compute_attempts >= $2 THEN $3 ELSE $4 END,
            ended_at = CASE WHEN cancel_requested_at IS NOT NULL OR compute_attempts >= $2 THEN now() ELSE NULL END,
            compute_attempt_id = CASE WHEN cancel_requested_at IS NULL AND compute_attempts < $2 THEN compute_attempt_id END,
            heartbeat_at = NULL
      WHERE device_state = 'running' AND COALESCE(heartbeat_at, started_at) < now() - make_interval(secs => $1)`,
    [leaseMs / 1000, MAX_DEVICE_ATTEMPTS, RECIPE_LOST_MESSAGE, RECIPE_REQUEUED_NOTE, STOPPED_UNREACHABLE]);
}

/**
 * Claim the account's next waiting recipe for this computer: only its own
 * account's; only one this computer's own Research service offers; only one
 * not held for another of the account's computers; one at a time per computer
 * (its Research service runs one run at a time).
 */
export async function claimRecipeForDevice(device: Device, log: Log): Promise<ClaimedRecipe | null> {
  await sweepLostRecipeAttempts();
  const { rows: [row] } = await query<{
    run_id: string; kind: string; tree_id: string; device_request: DeviceRecipeRequest; compute_attempt_id: string;
  }>(
    `WITH pick AS (
       SELECT q.run_id FROM research_recipe_runs q
        WHERE q.device_state = 'queued' AND q.owner_user_id = $1 AND q.cancel_requested_at IS NULL
          AND (q.compute_device_id IS NULL OR q.compute_device_id = $2 OR NOT ${activeKey("q.compute_device_id")})
          AND EXISTS (SELECT 1 FROM compute_device_reports r, jsonb_array_elements(COALESCE(r.recipe_catalog->'trees', '[]'::jsonb)) e
                       WHERE r.device_id = $2 AND e->>'id' = q.tree_id)
          AND NOT EXISTS (SELECT 1 FROM research_recipe_runs h WHERE h.compute_device_id = $2 AND h.device_state = 'running')
        ORDER BY q.created_at ASC, q.run_id ASC
        LIMIT 1
        FOR UPDATE OF q SKIP LOCKED)
     UPDATE research_recipe_runs q
        SET device_state = 'running', compute_device_id = $2, compute_attempt_id = gen_random_uuid(),
            compute_attempts = q.compute_attempts + 1, heartbeat_at = now(), started_at = COALESCE(q.started_at, now()),
            device_note = NULL
       FROM pick WHERE q.run_id = pick.run_id
     RETURNING q.run_id, q.kind, q.tree_id, q.device_request, q.compute_attempt_id::text`,
    [device.userId, device.id]);
  if (!row) return null;
  log.info({ runId: row.run_id, deviceId: device.id, attemptId: row.compute_attempt_id }, "recipe run claimed by a computer");
  return { id: row.run_id, attemptId: row.compute_attempt_id, kind: row.kind, treeId: row.tree_id,
    request: row.device_request, requestSha256: requestHash(row.device_request) };
}

interface RecipeAttemptRow {
  device_state: string | null; owner_user_id: string | null; compute_device_id: string | null; compute_attempt_id: string | null;
  cancel_requested_at: Date | null; kind: string; device_request: DeviceRecipeRequest | null; lease_current: boolean;
}

async function readRecipeAttempt(runId: string, device: Device, sql: typeof query = query, lock = false): Promise<RecipeAttemptRow | null> {
  const { rows: [row] } = await sql<RecipeAttemptRow>(
    `SELECT device_state, owner_user_id, compute_device_id, compute_attempt_id::text, cancel_requested_at, kind, device_request,
            COALESCE(heartbeat_at > clock_timestamp() - make_interval(secs => $2::double precision / 1000), false) AS lease_current
       FROM research_recipe_runs WHERE run_id = $1${lock ? " FOR UPDATE" : ""}`,
    [runId, DEVICE_LEASE_MS]);
  // Another account's run, or one never queued for a computer, is not found.
  return row && row.owner_user_id === device.userId && row.device_state !== null ? row : null;
}

/**
 * Why an attempt must stop following the run, or null when it may go on.
 * Review HIGH-1: only "replaced" (another computer, or none, holds it now),
 * "cancelled" and "finished" mean the run should stop on this computer's
 * Research service. "reattached": this same computer took the run again under
 * a new attempt (its runner restarted), which now follows it there — the old
 * attempt just lets go. A run waiting again after a lost lease, still under
 * this attempt, is still this attempt's.
 */
export type RecipeStop = StopReason | "reattached";
function recipeStop(row: RecipeAttemptRow, device: Device, attemptId: string): RecipeStop | null {
  const ours = row.compute_device_id === device.id && row.compute_attempt_id === attemptId;
  const open = row.device_state === "running" || row.device_state === "queued";
  if (ours && open) return null;
  if (!ours) return row.compute_device_id === device.id && open && row.compute_attempt_id !== null ? "reattached" : "replaced";
  return row.device_state === "stopped" ? "cancelled" : "finished";
}

/** A sanitised progress report: the Research service's state and counts, nothing else. */
export function recipeProgress(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  return {
    state: typeof p.state === "string" && /^[a-z_]{1,24}$/.test(p.state) ? p.state : null,
    completed: n(p.completed), total: n(p.total),
    symbol: typeof p.symbol === "string" && SYMBOL.test(p.symbol) ? p.symbol : null,
    fold: short(p.fold, 80) ?? null,
  };
}

/**
 * A computer's beat: keeps its lease and records its measured progress.
 * After Stop it still keeps the lease (the computer is stopping the run and
 * will send what it wrote), and is told to stop.
 */
export async function beatRecipeForDevice(device: Device, runId: string, attemptId: string, progress: unknown):
  Promise<{ ok: true } | { ok: false; stop: RecipeStop } | "not_found"> {
  // Review HIGH-1/MEDIUM-3: a beat after a lost lease (still this attempt's) resumes the run; any beat resets the count.
  const { rows: [beat] } = await query<{ cancelling: boolean }>(
    `UPDATE research_recipe_runs SET heartbeat_at = now(), device_progress = COALESCE($4::jsonb, device_progress),
            device_state = 'running', compute_attempts = LEAST(compute_attempts, 1),
            device_note = CASE WHEN device_state = 'queued' THEN NULL ELSE device_note END
      WHERE run_id = $1 AND compute_device_id = $2 AND compute_attempt_id = $3
        AND (device_state = 'running' OR (device_state = 'queued' AND cancel_requested_at IS NULL))
      RETURNING cancel_requested_at IS NOT NULL AS cancelling`,
    [runId, device.id, attemptId, JSON.stringify(recipeProgress(progress))]);
  if (beat) return beat.cancelling ? { ok: false, stop: "cancelled" } : { ok: true };
  const row = await readRecipeAttempt(runId, device);
  if (!row) return "not_found";
  return { ok: false, stop: recipeStop(row, device, attemptId) ?? "finished" };
}

/** What a computer reports for a recipe. */
export type RecipeReport =
  | { kind: "ok"; state: string; files: unknown; totalFiles: unknown; previews: unknown; research: unknown; engine: unknown; node?: unknown }
  | { kind: "error"; message: string; engineChanged?: boolean };

export type RecipeResultOutcome =
  | { outcome: "accepted"; state: string }
  | { outcome: "duplicate" }
  | { outcome: "refused"; reason: RecipeStop | "input_mismatch" | "invalid" | "lease_expired" | "engine_mismatch"; message: string }
  | { outcome: "revoked" }
  | { outcome: "not_found" };

const HEX = /^[0-9a-f]{7,64}$/;
/** The Research service's own statement of what ran (commits and fingerprints), bounded. */
function researchProvenance(raw: unknown): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const hex = (v: unknown) => (typeof v === "string" && HEX.test(v) ? v : null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
  const repo = (v: any) => ({ commit: hex(v?.commit), dirty: typeof v?.dirty === "boolean" ? v.dirty : null });
  return {
    research: repo(r.research), platform: repo(r.platform),
    engineFingerprint: hex(r.engineFingerprint), controllerFingerprint: hex(r.controllerFingerprint),
    engineFilesMatchRunner: r.engineFilesMatchRunner === true,
  };
}

/**
 * The computer's results for one attempt. Accepted only for the attempt that
 * holds the run (same computer, same attempt, same request), within its
 * lease, with this server's engine — checked with the run and the token
 * locked, in the transaction that stores them. Results after Stop are kept as
 * "stopped" (what the run had written).
 */
export async function submitRecipeForDevice(
  device: Device, runId: string, attemptId: string, requestSha256: string, report: RecipeReport, log: Log,
): Promise<RecipeResultOutcome> {
  // Shape first, outside the lock (as `submitForDevice`).
  let files: string[] = [];
  let totalFiles = 0;
  let previews: Record<string, ArtifactPreview> = {};
  let invalid: string | null = null;
  if (report.kind === "ok") {
    const listed = Array.isArray(report.files) ? report.files : null;
    const prev = report.previews && typeof report.previews === "object" && !Array.isArray(report.previews)
      ? report.previews as Record<string, unknown> : null;
    if (!FINAL.has(report.state)) invalid = "no final state";
    else if (!listed || listed.length > 10_000 || !listed.every((p) => typeof p === "string" && p.length <= 400)) invalid = "a malformed file list";
    else if (!prev) invalid = "no result previews";
    else if (!(Number.isInteger(report.totalFiles) && (report.totalFiles as number) >= listed.length)) invalid = "a malformed file count";
    else {
      files = listed as string[];
      totalFiles = report.totalFiles as number;
      const listedSet = new Set(files);
      previews = Object.fromEntries(Object.entries(prev).filter(([k, v]) => listedSet.has(k) && v && typeof v === "object")) as
        Record<string, ArtifactPreview>;
    }
  }
  const client = await pool.connect();
  const sql: typeof query = (text, params) => client.query(text, params);
  let discard = false;
  try {
    await client.query("BEGIN");
    const scopes = await aiTokens.lockWritePrincipal(sql, device.userId, device.id, device.sessionVersion);
    if (!scopes || !isComputeDevice(scopes)) { await client.query("ROLLBACK"); return { outcome: "revoked" }; }
    const row = await readRecipeAttempt(runId, device, sql, true);
    if (!row) { await client.query("ROLLBACK"); return { outcome: "not_found" }; }
    if (row.device_state !== null && FINAL.has(row.device_state) && row.compute_device_id === device.id
      && row.compute_attempt_id === attemptId) {
      await client.query("ROLLBACK");
      return { outcome: "duplicate" };
    }
    const stop = recipeStop(row, device, attemptId);
    if (stop) {
      await client.query("ROLLBACK");
      return { outcome: "refused", reason: stop, message: stop === "reattached"
        ? "This computer took the run again under a newer attempt, which sends its results; these were not used."
        : "This attempt no longer holds the run; its results were not used." };
    }
    if (!row.lease_current) {
      await client.query("ROLLBACK");
      return { outcome: "refused", reason: "lease_expired",
        message: "This attempt's lease ran out before its results arrived; the run waits for that computer to take it again." };
    }
    if (!row.device_request || requestHash(row.device_request) !== requestSha256) {
      await client.query("ROLLBACK");
      return { outcome: "refused", reason: "input_mismatch", message: "These results name a request other than the one this server sent." };
    }
    const otherEngine = report.kind === "ok" && !engineMatches(report.engine);
    if (report.kind === "error" || invalid || otherEngine) {
      const message = otherEngine || (report.kind === "error" && report.engineChanged) ? ENGINE_MISMATCH
        : report.kind === "error" ? `On your computer "${device.name}": ${words(report.message) || "no reason given"}`
          : `Your computer "${device.name}" sent results this server could not accept (${invalid}). Nothing was kept.`;
      await sql(
        `UPDATE research_recipe_runs SET device_state = 'failed', device_note = $2, ended_at = now(), heartbeat_at = now()
          WHERE run_id = $1`, [runId, message]);
      await client.query("COMMIT");
      log.info({ runId, deviceId: device.id }, report.kind === "ok" ? "computer recipe results refused" : "recipe failed on a computer");
      if (otherEngine) return { outcome: "refused", reason: "engine_mismatch", message };
      return invalid ? { outcome: "refused", reason: "invalid", message } : { outcome: "accepted", state: "failed" };
    }
    const state = row.cancel_requested_at ? "stopped" : report.state;
    // The bounded summary this server always keeps (`summarise`): only the run's own output files of its kind.
    const own = allResultFiles(row.kind, files.map((p) => ({ relativeToRun: p })));
    const read = own.slice(0, MAX_RESULT_FILES);
    const results: RecipeResults & { computedOn?: Record<string, unknown> } =
      summarise(row.kind, false, read, (p) => previews[p] ?? null, Math.max(own.length, Math.min(totalFiles, 100_000)),
        partialNote(row.kind, state)); // R25: a stopped run's results are partial, said so
    // As `readOwnResults` (review L1): a listed file whose content did not arrive is said, never silently dropped.
    const unread = read.filter((p) => !previews[p]).length;
    if (unread > 0) {
      results.incomplete = [results.incomplete, `${unread} result file(s) could not be read on your computer.`].filter(Boolean).join(" ");
    }
    const engine = report.engine as EngineIdentity;
    results.computedOn = {
      where: "device", deviceId: device.id, deviceName: device.name,
      engine: { code: engine.code, corrections: engine.corrections, merge: engine.merge },
      researchService: researchProvenance(report.research),
      engineCheck: "reported by the computer; accepted because it equals this server's engine — not re-run here",
      node: nodeProvenance(report.node),
      data: "Computed by this computer's own Research service from the prices and markets saved on, or read by, that computer. "
        + "This site did not read or check them.",
    };
    await sql(
      `INSERT INTO research_recipe_results (run_id, owner_user_id, kind, state, results)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (run_id) DO NOTHING`,
      [runId, device.userId, row.kind, state, JSON.stringify(results)]);
    await sql(
      `UPDATE research_recipe_runs SET device_state = $2, ended_at = now(), heartbeat_at = now(),
              device_note = CASE WHEN $2 = 'failed' THEN $3 ELSE NULL END
        WHERE run_id = $1`,
      [runId, state, `The recipe failed in the Research service on your computer "${device.name}". What it wrote is kept below.`]);
    await client.query("COMMIT");
    log.info({ runId, deviceId: device.id, state }, "recipe results kept from a computer");
    return { outcome: "accepted", state };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * The runner on this computer is being stopped: the recipe keeps running in
 * the computer's Research service, so the attempt is handed back at once and
 * the same computer re-takes it when its runner starts (not a lost attempt).
 */
export async function releaseRecipeForDevice(device: Device, runId: string, attemptId: string):
  Promise<{ released: true } | { released: false; stop: RecipeStop } | "not_found"> {
  const { rows } = await query(
    `UPDATE research_recipe_runs SET
            device_state = CASE WHEN cancel_requested_at IS NOT NULL THEN 'stopped' ELSE 'queued' END,
            ended_at = CASE WHEN cancel_requested_at IS NOT NULL THEN now() ELSE NULL END,
            device_note = CASE WHEN cancel_requested_at IS NOT NULL THEN $5 ELSE $4 END,
            compute_attempt_id = NULL, heartbeat_at = NULL, compute_attempts = GREATEST(compute_attempts - 1, 0)
      WHERE run_id = $1 AND compute_device_id = $2 AND compute_attempt_id = $3 AND device_state IN ('running', 'queued')
      RETURNING run_id`,
    [runId, device.id, attemptId, releasedRecipeNote(device.name), STOPPED_UNREACHABLE]);
  if (rows.length > 0) return { released: true };
  const row = await readRecipeAttempt(runId, device);
  if (!row) return "not_found";
  return { released: false, stop: recipeStop(row, device, attemptId) ?? "finished" };
}

/** A disconnected computer's recipes go back to any of the account's computers (its key no longer works). */
export async function releaseDeviceRecipes(deviceId: string): Promise<string[]> {
  const { rows } = await query<{ run_id: string }>(
    `UPDATE research_recipe_runs SET
            device_state = CASE WHEN device_state = 'running' AND cancel_requested_at IS NOT NULL THEN 'stopped' ELSE 'queued' END,
            ended_at = CASE WHEN device_state = 'running' AND cancel_requested_at IS NOT NULL THEN now() ELSE NULL END,
            device_note = $2, compute_device_id = NULL, compute_attempt_id = NULL, heartbeat_at = NULL
      WHERE compute_device_id = $1 AND device_state IN ('queued', 'running')
      RETURNING run_id`,
    [deviceId, "The computer that held this was disconnected from the account, so it waits for another of your computers."]);
  return rows.map((r) => r.run_id);
}

/** Stop: a waiting run ends at once; a running one is asked to stop (it keeps what it wrote). Null: not this account's. */
export async function cancelDeviceRecipe(userId: string, runId: string): Promise<{ state: string; stopReason: string } | null> {
  const { rows: [row] } = await query<{ device_state: string }>(
    `UPDATE research_recipe_runs SET
            device_state = CASE WHEN device_state = 'queued' THEN 'stopped' ELSE device_state END,
            ended_at = CASE WHEN device_state = 'queued' THEN now() ELSE ended_at END,
            device_note = CASE WHEN device_state = 'queued' AND compute_attempt_id IS NOT NULL THEN $4
                               WHEN device_state = 'queued' THEN $3 ELSE device_note END,
            cancel_requested_at = CASE WHEN device_state = 'running' THEN COALESCE(cancel_requested_at, now()) ELSE cancel_requested_at END
      WHERE run_id = $1 AND owner_user_id = $2 AND device_state IS NOT NULL
      RETURNING device_state`, [runId, userId, STOPPED_QUEUED, STOPPED_SILENT]);
  if (!row) return null;
  return row.device_state === "running"
    ? { state: "stop_requested", stopReason: "stopped-from-platform" }
    : { state: row.device_state, stopReason: row.device_state === "stopped" ? "stopped-from-platform" : "already-ended" };
}

/** One of the account's recipe runs on its computers, as the Research page reads a run. */
export interface DeviceRecipeView {
  id: string; name: string | null; treeId: string; createdAt: string; kind: string;
  /** The Research service's vocabulary, so the page reads it as any recipe run: created (waiting) … completed. */
  state: string; startedAt: string | null; endedAt: string | null; stopReason: string | null;
  symbolCount: number; workers: number | null; outputScope: "run"; resultsScope: "run";
  progress: { completed: number | null; total: number | null }; current: { symbol: string | null; fold: string | null };
  /** OWNER17:D1: where it runs, and why it waits or ended, in words. */
  computer: string | null; waiting: string | null; note: string | null;
  /** Recheck LOW: when the computer it is held for (or runs on) last reported, or used its key. */
  computerLastSeenAt: string | null;
}

/** The account's recipe runs on its computers, newest first (`runId`: just that one). */
export async function listDeviceRecipes(userId: string, runId?: string): Promise<DeviceRecipeView[]> {
  await sweepLostRecipeAttempts();
  const { rows } = await query<{
    run_id: string; name: string | null; tree_id: string; created_at: Date; kind: string; device_state: string;
    started_at: Date | null; ended_at: Date | null; cancel_requested_at: Date | null; symbols: unknown; settings: Record<string, unknown>;
    device_progress: Record<string, unknown> | null; device_note: string | null; computer: string | null; last_seen: Date | null;
  }>(
    `SELECT q.run_id, q.name, q.tree_id, q.created_at, q.kind, q.device_state, q.started_at, q.ended_at, q.cancel_requested_at,
            q.symbols, q.settings, q.device_progress, q.device_note, t.name AS computer,
            GREATEST(cr.reported_at, t.last_used_at) AS last_seen
       FROM research_recipe_runs q
       LEFT JOIN ai_tokens t ON t.id = q.compute_device_id AND t.user_id = q.owner_user_id AND ${activeKey("t.id")}
       LEFT JOIN compute_device_reports cr ON cr.device_id = t.id
      WHERE q.owner_user_id = $1 AND q.device_state IS NOT NULL ${runId ? "AND q.run_id = $2" : ""}
      ORDER BY q.created_at DESC LIMIT 20`, runId ? [userId, runId] : [userId]);
  return rows.map((r) => {
    const p = r.device_progress ?? {};
    const state = r.device_state === "queued" ? "created"
      : r.device_state === "running" ? (r.cancel_requested_at ? "stop_requested" : "running") : r.device_state;
    return {
      id: r.run_id, name: r.name, treeId: r.tree_id, createdAt: r.created_at.toISOString(), kind: r.kind, state,
      startedAt: r.started_at?.toISOString() ?? null, endedAt: r.ended_at?.toISOString() ?? null,
      stopReason: r.device_state === "stopped" ? "stopped-from-platform" : null,
      symbolCount: Array.isArray(r.symbols) ? r.symbols.length : 0,
      workers: typeof r.settings?.workers === "number" ? r.settings.workers : null,
      outputScope: "run", resultsScope: "run",
      progress: { completed: typeof p.completed === "number" ? p.completed : null, total: typeof p.total === "number" ? p.total : null },
      current: { symbol: typeof p.symbol === "string" ? p.symbol : null, fold: typeof p.fold === "string" ? p.fold : null },
      computer: r.computer,
      computerLastSeenAt: r.computer ? r.last_seen?.toISOString() ?? null : null,
      waiting: r.device_state !== "queued" ? null
        : r.computer ? waitingForComputer(r.computer) : WAITING_FOR_RESEARCH_COMPUTER,
      note: r.device_note,
    };
  });
}
