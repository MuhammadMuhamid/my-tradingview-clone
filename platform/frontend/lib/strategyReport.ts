/**
 * R20-03A — the ONE derivation module behind the strategy report.
 *
 * The chart's Strategy Tester and the Research run page show the same stored
 * run, so they read it through these pure functions and nothing else. Nothing
 * here simulates, re-runs or re-prices a strategy: every figure is derived
 * from what the run recorded — its trade rows (one row per exit LEG), its
 * stored equity curve and its headline metrics.
 *
 * ── Definitions (the financial-correctness gate) ───────────────────────────
 *
 *  Realized P&L   A closed leg's `pnl`, as the engine booked it: price move ×
 *                 quantity minus its exit fee and its pro-rata share of the
 *                 entry fee (`engine/broker.ts closeLeg`). NET of costs. The
 *                 headline `netProfit` is the sum over closed legs; an open
 *                 position is never in it.
 *  Costs          Commission is the run's `commissionPct` of each fill's
 *                 notional, entry and exit. Slippage and spread are already in
 *                 the fill prices, so they are inside `pnl`, not beside it.
 *                 The per-trade fee shown here is `tradeFees` (commission
 *                 only, from the fill prices), labelled as commission.
 *  Marked equity  The stored curve: initial capital + realized net + the
 *                 open position marked at each bar's CLOSE (`broker.equityAt`).
 *                 One point per bar, at the bar's open time; the stored curve
 *                 holds at most about two thousand points. Newer runs keep
 *                 each bucket's extremes; older ones were every Nth bar, so
 *                 nothing here assumes which — it compares with the headline.
 *  Marked DD      Per stored point, (running peak of close-marked equity −
 *                 min(close-marked, LOW-marked equity)) / running peak. The %
 *                 denominator is that running peak. The headline
 *                 `maxDrawdownPct` is the worst over EVERY bar, computed before
 *                 downsampling; the deepest STORED point can be shallower, and
 *                 `markedDrawdown` says so rather than presenting it as equal.
 *  Closed-trade DD  Peak-to-trough of initial capital + cumulative realized
 *                 P&L, ordered by exit time; the % denominator is that
 *                 realized-equity peak. It ignores open positions, so it is a
 *                 different (usually smaller) figure, named separately.
 *  Breakeven      An ENTRY whose net P&L is within `BREAKEVEN_REL_TOLERANCE` ×
 *                 its entry notional of zero (floating-point noise only). A
 *                 trade that lost only its fees is a LOSS, not a breakeven.
 *                 The stored headline counts an exactly-zero entry as a loss;
 *                 the report shows it as a breakeven and says so.
 *  Entries        Legs grouped by side and entry time, as the engine groups
 *                 them by entry bar (`groupByEntry`); a partial take-profit
 *                 closes one entry as several legs.
 *  Time buckets   Every date bucket (day/week/month/…, hour, weekday) is UTC,
 *                 the zone a run's window is defined in. Weeks start Monday.
 *  Window         What RAN (`reportWindow`): the covered bars, else the stored
 *                 curve's first/last point; the requested dates are a label.
 *  Annualized     Only over a window of at least `MIN_ANNUALIZE_DAYS`; a
 *                 shorter one would extrapolate a few months into a yearly
 *                 rate, so it is reported as not meaningful instead.
 *
 * No function returns NaN or ±Infinity as a figure: an undefined ratio is
 * null, and the components print it as a dash with a reason.
 */
import type { Backtest, BacktestMetrics, Candle, EquityPoint, Trade } from "./types";
import { canonicalDisplayParts, canonicalizeLegacySpotSymbol } from "./instrument";
import { tradeFees } from "./tradeExport";
import { tradeFigures } from "./backtestFigures";

export const DAY_MS = 86_400_000;
/** |net| ≤ this × entry notional is a breakeven (floating-point noise, not "small"). */
export const BREAKEVEN_REL_TOLERANCE = 1e-9;
/** Annualized figures need at least this many days of window. */
export const MIN_ANNUALIZE_DAYS = 365;
/** A streak needs at least two closed entries to mean anything. */
export const MIN_STREAK_ENTRIES = 2;
/** At most this many points are drawn per series; extrema are kept. */
export const MAX_DRAWN_POINTS = 2000;

// ── Currency ────────────────────────────────────────────────────────────────

/**
 * The currency every money figure of a run is in: the instrument's
 * settlement currency (USDT for SOLUSDT, USD for a U.S. stock). Null when the symbol does
 * not say — then amounts are printed without a unit rather than with a guess.
 */
export function reportCurrency(symbol: string): string | null {
  const canonical = canonicalizeLegacySpotSymbol(symbol);
  const parts = canonical ? canonicalDisplayParts(canonical) : canonicalDisplayParts(symbol);
  // The settlement asset is what P&L is paid in (an inverse or USDC-settled
  // derivative differs from its quote); for spot and cash it IS the quote.
  return parts?.settlement ?? parts?.quote ?? null;
}

/**
 * A run's currency: the account currency its provenance recorded (a stock or
 * FX run states one), else the instrument's quote currency.
 */
export function runCurrency(bt: Pick<Backtest, "symbol" | "resultProvenance">): string | null {
  const recorded = (bt.resultProvenance as { accountCurrency?: unknown } | null | undefined)?.accountCurrency;
  return typeof recorded === "string" && /^[A-Z]{3,5}$/.test(recorded) ? recorded : reportCurrency(bt.symbol);
}

/**
 * The window a run's figures cover: the bars it actually simulated
 * (`executionTruth.covered`), else its stored curve's first and last point,
 * else — an old row with neither — the requested dates. A market whose
 * history starts later than the request ran over less than was asked for,
 * and annualizing, period rows and the realized curve's start follow what ran.
 */
export function reportWindow(bt: Pick<Backtest, "startTime" | "endTime" | "executionTruth" | "equityCurve">): { startMs: number; endMs: number } {
  const covered = bt.executionTruth?.covered;
  if (covered && Number.isFinite(covered.startMs) && Number.isFinite(covered.endMs) && covered.endMs >= covered.startMs) {
    return { startMs: covered.startMs, endMs: covered.endMs };
  }
  const curve = bt.equityCurve;
  if (curve && curve.length > 0) return { startMs: curve[0]!.t, endMs: curve[curve.length - 1]!.t };
  return { startMs: Date.parse(bt.startTime), endMs: Date.parse(bt.endTime) };
}

