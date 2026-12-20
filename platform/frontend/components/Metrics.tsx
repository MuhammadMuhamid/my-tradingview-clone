import type { BacktestMetrics } from "@/lib/types";
import type { MarkedDrawdown } from "@/lib/strategyReport";
import { fmtNum, fmtPct, signClass } from "@/lib/format";
import {
  drawdownText,
  LOW_SAMPLE_RUN, avgIsLegMean, profitFactorText, profitFactorTone, tradeFigures, unitOf, winRateText,
} from "@/lib/backtestFigures";

function Tile({ label, value, valueClass = "text-ink", sub, title, compact = false, aside }: {
  label: string; value: string; valueClass?: string; sub?: string; title?: string; compact?: boolean;
  /** R23 D6: a muted figure beside the value (the win rate's wins / denominator). */
  aside?: string;
}) {
  return (
    <div className={compact ? "shrink-0" : "rounded-md border border-border bg-surface px-4 py-3"} title={title} data-metric-tile="">
      <div className="text-xs text-ink-muted">{label}</div>
      <div className={`${compact ? "mt-0.5 text-[15px] leading-5" : "mt-1 text-xl"} font-semibold tabular ${valueClass}`}>
        {value}{aside && <span className="ml-1.5 text-xs font-normal text-ink-muted">{aside}</span>}
      </div>
      {sub && <div className="mt-0.5 text-xs text-ink-faint tabular">{sub}</div>}
    </div>
  );
}

/**
 * TradingView-style headline metrics. Win rate and R:R are shown together —
 * win rate alone is meaningless (a low win rate with high R:R can still win).
 *
 * ── One population, named ──────────────────────────────────────────────────
 *
 * The trade count, win rate, profit factor and average trade are all over the
 * same population — ENTRIES wherever the run recorded them — and the unit is
 * printed on the count. These tiles printed a LEG count and leg win rate above
 * a windows table whose rates were over entries, so the headline and the rows
 * beneath it could not be added up or compared. See `lib/backtestFigures.ts`.
 *
 * ── What the headline covers ───────────────────────────────────────────────
 *
 * The WHOLE requested window, validation included. The validation window is
 * the last part of this same simulation, not a withheld one; saying so here is
 * what stops a reader taking the headline for a development-only figure.
 */
