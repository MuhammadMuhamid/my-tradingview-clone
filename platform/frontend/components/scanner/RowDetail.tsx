"use client";

import Link from "next/link";
import { CalibrationPanel } from "./CalibrationPanel";
import { StrategyPanel } from "./StrategyPanel";
import { fmtNum, fmtPrice, fmtTime } from "@/lib/scanner/format";
import { platformSpotSymbol, scannerActionHrefs } from "@/lib/spotScene";
import { analysisHref, rememberAnalysisOrigin } from "@/lib/analysis/workspace";
import { rowMarketLabel, rowName } from "@/lib/scanner/columns";
import { useCanTrade } from "@/lib/session";
import { patternChartQuery } from "@/lib/patternLibrary";
import type { CandlePattern, RowScore, ScreenerRow, SrLevel } from "@/lib/scanner/types";
import type { ClassicalOccurrence } from "@/lib/classicalPatterns";

/**
 * Expanded row: the confluence sub-score breakdown, the full candle-pattern
 * list, and every S&R level.
 *
 * §6.1 requires the breakdown to be visible. A single number with no sub-scores
 * is unauditable — the user cannot tell a genuine multi-bucket agreement from
 * one trend move counted several times, which is the failure the bucketing
 * exists to prevent in the first place.
 */
function Bar({ value }: { value: number }) {
  // -1..+1 drawn from a centre line, so the sign is visible as position and the
  // magnitude as length. The number is printed beside it regardless.
  const pct = Math.min(Math.abs(value), 1) * 50;
  return (
    <span className="relative inline-block h-2 w-24 rounded-sm bg-bg align-middle">
      <span className="absolute left-1/2 top-0 h-full w-px bg-border" />
      <span
        className="absolute top-0 h-full rounded-sm"
        style={{
          left: value >= 0 ? "50%" : `${50 - pct}%`,
          width: `${pct}%`,
          backgroundColor: value >= 0 ? "var(--ts-positive)" : "var(--ts-negative)",
        }}
      />
    </span>
  );
}

