/**
 * Alert CRUD.
 *
 * One row arms ONE condition on one symbol + timeframe, which is what lets the
 * UI put an independent bell on the 200 SMA, the 15 EMA and a price level of
 * the same chart.
 *
 * The route is still `/api/ma-alerts` and the MA request shape is unchanged:
 * a body without `conditionKind` is a moving-average alert, exactly as before,
 * and a body without `frequency` gets `once_per_bar_close`, which is what every
 * alert did before frequencies existed. Nothing an existing client sends
 * changes meaning.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import * as maAlertRepo from "../../repositories/maAlerts";
import { AlertConflictError } from "../../repositories/maAlerts";
import { assertSymbol } from "../../data/binanceRest";
import { INTERVAL_MS, isAlertInterval, isInterval, type Interval } from "../../types/market";
import { calendarRefusal } from "../../data/resolution";
import {
  CONDITION_KINDS, MA_ALERT_MODES, MA_LENGTHS, MA_TYPES, PRICE_DIRECTIONS,
  BULK_ALERT_ACTIONS, isBulkAlertAction, isConditionKind,
} from "../../types/maAlerts";
import type { MaAlertRow } from "../../types/maAlerts";
import { bad, readCondition, toColumns } from "../../alerts/alertRequest";
import {
  COMMON_EDITABLE_FIELDS, EDITABLE_CONDITION_FIELDS, INTERNAL_ALERT_FIELDS,
  mergeConditionRequest, referenceChanged,
} from "../../alerts/alertEdit";
import {
  ALERT_FREQUENCIES, DEFAULT_ALERT_FREQUENCY, INTRABAR_WARNING,
  describeFrequency, explainFrequency, isAlertFrequency, isIntrabar,
} from "../../alerts/alertFrequency";
import { parseStoredFilters, validateCondition } from "../../alerts/alertConditions";
import { alertEvaluation } from "../../alerts/evaluationGate";
import { scannerRequest } from "../../scanner/client";
import { canonicalizeLegacySpotSymbol, normalizeCanonicalInstrumentId } from "../../market/model";
import { userIdOf } from "../../security/requestUser";
import { NEEDS_BASE_REVISION, authorizeMutation, baseRevisionOf } from "../../security/aiTokens";

export const MAX_BULK_ALERTS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const EQUITY_ALERT_UNAVAILABLE =
  "U.S. equity alerts are not armed by this Binance 24/7 runner; a future equity runner must persist RAW adjustment and REGULAR session semantics";

export function isCanonicalEquityAlertSymbol(raw: string): boolean {
  const canonical = normalizeCanonicalInstrumentId(raw);
  const type = canonical?.split(":")[3];
  return type === "stock" || type === "etf";
}

/** Resolve the alert's immutable market identity while retaining the legacy
 * Binance ticker used by the current 24/7 runner. Unsupported market classes
 * fail closed instead of being evaluated against the wrong calendar/feed. */
export function alertInstrumentIdentity(raw: string): {
  symbol: string; canonicalInstrumentId: string | null; providerId: string | null;
  priceBasis: "last";
} | { error: string; status: number } {
  const value = String(raw ?? "").trim();
  const canonical = normalizeCanonicalInstrumentId(value);
  if (canonical) {
    const parts = canonical.split(":");
    const venue = parts[2]; const type = parts[3]; const series = parts[7];
    if (venue !== "BINANCE" || type !== "spot" || series !== "spot") {
      return { error: "this alert runner supports Binance Spot only; choose a supported Spot instrument", status: 422 };
    }
    const ticker = `${parts[4]}${parts[5]}`;
    return { symbol: ticker, canonicalInstrumentId: canonical, providerId: "binance-spot", priceBasis: "last" };
  }
  let symbol: string;
  try { symbol = assertSymbol(value); }
  catch { return { error: "symbol must be 2-24 uppercase letters or digits", status: 400 }; }
  return { symbol, canonicalInstrumentId: canonicalizeLegacySpotSymbol(symbol), providerId: "binance-spot", priceBasis: "last" };
}