// ── Finite-number guards ────────────────────────────────────────────────────

const finite = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
/** a / b, or null when it is not a finite number. */
export function ratio(a: number, b: number): number | null {
  if (!finite(a) || !finite(b) || b === 0) return null;
  const r = a / b;
  return Number.isFinite(r) ? r : null;
}

// ── Entries ─────────────────────────────────────────────────────────────────

export type Outcome = "win" | "loss" | "breakeven";

export interface ReportEntry {
  side: "long" | "short";
  entryTime: number;
  /** The last leg's exit. */
  exitTime: number;
  /** Quantity-weighted fill prices. */
  entryPrice: number;
  exitPrice: number;
  qty: number;
  /** Net of costs. */
  netPnl: number;
  /** Commission estimated from the fills (`tradeFees`); null without a rate. */
  fees: number | null;
  notional: number;
  /** Net P&L over entry notional, %; null when the notional is zero. */
  returnPct: number | null;
  outcome: Outcome;
  legs: number;
  exitReasons: string[];
  /** Bar-based best/worst move while held, % of entry (engine's run-up / drawdown). */
  runUpPct: number | null;
  adversePct: number | null;
}

export function outcomeOf(netPnl: number, notional: number): Outcome {
  const tol = BREAKEVEN_REL_TOLERANCE * Math.max(Math.abs(notional), 1);
  if (netPnl > tol) return "win";
  if (netPnl < -tol) return "loss";
  return "breakeven";
}

/** A leg with both an exit and a booked P&L. */
export function isClosedLeg(t: Trade): t is Trade & { exitTime: number; exitPrice: number; pnl: number } {
  return t.exitTime !== null && t.exitPrice !== null && finite(t.pnl);
}

const maxOf = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.max(a, b);

/** Closed legs grouped into entries, ordered by exit time (then entry time). */
export function entriesOf(trades: readonly Trade[], commissionPct: number | null): ReportEntry[] {
  const groups = new Map<string, ReportEntry & { qtyEntry: number; qtyExit: number }>();
  for (const t of trades) {
    if (!isClosedLeg(t)) continue;
    const key = `${t.direction}|${t.entryTime}`;
    const qty = Math.abs(t.qty);
    const fee = commissionPct === null ? null : tradeFees(t, commissionPct);
    const g = groups.get(key);
    if (!g) {
      groups.set(key, {
        side: t.direction, entryTime: t.entryTime, exitTime: t.exitTime,
        entryPrice: t.entryPrice, exitPrice: t.exitPrice, qty, netPnl: t.pnl, fees: fee,
        notional: t.entryPrice * qty, returnPct: null, outcome: "breakeven", legs: 1,
        exitReasons: t.exitReason ? [t.exitReason] : [],
        runUpPct: finite(t.runUpPct) ? t.runUpPct : null,
        adversePct: finite(t.drawdownPct) ? t.drawdownPct : null,
        qtyEntry: t.entryPrice * qty, qtyExit: t.exitPrice * qty,
      });
      continue;
    }
    g.exitTime = Math.max(g.exitTime, t.exitTime);
    g.qty += qty;
    g.netPnl += t.pnl;
    g.fees = g.fees === null || fee === null ? null : g.fees + fee;
    g.notional += t.entryPrice * qty;
    g.qtyEntry += t.entryPrice * qty;
    g.qtyExit += t.exitPrice * qty;
    g.legs += 1;
    if (t.exitReason && !g.exitReasons.includes(t.exitReason)) g.exitReasons.push(t.exitReason);
    g.runUpPct = maxOf(g.runUpPct, finite(t.runUpPct) ? t.runUpPct : null);
    g.adversePct = maxOf(g.adversePct, finite(t.drawdownPct) ? t.drawdownPct : null);
  }
  const out: ReportEntry[] = [];
  for (const g of groups.values()) {
    const { qtyEntry, qtyExit, ...e } = g;
    e.entryPrice = e.qty > 0 ? qtyEntry / e.qty : e.entryPrice;
    e.exitPrice = e.qty > 0 ? qtyExit / e.qty : e.exitPrice;
    const r = ratio(e.netPnl, e.notional);
    e.returnPct = r === null ? null : r * 100;
    e.outcome = outcomeOf(e.netPnl, e.notional);
    out.push(e);
  }
  return out.sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
}

// ── Trade statistics ────────────────────────────────────────────────────────

export interface TradeStats {
  entries: number;
  wins: number;
  losses: number;
  breakevens: number;
  /** Over decided + breakeven entries; null with no closed entry. */
  winRatePct: number | null;
  grossProfit: number;
  /** Positive number. */
  grossLoss: number;
  net: number;
  /** Null when nothing lost (no finite factor) or nothing closed. */
  profitFactor: number | null;
  fees: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  avgWinPct: number | null;
  avgLossPct: number | null;
  largestWin: number | null;
  largestLoss: number | null;
  /** Mean net P&L per entry. */
  expectancy: number | null;
  /** avg win / |avg loss|. */
  winLossRatio: number | null;
  avgHoldMs: number | null;
  avgHoldWinMs: number | null;
  avgHoldLossMs: number | null;
  sides: ("long" | "short")[];
}

const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length);

export function tradeStats(entries: readonly ReportEntry[]): TradeStats {
  const wins = entries.filter((e) => e.outcome === "win");
  const losses = entries.filter((e) => e.outcome === "loss");
  const grossProfit = wins.reduce((s, e) => s + e.netPnl, 0);
  const grossLoss = -losses.reduce((s, e) => s + e.netPnl, 0);
  const net = entries.reduce((s, e) => s + e.netPnl, 0);
  const pct = (xs: ReportEntry[]): number[] => xs.map((e) => e.returnPct).filter(finite);
  const hold = (xs: ReportEntry[]): number | null => mean(xs.map((e) => e.exitTime - e.entryTime));
  const avgWin = mean(wins.map((e) => e.netPnl));
  const avgLoss = mean(losses.map((e) => e.netPnl));
  const fees = entries.some((e) => e.fees === null) ? null : entries.reduce((s, e) => s + (e.fees ?? 0), 0);
  return {
    entries: entries.length,
    wins: wins.length,
    losses: losses.length,
    breakevens: entries.length - wins.length - losses.length,
    winRatePct: entries.length === 0 ? null : (wins.length / entries.length) * 100,
    grossProfit,
    grossLoss,
    net,
    profitFactor: grossLoss > 0 ? ratio(grossProfit, grossLoss) : null,
    fees: entries.length === 0 ? null : fees,
    avgWin,
    avgLoss,
    avgWinPct: mean(pct(wins)),
    avgLossPct: mean(pct(losses)),
    largestWin: wins.length ? Math.max(...wins.map((e) => e.netPnl)) : null,
    largestLoss: losses.length ? Math.min(...losses.map((e) => e.netPnl)) : null,
    expectancy: mean(entries.map((e) => e.netPnl)),
    winLossRatio: avgWin !== null && avgLoss !== null ? ratio(avgWin, Math.abs(avgLoss)) : null,
    avgHoldMs: hold([...entries]),
    avgHoldWinMs: hold(wins),
    avgHoldLossMs: hold(losses),
    sides: [...new Set(entries.map((e) => e.side))],
  };
}