function ScoreBreakdown({ score }: { score: RowScore | null }) {
  if (!score || score.score === null) {
    return (
      <>
        <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
          Confluence Score
        </h3>
        <p className="text-xs text-ink-muted">
          {score?.note ?? "Not scored — no bucket had usable inputs."}
        </p>
      </>
    );
  }

  const gate = score.gate;
  const gated = gate.multiplier !== 1;

  return (
    <>
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
        {score.label}{" "}
        <span className="ml-1 font-normal normal-case text-ink">
          {score.score.toFixed(1)}
        </span>
        <span className="ml-1 font-normal normal-case text-ink-muted">
          ({score.signed !== null && score.signed > 0 ? "+" : ""}
          {score.signed?.toFixed(1)} signed)
        </span>
      </h3>

      <p className="mb-2 text-[10px] leading-tight text-ink-muted">
        {score.disclaimer}
      </p>

      <div className="overflow-x-auto">
      <table className="min-w-max w-full text-xs">
        <tbody>
          {Object.entries(score.buckets).map(([name, b]) => (
            <tr key={name} title={
              Object.entries(b.components)
                .map(([k, v]) => `${k}: ${v.toFixed(3)}`)
                .join("\n") || "no inputs"
            }>
              <td className="pr-2 capitalize">{name}</td>
              <td className="pr-2">
                {b.available ? <Bar value={b.sub_score ?? 0} /> : null}
              </td>
              <td className="pr-2 num">
                {b.available ? (b.sub_score ?? 0).toFixed(2) : "n/a"}
              </td>
              <td className="num text-ink-muted">
                ×{b.effective_weight}
                {b.effective_weight !== b.weight ? ` (of ${b.weight})` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>

      <p className="mt-1 text-[10px] leading-tight text-ink-muted">
        ADX regime <strong>{gate.regime ?? "—"}</strong>
        {gated
          ? ` scales Trend and Trigger by ${gate.multiplier}. ADX is a gate, not a sixth vote.`
          : " — no gating applied. ADX is a gate, not a sixth vote."}
        {gate.di_conflicts_with_trend ? " DI direction disagrees with the trend bucket." : ""}
        {score.coverage < 1
          ? ` Coverage ${(score.coverage * 100).toFixed(0)}% — some buckets had no inputs and the weights were renormalised.`
          : ""}
      </p>
      <p className="mt-1 text-[10px] leading-tight text-ink-muted">
        Hover a bucket for the raw components behind its sub-score.
      </p>
    </>
  );
}

const BACKTEST_REASON = "No exact compatible Spot backtest represents the Screener checklist; calibration is not a backtest.";

/** A Screener candle hit carries the detector's id and exact bar, too. */
type CandleHit = CandlePattern & { id?: string; open_time?: number };

export function RowDetail({ row, span, onRemove, busy, timeframes = {} }: {
  row: ScreenerRow;
  span: number;
  onRemove?: (symbol: string) => void;
  busy?: boolean;
  /** Which timeframe each indicator was computed on — `snapshot.indicators[*].timeframe`. */
  timeframes?: Record<string, string>;
}) {
  const patterns = (row.indicators.candles?.patterns ?? []) as CandleHit[];
  const classical = (row.indicators.classical?.patterns ?? []) as unknown as ClassicalOccurrence[];
  const levels = (row.indicators.sr?.levels ?? []) as SrLevel[];
  const actions = scannerActionHrefs(row);
  const analysisSymbol = platformSpotSymbol(row);
  /*
   * OWNER17 ACCT-C: the chart opens the manual ticket for every signed-in
   * account (its own exchange accounts), so "Trade" is offered to each.
   */
  const canTrade = useCanTrade();
  /*
   * PATTERNS-01 / I-07: "Open Chart" used to carry the symbol only, so the
   * chart opened on whatever timeframe it had last and with the patterns off —
   * the very thing the user expanded this row to look at was gone. It now
   * carries the timeframe the candlestick patterns below were computed on, and
   * each pattern row links to the chart with its overlay, its pattern and its
   * bar. Only a timeframe the chart stores identically is carried.
   */
  const candleTf = timeframes.candles ?? null;
  const classicalTf = timeframes.classical ?? null;
  const chartHref = actions.chart
    ? actions.chart + (patternChartQuery({ timeframe: candleTf }) || patternChartQuery({ timeframe: classicalTf })) : null;
  const patternHref = (kind: "candles" | "classical", id: string | undefined, at: number | undefined,
    occurrenceId?: string) => {
    const tf = kind === "candles" ? candleTf : classicalTf;
    const through = row.indicators[kind]?.input_end_open_time;
    const query = patternChartQuery({ timeframe: tf, kind, patternId: id, at, occurrenceId,
      through: typeof through === "number" ? through : null });
    return actions.chart && query ? actions.chart + query : null;
  };
  // R20-02: an own-list row names its exact market (Kraken · SPOT, Nasdaq · STOCK); never its canonical id.
  const own = Boolean(row.market?.instrument_id);
  const marketLabel = own ? rowMarketLabel(row) ?? "market identity unavailable"
    : row.market?.spot
      ? `${row.market.label ?? (row.market.exchange === "binance" ? "Binance" : row.market.exchange)} Spot`
      : "market identity unavailable";
  const name = rowName(row);
  const linkClass = "inline-flex h-7 items-center rounded border border-border px-2 text-xs text-ink hover:bg-state-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

  return (
    <tr>
      <td colSpan={span} className="row-detail bg-surface-2 p-0">
        {/* The table scrolls horizontally and is far wider than the viewport, so
            the panel is pinned to the left edge — otherwise the breakdown sits
            off-screen and the whole point of showing it is lost. */}
        <div className="sticky left-0 grid w-[min(1180px,100vw)] gap-6 px-4 py-3 md:grid-cols-3">
          <section className="min-w-0 md:col-span-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-1 text-xs font-semibold">{name} · {marketLabel}</span>
              {chartHref && <Link href={chartHref} className={linkClass}>Open Chart</Link>}
              {/* R23 §4: the same exact listing the chart would open, in the read-only analysis workspace. */}
              {actions.chart && analysisSymbol && <Link href={analysisHref(analysisSymbol, "screener")} onClick={() => rememberAnalysisOrigin("screener")} className={linkClass}>Analysis</Link>}
              {actions.alert && <Link href={actions.alert} className={linkClass}>Create Alert</Link>}
              {actions.trade && canTrade && <Link href={actions.trade} className={linkClass}>Trade</Link>}
              {!actions.chart && (
                <button disabled title={`No chart instrument matches ${name} on ${marketLabel} exactly`}
                  className={`${linkClass} cursor-not-allowed text-ink-muted opacity-60`}>
                  Spot actions unavailable
                </button>
              )}
              <button disabled title={BACKTEST_REASON} aria-label={`Backtest unavailable: ${BACKTEST_REASON}`}
                className={`${linkClass} cursor-not-allowed text-ink-muted opacity-60`}>
                Backtest · unavailable
              </button>
              {onRemove && (
                <button disabled={busy} onClick={() => onRemove(row.symbol)}
                  className="ml-auto rounded border border-border px-2 py-1 text-xs text-down hover:bg-state-hover disabled:opacity-50">
                  {own ? "Remove from list" : "Remove symbol"}
                </button>
              )}
            </div>
            <p className="mt-1 text-[10px] text-ink-muted">
              {actions.chart ? own ? "Chart opens this exact market. " : `Chart opens this exact ${marketLabel} pair. ` : ""}
              {!actions.alert ? ""
                : canTrade ? "Alert and Trade only prefill their existing review flows; neither action saves, arms, sizes, or submits anything."
                : "Alert only prefills the alert dialog; it saves and arms nothing until you confirm."}
            </p>
          </section>
          <section className="min-w-0 md:col-span-2">
            <StrategyPanel strategy={row.strategy} />
          </section>

          <section className="min-w-0">
            <ScoreBreakdown score={row.score} />

            <CalibrationPanel symbol={row.symbol} empirical={row.empirical} />

            <h3 className="mt-4 mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              Data provenance
            </h3>
            <ul className="space-y-0.5 text-xs text-ink-muted">
              {Object.values(row.series).map((s) => (
                <li key={s.timeframe}>
                  <span className="inline-block w-10">{s.timeframe}</span>
                  {s.bars} bars · last close {fmtTime(s.last_close_ts)}
                  {s.stale ? " · STALE" : ""}
                  {s.failure ? ` — latest read failed: ${s.failure.reason}` : ""}
                </li>
              ))}
            </ul>
            {Object.keys(row.errors).length > 0 && (
              <p className="mt-2 text-xs text-down">
                {Object.entries(row.errors)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(" · ")}
              </p>
            )}
          </section>
          <section className="min-w-0">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              Candle patterns ({patterns.length})
            </h3>
            {patterns.length === 0 ? (
              <p className="text-xs text-ink-muted">None in the lookback window.</p>
            ) : (
              <ul className="space-y-1 text-xs break-words">
                {patterns.map((p) => (
                  <li key={`${p.id ?? p.name}:${p.open_time ?? p.bars_ago}`} title={`strength basis: ${p.basis}`}>
                    <span
                      className="inline-block w-14 tabular-nums"
                      style={{
                        color:
                          p.direction === "bull"
                            ? "var(--ts-positive)"
                            : p.direction === "bear"
                              ? "var(--ts-negative)"
                              : "var(--ts-ink-muted)",
                      }}
                    >
                      {p.direction}
                    </span>
                    <span className="mr-2">{p.name}</span>
                    <span className="text-ink-muted">
                      {p.bars_ago === 0 ? "this bar" : `${p.bars_ago} bars ago`} · strength{" "}
                      {p.strength.toFixed(2)}
                    </span>
                    <ShowOnChart href={patternHref("candles", p.id, p.open_time)} name={p.name} />
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[10px] leading-tight text-ink-muted">
              Strength is 0.0 at the detection threshold and 1.0 at the ideal form of the
              pattern. Hover a row for the exact ratio it comes from.
            </p>
          </section>

          <section className="min-w-0">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              Chart patterns ({classical.length})
            </h3>
            {classical.length === 0 ? (
              <p className="text-xs text-ink-muted">No qualifying 5/5-pivot formation.</p>
            ) : (
              <ul className="space-y-1 text-xs break-words">
                {classical.slice(0, 8).map((pattern) => (
                  <li key={pattern.occurrence_id}>
                    <span className="mr-2 font-medium">{pattern.name}</span>
                    <span className={pattern.status === "reached"
                      ? "text-up" : pattern.status === "failed"
                        ? "text-down" : "text-ink-muted"}>
                      {pattern.status} · {(pattern.quality.score * 100).toFixed(0)}% geometry
                    </span>
                    <ShowOnChart name={pattern.name} href={patternHref("classical", pattern.id,
                      pattern.breakout?.open_time ?? pattern.detected_open_time, pattern.occurrence_id)} />
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[10px] leading-tight text-ink-muted">
              Pivots are knowable only after five bars on the right. Breakouts use completed closes;
              targets are measured geometry, not forecasts.
            </p>
          </section>

          <section className="min-w-0">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
              S&amp;R levels ({levels.length})
            </h3>
            {levels.length === 0 ? (
              <p className="text-xs text-ink-muted">No surviving levels.</p>
            ) : (
              <div className="overflow-x-auto">
              <table className="min-w-max text-xs">
                <tbody>
                  {levels.map((l) => (
                    <tr key={`${l.price}-${l.formed_at}`}>
                      <td className="pr-3 num">{fmtPrice(l.price)}</td>
                      <td
                        className="pr-3"
                        style={{
                          color:
                            l.side === "support" ? "var(--ts-positive)" : "var(--ts-negative)",
                        }}
                      >
                        {l.side}
                      </td>
                      <td className="pr-3 num text-ink-muted">
                        ×{l.strength}
                      </td>
                      <td className="num text-ink-muted">
                        {fmtNum(l.dist_atr, 2)} ATR
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </section>

        </div>
      </td>
    </tr>
  );
}

/**
 * One pattern's way onto the chart: its timeframe, its overlay switched on for
 * just this pattern, and the view moved to its bar. Absent when the Screener's
 * timeframe is not one the chart stores (3d, 1w) — a mark on another
 * timeframe would be a different claim.
 */
function ShowOnChart({ href, name }: { href: string | null; name: string }) {
  if (!href) return null;
  return (
    <Link href={href} aria-label={`Show ${name} on the chart`}
      data-help="Opens the chart on this timeframe with this pattern switched on and the view moved to its bar."
      className="ml-2 text-ink underline underline-offset-2 hover:text-ink-muted">
      Show on chart
    </Link>
  );
}