interface PatternCatalogProfile {
  detector_id: string;
  detector_version: string;
  settings: Record<string, unknown>;
  patterns: Array<{ id: string }>;
}

type PatternProfileSnapshot = ReturnType<typeof patternSettingsSnapshot>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function patternProfile(patternId: string, timeframe: Interval) {
  const catalog = await scannerRequest<PatternCatalogProfile>({
    method: "GET", path: "/api/patterns/catalog",
  });
  if (!catalog.patterns.some((item) => item.id === patternId)) {
    return null;
  }
  return patternSettingsSnapshot(catalog, timeframe);
}

export function patternSettingsSnapshot(
  catalog: Pick<PatternCatalogProfile, "detector_id" | "detector_version" | "settings">,
  timeframe: Interval,
) {
  const settings = { ...catalog.settings, bar_duration_ms: INTERVAL_MS[timeframe] };
  return {
    patternDetectorId: catalog.detector_id,
    patternDetectorVersion: catalog.detector_version,
    patternSettingsHash: createHash("sha256").update(canonicalJson(settings)).digest("hex").slice(0, 16),
    patternSettings: settings,
  };
}

type BulkExecutor = typeof maAlertRepo.bulkActAlerts;

/** Exported so the HTTP contract can be tested with a local repository fake. */
export function bulkAlertHandler(execute: BulkExecutor = maAlertRepo.bulkActAlerts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = String(body.action ?? "");
    if (!isBulkAlertAction(action)) {
      return reply.code(400).send(bad(
        `action must be one of ${BULK_ALERT_ACTIONS.join(", ")}`
      ));
    }
    if (!Array.isArray(body.ids)) {
      return reply.code(400).send(bad("ids must be a non-empty array"));
    }
    const rawIds = body.ids;
    if (rawIds.length === 0) {
      return reply.code(400).send(bad("ids must not be empty"));
    }
    if (rawIds.length > MAX_BULK_ALERTS) {
      return reply.code(400).send(bad(`at most ${MAX_BULK_ALERTS} alert IDs may be changed at once`));
    }
    if (rawIds.some((id) => typeof id !== "string" || !UUID.test(id))) {
      return reply.code(400).send(bad("every id must be a UUID"));
    }

    const ids = [...new Set(rawIds as string[])];
    const result = await execute(ids, action, userIdOf(req));
    if (result.missingIds.length > 0) {
      return reply.code(409).send({
        error: "one or more alerts no longer exist, or are not yours",
        ...result,
      });
    }
    return result;
  };
}

export interface AlertPatchDeps {
  /** Scoped to the caller: another account's alert is "not found". */
  getAlert: (id: string, userId: string) => Promise<MaAlertRow | null>;
  updateAlert: (
    id: string, patch: maAlertRepo.MaAlertPatch, userId: string
  ) => Promise<MaAlertRow | null>;
  resolvePatternProfile?: (
    patternId: string, timeframe: Interval
  ) => Promise<PatternProfileSnapshot | null>;
}

/** Either a patch ready to write, or the refusal that stops it being written. */
export type PatchPlan =
  | { patch: maAlertRepo.MaAlertPatch; columns: ReturnType<typeof toColumns> | null }
  | { status: number; body: { error: string } };

const reject = (status: number, body: { error: string }): PatchPlan => ({ status, body });

/**
 * Work out what editing `row` with `b` would do, WITHOUT writing anything.
 *
 * Extracted from `alertPatchHandler` rather than copied, because bulk editing
 * has to answer the same question for every selected row before it writes any
 * of them — and a second implementation of "what does this edit mean" is how
 * the two paths end up disagreeing about which edits are legal.
 */
