import { pool, query } from "../db/pool";
import type { Interval } from "../types/market";
import type {
  BulkAlertAction, ConditionKind, MaAlertEventRow, MaAlertMode, MaAlertRow, MaType,
  PriceDirection, SrSide, StAtrMethod,
} from "../types/maAlerts";
import type { AlertFrequency } from "../alerts/alertFrequency";
import { canonicalizeLegacySpotSymbol } from "../market/model";

interface DbAlert {
  id: string;
  user_id: string;
  symbol: string;
  canonical_instrument_id?: string | null;
  provider_id?: string | null;
  price_basis?: "last" | "bid" | "ask" | "mid" | "mark" | "index" | null;
  timeframe: Interval;
  condition_kind: ConditionKind;
  ma_type: MaType | null;
  ma_length: number | null;
  mode: MaAlertMode | null;
  ma2_type: MaType | null;
  ma2_length: number | null;
  target_price: string | number | null;
  price_direction: PriceDirection | null;
  pattern_id: string | null;
  fib_deviation: string | number | null;
  fib_depth: number | null;
  fib_reverse: boolean | null;
  fib_level: string | number | null;
  msb_zigzag_length?: number | null;
  msb_fib_factor?: string | number | null;
  ob_zone?: string | null;
  ls_length?: number | null;
  ls_area?: string | null;
  ls_side?: string | null;
  pattern_detector_id: string | null;
  pattern_detector_version: string | null;
  pattern_settings_hash: string | null;
  pattern_settings: Record<string, unknown> | null;
  sr_side: SrSide | null;
  sr_pivot_length: number | null;
  sr_invalidation: string | null;
  pivot_type: string | null;
  pivot_level_name: string | null;
  pivot_anchor: string | null;
  rsi_length: number | null;
  rsi_level: string | number | null;
  rsi_ma_length: number | null;
  macd_fast: number | null;
  macd_slow: number | null;
  macd_signal: number | null;
  st_period: number | null;
  st_multiplier: string | number | null;
  st_atr_method: string | null;
  bb_length: number | null;
  bb_mult: string | number | null;
  bb_band: string | null;
  bb_ma_type: MaType | null;
  stoch_k_length: number | null;
  stoch_k_smooth: number | null;
  stoch_d_smooth: number | null;
  stoch_level: string | number | null;
  adx_di_length: number | null;
  adx_smoothing: number | null;
  adx_level: string | number | null;
  indicator_target: string | null;
  filters: unknown;
  filter_rsi_length: number | null;
  filter_rsi_level: string | number | null;
  filter_rsi_side: string | null;
  filter_ma_type: MaType | null;
  filter_ma_length: number | null;
  filter_ma_side: string | null;
  filter_st_period: number | null;
  filter_st_multiplier: string | number | null;
  filter_st_atr_method: string | null;
  filter_st_side: string | null;
  near_min_pct: string | number;
  near_max_pct: string | number;
  enabled: boolean;
  frequency: AlertFrequency;
  cooldown_min: number;
  note: string | null;
  last_side: "above" | "below" | null;
  last_fired_at: Date | null;
  last_fired_bar_time: Date | null;
  last_bar_time: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  revision?: string | number;
}

// pg returns numeric as string to preserve precision; these are display-scale
// percentages, so Number() is safe and keeps the API shape numeric.
const num = (v: string | number): number => (typeof v === "number" ? v : Number(v));
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function toRow(r: DbAlert): MaAlertRow {
  return {
    id: r.id,
    userId: r.user_id,
    symbol: r.symbol,
    canonicalInstrumentId: r.canonical_instrument_id ?? null,
    providerId: r.provider_id ?? null,
    priceBasis: r.price_basis ?? null,
    timeframe: r.timeframe,
    conditionKind: r.condition_kind,
    maType: r.ma_type,
    maLength: r.ma_length,
    mode: r.mode,
    ma2Type: r.ma2_type,
    ma2Length: r.ma2_length,
    targetPrice: r.target_price === null ? null : num(r.target_price),
    priceDirection: r.price_direction,
    patternId: r.pattern_id,
    fibDeviation: r.fib_deviation == null ? null : num(r.fib_deviation),
    fibDepth: r.fib_depth ?? null,
    fibReverse: r.fib_reverse ?? null,
    fibLevel: r.fib_level == null ? null : num(r.fib_level),
    msbZigzagLength: r.msb_zigzag_length ?? null,
    msbFibFactor: r.msb_fib_factor == null ? null : num(r.msb_fib_factor),
    obZone: r.ob_zone ?? null,
    lsLength: r.ls_length ?? null,
    lsArea: r.ls_area ?? null,
    lsSide: r.ls_side ?? null,
    patternDetectorId: r.pattern_detector_id,
    patternDetectorVersion: r.pattern_detector_version,
    patternSettingsHash: r.pattern_settings_hash,
    patternSettings: r.pattern_settings,
    rsiLength: r.rsi_length,
    rsiLevel: r.rsi_level === null ? null : num(r.rsi_level),
    rsiMaLength: r.rsi_ma_length,
    macdFast: r.macd_fast,
    macdSlow: r.macd_slow,
    macdSignal: r.macd_signal,
    stPeriod: r.st_period,
    stMultiplier: r.st_multiplier === null ? null : num(r.st_multiplier),
    stAtrMethod: r.st_atr_method,
    bbLength: r.bb_length,
    bbMult: r.bb_mult === null ? null : num(r.bb_mult),
    bbBand: r.bb_band,
    bbMaType: r.bb_ma_type,
    stochKLength: r.stoch_k_length,
    stochKSmooth: r.stoch_k_smooth,
    stochDSmooth: r.stoch_d_smooth,
    stochLevel: r.stoch_level === null ? null : num(r.stoch_level),
    adxDiLength: r.adx_di_length,
    adxSmoothing: r.adx_smoothing,
    adxLevel: r.adx_level === null ? null : num(r.adx_level),
    indicatorTarget: r.indicator_target,
    filters: r.filters ?? null,
    filterRsiLength: r.filter_rsi_length,
    filterRsiLevel: r.filter_rsi_level === null ? null : num(r.filter_rsi_level),
    filterRsiSide: r.filter_rsi_side,
    filterMaType: r.filter_ma_type,
    filterMaLength: r.filter_ma_length,
    filterMaSide: r.filter_ma_side,
    filterStPeriod: r.filter_st_period,
    filterStMultiplier:
      r.filter_st_multiplier === null ? null : num(r.filter_st_multiplier),
    filterStAtrMethod: r.filter_st_atr_method,
    filterStSide: r.filter_st_side,
    srSide: r.sr_side,
    srPivotLength: r.sr_pivot_length,
    srInvalidation: r.sr_invalidation,
    pivotType: r.pivot_type,
    pivotLevelName: r.pivot_level_name,
    pivotAnchor: r.pivot_anchor,
    nearMinPct: num(r.near_min_pct),
    nearMaxPct: num(r.near_max_pct),
    enabled: r.enabled,
    frequency: r.frequency,
    cooldownMin: r.cooldown_min,
    note: r.note,
    lastSide: r.last_side,
    lastFiredAt: iso(r.last_fired_at),
    lastFiredBarTime: iso(r.last_fired_bar_time),
    lastBarTime: iso(r.last_bar_time),
    completedAt: iso(r.completed_at),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    revision: String(r.revision ?? "1"),
  };
}