/** A duration in words: `3d 4h`, `5h 12m`, `40m`. */
export function durationText(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  const m = Math.round(ms / 60_000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const min = m % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${min}m`;
  return `${min}m`;
}

// ── Curves ──────────────────────────────────────────────────────────────────

export interface SeriesPoint { t: number; value: number }

/**
 * At most `max` points, keeping the first, the last, and every bucket's
 * highest AND lowest point — a peak or a trough is never sampled away. No
 * point is invented or interpolated; output times are a subset of the input's.
 */
export function downsampleExtrema(points: readonly SeriesPoint[], max = MAX_DRAWN_POINTS): SeriesPoint[] {
  if (points.length <= max || max < 4) return [...points];
  const buckets = Math.max(1, Math.floor((max - 2) / 2));
  const size = (points.length - 2) / buckets;
  const out: SeriesPoint[] = [points[0]!];
  for (let b = 0; b < buckets; b++) {
    const from = 1 + Math.floor(b * size);
    const to = Math.min(points.length - 1, 1 + Math.floor((b + 1) * size));
    if (from >= to) continue;
    let lo = from, hi = from;
    for (let i = from; i < to; i++) {
      if (points[i]!.value < points[lo]!.value) lo = i;
      if (points[i]!.value > points[hi]!.value) hi = i;
    }
    for (const i of lo === hi ? [lo] : [Math.min(lo, hi), Math.max(lo, hi)]) out.push(points[i]!);
  }
  out.push(points[points.length - 1]!);
  return out;
}

/**
 * Cumulative realized P&L, a step at every exit (legs exiting at the same time
 * are one step). Starts at zero at the window's start; never interpolated.
 */
export function realizedSeries(trades: readonly Trade[], startMs: number): SeriesPoint[] {
  const closed = trades.filter(isClosedLeg).sort((a, b) => a.exitTime - b.exitTime);
  const out: SeriesPoint[] = [{ t: startMs, value: 0 }];
  let cum = 0;
  for (const t of closed) {
    cum += t.pnl;
    const last = out[out.length - 1]!;
    // Same exit time (or, defensively, an exit before the window start): one step.
    if (t.exitTime <= last.t) last.value = cum;
    else out.push({ t: t.exitTime, value: cum });
  }
  return out;
}

export interface DrawdownFigure {
  /** Peak-to-trough, % of the peak; 0 when there was none. */
  pct: number;
  /** Peak-to-trough in currency; null when the stored data cannot say it exactly. */
  amount: number | null;
  peakTime: number | null;
  troughTime: number | null;
  /** First time back at or above the peak; null when not recovered by the end. */
  recoveredTime: number | null;
}

/** Closed-trade drawdown of initial capital + cumulative realized P&L. */
export function realizedDrawdown(series: readonly SeriesPoint[], initialCapital: number): DrawdownFigure {
  let peak = initialCapital;
  let peakT: number | null = series[0]?.t ?? null;
  let worst: DrawdownFigure = { pct: 0, amount: 0, peakTime: null, troughTime: null, recoveredTime: null };
  for (const p of series) {
    const eq = initialCapital + p.value;
    if (eq >= peak) {
      // Back at the peak the worst drawdown fell from: that is its recovery.
      if (worst.troughTime !== null && worst.recoveredTime === null && worst.peakTime === peakT) worst.recoveredTime = p.t;
      peak = eq; peakT = p.t;
      continue;
    }
    const amount = peak - eq;
    if (amount > (worst.amount ?? 0)) {
      worst = { pct: peak > 0 ? (amount / peak) * 100 : 0, amount, peakTime: peakT, troughTime: p.t, recoveredTime: null };
    }
  }
  return worst;
}

export interface MarkedDrawdown extends DrawdownFigure {
  /** The run's headline figure, over every bar. */
  headlinePct: number;
  /** True when the stored (downsampled) curve's deepest point is shallower than the headline. */
  sampled: boolean;
}

/**
 * The marked drawdown, read from the stored curve with the engine's own
 * per-point figure. The currency amount comes from the deepest point's own
 * trough (its stored LOW-marked equity) and stored percentage — peak =
 * trough / (1 − dd%) — so it does not depend on whether the peak survived
 * downsampling. A point without a stored low (runs recorded before some
 * strategies wrote it) had its % measured from a low that is not on record,
 * so its trough — and the amount — is unknown: null, not a guess.
 */
export function markedDrawdown(curve: readonly EquityPoint[] | null, headlinePct: number): MarkedDrawdown | null {
  if (!curve || curve.length === 0) return null;
  let at = -1;
  for (let i = 0; i < curve.length; i++) {
    const d = curve[i]!.drawdownPct;
    if (finite(d) && (at < 0 || d > curve[at]!.drawdownPct)) at = i;
  }
  if (at < 0) return null;
  const p = curve[at]! as EquityPoint & { low?: number };
  const pct = Math.abs(p.drawdownPct);
  const trough = finite(p.low) ? Math.min(p.equity, p.low) : null;
  const peak = trough !== null && pct < 100 ? trough / (1 - pct / 100) : null;
  const amount = pct === 0 ? 0 : peak === null || trough === null || !Number.isFinite(peak) ? null : Math.max(0, peak - trough);
  let peakTime: number | null = null;
  let recoveredTime: number | null = null;
  if (pct > 0 && peak !== null) {
    // Peak/recovery times only where the peak is known exactly (a stored low).
    const eps = Math.abs(peak) * 1e-9;
    for (let i = at; i >= 0; i--) if (curve[i]!.equity >= peak - eps) { peakTime = curve[i]!.t; break; }
    for (let i = at + 1; i < curve.length; i++) if (curve[i]!.equity >= peak - eps) { recoveredTime = curve[i]!.t; break; }
  }
  return {
    pct, amount, peakTime, troughTime: pct > 0 ? p.t : null, recoveredTime,
    headlinePct: headlinePct,
    sampled: headlinePct - pct > 0.005,
  };
}

// ── Annualized return ───────────────────────────────────────────────────────

/**
 * Compound annual rate of the headline net profit, or null when the window is
 * shorter than `MIN_ANNUALIZE_DAYS` or the account did not survive.
 */
export function annualizedReturnPct(netProfit: number, initialCapital: number, startMs: number, endMs: number): number | null {
  const days = (endMs - startMs) / DAY_MS;
  if (!finite(days) || days < MIN_ANNUALIZE_DAYS || !(initialCapital > 0)) return null;
  const growth = (initialCapital + netProfit) / initialCapital;
  if (!(growth > 0)) return null;
  const r = (growth ** (365.25 / days) - 1) * 100;
  return Number.isFinite(r) ? r : null;
}

// ── Distribution ────────────────────────────────────────────────────────────

export interface HistogramBin { from: number; to: number; win: number; loss: number; breakeven: number }

function niceWidth(raw: number): number {
  if (!(raw > 0)) return 0.1;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * p) return m * p;
  return 10 * p;
}

/** Net-return histogram over entries, bins aligned on zero, ≤ ~16 bins. */
export function returnHistogram(entries: readonly ReportEntry[]): { width: number; bins: HistogramBin[] } | null {
  const xs = entries.filter((e) => e.returnPct !== null);
  if (xs.length === 0) return null;
  const vals = xs.map((e) => e.returnPct!);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const width = Math.max(0.01, niceWidth((hi - lo) / 12));
  const first = Math.floor(lo / width), last = Math.floor(hi / width);
  const bins: HistogramBin[] = [];
  for (let k = first; k <= last; k++) bins.push({ from: k * width, to: (k + 1) * width, win: 0, loss: 0, breakeven: 0 });
  for (const e of xs) {
    const k = Math.min(last, Math.floor(e.returnPct! / width)) - first;
    bins[k]![e.outcome] += 1;
  }
  return { width, bins };
}

// ── Streaks ─────────────────────────────────────────────────────────────────

export interface Streak { count: number; amount: number; from: number; to: number }
export interface Streaks { longestWin: Streak | null; longestLoss: Streak | null }

/**
 * Longest runs of consecutive winning / losing entries, in exit order. A
 * breakeven ENDS a streak of either kind (it is neither). Ties keep the first.
 */
export function streaks(entries: readonly ReportEntry[]): Streaks | null {
  if (entries.length < MIN_STREAK_ENTRIES) return null;
  let longestWin: Streak | null = null, longestLoss: Streak | null = null;
  let cur: (Streak & { kind: Outcome }) | null = null;
  const close = (): void => {
    if (!cur) return;
    if (cur.kind === "win" && cur.count > (longestWin?.count ?? 0)) longestWin = { count: cur.count, amount: cur.amount, from: cur.from, to: cur.to };
    if (cur.kind === "loss" && cur.count > (longestLoss?.count ?? 0)) longestLoss = { count: cur.count, amount: cur.amount, from: cur.from, to: cur.to };
  };
  for (const e of entries) {
    if (cur && cur.kind === e.outcome && e.outcome !== "breakeven") {
      cur.count += 1; cur.amount += e.netPnl; cur.to = e.exitTime;
    } else {
      close();
      cur = { kind: e.outcome, count: 1, amount: e.netPnl, from: e.exitTime, to: e.exitTime };
    }
  }
  close();
  return { longestWin, longestLoss };
}

/** One run of consecutive winning or losing entries, in exit order. */
export interface StreakRun extends Streak { kind: "win" | "loss" }

/**
 * R24 tester: EVERY run of consecutive winning / losing entries in exit
 * order (the reference's streak chart), by the same rule as `streaks` — a
 * breakeven ends a run of either kind and is not one itself — so the longest
 * bar here is always `streaks()`'s longest.
 */
export function streakRuns(entries: readonly ReportEntry[]): StreakRun[] {
  const runs: StreakRun[] = [];
  let cur: StreakRun | null = null;
  for (const e of entries) {
    if (e.outcome === "breakeven") { cur = null; continue; }
    if (cur && cur.kind === e.outcome) { cur.count += 1; cur.amount += e.netPnl; cur.to = e.exitTime; continue; }
    cur = { kind: e.outcome, count: 1, amount: e.netPnl, from: e.exitTime, to: e.exitTime };
    runs.push(cur);
  }
  return runs;
}

// ── Groupings ───────────────────────────────────────────────────────────────

export interface GroupRow { key: string; label: string; count: number; win: number; loss: number; breakeven: number; net: number }

function tally(rows: Map<string, GroupRow>, key: string, label: string, outcome: Outcome, net: number): void {
  const r = rows.get(key) ?? { key, label, count: 0, win: 0, loss: 0, breakeven: 0, net: 0 };
  r.count += 1; r[outcome] += 1; r.net += net;
  rows.set(key, r);
}

/**
 * Realized P&L by exit reason, over LEGS (each leg has its own reason; the
 * engine does not record which signal opened an entry, so "by signal" is by
 * the signal that CLOSED the leg).
 */
export function pnlByExitReason(trades: readonly Trade[]): GroupRow[] {
  const rows = new Map<string, GroupRow>();
  for (const t of trades) {
    if (!isClosedLeg(t)) continue;
    const reason = t.exitReason?.trim() || "unlabelled";
    tally(rows, reason, reason, outcomeOf(t.pnl, t.entryPrice * Math.abs(t.qty)), t.pnl);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export function pnlBySide(entries: readonly ReportEntry[]): GroupRow[] {
  const rows = new Map<string, GroupRow>();
  for (const e of entries) tally(rows, e.side, e.side === "long" ? "Long" : "Short", e.outcome, e.netPnl);
  return [...rows.values()];
}

export type Period = "day" | "week" | "month" | "quarter" | "year";
export const PERIODS: readonly Period[] = ["day", "week", "month", "quarter", "year"];
/** More rows than this and a period is not offered. */
export const MAX_PERIOD_ROWS = 400;

/** The UTC start of the period containing `ms`. Weeks start Monday 00:00 UTC. */
export function periodStart(ms: number, period: Period): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  switch (period) {
    case "day": return Date.UTC(y, m, d.getUTCDate());
    case "week": return Date.UTC(y, m, d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    case "month": return Date.UTC(y, m, 1);
    case "quarter": return Date.UTC(y, m - (m % 3), 1);
    case "year": return Date.UTC(y, 0, 1);
  }
}

function nextPeriod(start: number, period: Period): number {
  const d = new Date(start);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  switch (period) {
    case "day": return Date.UTC(y, m, day + 1);
    case "week": return Date.UTC(y, m, day + 7);
    case "month": return Date.UTC(y, m + 1, 1);
    case "quarter": return Date.UTC(y, m + 3, 1);
    case "year": return Date.UTC(y + 1, 0, 1);
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function periodLabel(start: number, period: Period): string {
  const d = new Date(start);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  switch (period) {
    case "day": return d.toISOString().slice(0, 10);
    case "week": return `wk of ${d.toISOString().slice(0, 10)}`;
    case "month": return `${MONTHS[m]} ${y}`;
    case "quarter": return `Q${Math.floor(m / 3) + 1} ${y}`;
    case "year": return String(y);
  }
}

/** How many periods the window spans. */
export function periodCount(fromMs: number, toMs: number, period: Period): number {
  let n = 0;
  for (let s = periodStart(fromMs, period); s <= toMs && n <= MAX_PERIOD_ROWS; s = nextPeriod(s, period)) n++;
  return n;
}

/** The coarsest-useful default: about a dozen to a few dozen rows. */
export function defaultPeriod(fromMs: number, toMs: number): Period {
  const days = (toMs - fromMs) / DAY_MS;
  return days <= 31 ? "day" : days <= 180 ? "week" : days <= 3 * 365 ? "month" : days <= 10 * 365 ? "quarter" : "year";
}

/**
 * Realized P&L per UTC period, by EXIT time, for every period of the window —
 * a period with no exit is a row with count 0 (its realized P&L is zero, and
 * is shown as no exits rather than as a result).
 */
export function periodic(entries: readonly ReportEntry[], period: Period, fromMs: number, toMs: number): (GroupRow & { start: number })[] {
  const rows = new Map<string, GroupRow & { start: number }>();
  for (let s = periodStart(fromMs, period), n = 0; s <= toMs && n < MAX_PERIOD_ROWS; s = nextPeriod(s, period), n++) {
    rows.set(String(s), { key: String(s), start: s, label: periodLabel(s, period), count: 0, win: 0, loss: 0, breakeven: 0, net: 0 });
  }
  for (const e of entries) {
    const s = periodStart(e.exitTime, period);
    const r = rows.get(String(s));
    if (r) { r.count += 1; r[e.outcome] += 1; r.net += e.netPnl; }
  }
  return [...rows.values()];
}

export type TimeBucket = "hour" | "weekday" | "month";

/** Outcomes by UTC hour / weekday / month of the entry or the exit. Every bucket is listed. */
export function timeBuckets(entries: readonly ReportEntry[], bucket: TimeBucket, basis: "entry" | "exit"): GroupRow[] {
  const keys = bucket === "hour" ? Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`)
    : bucket === "weekday" ? WEEKDAYS : MONTHS;
  const rows = new Map<string, GroupRow>(keys.map((k) => [k, { key: k, label: k, count: 0, win: 0, loss: 0, breakeven: 0, net: 0 }]));
  for (const e of entries) {
    const d = new Date(basis === "entry" ? e.entryTime : e.exitTime);
    const k = bucket === "hour" ? keys[d.getUTCHours()]! : bucket === "weekday" ? keys[(d.getUTCDay() + 6) % 7]! : keys[d.getUTCMonth()]!;
    const r = rows.get(k)!;
    r.count += 1; r[e.outcome] += 1; r.net += e.netPnl;
  }
  return [...rows.values()];
}