export async function planAlertPatch(
  row: MaAlertRow, b: Record<string, unknown>, deps: AlertPatchDeps
): Promise<PatchPlan> {
    // An alert's family is fixed. Converting one would keep the id and the
    // event log while making every historical entry describe something the
    // alert no longer is, and the per-kind unique indexes would change meaning
    // underneath a live row.
    if (b.conditionKind !== undefined && String(b.conditionKind) !== row.conditionKind) {
      return reject(400, bad(
        `an alert's type cannot be changed (this one is ${row.conditionKind}); ` +
        "delete it and create the alert you want instead"
      ));
    }
    const internal = INTERNAL_ALERT_FIELDS.filter(
      (field) => field !== "conditionKind" && b[field] !== undefined
    );
    if (internal.length > 0) {
      return reject(400, bad(
        `${internal.join(", ")} ${internal.length === 1 ? "is" : "are"} maintained by the ` +
        "alert runner and cannot be edited"
      ));
    }

    const known = new Set<string>([
      ...COMMON_EDITABLE_FIELDS,
      ...EDITABLE_CONDITION_FIELDS[row.conditionKind],
      "conditionKind",
    ]);
    // A field that belongs to a DIFFERENT family is refused rather than
    // dropped: silently ignoring `rsiLevel` on a MACD alert is how a UI ends up
    // showing a saved value the server never stored.
    const foreign = Object.keys(b).filter((key) => !known.has(key));
    if (foreign.length > 0) {
      return reject(400, bad(
        `${foreign.join(", ")} ${foreign.length === 1 ? "is" : "are"} not editable on a ` +
        `${row.conditionKind} alert`
      ));
    }

    const patch: maAlertRepo.MaAlertPatch = {};

    if (b.symbol !== undefined) {
      const identity = alertInstrumentIdentity(String(b.symbol));
      if ("error" in identity) return { status: identity.status, body: bad(
        isCanonicalEquityAlertSymbol(String(b.symbol)) ? EQUITY_ALERT_UNAVAILABLE : identity.error) };
      patch.symbol = identity.symbol;
      patch.canonicalInstrumentId = identity.canonicalInstrumentId;
      patch.providerId = identity.providerId;
      patch.priceBasis = identity.priceBasis;
    }
    if (b.timeframe !== undefined) {
      const tf = String(b.timeframe);
      if (!isAlertInterval(tf)) {
        return reject(400, bad(
          isInterval(tf)
            ? `${tf} is a chart resolution but not an alert resolution — see ALERT_INTERVALS`
            : calendarRefusal(tf, "alerts") ?? "invalid timeframe"));
      }
      patch.timeframe = tf;
    }
    if (b.frequency !== undefined) {
      const f = String(b.frequency);
      if (!isAlertFrequency(f)) {
        return reject(400, bad(`frequency must be one of ${ALERT_FREQUENCIES.join(", ")}`));
      }
      patch.frequency = f;
      if (row.conditionKind === "candlestick_pattern" && f !== "once_per_bar_close") {
        return reject(400, bad("candlestick pattern alerts run only once per bar close"));
      }
    }
    if (b.cooldownMin !== undefined) {
      const cooldownMin = Number(b.cooldownMin);
      if (!Number.isInteger(cooldownMin) || cooldownMin < 0) {
        return reject(400, bad("cooldownMin must be a non-negative integer"));
      }
      patch.cooldownMin = cooldownMin;
    }
    if (b.enabled !== undefined) patch.enabled = Boolean(b.enabled);
    if (b.note !== undefined) {
      const note = readNote(b.note);
      if ("error" in note) return reject(400, note);
      patch.note = note.value;
    }

    const merged = mergeConditionRequest(row, b);
    let columns: ReturnType<typeof toColumns> | null = null;
    if (merged) {
      // The runner skips unreadable authoritative lists. Rebuilding a
      // condition from legacy gates (or no gates) would silently re-arm that
      // row with fewer preconditions. Only an explicit list replacement may
      // repair it; note/pause edits above still leave the condition untouched.
      // A stored [] is unreadable too, while a requested [] deliberately
      // removes gates, so that intent must be checked before the round trip.
      if (b.filters === undefined && row.filters != null &&
          parseStoredFilters(row.filters) === null) {
        return reject(400, bad(
          "stored filters cannot be read; replace filters explicitly before editing the condition"
        ));
      }
      const read = readCondition(row.conditionKind, merged);
      if ("error" in read) return reject(400, read);
      const invalid = validateCondition(read.condition);
      if (invalid) return reject(400, bad(invalid));
      columns = toColumns(read.condition);
      // Everything the condition owns is written together, including the
      // columns the edit did not name — they came out of the row itself, so
      // this restates them rather than resetting them.
      const { conditionKind: _kind, ...conditionColumns } = columns;
      Object.assign(patch, conditionColumns);
    }

    // Pattern meaning includes its complete detector profile and timeframe.
    // Refresh the immutable snapshot whenever either can change, and when an
    // operator explicitly re-arms an older row that predates provenance.
    if (row.conditionKind === "candlestick_pattern" && (
      merged !== null ||
      (patch.timeframe !== undefined && patch.timeframe !== row.timeframe) ||
      b.enabled === true
    )) {
      const patternId = (columns?.patternId ?? row.patternId) as string | null;
      if (!patternId) {
        return reject(400, bad("patternId is required to arm this alert"));
      }
      const resolveProfile = deps.resolvePatternProfile ?? patternProfile;
      const profile = await resolveProfile(
        patternId, (patch.timeframe ?? row.timeframe) as Interval,
      );
      if (!profile) {
        return reject(400, bad("patternId is not in the canonical catalog"));
      }
      Object.assign(patch, profile);
    }

    // The cross memory is only cleared when the thing it was recorded against
    // moved. A different symbol or timeframe is a different series; a different
    // reference is a different comparison. A new mode or cadence is neither.
    patch.resetLastSide =
      (patch.symbol !== undefined && patch.symbol !== row.symbol) ||
      (patch.timeframe !== undefined && patch.timeframe !== row.timeframe) ||
      (columns !== null && referenceChanged(row.conditionKind, row, columns));

  return { patch, columns };
}