export interface MaAlertInput {
  /** The account that owns the alert; its notifications go to their devices only. */
  userId: string;
  symbol: string;
  canonicalInstrumentId?: string | null;
  providerId?: string | null;
  priceBasis?: "last" | "bid" | "ask" | "mid" | "mark" | "index" | null;
  timeframe: Interval;
  conditionKind?: ConditionKind;
  maType?: MaType | null;
  maLength?: number | null;
  mode?: MaAlertMode | null;
  ma2Type?: MaType | null;
  ma2Length?: number | null;
  targetPrice?: number | null;
  priceDirection?: PriceDirection | null;
  patternId?: string | null;
  patternDetectorId?: string | null;
  patternDetectorVersion?: string | null;
  patternSettingsHash?: string | null;
  patternSettings?: Record<string, unknown> | null;
  fibDeviation?: number | null;
  fibDepth?: number | null;
  fibReverse?: boolean | null;
  fibLevel?: number | null;
  msbZigzagLength?: number | null;
  msbFibFactor?: number | null;
  obZone?: string | null;
  lsLength?: number | null;
  lsArea?: string | null;
  lsSide?: string | null;
  nearMinPct?: number;
  nearMaxPct?: number;
  enabled?: boolean;
  frequency?: AlertFrequency;
  cooldownMin?: number;
  note?: string | null;
  srSide?: SrSide | null;
  srPivotLength?: number | null;
  srInvalidation?: string | null;
  pivotType?: string | null;
  pivotLevelName?: string | null;
  pivotAnchor?: string | null;
  rsiLength?: number | null;
  rsiLevel?: number | null;
  rsiMaLength?: number | null;
  macdFast?: number | null;
  macdSlow?: number | null;
  macdSignal?: number | null;
  stPeriod?: number | null;
  stMultiplier?: number | null;
  stAtrMethod?: StAtrMethod | null;
  indicatorTarget?: string | null;
  filters?: unknown;
  filterRsiLength?: number | null;
  filterRsiLevel?: number | null;
  filterRsiSide?: string | null;
  filterMaType?: MaType | null;
  filterMaLength?: number | null;
  filterMaSide?: string | null;
  filterStPeriod?: number | null;
  filterStMultiplier?: number | null;
  filterStAtrMethod?: StAtrMethod | null;
  filterStSide?: string | null;
  bbLength?: number | null;
  bbMult?: number | null;
  bbBand?: string | null;
  bbMaType?: MaType | null;
  stochKLength?: number | null;
  stochKSmooth?: number | null;
  stochDSmooth?: number | null;
  stochLevel?: number | null;
  adxDiLength?: number | null;
  adxSmoothing?: number | null;
  adxLevel?: number | null;
}

/**
 * The unique index that governs "the same alert" for each condition kind.
 *
 * ── Why `filters` is part of every key ────────────────────────────────────
 *
 * Before gates existed, the condition alone identified an alert. It does not
 * any more: "a 15m BTCUSDT support alert gated on the 1h MACD" and "the same
 * alert gated on the 4h RSI" are two different questions, and keying on the
 * condition alone rejected the second as a duplicate of the first.
 *
 * `NULLS NOT DISTINCT` keeps the older guarantee intact underneath: two
 * UNGATED alerts both carry `filters = NULL`, and under the default rule two
 * NULLs never conflict — so without it the index would stop matching and
 * re-arming an ungated alert would insert a duplicate instead of updating it.
 *
 * ── This list is load-bearing, not documentation ──────────────────────────
 *
 * Postgres infers the ON CONFLICT arbiter FROM THE COLUMN LIST, with no
 * fallback: if these columns do not name a real unique index, every insert of
 * that kind fails with 42P10. `conflictTargets.test.ts` reads migration 045
 * and compares the two lists for exactly that reason — SQL-only tests do not
 * catch it, because the drift is between the SQL and this file.
 */