// ── Benchmark ───────────────────────────────────────────────────────────────

export interface Benchmark {
  /** Marked value of the same initial capital held from the first bar. */
  points: SeriesPoint[];
  net: number;
  netPct: number;
  firstBarTime: number;
  lastBarTime: number;
  /** The candles start later than the run's window does (beyond a session gap). */
  partial: boolean;
  /** The candles end earlier than the run's window does (beyond a session gap). */
  partialEnd: boolean;
}

/** A weekend plus a holiday: no missing data is claimed inside this. */
const SESSION_GAP_MS = 4 * DAY_MS;

/**
 * Buy and hold over the run's own window, with the run's capital and
 * commission: buy at the first bar's OPEN (paying one commission), mark at
 * each bar's CLOSE on that bar's open time — the strategy curve's own
 * convention — and sell at the last close paying a second commission in the
 * final figure. Slippage and spread are not applied (said beside it).
 * Long only; null when no candle falls in the window.
 */
export function buyAndHold(
  candles: readonly Pick<Candle, "openTime" | "open" | "close">[],
  startMs: number, endMs: number, initialCapital: number, commissionPct: number,
): Benchmark | null {
  const bars = candles.filter((c) => c.openTime >= startMs && c.openTime <= endMs && c.open > 0 && c.close > 0);
  if (bars.length === 0 || !(initialCapital > 0)) return null;
  const fee = Math.max(0, commissionPct) / 100;
  const qty = initialCapital / (bars[0]!.open * (1 + fee));
  const points = bars.map((c) => ({ t: c.openTime, value: qty * c.close }));
  const last = bars[bars.length - 1]!;
  const net = qty * last.close * (1 - fee) - initialCapital;
  const step = bars.length > 1 ? bars[1]!.openTime - bars[0]!.openTime : DAY_MS;
  const tolerance = Math.max(1.5 * step, SESSION_GAP_MS);
  return {
    points, net, netPct: (net / initialCapital) * 100,
    firstBarTime: bars[0]!.openTime, lastBarTime: last.openTime,
    partial: bars[0]!.openTime - startMs > tolerance,
    partialEnd: endMs - last.openTime > tolerance,
  };
}