export interface BulkEditDeps extends AlertPatchDeps {
  updateAlert: (
    id: string, patch: maAlertRepo.MaAlertPatch, userId: string
  ) => Promise<MaAlertRow | null>;
}

/**
 * Edit many alerts with one patch.
 *
 * ── Everything is planned before anything is written ──────────────────────
 *
 * Every selected row goes through `planAlertPatch` — the same function the
 * single-alert route uses, not a second implementation of it — and the first
 * refusal ends the request having written nothing. A partially applied bulk
 * edit is the worst outcome available here: the user cannot see which half
 * landed, and re-sending it is not idempotent for the rows that did.
 *
 * A field belonging to one family is therefore refused on a MIXED selection
 * for free, because `planAlertPatch` already refuses it on the rows that are
 * not that family. The error names the alert, so "which one" is answerable.
 *
 * ── The dry run catches what the schema would catch too late ──────────────
 *
 * Two selected alerts that the patch would make IDENTICAL are rejected here,
 * before the write. That is not hypothetical: it is what happens when the
 * selection holds two alerts differing only by their gates and you give them
 * both the same gates. The post-patch keys come from `alertIdentityKey`, which
 * reads CONFLICT_TARGET — so this check and the unique index it is predicting
 * agree by construction rather than by two people remembering the same list.
 *
 * ── Gates replace, they do not merge ──────────────────────────────────────
 *
 * `filters` sent here replaces each alert's gates outright. "Add this gate to
 * whatever each alert already has" cannot be SHOWN honestly for a selection
 * whose alerts carry different gates, so it is not offered.
 */