const CONFLICT_TARGET: Record<ConditionKind, string> = {
  candlestick_pattern:
    "(user_id, symbol, timeframe, pattern_id, filters) WHERE condition_kind = 'candlestick_pattern'",
  // Every input moves the level, so every input is part of what "the same
  // alert" means — a 0.5 and a 0.618 alert on one coin are two alerts.
  fib_level:
    "(user_id, symbol, timeframe, fib_deviation, fib_depth, fib_reverse, fib_level, mode, filters)" +
    " WHERE condition_kind = 'fib_level'",
  ma: "(user_id, symbol, timeframe, ma_type, ma_length, mode, filters) WHERE condition_kind = 'ma'",
  msb:
    "(user_id, symbol, timeframe, msb_zigzag_length, msb_fib_factor, mode, filters)" +
    " WHERE condition_kind = 'msb'",
  order_block:
    "(user_id, symbol, timeframe, msb_zigzag_length, msb_fib_factor, ob_zone, filters)" +
    " WHERE condition_kind = 'order_block'",
  liquidity_swing:
    "(user_id, symbol, timeframe, ls_length, ls_area, ls_side, mode, filters)" +
    " WHERE condition_kind = 'liquidity_swing'",
  price: "(user_id, symbol, timeframe, target_price, price_direction, filters) WHERE condition_kind = 'price'",
  ma_vs_ma:
    "(user_id, symbol, timeframe, ma_type, ma_length, ma2_type, ma2_length, mode, filters)" +
    " WHERE condition_kind = 'ma_vs_ma'",
  sr_zone: "(user_id, symbol, timeframe, sr_side, mode, filters) WHERE condition_kind = 'sr_zone'",
  pivot_level:
    "(user_id, symbol, timeframe, pivot_type, pivot_level_name, pivot_anchor, mode, filters)" +
    " WHERE condition_kind = 'pivot_level'",
  rsi:
    "(user_id, symbol, timeframe, rsi_length, indicator_target, rsi_level, rsi_ma_length, mode, filters)" +
    " WHERE condition_kind = 'rsi'",
  macd:
    "(user_id, symbol, timeframe, macd_fast, macd_slow, macd_signal, indicator_target, mode, filters)" +
    " WHERE condition_kind = 'macd'",
  // The two inputs are part of the key: Supertrend 10/3 and 14/2 flip on
  // different bars, so they are different alerts rather than one being an edit
  // of the other.
  supertrend:
    "(user_id, symbol, timeframe, st_period, st_multiplier, st_atr_method, mode, filters)" +
    " WHERE condition_kind = 'supertrend'",
  // Every band input is part of the key: an upper-band touch and a lower-band
  // touch are two alerts, and a 20/2 band and a 20/3 band are two lines.
  bollinger:
    "(user_id, symbol, timeframe, bb_length, bb_mult, bb_band, bb_ma_type, mode, filters)" +
    " WHERE condition_kind = 'bollinger'",
  stochastic:
    "(user_id, symbol, timeframe, stoch_k_length, stoch_k_smooth, stoch_d_smooth," +
    " indicator_target, stoch_level, mode, filters) WHERE condition_kind = 'stochastic'",
  adx:
    "(user_id, symbol, timeframe, adx_di_length, adx_smoothing, adx_level, mode, filters)" +
    " WHERE condition_kind = 'adx'",
};

/**
 * Upsert on whatever identifies "the same alert" for this kind. Arming the same
 * line, or the same price, twice edits the existing alert rather than creating a
 * duplicate that would double-notify.
 *
 * Re-arming also CLEARS the completion and firing state: a user who re-arms a
 * spent once_only alert means "watch this again", and leaving `completed_at` set
 * would hand them an alert that looks armed and can never fire.
 */
/**
 * The conflict targets, exposed for `conflictTargets.test.ts`.
 *
 * Not for production use: the upsert reads `CONFLICT_TARGET` directly. This
 * exists so the test compares the SAME object the query builds from, rather
 * than a copy that could drift from it independently.
 */
/**
 * What the database will consider "the same alert" for this row.
 *
 * Derived from CONFLICT_TARGET itself rather than from a second list of key
 * fields, so a bulk edit's dry run and the unique index it is predicting can
 * never disagree about what a duplicate is. Adding a column to the key
 * automatically adds it here.
 */
export function alertIdentityKey(
  kind: ConditionKind, row: Record<string, unknown>
): string {
  const columns = /^\((.*?)\)/.exec(CONFLICT_TARGET[kind].trim());
  if (!columns) throw new Error(`conflict target for ${kind} is not in the expected shape`);
  const camel = (c: string): string => c.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
  return JSON.stringify(
    columns[1]!.split(",").map((c) => row[camel(c.trim())] ?? null)
  );
}

export const CONFLICT_TARGETS_FOR_TEST: Readonly<Record<string, string>> = CONFLICT_TARGET;

/**
 * Create an alert, or (the browser's contract) re-arm the identical one.
 * `createOnly` (an AI connection, MCP-03) never touches an existing alert:
 * the answer is null when an identical one already exists.
 */
