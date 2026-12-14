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
 * same sample. The budget is capped server-side at `MAX_BUDGET`, and the total
 * simulated bars at `MAX_TOTAL_BARS`, so no request can start an unbounded or
 * expensive search.
 *
 * ── Ranking ──────────────────────────────────────────────────────────────
 *
 * Each child runs with the engine's in-run date split (`engine/holdout.ts`):
 * in-sample, then out-of-sample, then the last part of the period. Ranking
 * reads the IN-SAMPLE window only. The two later windows are reported beside
 * it and are never used to order the rows — so they remain a fair check only
 * as long as nobody picks a row because of them, which the page says.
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

export const MAX_BUDGET = 200;
export const DEFAULT_BUDGET = 50;
export const MAX_VARIED = 4;
export const MAX_VALUES_PER_PARAM = 20;
/** Bars one combination may simulate, and bars the whole run may simulate. */
export const MAX_BARS_PER_RUN = 100_000;
export const MAX_TOTAL_BARS = 4_000_000;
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
  return `${what}Settings with fewer than ${o.minTrades} in-sample trades${limit} are not scored.`;
}

/**
 * Check what is varied against the strategy's own parameters.
 *
 * Only a parameter the engine knows may be varied, and each value must be the
 * same kind as its default (a number for a number, true/false for a switch, a
 * word for a choice). Returns the sentence for a refusal, or null.
 */
export function variedProblem(varied: unknown, defaults: StrategyParams | null, strategyName: string): string | null {
  if (!defaults) return `${strategyName} has no engine on this server, so it cannot be optimized.`;
  if (!Array.isArray(varied) || varied.length === 0) return "Choose at least one setting to vary.";
  if (varied.length > MAX_VARIED) return `Vary at most ${MAX_VARIED} settings at once.`;
  const seen = new Set<string>();
  for (const item of varied as unknown[]) {
    const v = item as Partial<VariedParam> | null;
    if (!v || typeof v.key !== "string" || !Array.isArray(v.values)) return "Each varied setting needs a name and a list of values.";
    if (seen.has(v.key)) return `${v.key} is listed twice.`;
    seen.add(v.key);
    if (!(v.key in defaults)) return `${strategyName} has no setting called "${v.key}", so it cannot be varied.`;
    if (v.key === "qty_cash" || v.key === "qty_pct_equity") return "Order size is fixed for a search; vary the strategy's own settings.";
    if (v.values.length === 0) return `Give at least one value for ${v.key}.`;
    if (v.values.length > MAX_VALUES_PER_PARAM) return `Give at most ${MAX_VALUES_PER_PARAM} values for ${v.key}.`;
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
  metrics: BacktestMetrics | null;
  segments: unknown;
}

interface Part { netPct: number | null; worstDropPct: number | null; trades: number | null; profitFactor: number | null }

export interface RankedRow {
  rank: number | null;
  backtestId: string;
  /** Only the varied settings: the rest are the same on every row. */
  settings: Record<string, ParamValue>;
  inSample: Part;
  /** Out-of-sample plus the last part of the period, added (fixed cash sizing). */
  later: { netPct: number | null; trades: number | null };
  score: number | null;
  /** Why the row has no score, in words. */
  unscored: string | null;
  fewTrades: boolean;
  /** In-sample net > 0: did the later part stay above 0 too? */
  heldUp: "yes" | "no" | null;
}

const trades = (m: BacktestMetrics | undefined): number | null =>
  m ? (m.entries ?? m.totalTrades ?? null) : null;

function part(m: BacktestMetrics | undefined): Part {
  return {
    netPct: m?.netProfitPct ?? null,
    worstDropPct: m?.maxDrawdownPct ?? null,
    trades: trades(m),
    profitFactor: m ? (m.entryProfitFactor ?? m.profitFactor ?? null) : null,
  };
}

/**
 * Rank finished children by the objective on their IN-SAMPLE window.
 * Unfinished, failed and unscored rows follow, unranked, in test order.
 */
export function rankResults(children: readonly ChildResult[], varied: readonly VariedParam[], objective: Objective): RankedRow[] {
  const rows: RankedRow[] = children.map((c) => {
    const settings = Object.fromEntries(varied.map((v) => [v.key, c.params[v.key] as ParamValue]));
    const seg = c.segments as { available?: boolean; inSample?: BacktestMetrics; outOfSample?: BacktestMetrics; holdout?: BacktestMetrics } | null;
    const base = {
      rank: null, backtestId: c.backtestId, settings,
      inSample: part(undefined), later: { netPct: null, trades: null },
      score: null, fewTrades: false, heldUp: null,
    } as const;
    if (c.status !== "done") {
      const why = c.status === "error"
        ? c.endReason === "cancelled" ? "Cancelled before it finished."
          : c.endReason === "interrupted" ? "Interrupted before it finished."
          : "This combination failed to run."
        : "Not tested yet.";
      return { ...base, unscored: why };
    }
    if (!seg?.available || !seg.inSample) {
      return { ...base, unscored: "No in-sample part could be measured for this run." };
    }
    const is = part(seg.inSample);
    const laterNet = seg.outOfSample && seg.holdout
      ? (seg.outOfSample.netProfitPct ?? 0) + (seg.holdout.netProfitPct ?? 0) : null;
    const laterTrades = seg.outOfSample && seg.holdout
      ? (trades(seg.outOfSample) ?? 0) + (trades(seg.holdout) ?? 0) : null;
    const metric = objective.metric ?? "score";
    let score: number | null;
    let unscored: string | null = null;
    if ((is.trades ?? 0) < objective.minTrades || is.netPct === null) {
      score = null;
      unscored = `Fewer than ${objective.minTrades} in-sample trades.`;
    } else if (objective.maxDrawdownPct != null && (is.worstDropPct ?? 0) > objective.maxDrawdownPct) {
      score = null;
      unscored = `In-sample worst drop ${(is.worstDropPct ?? 0).toFixed(1)} % is above the ${objective.maxDrawdownPct} % limit.`;
    } else if (metric === "netPct") {
      score = is.netPct;
    } else if (metric === "profitFactor") {
      score = is.profitFactor;
      if (score === null) unscored = "No losing in-sample trade, so the profit factor cannot be computed.";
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
      later: { netPct: laterNet, trades: laterTrades },
      score,
      unscored,
      fewTrades: (is.trades ?? 0) < FEW_TRADES,
      heldUp: is.netPct !== null && is.netPct > 0 && laterNet !== null ? (laterNet > 0 ? "yes" : "no") : null,
    };
  });
  // Array.prototype.sort is stable, and `children` arrive in plan order, so a
  // tie keeps plan order: the same inputs always rank the same way.
  const scored = rows.filter((r) => r.score !== null).sort((a, b) => b.score! - a.score!);
  scored.forEach((r, i) => { r.rank = i + 1; });
  return [...scored, ...rows.filter((r) => r.score === null)];
}