export function bulkEditHandler(deps: BulkEditDeps = {
  getAlert: maAlertRepo.getAlert,
  updateAlert: maAlertRepo.updateAlert,
  resolvePatternProfile: patternProfile,
}) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (!Array.isArray(body.ids)) {
      return reply.code(400).send(bad("ids must be a non-empty array"));
    }
    const rawIds = body.ids;
    if (rawIds.length === 0) return reply.code(400).send(bad("ids must not be empty"));
    if (rawIds.length > MAX_BULK_ALERTS) {
      return reply.code(400).send(bad(
        `at most ${MAX_BULK_ALERTS} alerts may be edited at once`
      ));
    }
    if (rawIds.some((id) => typeof id !== "string" || !UUID.test(id))) {
      return reply.code(400).send(bad("every id must be a UUID"));
    }
    const ids = [...new Set(rawIds as string[])];

    const patchBody = body.patch;
    if (typeof patchBody !== "object" || patchBody === null || Array.isArray(patchBody)) {
      return reply.code(400).send(bad("patch must be an object"));
    }
    const b = patchBody as Record<string, unknown>;
    if (Object.keys(b).length === 0) {
      return reply.code(400).send(bad("patch must name at least one field to change"));
    }

    const rows: MaAlertRow[] = [];
    const missingIds: string[] = [];
    for (const id of ids) {
      const row = await deps.getAlert(id, userIdOf(req));
      if (row) rows.push(row); else missingIds.push(id);
    }
    if (missingIds.length > 0) {
      return reply.code(409).send({
        error: "one or more alerts no longer exist in the current admin scope",
        missingIds,
      });
    }

    // ── plan every row, write none yet ──
    const planned: { row: MaAlertRow; patch: maAlertRepo.MaAlertPatch }[] = [];
    for (const row of rows) {
      const plan = await planAlertPatch(row, b, deps);
      if ("status" in plan) {
        return reply.code(plan.status).send(bad(
          `${row.symbol} ${row.timeframe} (${row.conditionKind}): ${plan.body.error}`
        ));
      }
      planned.push({ row, patch: plan.patch });
    }

    // ── would the patch make two of them the same alert? ──
    const seen = new Map<string, MaAlertRow>();
    for (const { row, patch } of planned) {
      const after = { ...row, ...patch } as unknown as Record<string, unknown>;
      const key = maAlertRepo.alertIdentityKey(row.conditionKind, after);
      const clash = seen.get(key);
      if (clash) {
        return reply.code(409).send(bad(
          `this edit would make two selected alerts identical ` +
          `(${clash.symbol} ${clash.timeframe} and ${row.symbol} ${row.timeframe}), ` +
          "and only one of them can exist"
        ));
      }
      seen.set(key, row);
    }

    const updated: MaAlertRow[] = [];
    for (const { row, patch } of planned) {
      try {
        const next = await deps.updateAlert(row.id, patch, userIdOf(req));
        if (next) updated.push(next);
      } catch (error) {
        if (error instanceof AlertConflictError) {
          return reply.code(409).send(bad(
            `${row.symbol} ${row.timeframe}: ${error.message}`
          ));
        }
        throw error;
      }
    }
    return { updated, missingIds: [] as string[] };
  };
}

/**
 * Edit one alert in place.
 *
 * ── Why this is one endpoint and not two ───────────────────────────────────
 *
 * A body that names no condition field — `{ enabled: false }`, the pause
 * button — takes the narrow path and writes only what it named. A body that
 * names any condition field is re-read through the SAME functions creation
 * uses: the row is turned back into the request it would have been created
 * from, the client's keys are overlaid, and the result goes through
 * `readCondition` → `validateCondition` → `toColumns`. That is what makes an
 * edit unable to store a configuration the create route would have refused,
 * and what stops an unmentioned field being reset to a default.
 *
 * The alert's FAMILY is fixed, and its runtime and delivery state belong to the
 * runner — both are refused rather than ignored, because a UI that believes it
 * changed one of them is worse off than one told it cannot.
 *
 * Exported with injectable dependencies so the whole accept/reject matrix is
 * testable without a database.
 */