// ── Reconciliation ──────────────────────────────────────────────────────────

export interface ReconcileCheck { label: string; ok: boolean; detail: string }

/** R22-06: a position still open at the end that the run marked in its curve but did not record. */
export interface OpenAtEnd {
  /** Marked equity at the curve's last point − (capital + closed net): the open position's unrealized P&L. */
  unrealized: number;
  /** The curve's last point (the last close it was marked at). */
  at: number;
}

/**
 * R22-06: the unrealized P&L of a position open at the end, when the run did
 * not record it as `openTrade` (a Pine run marks open positions in its curve
 * — `strategy.equity` — and records none). Derived ONLY when realized P&L
 * reconciles: the stored curve at the last exit (the first point at or after
 * it; the first point when nothing closed) equals capital + closed net, so
 * every later move of the curve is an open position's mark. Anything else is
 * left to `reconcile` to report as a mismatch — nothing is explained away.
 */
export function openAtEnd(
  bt: Pick<Backtest, "initialCapital" | "equityCurve"> & { metrics: BacktestMetrics },
  trades: readonly Trade[],
): OpenAtEnd | null {
  const m = bt.metrics;
  const curve = bt.equityCurve;
  if (m.openTrade || !curve || curve.length < 2) return null;
  const want = bt.initialCapital + m.netProfit;
  const tol = Math.max(1e-6, Math.abs(want) * 1e-9);
  const last = curve[curve.length - 1]!;
  if (Math.abs(last.equity - want) <= tol) return null;
  const closed = trades.filter(isClosedLeg);
  const lastExit = closed.length > 0 ? Math.max(...closed.map((t) => t.exitTime)) : null;
  if (lastExit === null && m.totalTrades > 0) return null;
  const anchor = lastExit === null ? curve[0] : curve.find((p) => p.t >= lastExit);
  if (!anchor || anchor === last || Math.abs(anchor.equity - want) > tol) return null;
  return { unrealized: last.equity - want, at: last.t };
}