export async function upsertAlert(input: MaAlertInput): Promise<MaAlertRow>;
export async function upsertAlert(input: MaAlertInput, opts: { createOnly: true; sql?: typeof query }): Promise<MaAlertRow | null>;
export async function upsertAlert(
  input: MaAlertInput, opts: { createOnly?: boolean; sql?: typeof query } = {},
): Promise<MaAlertRow | null> {
  const sql = opts.sql ?? query;
  const kind = input.conditionKind ?? "ma";
  // Internal seed/import callers historically supplied only the runner symbol.
  // Derive its canonical envelope here too, so an upsert cannot erase identity
  // that an HTTP-created alert already carries.
  const canonicalInstrumentId = input.canonicalInstrumentId ?? canonicalizeLegacySpotSymbol(input.symbol);
  const providerId = input.providerId ?? (canonicalInstrumentId?.startsWith("instrument:v1:BINANCE:spot:")
    ? "binance-spot" : null);
  const { rows } = await sql<DbAlert>(
    `INSERT INTO ma_alerts
       (symbol, timeframe, condition_kind, ma_type, ma_length, mode,
        ma2_type, ma2_length, target_price, price_direction,
        near_min_pct, near_max_pct, enabled, frequency, cooldown_min, note,
        sr_side, sr_pivot_length, sr_invalidation,
        pivot_type, pivot_level_name, pivot_anchor,
        rsi_length, rsi_level, rsi_ma_length,
        macd_fast, macd_slow, macd_signal, indicator_target,
        st_period, st_multiplier, st_atr_method,
        bb_length, bb_mult, bb_band, bb_ma_type,
        stoch_k_length, stoch_k_smooth, stoch_d_smooth, stoch_level,
        adx_di_length, adx_smoothing, adx_level,
        filter_rsi_length, filter_rsi_level, filter_rsi_side,
        filter_ma_type, filter_ma_length, filter_ma_side,
        filter_st_period, filter_st_multiplier, filter_st_atr_method, filter_st_side,
        pattern_id, pattern_detector_id, pattern_detector_version,
        pattern_settings_hash, pattern_settings,
        canonical_instrument_id, provider_id, price_basis,
        filters,
        fib_deviation, fib_depth, fib_reverse, fib_level,
        user_id,
        msb_zigzag_length, msb_fib_factor, ob_zone, ls_length, ls_area, ls_side)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
             $17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,
             $30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,
             $43,$44,$45,$46,$47,$48,$49,$50,$51,$52,$53,$54,$55,$56,$57,$58,$59,$60,$61,$62,
             $63,$64,$65,$66,$67,$68,$69,$70,$71,$72,$73)
     ON CONFLICT ${CONFLICT_TARGET[kind]} ${opts.createOnly ? "DO NOTHING" : `DO UPDATE SET
       near_min_pct        = EXCLUDED.near_min_pct,
       near_max_pct        = EXCLUDED.near_max_pct,
       enabled             = EXCLUDED.enabled,
       frequency           = EXCLUDED.frequency,
       cooldown_min        = EXCLUDED.cooldown_min,
       note                = EXCLUDED.note,
       ma2_type            = EXCLUDED.ma2_type,
       ma2_length          = EXCLUDED.ma2_length,
       sr_side             = EXCLUDED.sr_side,
       sr_pivot_length     = EXCLUDED.sr_pivot_length,
       sr_invalidation     = EXCLUDED.sr_invalidation,
       pivot_type          = EXCLUDED.pivot_type,
       pivot_level_name    = EXCLUDED.pivot_level_name,
       pivot_anchor        = EXCLUDED.pivot_anchor,
       rsi_length          = EXCLUDED.rsi_length,
       rsi_level           = EXCLUDED.rsi_level,
       rsi_ma_length       = EXCLUDED.rsi_ma_length,
       macd_fast           = EXCLUDED.macd_fast,
       macd_slow           = EXCLUDED.macd_slow,
       macd_signal         = EXCLUDED.macd_signal,
       indicator_target    = EXCLUDED.indicator_target,
       st_period           = EXCLUDED.st_period,
       st_multiplier       = EXCLUDED.st_multiplier,
       st_atr_method       = EXCLUDED.st_atr_method,
       bb_length           = EXCLUDED.bb_length,
       bb_mult             = EXCLUDED.bb_mult,
       bb_band             = EXCLUDED.bb_band,
       bb_ma_type          = EXCLUDED.bb_ma_type,
       stoch_k_length      = EXCLUDED.stoch_k_length,
       stoch_k_smooth      = EXCLUDED.stoch_k_smooth,
       stoch_d_smooth      = EXCLUDED.stoch_d_smooth,
       stoch_level         = EXCLUDED.stoch_level,
       adx_di_length       = EXCLUDED.adx_di_length,
       adx_smoothing       = EXCLUDED.adx_smoothing,
       adx_level           = EXCLUDED.adx_level,
       filters             = EXCLUDED.filters,
       filter_rsi_length   = EXCLUDED.filter_rsi_length,
       filter_rsi_level    = EXCLUDED.filter_rsi_level,
       filter_rsi_side     = EXCLUDED.filter_rsi_side,
       filter_ma_type      = EXCLUDED.filter_ma_type,
       filter_ma_length    = EXCLUDED.filter_ma_length,
       filter_ma_side      = EXCLUDED.filter_ma_side,
       filter_st_period    = EXCLUDED.filter_st_period,
       filter_st_multiplier = EXCLUDED.filter_st_multiplier,
       filter_st_atr_method = EXCLUDED.filter_st_atr_method,
       filter_st_side      = EXCLUDED.filter_st_side,
       pattern_id          = EXCLUDED.pattern_id,
       pattern_detector_id = EXCLUDED.pattern_detector_id,
       pattern_detector_version = EXCLUDED.pattern_detector_version,
       pattern_settings_hash = EXCLUDED.pattern_settings_hash,
       pattern_settings    = EXCLUDED.pattern_settings,
       canonical_instrument_id = COALESCE(EXCLUDED.canonical_instrument_id, ma_alerts.canonical_instrument_id),
       provider_id         = COALESCE(EXCLUDED.provider_id, ma_alerts.provider_id),
       price_basis         = EXCLUDED.price_basis,
       completed_at        = NULL,
       last_fired_at       = NULL,
       last_fired_bar_time = NULL,
       updated_at          = now(),
       revision            = ma_alerts.revision + 1`}
     RETURNING *`,
    [
      input.symbol.toUpperCase(), input.timeframe, kind,
      input.maType ?? null, input.maLength ?? null, input.mode ?? null,
      input.ma2Type ?? null, input.ma2Length ?? null,
      input.targetPrice ?? null, input.priceDirection ?? null,
      input.nearMinPct ?? 0.2, input.nearMaxPct ?? 0.5,
      input.enabled ?? true, input.frequency ?? "once_per_bar_close",
      input.cooldownMin ?? 60, input.note ?? null,
      input.srSide ?? null, input.srPivotLength ?? null, input.srInvalidation ?? null,
      input.pivotType ?? null, input.pivotLevelName ?? null, input.pivotAnchor ?? null,
      input.rsiLength ?? null, input.rsiLevel ?? null, input.rsiMaLength ?? null,
      input.macdFast ?? null, input.macdSlow ?? null, input.macdSignal ?? null,
      input.indicatorTarget ?? null,
      input.stPeriod ?? null, input.stMultiplier ?? null, input.stAtrMethod ?? null,
      input.bbLength ?? null, input.bbMult ?? null,
      input.bbBand ?? null, input.bbMaType ?? null,
      input.stochKLength ?? null, input.stochKSmooth ?? null,
      input.stochDSmooth ?? null, input.stochLevel ?? null,
      input.adxDiLength ?? null, input.adxSmoothing ?? null, input.adxLevel ?? null,
      input.filterRsiLength ?? null, input.filterRsiLevel ?? null,
      input.filterRsiSide ?? null,
      input.filterMaType ?? null, input.filterMaLength ?? null,
      input.filterMaSide ?? null,
      input.filterStPeriod ?? null, input.filterStMultiplier ?? null,
      input.filterStAtrMethod ?? null, input.filterStSide ?? null,
      input.patternId ?? null,
      input.patternDetectorId ?? null, input.patternDetectorVersion ?? null,
      input.patternSettingsHash ?? null, input.patternSettings ?? null,
      canonicalInstrumentId, providerId, input.priceBasis ?? "last",
      // JSONB: pg needs the array handed over as JSON text, not as a
      // JS array, which it would otherwise encode as a Postgres array.
      input.filters == null ? null : JSON.stringify(input.filters),
      input.fibDeviation ?? null, input.fibDepth ?? null,
      input.fibReverse ?? null, input.fibLevel ?? null,
      input.userId,
      input.msbZigzagLength ?? null, input.msbFibFactor ?? null, input.obZone ?? null,
      input.lsLength ?? null, input.lsArea ?? null, input.lsSide ?? null,
    ]
  );
  return rows[0] ? toRow(rows[0]) : null;
}