export function alertPatchHandler(deps: AlertPatchDeps = {
  getAlert: maAlertRepo.getAlert,
  updateAlert: maAlertRepo.updateAlert,
  resolvePatternProfile: patternProfile,
}) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) return reply.code(400).send(bad("id must be a UUID"));
    const b = { ...((req.body ?? {}) as Record<string, unknown>) };
    // An AI connection (MCP-03) edits only at the revision it read.
    let baseRevision: string | undefined;
    if (req.aiToken) {
      baseRevision = baseRevisionOf(b.baseRevision);
      if (baseRevision === undefined) return reply.code(400).send(bad(NEEDS_BASE_REVISION));
      delete b.baseRevision;
    }

    const row = await deps.getAlert(id, userIdOf(req));
    if (!row) return reply.code(404).send(bad("alert not found"));

    const plan = await planAlertPatch(row, b, deps);
    if ("status" in plan) return reply.code(plan.status).send(plan.body);
    const { patch } = plan;

    if (baseRevision !== undefined) {
      const userId = userIdOf(req);
      let result;
      try {
        result = await authorizeMutation(req, reply,
          (sql) => maAlertRepo.updateAlertAtRevision(sql, id, patch, userId, baseRevision!));
      } catch (error) {
        if (error instanceof AlertConflictError) return reply.code(409).send(bad(error.message));
        throw error;
      }
      if ("denied" in result) return result.denied;
      if (result.value === "stale") return reply.code(409).send(bad("The alert changed since it was read."));
      if (!result.value) return reply.code(404).send(bad("alert not found"));
      return { ...result.value, warning: isIntrabar(result.value.frequency) ? INTRABAR_WARNING : null };
    }

    let updated: MaAlertRow | null;
    try {
      updated = await deps.updateAlert(id, patch, userIdOf(req));
    } catch (error) {
      if (error instanceof AlertConflictError) {
        return reply.code(409).send(bad(error.message));
      }
      throw error;
    }
    if (!updated) return reply.code(404).send(bad("alert not found"));
    return { ...updated, warning: isIntrabar(updated.frequency) ? INTRABAR_WARNING : null };
  };
}

/**
 * The longest note that can ride along in a notification.
 *
 * A Web Push payload is capped at 4 KB and a phone renders roughly two lines,
 * so the limit is about what a reader can actually see rather than about
 * storage. Mirrored by `ma_alerts_note_len_ck`, so a client that bypasses this
 * route meets the same rule instead of a 500.
 */
const NOTE_MAX_LENGTH = 280;

/**
 * The user's own reason for arming an alert.
 *
 * Trimmed, and an all-whitespace note becomes null rather than an empty string:
 * the notification formatter would otherwise append a bare separator to the
 * body for a note that says nothing.
 */
function readNote(value: unknown): { value: string | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  const note = String(value).trim();
  if (note.length === 0) return { value: null };
  if (note.length > NOTE_MAX_LENGTH) {
    return { error: `note must be ${NOTE_MAX_LENGTH} characters or fewer` };
  }
  return { value: note };
}

