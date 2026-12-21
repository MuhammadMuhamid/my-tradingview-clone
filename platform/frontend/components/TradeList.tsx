import type { Trade } from "@/lib/types";
import { Empty } from "@/components/ui";
import { fmtPrice, fmtPct, fmtNum, fmtDateTime, fmtQty, signClass } from "@/lib/format";
import { tradeNetPct } from "@/lib/backtestFigures";
import { tradeFees } from "@/lib/tradeExport";
import { durationText, unreliableExcursionLegs, type ExcursionAllowance } from "@/lib/strategyReport";

/**
 * One row per exit LEG, the run's own records.
 *
 * R20-03A: size, commission, holding time and the bar-based run-up / adverse
 * excursion are added AFTER the original columns (whose order other surfaces
 * and tests read). A side column appears only when the run has a short — a
 * long-only run does not carry a column that is "long" on every row. The
 * excursions are the engine's own: the highest high / lowest low of the bars
 * held, as % of entry, so a within-bar order is not known (said on hover).
 */
export function TradeList({ trades, commissionPct = null, onJump, excursionAllowance = null }: {
  /** The run's slippage, tick and spread (`excursionAllowanceOf`), so a correct leg is not taken for a defect. */
  excursionAllowance?: ExcursionAllowance | null;
  trades: Trade[];
  /** The run's commission % per fill, for the per-leg commission column. */
  commissionPct?: number | null;
  /** Show a trade on the chart (scrolls to its entry). */
  onJump?: (t: Trade) => void;
}) {
  if (trades.length === 0) {
    return <Empty>No trades in this backtest.</Empty>;
  }
  const hasShort = trades.some((t) => t.direction === "short");
  /* Review HIGH / recheck M: a leg that stored an impossible excursion (exit bar left out) shows "—", said on hover. */
  const withheld = unreliableExcursionLegs(trades, excursionAllowance);
  const unreliable = "Not reliably recorded for this trade (computed before the engine counted the exit bar)";
  return (
    <div className="overflow-x-auto">
      {/*
        Nine columns of dates and numbers cannot fit a phone. `w-full` alone
        makes the table shrink to the viewport and wrap every cell; the minimum
        width is what actually engages the scroll container it sits in, so the
        columns stay readable and the page itself never scrolls sideways.
      */}
      <table className="w-full min-w-[1080px] whitespace-nowrap text-sm tabular">
        <thead>
          <tr className="border-b border-border text-left text-xs text-ink-muted">
            <th className="px-3 py-2 font-medium">#</th>
            <th className="px-3 py-2 font-medium">Entry time</th>
            <th className="px-3 py-2 font-medium text-right">Entry</th>
            <th className="px-3 py-2 font-medium">Exit time</th>
            <th className="px-3 py-2 font-medium text-right">Exit</th>
            <th className="px-3 py-2 font-medium">Reason</th>
            {/*
              C-08: net of costs, the same basis as P/L beside it. It was the
              raw price move, so a trade could read +0.16 % beside a loss.
            */}
            <th className="px-3 py-2 font-medium text-right"
              title="Net of costs: this trade's P/L over what its entry spent. Hover a value for the price move before costs.">
              P/L %
            </th>
            <th className="px-3 py-2 font-medium text-right">P/L</th>
            <th className="px-3 py-2 font-medium text-right">Cumulative</th>
            <th className="px-3 py-2 font-medium text-right">Size</th>
            {commissionPct !== null && (
              <th className="px-3 py-2 font-medium text-right" title="Commission on this leg's entry share and its exit, from the fills">Commission</th>
            )}
            <th className="px-3 py-2 font-medium text-right">Held</th>
            <th className="px-3 py-2 font-medium text-right"
              title={`Bar-based: the best price reached while held, up to the exit, % above entry. Within a bar the order of high and low is the engine's assumption.${withheld.size ? ` ${withheld.size} trade${withheld.size === 1 ? "" : "s"}: not reliably recorded (—).` : ""}`}>Run-up</th>
            <th className="px-3 py-2 font-medium text-right"
              title={`Bar-based: the worst price reached while held, up to the exit, % below entry. Within a bar the order of high and low is the engine's assumption.${withheld.size ? ` ${withheld.size} trade${withheld.size === 1 ? "" : "s"}: not reliably recorded (—).` : ""}`}>Adverse</th>
            {hasShort && <th className="px-3 py-2 font-medium">Side</th>}
            {onJump && <th className="px-3 py-2 font-medium"><span className="sr-only">Chart</span></th>}
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => {
            const open = t.exitTime === null;
            const netPct = tradeNetPct(t);
            return (
            <tr key={t.tradeNo}
                className={`border-b border-border/50 hover:bg-state-hover ${open ? "bg-warn/5" : ""}`}>
              <td className="px-3 py-1.5 text-ink-faint">{t.tradeNo}</td>
              <td className="px-3 py-1.5 text-ink-muted">{fmtDateTime(t.entryTime)}</td>
              <td className="px-3 py-1.5 text-right">{fmtPrice(t.entryPrice)}</td>
              <td className="px-3 py-1.5 text-ink-muted">{open ? "—" : fmtDateTime(t.exitTime)}</td>
              <td className="px-3 py-1.5 text-right">{open ? "—" : fmtPrice(t.exitPrice)}</td>
              <td className="px-3 py-1.5">
                {open
                  ? <span className="rounded bg-warn/15 px-1.5 py-0.5 text-xs font-medium text-warn">OPEN</span>
                  : <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-ink-muted">{t.exitReason ?? "—"}</span>}
              </td>
              <td className={`px-3 py-1.5 text-right ${signClass(netPct)}`}
                title={t.pnlPct === null ? undefined : `${fmtPct(t.pnlPct)} price move before costs`}>
                {fmtPct(netPct)}
              </td>
              <td className={`px-3 py-1.5 text-right ${signClass(t.pnl)}`}>{fmtNum(t.pnl)}</td>
              <td className={`px-3 py-1.5 text-right ${signClass(t.cumProfit)}`}>{fmtNum(t.cumProfit)}</td>
              <td className="px-3 py-1.5 text-right text-ink-muted">{fmtQty(t.qty)}</td>
              {commissionPct !== null && (
                <td className="px-3 py-1.5 text-right text-ink-muted">{open ? "—" : fmtNum(tradeFees(t, commissionPct))}</td>
              )}
              <td className="px-3 py-1.5 text-right text-ink-muted">{open ? "—" : durationText(t.exitTime! - t.entryTime)}</td>
              <td className="px-3 py-1.5 text-right text-ink-muted" data-excursion-cell title={withheld.has(t.tradeNo) ? unreliable : undefined}>
                {withheld.has(t.tradeNo) || t.runUpPct === null ? "—" : `${fmtNum(t.runUpPct)}%`}</td>
              <td className="px-3 py-1.5 text-right text-ink-muted" data-excursion-cell title={withheld.has(t.tradeNo) ? unreliable : undefined}>
                {withheld.has(t.tradeNo) || t.drawdownPct === null ? "—" : `${fmtNum(-Math.abs(t.drawdownPct))}%`}</td>
              {hasShort && <td className="px-3 py-1.5 capitalize text-ink-muted">{t.direction}</td>}
              {onJump && (
                <td className="px-3 py-1.5">
                  <button type="button" onClick={() => onJump(t)} aria-label={`Show trade ${t.tradeNo} on the chart`}
                    className="rounded text-xs text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                    Chart
                  </button>
                </td>
              )}
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
