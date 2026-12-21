/**
 * Bounded settings search on the native engine — "Find better settings".
 *
 * ── What this is, and what it reuses ─────────────────────────────────────
 *
 * A run is: one strategy, one symbol, one timeframe, one date range, a few
 * parameters each with a short list of values, an objective, and a HARD
 * budget. Every combination tested is an ordinary backtest row, queued for the
 * existing worker and simulated by the existing engine (`executeBacktest`),
 * exactly as Stress already does for its windows. Nothing here simulates
 * anything; this file only decides WHICH settings to queue and how to RANK
 * what came back. Results belong to the run: each child row carries
 * `optimization_run_id` (migration 063), and nothing is merged across runs.
 *
 * ── The budget ───────────────────────────────────────────────────────────
 *
 * The grid is the product of the value lists. When it fits the budget every
 * combination is tested; when it does not, `budget` distinct combinations are
 * drawn from it at random with a recorded seed, so the same request draws the
 * same sample. The budget, the bars and the candles are capped server-side by
 * the account's limits (`optimizer/searchLimits.ts`, OWNER17:CMP-04; the
 * constants below are their defaults, today's values), so no request can
 * start an unbounded search.
 *
 * ── Ranking ──────────────────────────────────────────────────────────────
 *
 * Each child runs with the engine's in-run date split (`engine/holdout.ts`):
 * in-sample, then out-of-sample, then the last part of the period. Ranking
 * reads the IN-SAMPLE window only. The route reports the final window for
 * the first-ranked combination once the search has ended.
 *
 * The default objective is the one every optimizer tree shares,
 * `scoreMetrics` in `gaDriver.ts`: net result minus the worst drop
 * (× weight). The form may rank by net result or profit factor instead, and
 * may set a worst-drop limit; settings with fewer than the minimum trades,
 * or over the limit, are not scored.
 */
import { scoreMetrics } from "./gaDriver";
import type { BacktestMetrics } from "../types/backtest";
import type { StrategyParams } from "../types/strategy";

/*
 * OWNER17:CMP-04: these are the DEFAULTS of every account's limits — the
 * values this server always had. The effective limits for an account are
 * `limitsFor(role)` in `optimizer/searchLimits.ts` (TODAY there equals these);
 * routes read those, never these directly.
 */
export const MAX_BUDGET = 200;
export const DEFAULT_BUDGET = 50;
export const MAX_VARIED = 4;
export const MAX_VALUES_PER_PARAM = 20;
/** Chart bars one combination may simulate, and chart bars the whole run may simulate. */
export const MAX_BARS_PER_RUN = 100_000;
export const MAX_TOTAL_BARS = 4_000_000;
/**
 * Review F1: candles one combination may LOAD across every feed it needs
 * (a 1m moving-average feed under a 1d chart included, warm-up included), and
 * across the whole search. These, not chart bars, are the real cost.
 */
export const MAX_FEED_BARS_PER_RUN = 300_000;
export const MAX_TOTAL_FEED_BARS = 12_000_000;
/**
 * Review F2: combinations of searches (every account) that may be waiting or
 * running at once. Ordinary backtests and Stress windows are claimed first
 * regardless; this bounds how much search work can pile up behind them.
 */
export const MAX_QUEUED_SEARCH_COMBINATIONS = 400;
export const DEFAULT_MIN_TRADES = 10;
export const FEW_TRADES = 30;

export type ParamValue = number | boolean | string;
export interface VariedParam { key: string; values: ParamValue[] }

/**
 * What "better" means, chosen on the form. Every choice reads the IN-SAMPLE
 * window only. Sharpe is not offered: the engine's metrics do not compute it,
 * and a number this page derived on its own would be a second, unchecked
 * definition.
 */
export const OBJECTIVE_METRICS = ["score", "netPct", "profitFactor"] as const;
export type ObjectiveMetric = (typeof OBJECTIVE_METRICS)[number];

export interface Objective {
  /** Absent on runs from before the choice existed: those ranked by `score`. */
  metric?: ObjectiveMetric;
  /** Settings with fewer in-sample trades than this are not scored. */
  minTrades: number;
  /** Worst-drop penalty weight for `score`. 1 = one point of drop costs one point of return. */
  ddWeight: number;
  /** Settings whose in-sample worst drop exceeds this (%) are not scored. Null/absent = no limit. */
  maxDrawdownPct?: number | null;
}

export const DEFAULT_OBJECTIVE: Objective = { metric: "score", minTrades: DEFAULT_MIN_TRADES, ddWeight: 1, maxDrawdownPct: null };

/** The plain sentence for the objective, shown on the form and the results. */
export function objectiveText(o: Objective): string {
  const metric = o.metric ?? "score";
  const what = metric === "netPct" ? "Ranked by in-sample net result %. "
    : metric === "profitFactor" ? "Ranked by in-sample profit factor (gross profit ÷ gross loss). "
    : `Overall score = in-sample net result % − ${o.ddWeight === 1 ? "" : `${o.ddWeight} × `}worst drop %. `;
  const limit = o.maxDrawdownPct != null ? `, or with an in-sample worst drop above ${o.maxDrawdownPct} %,` : "";
  const infinite = metric === "profitFactor" ? " A setting with wins and no losses ranks first, shown as ∞." : "";
  return `${what}Settings with fewer than ${o.minTrades} in-sample trades${limit} are not scored.${infinite}`;
}