export async function listAlerts(opts: {
  /**
   * Whose alerts. Required, so no caller lists everyone's by forgetting it:
   * `null` is the alert runner, which watches every account's alerts.
   */
  userId: string | null;
  symbol?: string;
  timeframe?: Interval;
  /** Only alerts the runner should be watching: enabled and not yet retired. */
  activeOnly?: boolean;
}): Promise<MaAlertRow[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.userId !== null) { params.push(opts.userId); where.push(`user_id = $${params.length}`); }
  if (opts.symbol) { params.push(opts.symbol.toUpperCase()); where.push(`symbol = $${params.length}`); }
  if (opts.timeframe) { params.push(opts.timeframe); where.push(`timeframe = $${params.length}`); }
  // A spent once_only alert is not something the runner should still subscribe
  // a websocket stream for.
  if (opts.activeOnly) where.push("enabled AND completed_at IS NULL");
  const { rows } = await query<DbAlert>(
    `SELECT * FROM ma_alerts ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY symbol, timeframe, condition_kind, ma_length DESC NULLS LAST, target_price NULLS LAST`,
    params
  );
  return rows.map(toRow);
}

/** One alert, if `userId` owns it (`null`: the runner, any owner). */
export async function getAlert(id: string, userId: string | null): Promise<MaAlertRow | null> {
  const { rows } = await query<DbAlert>(
    "SELECT * FROM ma_alerts WHERE id = $1 AND ($2::uuid IS NULL OR user_id = $2::uuid)", [id, userId]);
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * What an edit may change.
 *
 * `conditionKind` is deliberately absent: an alert's FAMILY is fixed for its
 * lifetime. Turning an RSI alert into a MACD one would keep the id and the
 * event log while making every historical row in that log describe something
 * the alert no longer is, and every unique index in the schema is per-kind, so
 * the "same alert" rule would change underneath a live row.
 */
export type MaAlertPatch = Partial<Omit<MaAlertInput, "conditionKind">> & {
  /**
   * Forget which side of its reference the alert last sat on, so the next
   * evaluation re-seeds instead of comparing against a reference that no longer
   * exists. Set by the API when an edit moves the reference — see
   * `alerts/alertEdit.ts`, and the seeding rule at the top of
   * `alerts/alertConditions.ts`.
   */
  resetLastSide?: boolean;
};

/** Patch key → column, for every field an edit may write. */
const PATCH_COLUMNS: Record<string, string> = {
  symbol: "symbol",
  canonicalInstrumentId: "canonical_instrument_id",
  providerId: "provider_id",
  priceBasis: "price_basis",
  timeframe: "timeframe",
  enabled: "enabled",
  frequency: "frequency",
  cooldownMin: "cooldown_min",
  note: "note",
  patternDetectorId: "pattern_detector_id",
  patternDetectorVersion: "pattern_detector_version",
  patternSettingsHash: "pattern_settings_hash",
  patternSettings: "pattern_settings",
  nearMinPct: "near_min_pct",
  nearMaxPct: "near_max_pct",
  maType: "ma_type",
  maLength: "ma_length",
  mode: "mode",
  ma2Type: "ma2_type",
  ma2Length: "ma2_length",
  targetPrice: "target_price",
  priceDirection: "price_direction",
  patternId: "pattern_id",
  fibDeviation: "fib_deviation",
  fibDepth: "fib_depth",
  fibReverse: "fib_reverse",
  fibLevel: "fib_level",
  msbZigzagLength: "msb_zigzag_length",
  msbFibFactor: "msb_fib_factor",
  obZone: "ob_zone",
  lsLength: "ls_length",
  lsArea: "ls_area",
  lsSide: "ls_side",
  srSide: "sr_side",
  srPivotLength: "sr_pivot_length",
  srInvalidation: "sr_invalidation",
  pivotType: "pivot_type",
  pivotLevelName: "pivot_level_name",
  pivotAnchor: "pivot_anchor",
  rsiLength: "rsi_length",
  rsiLevel: "rsi_level",
  rsiMaLength: "rsi_ma_length",
  macdFast: "macd_fast",
  macdSlow: "macd_slow",
  macdSignal: "macd_signal",
  indicatorTarget: "indicator_target",
  stPeriod: "st_period",
  stMultiplier: "st_multiplier",
  stAtrMethod: "st_atr_method",
  filterRsiLength: "filter_rsi_length",
  filterRsiLevel: "filter_rsi_level",
  filterRsiSide: "filter_rsi_side",
  filterMaType: "filter_ma_type",
  filterMaLength: "filter_ma_length",
  filterMaSide: "filter_ma_side",
  filterStPeriod: "filter_st_period",
  filterStMultiplier: "filter_st_multiplier",
  filterStAtrMethod: "filter_st_atr_method",
  filterStSide: "filter_st_side",
  // C-02: the gate LIST, which is what the reader trusts first. Without it an
  // edit wrote only the legacy flat columns, `conditionFromRow` kept reading the
  // old list, and a gate added, changed or removed in the editor — or by bulk
  // edit — was silently not the rule the alert ran, behind a success toast.
  filters: "filters",
};

/**
 * The columns one patch writes, and their values.
 *
 * Pure, so the mapping — which is where C-02 lived — is tested without a
 * database. `filters` is stored as JSON text, exactly as creation stores it;
 * an empty or null list is NULL (ungated), never `[]`.
 */
export function patchColumns(patch: MaAlertPatch): Record<string, unknown> {
  const cols: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (key === "symbol") cols[column] = String(value).toUpperCase();
    else if (key === "filters") {
      cols[column] = value === null || (Array.isArray(value) && value.length === 0)
        ? null : JSON.stringify(value);
    } else cols[column] = value;
  }
  return cols;
}