export function Metrics({ m, initialCapital, currency = null, drawdown = null, breakevens = null, openUnrealized = null, compact = false }: {
  m: BacktestMetrics;
  initialCapital: number;
  /** R20-03A: the quote currency every amount is in (`reportCurrency`); null prints no unit. */
  currency?: string | null;
  /** R20-03A: the marked drawdown read off the stored curve, for its currency amount. */
  drawdown?: MarkedDrawdown | null;
  /** R20-03A: breakevens the stored headline counted as losses (`breakevensAmongLosses`). */
  breakevens?: number | null;
  /** R22-06: a position open at the end that the curve marks but the run did not record (`openAtEnd`). */
  openUnrealized?: number | null;
  /** The chart tester's one-row form of the same tiles. */
  compact?: boolean;
}) {
  const f = tradeFigures(m);
  const unit = unitOf(f.basis);
  const tone = profitFactorTone(f);
  const pf = f.profitFactor;
  const cur = currency ? ` ${currency}` : "";
  /*
   * R20-03A: breakevens are said, and taken out of the losses they were
   * counted among — only when the rows are entries, the same population.
   */
  const be = breakevens !== null && breakevens > 0 && f.basis === "entries" && breakevens <= f.losses ? breakevens : 0;
  /*
   * The amount is the deepest STORED point's; when the stored curve is
   * sampled and shallower than the headline, no amount is printed beside a
   * percentage it does not belong to.
   */
  const ddAmount = drawdown && !drawdown.sampled && drawdown.amount !== null && drawdown.amount > 0
    ? `${fmtNum(drawdown.amount)}${cur}` : undefined;
  /*
   * R22-06: the basis is on the tile, not only in its tooltip — this is the
   * drawdown of equity INCLUDING open positions, which is why it can exceed
   * the closed-trade drawdown (All metrics shows both, named).
   */
  const ddBasis = m.maxDrawdownPct > 0 ? "equity incl. open" : "none";
  // An exact zero (nothing traded) is neither a gain nor a loss.
  const zeroTone = (n: number): string => (n === 0 ? "text-ink" : signClass(n));
  const open = m.openTrade ? m.openTrade.unrealizedPnl : openUnrealized;
  const tiles = (
    <>
      <Tile
        compact={compact}
        label="Net P&L"
        value={fmtPct(m.netProfitPct)}
        valueClass={zeroTone(m.netProfitPct)}
        sub={`${fmtNum(m.netProfit)}${cur} / ${fmtNum(initialCapital, 0)}${open !== null && open !== undefined && open !== 0 ? ` · open ${open > 0 ? "+" : ""}${fmtNum(open)}` : ""}`}
        title={`Closed trades, net of commission, slippage and spread, over the initial capital. An open position is not included${open ? ` (open at the end: ${fmtNum(open)}${cur} unrealized, marked at the last close)` : ""}.`}
      />
      <Tile
        compact={compact}
        label="Max drawdown"
        value={drawdownText(m.maxDrawdownPct, (n) => fmtNum(n))}
        valueClass={m.maxDrawdownPct < 20 ? "text-ink" : "text-down"}
        sub={ddAmount ? `${ddAmount} · ${ddBasis}` : ddBasis}
        title="Marked equity (open positions at each bar's low), peak to trough, as a share of the peak. Every bar, before the stored curve was sampled."
      />
      <Tile
        compact={compact}
        label="Win rate"
        value={winRateText(f)}
        {...(f.count > 0 ? { aside: `${f.wins}/${f.count}` } : {})}
        sub={be > 0 ? `${f.wins}W / ${f.losses - be}L / ${be}BE ${unit}` : `${f.wins}W / ${f.losses}L ${unit}`}
        {...(be > 0 ? { title: `${be} ${be === 1 ? "entry" : "entries"} closed at exactly zero net P&L — neither won nor lost; the win rate counts them in its denominator.` } : {})}
      />
      <Tile
        compact={compact}
        label="Profit factor"
        value={profitFactorText(f)}
        valueClass={tone === "up" ? "text-up" : tone === "down" ? "text-down" : "text-ink-muted"}
        sub={f.count === 0 ? "no trades"
          : pf === null ? "no losing trades" : pf < 1.3 ? "below 1.3 bar" : pf >= 1.5 ? "good" : ""}
      />
      <Tile
        compact={compact}
        label={f.basis === "entries" ? "Trades (entries)" : "Trades (exit legs)"}
        value={String(f.count)}
        valueClass={f.count >= LOW_SAMPLE_RUN ? "text-ink" : "text-ink-muted"}
        sub={f.count < LOW_SAMPLE_RUN ? `< ${LOW_SAMPLE_RUN} = low sample` : `avg ${fmtNum(m.avgBarsPerEntry ?? m.avgBarsInTrade, 0)} bars`}
        title={f.basis === "entries"
          ? `${f.count} entries closed as ${f.legs} exit legs — a partial take-profit closes one entry as several. The trade list has one row per leg.`
          : "This run was recorded before entries were counted separately, so its trades are exit legs."}
      />
      <Tile
        compact={compact}
        label={f.basis === "entries" && !avgIsLegMean(m) ? "Avg entry" : "Avg trade"}
        value={f.count === 0 ? "—" : fmtPct(f.avgPct)}
        valueClass={f.count === 0 ? "text-ink-muted" : zeroTone(f.avgPct)}
        sub={`comm ${fmtNum(m.commissionPaid)}${cur}`}
        {...(avgIsLegMean(m) ? { title: "Per exit leg: this run did not record a per-entry mean." } : {})}
      />
    </>
  );
  if (compact) {
    return (
      <section aria-label="Headline metrics"
        className="flex flex-nowrap gap-x-8 overflow-x-auto whitespace-nowrap pb-1">
        {tiles}
      </section>
    );
  }
  return (
    <section aria-label="Headline metrics" className="space-y-1.5">
      <p className="text-xs text-ink-faint">
        Whole window, including the validation window. Trade figures are per {unit === "entries" ? "entry" : "exit leg"}.
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {tiles}
      </div>
    </section>
  );
}