/**
 * The report's figures against the run's stored totals. Every check that can
 * be made is listed; a failure is shown on the report rather than smoothed
 * over (an old run whose trade rows were cut short, for instance).
 */
export function reconcile(
  bt: Pick<Backtest, "initialCapital" | "equityCurve"> & { metrics: BacktestMetrics },
  trades: readonly Trade[],
): ReconcileCheck[] {
  const m = bt.metrics;
  const closed = trades.filter(isClosedLeg);
  const sum = closed.reduce((s, t) => s + t.pnl, 0);
  const tol = Math.max(1e-6, Math.abs(bt.initialCapital) * 1e-9, Math.abs(m.netProfit) * 1e-9);
  const checks: ReconcileCheck[] = [
    { label: "Closed trade rows", ok: closed.length === m.totalTrades,
      detail: `${closed.length} closed rows; the run recorded ${m.totalTrades} closed legs` },
    { label: "Net P&L", ok: Math.abs(sum - m.netProfit) <= tol,
      detail: `trade rows sum to ${sum.toFixed(2)}; the run recorded ${m.netProfit.toFixed(2)}` },
  ];
  const lastCum = [...closed].sort((a, b) => a.exitTime - b.exitTime || a.tradeNo - b.tradeNo).at(-1)?.cumProfit;
  if (finite(lastCum)) {
    checks.push({ label: "Cumulative column", ok: Math.abs(lastCum - m.netProfit) <= tol,
      detail: `last cumulative ${lastCum.toFixed(2)}; net ${m.netProfit.toFixed(2)}` });
  }
  if (m.entries !== undefined) {
    const es = entriesOf(trades, null);
    const n = es.length;
    checks.push({ label: "Entries", ok: n === m.entries, detail: `${n} entries in the rows; the run recorded ${m.entries}` });
    // The engine counts net > 0 a win; the report's breakevens sit between, so a stored win may be one of them.
    const s = tradeStats(es);
    const storedWins = tradeFigures(m).wins;
    checks.push({ label: "Winning entries", ok: storedWins >= s.wins && storedWins <= s.wins + s.breakevens,
      detail: `${s.wins} winning entries in the rows (${s.breakevens} breakeven); the run recorded ${storedWins}` });
  }
  const curve = bt.equityCurve;
  if (curve && curve.length > 0 && !m.openTrade) {
    const end = curve[curve.length - 1]!.equity;
    const want = bt.initialCapital + m.netProfit;
    const open = openAtEnd(bt, trades);
    checks.push({ label: "Final equity", ok: open !== null || Math.abs(end - want) <= Math.max(tol, Math.abs(want) * 1e-9),
      detail: open
        ? `curve ends at ${end.toFixed(2)}: capital + net ${want.toFixed(2)} plus ${open.unrealized.toFixed(2)} on a position open at the end`
        : `curve ends at ${end.toFixed(2)}; capital + net is ${want.toFixed(2)}` });
  }
  return checks;
}

/**
 * How many of the report's breakevens the stored headline counted among its
 * LOSSES (it counts net ≤ 0 a loss, net > 0 a win). A breakeven inside the
 * tolerance with a tiny positive P&L was a stored win and is not taken out of
 * the losses. Entries basis only; a leg-based headline is left as recorded.
 */
export function breakevensAmongLosses(m: BacktestMetrics, stats: TradeStats): number {
  const f = tradeFigures(m);
  if (f.basis !== "entries") return 0;
  const storedAsWins = Math.max(0, f.wins - stats.wins);
  return Math.max(0, Math.min(f.losses, stats.breakevens - storedAsWins));
}

// ── R23 D6: growth & decline, exposure, excursions ──────────────────────────

/** One stretch when marked equity closed below its previous high. */
export interface DeclinePeriod {
  /** The high it fell from (the last point at that high). */
  peakTime: number;
  /** The deepest point, on the headline's basis (the curve's drawdown at each bar's low). */
  troughTime: number;
  depthPct: number;
  /** The first point back at or above the high; null when the run ended below it. */
  recoveredTime: number | null;
}

export interface DeclineSummary {
  /** Deepest first. */
  periods: DeclinePeriod[];
  /** Share of the curve's span spent closed below a previous high, %. */
  belowHighPct: number;
  endsInDecline: boolean;
  /** The deepest stored drawdown at any bar's low (the headline's basis), which a period may not contain. */
  worstDip: { pct: number; time: number } | null;
  /** Points on the stored curve (an older run stored a sample, not every bar). */
  points: number;
}