/**
 * An edit that would collide with another alert on the same per-kind unique
 * index.
 *
 * Distinguished from a generic failure because the answer is different: the
 * user has not sent something invalid, they have described an alert that
 * already exists, and merging them silently would delete one of the two.
 */
export class AlertConflictError extends Error {
  constructor(message = "another alert already watches exactly this condition") {
    super(message);
    this.name = "AlertConflictError";
  }
}

/**
 * Update one alert in place, keeping its id, its event history and its
 * delivery state.
 *
 * In place rather than delete-and-recreate: the id is the foreign key
 * `ma_alert_events` hangs off, and it is what `once_only` retirement,
 * `last_fired_bar_time` de-duplication and the observability of "has this
 * alert ever reached a phone?" are all recorded against.
 */
export async function updateAlert(
  id: string, patch: MaAlertPatch, userId: string | null,
): Promise<MaAlertRow | null> {
  const cols = patchColumns(patch);
  // Re-enabling a retired once_only alert must actually re-arm it. Otherwise the
  // UI shows an enabled alert that can never fire.
  if (patch.enabled === true) cols.completed_at = null;
  if (patch.resetLastSide) cols.last_side = null;
  const keys = Object.keys(cols);
  if (keys.length === 0) return getAlert(id, userId);
  const sets = keys.map((k, i) => `${k} = $${i + 3}`);
  try {
    const { rows } = await query<DbAlert>(
      `UPDATE ma_alerts SET ${sets.join(", ")}, updated_at = now(), revision = revision + 1
       WHERE id = $1 AND ($2::uuid IS NULL OR user_id = $2::uuid) RETURNING *`,
      [id, userId, ...keys.map((k) => cols[k])]
    );
    return rows[0] ? toRow(rows[0]) : null;
  } catch (error) {
    // 23505 = unique_violation: the edited configuration is already armed on
    // another row.
    if ((error as { code?: string }).code === "23505") throw new AlertConflictError();
    throw error;
  }
}

/**
 * An AI connection's edit (MCP-03): applies only if the account's alert is
 * still at `baseRevision`. `"stale"` when it exists at another revision, null
 * when this account has no such alert. Runs on the caller's transaction.
 */