export async function maAlertRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Vocabulary for the alert dialog, so the UI never hardcodes it — including
   * the intrabar warning, which is served from the same constant the runner's
   * behaviour is defined by rather than retyped as UI copy.
   */
  app.get("/api/ma-alerts/options", async () => ({
    maTypes: MA_TYPES,
    maLengths: MA_LENGTHS,
    modes: MA_ALERT_MODES,
    conditionKinds: CONDITION_KINDS,
    priceDirections: PRICE_DIRECTIONS,
    noteMaxLength: NOTE_MAX_LENGTH,
    defaultFrequency: DEFAULT_ALERT_FREQUENCY,
    intrabarWarning: INTRABAR_WARNING,
    frequencies: ALERT_FREQUENCIES.map((f) => ({
      value: f,
      label: describeFrequency(f),
      explanation: explainFrequency(f),
      intrabar: isIntrabar(f),
      warning: isIntrabar(f) ? INTRABAR_WARNING : null,
    })),
    /*
     * C-03: whether anything on this install will ever evaluate what the
     * dialogs save. Read per request, from the same predicate the start-up
     * gate uses, so the dialogs and /alerts cannot say "armed" about alerts
     * an evaluator-less install merely stores. Creation stays allowed: a
     * saved alert runs as soon as the evaluator is turned on.
     */
    evaluation: alertEvaluation(),
  }));

  app.get("/api/ma-alerts", async (req) => {
    const q = req.query as { symbol?: string; timeframe?: string; enabled?: string };
    // Do not imply the Binance websocket runner monitors an equity calendar.
    if (q.symbol && isCanonicalEquityAlertSymbol(q.symbol)) return [];
    const requested = q.symbol ? alertInstrumentIdentity(q.symbol) : null;
    if (requested && "error" in requested) return [];
    return maAlertRepo.listAlerts({
      userId: userIdOf(req),
      symbol: requested && !("error" in requested) ? requested.symbol : undefined,
      timeframe: q.timeframe && isInterval(q.timeframe) ? q.timeframe : undefined,
      activeOnly: q.enabled === "true",
    });
  });

  app.get("/api/ma-alerts/events", async (req) => {
    const { limit, symbol, timeframe } = req.query as {
      limit?: string; symbol?: string; timeframe?: string;
    };
    /*
     * `symbol` and `timeframe` together scope this to one chart.
     *
     * Both or neither: a symbol without a timeframe would return a 1h alert's
     * events to a 1m chart, and the caller that wants everything is the alerts
     * page, which wants exactly that. The chart passes both, so "the newest
     * 200 for this chart" is true — without it, a user with busy alerts
     * elsewhere pushed this chart's events out of the window and the chart
     * concluded that none had fired.
     */
    const requested = symbol ? alertInstrumentIdentity(String(symbol)) : null;
    const scope = symbol && timeframe && requested && !("error" in requested)
      ? { symbol: requested.symbol, timeframe: String(timeframe) }
      : undefined;
    if (symbol && timeframe && (!requested || "error" in requested)) return [];
    return maAlertRepo.listEvents(userIdOf(req), Number(limit ?? 100) || 100, scope);
  });

  app.post("/api/ma-alerts", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const identity = alertInstrumentIdentity(String(b?.symbol ?? ""));
    if ("error" in identity) return reply.code(identity.status).send(bad(
      isCanonicalEquityAlertSymbol(String(b.symbol ?? "")) ? EQUITY_ALERT_UNAVAILABLE : identity.error));
    const symbol = identity.symbol;

    const timeframe = String(b?.timeframe ?? "");
    if (!isAlertInterval(timeframe)) {
      /*
       * An alert on a resolution the runner cannot evaluate is refused here
       * rather than stored. The alternative — accept it and evaluate something
       * near it — is the silent identity change the resolution work exists to
       * prevent: an alert labelled 45m that actually fires on 1h bars is worse
       * than an alert that could not be armed.
       */
      return reply.code(400).send(bad(
        isInterval(timeframe)
          ? `${timeframe} is a chart resolution but not an alert resolution`
          : calendarRefusal(timeframe, "alerts") ?? "timeframe is not a supported interval"));
    }

    // No `conditionKind` means a moving-average alert: the shape every client
    // written before price alerts existed still sends.
    const kind = b.conditionKind === undefined ? "ma" : String(b.conditionKind);
    if (!isConditionKind(kind)) {
      return reply.code(400).send(bad(`conditionKind must be one of ${CONDITION_KINDS.join(", ")}`));
    }

    const frequency = b.frequency === undefined ? DEFAULT_ALERT_FREQUENCY : String(b.frequency);
    if (!isAlertFrequency(frequency)) {
      return reply.code(400).send(bad(`frequency must be one of ${ALERT_FREQUENCIES.join(", ")}`));
    }
    if (kind === "candlestick_pattern" && frequency !== "once_per_bar_close") {
      return reply.code(400).send(bad("candlestick pattern alerts run only once per bar close"));
    }

    const read = readCondition(kind, b);
    if ("error" in read) return reply.code(400).send(read);
    const invalid = validateCondition(read.condition);
    if (invalid) return reply.code(400).send(bad(invalid));
    if (read.condition.kind === "candlestick_pattern") {
      const patternId = read.condition.patternId;
      const profile = await patternProfile(patternId, timeframe);
      if (!profile) {
        return reply.code(400).send(bad("patternId is not in the canonical catalog"));
      }
      Object.assign(b, profile);
    }

    const cooldownMin = b.cooldownMin === undefined ? 60 : Number(b.cooldownMin);
    if (!Number.isInteger(cooldownMin) || cooldownMin < 0) {
      return reply.code(400).send(bad("cooldownMin must be a non-negative integer"));
    }

    const note = readNote(b.note);
    if ("error" in note) return reply.code(400).send(note);

    const input: maAlertRepo.MaAlertInput = {
      userId: userIdOf(req),
      symbol, timeframe, frequency, cooldownMin,
      canonicalInstrumentId: identity.canonicalInstrumentId,
      providerId: identity.providerId,
      priceBasis: identity.priceBasis,
      ...toColumns(read.condition),
      patternDetectorId: b.patternDetectorId as string | undefined,
      patternDetectorVersion: b.patternDetectorVersion as string | undefined,
      patternSettingsHash: b.patternSettingsHash as string | undefined,
      patternSettings: b.patternSettings as Record<string, unknown> | undefined,
      enabled: b.enabled === undefined ? true : Boolean(b.enabled),
      note: note.value,
    };
    let row: MaAlertRow;
    if (req.aiToken) {
      // An AI connection (MCP-03) only creates: re-arming an identical alert
      // would reset its history, so that is a 409. Re-authorised at commit.
      const result = await authorizeMutation(req, reply,
        (sql) => maAlertRepo.upsertAlert(input, { createOnly: true, sql }));
      if ("denied" in result) return result.denied;
      if (!result.value) return reply.code(409).send(bad("An alert on exactly this condition already exists."));
      row = result.value;
    } else {
      row = await maAlertRepo.upsertAlert(input);
    }
    return reply.code(201).send({
      ...row,
      // The UI must show this beside an intrabar alert; serving it with the row
      // means it cannot be forgotten in one of the places alerts are listed.
      warning: isIntrabar(row.frequency) ? INTRABAR_WARNING : null,
    });
  });

  app.post("/api/ma-alerts/bulk", bulkAlertHandler());
  app.post("/api/ma-alerts/bulk-edit", bulkEditHandler());

  app.patch("/api/ma-alerts/:id", alertPatchHandler());

  app.delete("/api/ma-alerts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (req.aiToken) {
      // An AI connection (MCP-03) deletes only the revision it read: ?baseRevision=N.
      if (!UUID.test(id)) return reply.code(404).send(bad("alert not found"));
      const baseRevision = baseRevisionOf((req.query as { baseRevision?: unknown } | undefined)?.baseRevision);
      if (baseRevision === undefined) return reply.code(400).send(bad(NEEDS_BASE_REVISION));
      const userId = userIdOf(req);
      const result = await authorizeMutation(req, reply,
        (sql) => maAlertRepo.deleteAlertAtRevision(sql, id, userId, baseRevision));
      if ("denied" in result) return result.denied;
      if (result.value === "stale") return reply.code(409).send(bad("The alert changed since it was read."));
      if (!result.value) return reply.code(404).send(bad("alert not found"));
      return reply.code(204).send();
    }
    const ok = await maAlertRepo.deleteAlert(id, userIdOf(req));
    if (!ok) return reply.code(404).send(bad("alert not found"));
    return reply.code(204).send();
  });
}
