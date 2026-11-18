/**
 * Trade statistics shared by the research scripts: what one coin's run
 * produced, how runs add up, and the figures a report prints.
 */
import type { ClosedLeg } from "../../src/engine/broker";

/** Everything measured for one setting, summed over coins (or for one coin). */
export interface Agg {
  net: number; entries: number; wins: number; losses: number;
  grossWin: number; grossLoss: number;
  /** Entries whose last exit was the stop: before TP1, or after TP1 on the runner. */
  slHits: number; slBeforeTp1: number; slAfterTp1: number;
  tp1Hits: number;
  /** Entries closed entirely at the target (TP1 sized 100%). */
  fullTp: number;
  /** Runners closed by the trailing EMA. */
  trailExits: number;
  openAtEnd: number;
  fees: number; barsHeld: number;
  bestTrade: number; worstTrade: number; maxLossStreak: number;
  coins: number; coinsUp: number; worstDd: number;
  /** Entries planned below / above the 200 EMA (strategies that report it). */
  below200: number; above200: number;
}
export const blank = (): Agg => ({
  net: 0, entries: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0,
  slHits: 0, slBeforeTp1: 0, slAfterTp1: 0, tp1Hits: 0, fullTp: 0, trailExits: 0, openAtEnd: 0,
  fees: 0, barsHeld: 0, bestTrade: -Infinity, worstTrade: Infinity, maxLossStreak: 0,
  coins: 0, coinsUp: 0, worstDd: 0, below200: 0, above200: 0,
});

/** One coin's run, measured. */
export function measure(closed: readonly ClosedLeg[], net: number, dd: number, open: boolean, fees: number): Agg {
  const a = blank();
  const byEntry = new Map<number, ClosedLeg[]>();
  for (const l of closed) {
    const list = byEntry.get(l.entryTime) ?? [];
    list.push(l);
    byEntry.set(l.entryTime, list);
  }
  let streak = 0;
  for (const legs of [...byEntry.values()].sort((x, y) => x[0]!.entryTime - y[0]!.entryTime)) {
    const pnl = legs.reduce((s, l) => s + (l.pnl ?? 0), 0);
    const tp1 = legs.some((l) => l.exitReason === "TP1");
    const last = legs.reduce((x, y) => ((y.exitTime ?? 0) >= (x.exitTime ?? 0) ? y : x));
    const sl = (last.exitReason ?? "").startsWith("SL");
    a.entries++;
    if (pnl > 0) { a.wins++; a.grossWin += pnl; streak = 0; } else { a.losses++; a.grossLoss -= pnl; streak++; }
    a.maxLossStreak = Math.max(a.maxLossStreak, streak);
    if (tp1) a.tp1Hits++;
    if (sl) { a.slHits++; if (tp1) a.slAfterTp1++; else a.slBeforeTp1++; }
    if (tp1 && legs.every((l) => l.exitReason === "TP1")) a.fullTp++;
    if ((last.exitReason ?? "").startsWith("TP2")) a.trailExits++;
    a.barsHeld += Math.max(...legs.map((l) => l.exitBar)) - legs[0]!.entryBar;
    a.bestTrade = Math.max(a.bestTrade, pnl);
    a.worstTrade = Math.min(a.worstTrade, pnl);
  }
  a.net = net; a.fees = fees; a.worstDd = dd; a.openAtEnd = open ? 1 : 0;
  a.coins = 1; a.coinsUp = net > 0 ? 1 : 0;
  return a;
}

export function merge(into: Agg, x: Agg): void {
  for (const k of ["net", "entries", "wins", "losses", "grossWin", "grossLoss", "slHits", "slBeforeTp1", "slAfterTp1",
    "tp1Hits", "fullTp", "trailExits", "openAtEnd", "fees", "barsHeld", "coins", "coinsUp", "below200", "above200"] as const) into[k] += x[k];
  into.bestTrade = Math.max(into.bestTrade, x.bestTrade);
  into.worstTrade = Math.min(into.worstTrade, x.worstTrade);
  into.maxLossStreak = Math.max(into.maxLossStreak, x.maxLossStreak);
  into.worstDd = Math.max(into.worstDd, x.worstDd);
}


const r2 = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
export const figures = (a: Agg, stake: number) => ({
  netPct: r2(a.coins ? (a.net / (a.coins * stake)) * 100 : 0),
  netUsd: r2(a.net),
  coins: a.coins, coinsUp: a.coinsUp,
  trades: a.entries, wins: a.wins, losses: a.losses,
  winPct: r2(a.entries ? (a.wins / a.entries) * 100 : 0),
  pf: a.grossLoss > 0 ? r2(a.grossWin / a.grossLoss) : null,
  avgWin: r2(a.wins ? a.grossWin / a.wins : 0),
  avgLoss: r2(a.losses ? -a.grossLoss / a.losses : 0),
  expectancy: r2(a.entries ? a.net / a.entries : 0),
  slHits: a.slHits, slBeforeTp1: a.slBeforeTp1, slAfterTp1: a.slAfterTp1,
  tp1Hits: a.tp1Hits, fullTp: a.fullTp, trailExits: a.trailExits, openAtEnd: a.openAtEnd,
  slPct: r2(a.entries ? (a.slHits / a.entries) * 100 : 0),
  tp1Pct: r2(a.entries ? (a.tp1Hits / a.entries) * 100 : 0),
  fees: r2(a.fees),
  avgHoldHours: r2(a.entries ? (a.barsHeld / a.entries) / 4 : 0),
  bestTrade: r2(a.bestTrade), worstTrade: r2(a.worstTrade),
  maxLossStreak: a.maxLossStreak,
  worstCoinDdPct: r2((a.worstDd / stake) * 100),
  below200: a.below200, above200: a.above200,
});

export type Fig = ReturnType<typeof figures>;