/**
 * Growth and decline periods of the STORED curve (in time order, as stored): a decline starts at the
 * first point that closes below the running high and ends at the first point
 * back at or above it. Its depth is the deepest stored drawdown inside it (the
 * marked basis the headline uses). Null without at least two points.
 */
export function declinePeriods(curve: readonly EquityPoint[] | null): DeclineSummary | null {
  if (!curve || curve.length < 2) return null;
  const periods: DeclinePeriod[] = [];
  let peak = curve[0]!.equity;
  let peakTime = curve[0]!.t;
  let open: (DeclinePeriod & { startTime: number }) | null = null;
  let below = 0;
  /** Depth on the headline's basis: the stored drawdown (marked at the bar's low), else the close's. */
  const depthAt = (p: EquityPoint): number =>
    finite(p.drawdownPct) ? Math.abs(p.drawdownPct) : peak > 0 ? Math.max(0, ((peak - p.equity) / peak) * 100) : 0;
  let worstDip: DeclineSummary["worstDip"] = null;
  for (let i = 0; i < curve.length; i++) {
    const p = curve[i]!;
    const eps = Math.abs(peak) * 1e-9;
    const dd = depthAt(p);
    // Recheck HIGH: the headline basis (each bar's low) is its own figure. A bar making a new closing
    // high with a position open has a low under its own close; that is not a period below a high.
    if (dd > 1e-9 && (worstDip === null || dd > worstDip.pct)) worstDip = { pct: dd, time: p.t };
    if (p.equity < peak - eps) {
      if (!open) open = { peakTime, troughTime: p.t, depthPct: dd, recoveredTime: null, startTime: p.t };
      else if (dd > open.depthPct) { open.depthPct = dd; open.troughTime = p.t; }
      continue;
    }
    if (open) {
      // Review M: the bar that restores the high may itself have dipped deeper on its low.
      if (dd > open.depthPct) { open.depthPct = dd; open.troughTime = p.t; }
      below += p.t - open.startTime;
      const { startTime: _s, ...done } = open;
      periods.push({ ...done, recoveredTime: p.t });
      open = null;
    }
    peak = p.equity;
    peakTime = p.t;
  }
  const last = curve[curve.length - 1]!.t;
  const endsInDecline = open !== null;
  if (open) {
    below += last - open.startTime;
    const { startTime: _s, ...done } = open;
    periods.push(done);
  }
  const span = last - curve[0]!.t;
  return {
    periods: periods.sort((a, b) => b.depthPct - a.depthPct),
    belowHighPct: span > 0 ? (below / span) * 100 : 0,
    endsInDecline,
    points: curve.length,
    worstDip,
  };
}

export interface Exposure {
  /** Share of the window with a position held (union of entry → exit, open trades to the end), %. */
  timeInMarketPct: number;
  /** Entry notional over the marked equity at the close before its bar, %, across closed entries; null without a curve. */
  avgCommittedPct: number | null;
  maxCommittedPct: number | null;
}

/**
 * How much of the time and of the capital the strategy used. Cash only: the
 * engine has no margin or leverage, so this is never a margin figure.
 */