export async function updateAlertAtRevision(
  sql: typeof query, id: string, patch: MaAlertPatch, userId: string, baseRevision: string,
): Promise<MaAlertRow | null | "stale"> {
  const cols = patchColumns(patch);
  if (patch.enabled === true) cols.completed_at = null;
  if (patch.resetLastSide) cols.last_side = null;
  const keys = Object.keys(cols);
  const sets = keys.map((k, i) => `${k} = $${i + 4}`);
  try {
    const { rows } = await sql<DbAlert>(
      `UPDATE ma_alerts SET ${[...sets, "updated_at = now()", "revision = revision + 1"].join(", ")}
       WHERE id = $1 AND user_id = $2::uuid AND revision = $3::bigint RETURNING *`,
      [id, userId, baseRevision, ...keys.map((k) => cols[k])]
    );
    if (rows[0]) return toRow(rows[0]);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new AlertConflictError();
    throw error;
  }
  const { rows } = await sql("SELECT 1 FROM ma_alerts WHERE id = $1 AND user_id = $2", [id, userId]);
  return rows[0] ? "stale" : null;
}

/** Delete at a revision (an AI connection, MCP-03): as `updateAlertAtRevision`. */
export async function deleteAlertAtRevision(
  sql: typeof query, id: string, userId: string, baseRevision: string,
): Promise<boolean | "stale"> {
  const { rowCount } = await sql(
    "DELETE FROM ma_alerts WHERE id = $1 AND user_id = $2 AND revision = $3::bigint", [id, userId, baseRevision]);
  if ((rowCount ?? 0) > 0) return true;
  const { rows } = await sql("SELECT 1 FROM ma_alerts WHERE id = $1 AND user_id = $2", [id, userId]);
  return rows[0] ? "stale" : false;
}

export async function deleteAlert(id: string, userId: string): Promise<boolean> {
  const { rowCount } = await query(
    "DELETE FROM ma_alerts WHERE id = $1 AND user_id = $2", [id, userId]);
  return (rowCount ?? 0) > 0;
}

export interface BulkAlertResult {
  action: BulkAlertAction;
  requested: number;
  affected: number;
  missingIds: string[];
}

/**
 * Apply one action to an explicit, already-deduplicated set of alert IDs.
 *
 * Scoped to the caller's own alerts: another account's id is "missing", not
 * acted on. Locking and validating every row before the write makes the
 * operation atomic: a stale or foreign ID changes nothing, so the UI can never
 * report a partly-applied bulk action as success.
 */