/**
 * Check what is varied against the strategy's own parameters.
 *
 * Only a parameter the engine knows may be varied, and each value must be the
 * same kind as its default (a number for a number, true/false for a switch, a
 * word for a choice). Returns the sentence for a refusal, or null.
 */
export function variedProblem(
  varied: unknown, defaults: StrategyParams | null, strategyName: string,
  limits: { variedSettings: number; valuesPerSetting: number } = { variedSettings: MAX_VARIED, valuesPerSetting: MAX_VALUES_PER_PARAM },
): string | null {
  if (!defaults) return `${strategyName} has no engine on this server, so it cannot be optimized.`;
  if (!Array.isArray(varied) || varied.length === 0) return "Choose at least one setting to vary.";
  if (varied.length > limits.variedSettings) return `Vary at most ${limits.variedSettings} settings at once.`;
  const seen = new Set<string>();
  for (const item of varied as unknown[]) {
    const v = item as Partial<VariedParam> | null;
    if (!v || typeof v.key !== "string" || !Array.isArray(v.values)) return "Each varied setting needs a name and a list of values.";
    if (seen.has(v.key)) return `${v.key} is listed twice.`;
    seen.add(v.key);
    if (!(v.key in defaults)) return `${strategyName} has no setting called "${v.key}", so it cannot be varied.`;
    if (v.key === "qty_cash" || v.key === "qty_pct_equity") return "Order size is fixed for a search; vary the strategy's own settings.";
    if (v.values.length === 0) return `Give at least one value for ${v.key}.`;
    if (v.values.length > limits.valuesPerSetting) return `Give at most ${limits.valuesPerSetting} values for ${v.key}.`;
    const kind = typeof defaults[v.key];
    for (const value of v.values) {
      if (typeof value !== kind || (kind === "number" && !Number.isFinite(value as number))) {
        return `${v.key} takes ${kind === "number" ? "numbers" : kind === "boolean" ? "true or false" : "words"}; "${String(value)}" is not one.`;
      }
    }
    if (new Set(v.values.map(String)).size !== v.values.length) return `${v.key} lists a value twice.`;
  }
  return null;
}

export function gridSize(varied: readonly VariedParam[]): number {
  return varied.reduce((n, v) => n * v.values.length, 1);
}

/** Mulberry32: small, deterministic, and enough to draw a sample. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The combination at a grid index (mixed radix; the first parameter varies slowest). */
function combinationAt(varied: readonly VariedParam[], index: number): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  let rest = index;
  for (let i = varied.length - 1; i >= 0; i--) {
    const v = varied[i]!;
    out[v.key] = v.values[rest % v.values.length]!;
    rest = Math.floor(rest / v.values.length);
  }
  // Keep the caller's key order.
  return Object.fromEntries(varied.map((v) => [v.key, out[v.key]!]));
}

export interface Plan {
  gridSize: number;
  /** How many will be tested: min(grid, budget). */
  total: number;
  sampled: boolean;
  seed: number | null;
  combinations: Record<string, ParamValue>[];
}

/** Which combinations to test. Every one when the grid fits; a seeded sample otherwise. */
export function planCombinations(varied: readonly VariedParam[], budget: number, seed = 1): Plan {
  const size = gridSize(varied);
  if (size <= budget) {
    return {
      gridSize: size, total: size, sampled: false, seed: null,
      combinations: Array.from({ length: size }, (_, i) => combinationAt(varied, i)),
    };
  }
  const next = rng(seed);
  const picked = new Set<number>();
  while (picked.size < budget) picked.add(Math.floor(next() * size));
  return {
    gridSize: size, total: budget, sampled: true, seed,
    combinations: [...picked].sort((a, b) => a - b).map((i) => combinationAt(varied, i)),
  };
}

// ── Ranking ────────────────────────────────────────────────────────────────

export interface ChildResult {
  backtestId: string;
  params: StrategyParams;
  status: "queued" | "running" | "done" | "error";
  endReason: string | null;
  /** Not read by the ranking (it scores the windows in `segments`); callers need not load it (R25 perf). */
  metrics?: BacktestMetrics | null;
  segments: unknown;
  /** The stored ending sentence, read only to name an engine-change refusal (review F3). */
  error?: string | null;
}

interface Part { netPct: number | null; worstDropPct: number | null; trades: number | null; profitFactor: number | null }