export function exposure(
  trades: readonly Trade[], entries: readonly ReportEntry[], curve: readonly EquityPoint[] | null, startMs: number, endMs: number,
): Exposure | null {
  const span = endMs - startMs;
  if (trades.length === 0 || !(span > 0)) return null;
  const spans = trades
    .map((t) => [Math.max(startMs, t.entryTime), Math.min(endMs, t.exitTime ?? endMs)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let held = 0;
  let from = -Infinity;
  let to = -Infinity;
  for (const [a, b] of spans) {
    if (a > to) { if (to > from) held += to - from; from = a; to = b; } else to = Math.max(to, b);
  }
  if (to > from) held += to - from;
  const shares: number[] = [];
  if (curve && curve.length > 0) {
    // The stored curve is in time order; entries are walked in entry order with one moving pointer.
    let i = -1;
    for (const e of [...entries].sort((a, b) => a.entryTime - b.entryTime)) {
      // Review M: strictly before — the point stamped at the entry bar is that bar's close, which already
      // marks the new position (its fee and the bar's move).
      while (i + 1 < curve.length && curve[i + 1]!.t < e.entryTime) i += 1;
      const at = i >= 0 ? curve[i]! : null;
      if (at && at.equity > 0) shares.push((e.notional / at.equity) * 100);
    }
  }
  return {
    timeInMarketPct: (held / span) * 100,
    avgCommittedPct: shares.length ? shares.reduce((a, b) => a + b, 0) / shares.length : null,
    maxCommittedPct: shares.length ? Math.max(...shares) : null,
  };
}

/** The run's own costs that put a fill past its trigger (`excursionAllowanceOf`); null when unknown. */
export interface ExcursionAllowance { slippageTicks: number; tickSize: number | null; halfSpread: number | null }

/**
 * Review HIGH / recheck M: the legs whose stored excursions cannot be right.
 * Native runs recorded before R23 left the exit bar out of a leg's run-up /
 * adverse move, so a +5% target could store a 1% run-up. A long leg whose
 * run-up is below its own price move, or whose adverse move is below its own
 * loss, beyond what the run's own slippage, tick rounding and half-spread can
 * explain (the adverse move is measured to the trigger, the move after those
 * costs), is returned by trade number. Those legs are withheld — never clamped.
 */
export function unreliableExcursionLegs(trades: readonly Trade[], allowance: ExcursionAllowance | null): Set<number> {
  const out = new Set<number>();
  for (const t of trades) {
    // Long legs only: the native engine is long-only, and a short's stored signs are the Pine engine's own.
    if (t.direction !== "long" || t.exitTime === null || !finite(t.pnlPct) || !finite(t.runUpPct) || !finite(t.drawdownPct)) continue;
    const move = t.pnlPct;
    const costs = allowance && t.entryPrice > 0
      ? (((allowance.slippageTicks + 1) * (allowance.tickSize ?? 0) + (allowance.halfSpread ?? 0)) / t.entryPrice) * 100 : 0;
    const tol = Math.max(0.05, Math.abs(move) * 0.1) + costs;
    if (t.runUpPct < move - tol || Math.abs(t.drawdownPct) < -move - tol) out.add(t.tradeNo);
  }
  return out;
}

/** The allowance a stored run's own record gives (`resultProvenance.costs`); tick and spread may be absent on older runs. */
export function excursionAllowanceOf(bt: Pick<Backtest, "slippageTicks" | "resultProvenance">): ExcursionAllowance {
  const costs = (bt.resultProvenance as { costs?: { tickSize?: unknown; spread?: { meanHalfSpread?: unknown } } } | null | undefined)?.costs;
  return {
    slippageTicks: Number.isFinite(bt.slippageTicks) ? bt.slippageTicks : 0,
    tickSize: typeof costs?.tickSize === "number" && costs.tickSize > 0 ? costs.tickSize : null,
    halfSpread: typeof costs?.spread?.meanHalfSpread === "number" && costs.spread.meanHalfSpread >= 0 ? costs.spread.meanHalfSpread : null,
  };
}

/** The entries (by side and entry time, as `entriesOf` groups legs) with any withheld leg. */
export function entryKeysOf(trades: readonly Trade[], legs: ReadonlySet<number>): Set<string> {
  return new Set(trades.filter((t) => legs.has(t.tradeNo)).map((t) => `${t.direction}|${t.entryTime}`));
}

export interface ExcursionRow { entryTime: number; returnPct: number; runUpPct: number; adversePct: number; outcome: Outcome }
export interface ExcursionSummary {
  rows: ExcursionRow[];
  /** Mean bar-based run-up of the winners, %; null without a winner. */
  avgWinRunUpPct: number | null;
  /** Mean bar-based adverse move of the losers, %; null without a loser. */
  avgLossAdversePct: number | null;
  /** How much of their run-up the winners kept: mean of net return ÷ run-up, %. */
  winCapturePct: number | null;
}


/**
 * The engine's bar-based excursions per entry, beside its net return. Null
 * when no entry recorded them (older runs); the order of high and low inside a
 * bar is not known, which the report says.
 */
export function excursionSummary(entries: readonly ReportEntry[], withheld: ReadonlySet<string> = new Set()): ExcursionSummary | null {
  const rows: ExcursionRow[] = entries
    .filter((e) => !withheld.has(`${e.side}|${e.entryTime}`))
    .filter((e) => e.runUpPct !== null && e.adversePct !== null && e.returnPct !== null)
    .map((e) => ({ entryTime: e.entryTime, returnPct: e.returnPct!, runUpPct: e.runUpPct!, adversePct: Math.abs(e.adversePct!), outcome: e.outcome }));
  if (rows.length === 0) return null;
  const wins = rows.filter((r) => r.outcome === "win");
  const losses = rows.filter((r) => r.outcome === "loss");
  return {
    rows,
    avgWinRunUpPct: mean(wins.map((r) => r.runUpPct)),
    avgLossAdversePct: mean(losses.map((r) => r.adversePct)),
    winCapturePct: mean(wins.filter((r) => r.runUpPct > 0).map((r) => (r.returnPct / r.runUpPct) * 100)),
  };
}

// ── R25: the tester's headline strip ────────────────────────────────────────

/**
 * The figures the Strategy Tester's summary strip prints, in one place, so a
 * test can hold them against an independent recomputation from the trade
 * rows and the stored curve (tests/strategyHeadlineR25.test.ts). Everything
 * is the run's own record (`tradeFigures` over the stored metrics, the
 * marked drawdown of the stored curve) or `tradeStats` over its rows; a
 * figure that is not defined is null WITH the reason the strip prints.
 */
export interface HeadlineSummary {
  net: number;
  netPct: number;
  /** Headline (every bar) marked drawdown, % of the running peak. */
  maxDrawdownPct: number;
  /** Its amount in currency, only where the stored curve says it exactly. */
  maxDrawdownAmount: number | null;
  /** The trade population the counts are in: entries, or exit legs on older rows. */
  basis: "entries" | "legs";
  trades: number;
  legs: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  winRateWhyNot: string | null;
  profitFactor: number | null;
  profitFactorWhyNot: string | null;
  /** Mean net P&L per closed entry (from the rows); null without rows. */
  avgTrade: number | null;
  avgTradePct: number | null;
  /** Unrealized P&L of a position open at the end; never inside `net`. */
  openPnl: number | null;
}

export function headlineSummary(
  bt: Pick<Backtest, "initialCapital" | "equityCurve"> & { metrics: BacktestMetrics },
  trades: readonly Trade[],
  commissionPct: number | null,
): HeadlineSummary {
  const m = bt.metrics;
  const f = tradeFigures(m);
  const marked = markedDrawdown(bt.equityCurve, m.maxDrawdownPct);
  const stats = trades.length > 0 ? tradeStats(entriesOf(trades, commissionPct)) : null;
  const open = m.openTrade ? m.openTrade.unrealizedPnl : openAtEnd(bt, trades)?.unrealized ?? null;
  return {
    net: m.netProfit,
    netPct: m.netProfitPct,
    maxDrawdownPct: m.maxDrawdownPct,
    maxDrawdownAmount: marked && !marked.sampled && marked.amount !== null ? marked.amount : null,
    basis: f.basis,
    trades: f.count,
    legs: f.legs,
    wins: f.wins,
    losses: f.losses,
    winRatePct: f.count > 0 ? f.winRatePct : null,
    winRateWhyNot: f.count > 0 ? null : "no closed trades",
    profitFactor: f.count > 0 && f.profitFactor !== null && Number.isFinite(f.profitFactor) ? f.profitFactor : null,
    profitFactorWhyNot: f.count === 0 ? "no closed trades" : f.profitFactor === null || !Number.isFinite(f.profitFactor)
      ? (f.wins > 0 ? "no losing trades" : "no gross profit or loss") : null,
    // R25 re-review: the average is in the headline's own unit — per entry, or per exit leg on a run that recorded only legs (a Pine run).
    avgTrade: f.basis === "legs" ? (f.count > 0 ? m.netProfit / f.count : null) : stats?.expectancy ?? null,
    avgTradePct: f.basis === "legs" ? (f.count > 0 && Number.isFinite(m.avgTradePct) ? m.avgTradePct : null) : stats && stats.entries > 0
      ? (() => { const xs = entriesOf(trades, commissionPct).map((e) => e.returnPct).filter(finite); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; })()
      : null,
    openPnl: open !== null && open !== 0 ? open : null,
  };
}