export async function bulkActAlerts(
  ids: string[], action: BulkAlertAction, userId: string,
): Promise<BulkAlertResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query<{ id: string }>(
      "SELECT id::text AS id FROM ma_alerts WHERE id = ANY($1::uuid[]) AND user_id = $2 FOR UPDATE",
      [ids, userId]
    );
    const foundIds = new Set(found.rows.map((row) => row.id));
    const missingIds = ids.filter((id) => !foundIds.has(id));
    if (missingIds.length > 0) {
      await client.query("ROLLBACK");
      return { action, requested: ids.length, affected: 0, missingIds };
    }

    const result = action === "delete"
      ? await client.query("DELETE FROM ma_alerts WHERE id = ANY($1::uuid[]) AND user_id = $2", [ids, userId])
      : await client.query(
          `UPDATE ma_alerts
             SET enabled = $2,
                 completed_at = CASE WHEN $2 THEN NULL ELSE completed_at END,
                 updated_at = now(),
                 revision = revision + 1
           WHERE id = ANY($1::uuid[]) AND user_id = $3`,
          [ids, action === "resume", userId]
        );
    await client.query("COMMIT");
    return {
      action,
      requested: ids.length,
      affected: result.rowCount ?? 0,
      missingIds: [],
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Persist everything one evaluation decided, in a single write.
 *
 * All of it in one statement is deliberate: the cross side, the fired-bar cap
 * and the retirement flag are one consistent view of "what this alert has seen".
 * Splitting them would let a crash between writes leave an alert that has
 * notified but does not remember doing so — which is a duplicate notification on
 * the next tick.
 */
export async function recordEvaluation(input: {
  id: string;
  side: "above" | "below" | null;
  barTime: number;
  fired: boolean;
  /** Retire a once_only alert. Only ever true after a successful delivery. */
  complete: boolean;
}): Promise<void> {
  await query(
    `UPDATE ma_alerts
       SET last_side           = $2,
           last_bar_time       = $3,
           last_fired_at       = CASE WHEN $4 THEN now() ELSE last_fired_at END,
           last_fired_bar_time = CASE WHEN $4 THEN $3 ELSE last_fired_bar_time END,
           completed_at        = CASE WHEN $5 THEN now() ELSE completed_at END
     WHERE id = $1`,
    [input.id, input.side, new Date(input.barTime), input.fired, input.complete]
  );
}

/**
 * Atomically claim one externally visible notification occurrence and persist
 * the alert's fired identity before Web Push can be called. A duplicate or a
 * crash-left `dispatching` row is never resubmitted automatically: its provider
 * outcome is unknown, which is the only honest at-most-once boundary without a
 * provider idempotency API.
 */
export async function claimDelivery(input: {
  occurrenceKey: string;
  id: string;
  side: "above" | "below" | null;
  barTime: number;
  payload: Record<string, unknown>;
}): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const claim = await client.query(
      `INSERT INTO ma_alert_delivery_outbox
         (occurrence_key, alert_id, bar_time, payload, status)
       VALUES ($1,$2,$3,$4,'dispatching')
       ON CONFLICT (occurrence_key) DO NOTHING
       RETURNING occurrence_key`,
      [input.occurrenceKey, input.id, new Date(input.barTime), input.payload]
    );
    if ((claim.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `UPDATE ma_alerts
         SET last_side = $2, last_bar_time = $3,
             last_fired_at = now(), last_fired_bar_time = $3
       WHERE id = $1`,
      [input.id, input.side, new Date(input.barTime)]
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function completeDelivery(
  occurrenceKey: string,
  input: Parameters<typeof createEvent>[0]
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const completed = await client.query(
      `UPDATE ma_alert_delivery_outbox
         SET status = $2, completed_at = now()
       WHERE occurrence_key = $1 AND status = 'dispatching'`,
      [occurrenceKey, input.deliveryStatus]
    );
    if ((completed.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(
      `INSERT INTO ma_alert_events
         (alert_id, bar_time, price, ma_value, distance_pct, title, body,
          pushed_to, push_failed, push_pruned, delivery_status, intrabar, frequency,
          pattern_detector_id, pattern_detector_version, pattern_settings_hash,
          pattern_occurrence_id, pattern_occurrence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        input.alertId, new Date(input.barTime), input.price, input.maValue,
        input.distancePct, input.title, input.body, input.pushedTo,
        input.pushFailed, input.pushPruned, input.deliveryStatus,
        input.intrabar, input.frequency, input.patternDetectorId ?? null,
        input.patternDetectorVersion ?? null, input.patternSettingsHash ?? null,
        input.patternOccurrenceId ?? null, input.patternOccurrence ?? null,
      ]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function createEvent(input: {
  alertId: string;
  barTime: number;
  price: number;
  maValue: number;
  distancePct: number;
  title: string;
  body: string;
  pushedTo: number;
  pushFailed: number;
  pushPruned: number;
  deliveryStatus: MaAlertEventRow["deliveryStatus"];
  intrabar: boolean;
  frequency: AlertFrequency;
  patternDetectorId?: string | null;
  patternDetectorVersion?: string | null;
  patternSettingsHash?: string | null;
  patternOccurrenceId?: string | null;
  patternOccurrence?: Record<string, unknown> | null;
}): Promise<void> {
  await query(
    `INSERT INTO ma_alert_events
       (alert_id, bar_time, price, ma_value, distance_pct, title, body,
        pushed_to, push_failed, push_pruned, delivery_status, intrabar, frequency,
        pattern_detector_id, pattern_detector_version, pattern_settings_hash,
        pattern_occurrence_id, pattern_occurrence)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      input.alertId, new Date(input.barTime), input.price, input.maValue,
      input.distancePct, input.title, input.body, input.pushedTo,
      input.pushFailed, input.pushPruned, input.deliveryStatus,
      input.intrabar, input.frequency,
      input.patternDetectorId ?? null, input.patternDetectorVersion ?? null,
      input.patternSettingsHash ?? null, input.patternOccurrenceId ?? null,
      input.patternOccurrence ?? null,
    ]
  );
}

interface DbEvent {
  id: string; alert_id: string; fired_at: Date; bar_time: Date;
  price: string; ma_value: string; distance_pct: string;
  title: string; body: string; pushed_to: number;
  push_failed: number; push_pruned: number;
  delivery_status: MaAlertEventRow["deliveryStatus"];
  intrabar: boolean; frequency: AlertFrequency | null;
  pattern_detector_id: string | null; pattern_detector_version: string | null;
  pattern_settings_hash: string | null; pattern_occurrence_id: string | null;
  pattern_occurrence: Record<string, unknown> | null;
}

/**
 * The newest delivered events, optionally for one instrument and timeframe.
 *
 * The filter matters for the chart's fired-alert marks. Without it this is the
 * newest N events across EVERY alert on the account, so a user with busy
 * alerts elsewhere pushes this chart's events out of the window — and the
 * chart, seeing none, was stating that none had fired. That is a negative the
 * client cannot know. Filtering in SQL makes "the newest 200 for this chart"
 * true, so the absence of a mark means what the copy says it means.
 *
 * The join is on the alert rather than on a column of the event, because an
 * event records what fired, not what it was armed on; the alert owns that.
 */
export async function listEvents(
  userId: string, limit = 100, scope?: { symbol: string; timeframe: string }
): Promise<MaAlertEventRow[]> {
  if (scope) {
    const { rows } = await query<DbEvent>(
      `SELECT e.* FROM ma_alert_events e
         JOIN ma_alerts a ON a.id = e.alert_id
        WHERE a.user_id = $4 AND upper(a.symbol) = upper($2) AND a.timeframe = $3
        ORDER BY e.fired_at DESC
        LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500), scope.symbol, scope.timeframe, userId]
    );
    return rows.map(toEventRow);
  }
  const { rows } = await query<DbEvent>(
    `SELECT e.* FROM ma_alert_events e
       JOIN ma_alerts a ON a.id = e.alert_id
      WHERE a.user_id = $2
      ORDER BY e.fired_at DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 500), userId]
  );
  return rows.map(toEventRow);
}

function toEventRow(r: DbEvent): MaAlertEventRow {
  return {
    id: Number(r.id),
    alertId: r.alert_id,
    firedAt: r.fired_at.toISOString(),
    barTime: r.bar_time.toISOString(),
    price: num(r.price),
    maValue: num(r.ma_value),
    distancePct: num(r.distance_pct),
    title: r.title,
    body: r.body,
    pushedTo: r.pushed_to,
    pushFailed: r.push_failed,
    pushPruned: r.push_pruned,
    deliveryStatus: r.delivery_status,
    intrabar: r.intrabar,
    frequency: r.frequency,
    patternDetectorId: r.pattern_detector_id,
    patternDetectorVersion: r.pattern_detector_version,
    patternSettingsHash: r.pattern_settings_hash,
    patternOccurrenceId: r.pattern_occurrence_id,
    patternOccurrence: r.pattern_occurrence,
  };
}
