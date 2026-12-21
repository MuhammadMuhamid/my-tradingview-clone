/**
 * R25 (pages review): what a run CAME TO, for the Results list — read from the
 * stores the Research pages already read (backtests, the searches list with its
 * rank-1 setting, Stress analyses and their window backtests). Never invented:
 * a run with nothing recorded yet, or a kind whose outcome lives on its own page
 * (recipes), says so with `net: null`.
 */
import type { Backtest, StressRun } from "@/lib/types";
import type { OptimizationBest, RunHistoryItem } from "@/lib/api";
import { profitFactorText, tradeFigures } from "@/lib/backtestFigures";
import { fmtNum, fmtPct } from "@/lib/format";

export interface RunOutcome {
  /** The headline net %, or null when there is none to state. */
  net: number | null;
  /** One short line beside it. */
  detail: string;
}

export interface OutcomeSources {
  backtests: ReadonlyMap<string, Backtest>;
  searches: ReadonlyMap<string, OptimizationBest | null>;
  stress: ReadonlyMap<string, StressRun>;
}

export function runOutcome(r: RunHistoryItem, src: OutcomeSources): RunOutcome {
  if (r.kind === "backtest") {
    const b = src.backtests.get(r.id);
    const m = b?.status === "done" ? b.metrics : null;
    if (!m) return { net: null, detail: "" };
    const f = tradeFigures(m);
    // R25 (pages review F3): a run with no trade has no result to sign — "+0.00%" in green read as a flat win.
    if (f.count === 0) return { net: null, detail: "no trades" };
    return { net: m.netProfitPct, detail: `PF ${profitFactorText(f)} · ${f.count} trade${f.count === 1 ? "" : "s"} · DD ${fmtNum(m.maxDrawdownPct, 1)}%` };
  }
  if (r.kind === "search") {
    const best = src.searches.get(r.id);
    if (!best) return { net: null, detail: src.searches.has(r.id) ? "No setting ranked" : "" };
    const later = best.outOfSample.netPct;
    return {
      net: best.inSample.netPct,
      detail: `best score ${best.infinite ? "∞" : best.score === null ? "—" : fmtNum(best.score, 2)} · later part ${later === null ? "—" : fmtPct(later)}`,
    };
  }
  if (r.kind === "stress") {
    const run = src.stress.get(r.id);
    if (!run) return { net: null, detail: "" };
    const done = run.windows
      .map((w) => src.backtests.get(w.backtestId))
      .filter((b): b is Backtest => !!b && b.status === "done" && !!b.metrics);
    const nets = done.filter((b) => tradeFigures(b.metrics!).count > 0).map((b) => b.metrics!.netProfitPct);
    if (done.length > 0 && nets.length === 0) return { net: null, detail: "no trades in any window" };
    if (nets.length === 0) return { net: null, detail: `${run.windows.length} window${run.windows.length === 1 ? "" : "s"}` };
    const worst = Math.min(...nets);
    return { net: worst, detail: `worst of ${nets.length}/${run.windows.length} window${run.windows.length === 1 ? "" : "s"}` };
  }
  return { net: null, detail: "On its own page" };
}