export interface RankedRow {
  rank: number | null;
  backtestId: string;
  /** Only the varied settings: the rest are the same on every row. */
  settings: Record<string, ParamValue>;
  inSample: Part;
  /** The out-of-sample part only: shown beside every row, never used to rank. */
  outOfSample: { netPct: number | null; trades: number | null };
  /** The final window, used by the route only for its final report. */
  holdout: { netPct: number | null; trades: number | null };
  /** Null for an unscored row, and for a profit factor with no losing trade (`infinite`). */
  score: number | null;
  /** Profit factor with no losing in-sample trade: ranked first, shown as ∞ (review F6). */
  infinite: boolean;
  /** Why the row has no score, in words. */
  unscored: string | null;
  fewTrades: boolean;
}

const trades = (m: BacktestMetrics | undefined): number | null =>
  m ? (m.entries ?? m.totalTrades ?? null) : null;

function part(m: BacktestMetrics | undefined): Part {
  return {
    netPct: m?.netProfitPct ?? null,
    worstDropPct: m?.maxDrawdownPct ?? null,
    trades: trades(m),
    profitFactor: m ? (m.entryProfitFactor === undefined ? m.profitFactor ?? null : m.entryProfitFactor) : null,
  };
}

/**
 * Rank finished children by the objective on their IN-SAMPLE window.
 * Unfinished, failed and unscored rows follow, unranked, in test order.
 */
export function rankResults(children: readonly ChildResult[], varied: readonly VariedParam[], objective: Objective): RankedRow[] {
  const rows: RankedRow[] = children.map((c) => {
    const settings = Object.fromEntries(varied.map((v) => [v.key, c.params[v.key] as ParamValue]));
    const seg = c.segments as { available?: boolean; reason?: string; inSample?: BacktestMetrics; outOfSample?: BacktestMetrics; holdout?: BacktestMetrics } | null;
    const base = {
      rank: null, backtestId: c.backtestId, settings,
      inSample: part(undefined), outOfSample: { netPct: null, trades: null }, holdout: { netPct: null, trades: null },
      score: null, infinite: false, fewTrades: false,
    } as const;
    if (c.status !== "done") {
      const why = c.status === "error"
        ? c.endReason === "cancelled" ? "Cancelled before it finished."
          : c.endReason === "interrupted"
            ? (c.error?.startsWith("Not run: this server's engine changed")
              ? "Not run: the engine changed after the search started."
              : "Interrupted before it finished.")
          : "This combination failed to run."
        : "Not tested yet.";
      return { ...base, unscored: why };
    }
    if (!seg?.available || !seg.inSample) {
      // PINEXS-01: a run that says why its parts were not scored says so here.
      return { ...base, unscored: seg && !seg.available && seg.reason ? seg.reason : "No in-sample part could be measured for this run." };
    }
    const is = part(seg.inSample);
    const window = (m: BacktestMetrics | undefined) => ({ netPct: m?.netProfitPct ?? null, trades: trades(m) });
    const metric = objective.metric ?? "score";
    let score: number | null;
    let infinite = false;
    let unscored: string | null = null;
    if (is.netPct === null) {
      score = null;
      unscored = "No in-sample net result was measured.";
    } else if ((is.trades ?? 0) < objective.minTrades) {
      score = null;
      unscored = `Fewer than ${objective.minTrades} in-sample trades.`;
    } else if (objective.maxDrawdownPct != null && (is.worstDropPct ?? 0) > objective.maxDrawdownPct) {
      score = null;
      unscored = `In-sample worst drop ${(is.worstDropPct ?? 0).toFixed(1)} % is above the ${objective.maxDrawdownPct} % limit.`;
    } else if (metric === "netPct") {
      score = is.netPct;
    } else if (metric === "profitFactor") {
      score = is.profitFactor;
      if (score === null || score === Infinity) {
        // No losing trade: gross profit ÷ 0. With a positive net that is the
        // best possible profit factor, not a missing one.
        score = null;
        if (is.netPct > 0) infinite = true;
        else unscored = "No losing and no winning in-sample trade, so there is no profit factor.";
      }
    } else {
      const s = scoreMetrics(
        { net_pct: is.netPct, dd_pct: is.worstDropPct, trades: is.trades, profit_factor: is.profitFactor },
        { min_trades: objective.minTrades, dd_weight: objective.ddWeight },
      );
      score = Number.isFinite(s) ? s : null;
      if (score === null) unscored = `Fewer than ${objective.minTrades} in-sample trades.`;
    }
    return {
      ...base,
      inSample: is,
      outOfSample: window(seg.outOfSample),
      holdout: window(seg.holdout),
      score,
      infinite,
      unscored,
      fewTrades: (is.trades ?? 0) < FEW_TRADES,
    };
  });
  // Array.prototype.sort is stable, and `children` arrive in plan order, so a
  // tie keeps plan order: the same inputs always rank the same way.
  const key = (r: RankedRow) => (r.infinite ? Infinity : r.score!);
  const isRanked = (r: RankedRow) => r.score !== null || r.infinite;
  const scored = rows.filter(isRanked).sort((a, b) => {
    const d = key(b) - key(a);
    return Number.isNaN(d) ? 0 : d;
  });
  scored.forEach((r, i) => { r.rank = i + 1; });
  return [...scored, ...rows.filter((r) => !isRanked(r))];
}
