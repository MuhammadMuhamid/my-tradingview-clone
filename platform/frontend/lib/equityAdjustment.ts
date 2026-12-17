/**
 * OWNER17 CH-01: which price series a stock/ETF chart draws.
 *
 * The provider serves RAW prices (what was traded, what orders fill at) and
 * the backend replays the provider's own corporate actions onto them for the
 * adjusted modes (`replayCorporateActions`). A split the provider does not
 * report is never invented, so an adjusted series can still show a step.
 *
 * ── The default ─────────────────────────────────────────────────────────────
 *
 * A NEW pane starts split-adjusted: the usual analysis convention, and the
 * series every strategy test on a stock already reads
 * (`EQUITY_BACKTEST_ADJUSTMENT`), so the chart and its tester agree by
 * default. A pane SAVED before this control existed carries no field and
 * stays raw — it was drawn raw, and its drawings and studies were placed on
 * raw prices; re-scaling history under them would move them off their bars.
 * Either can be changed in one click on the legend.
 *
 * Crypto, FX and every other market have no adjustment: nothing here applies.
 */
import { canonicalDisplayParts } from "./instrument";

export type EquityAdjustment = "raw" | "split" | "dividend" | "all";

export const EQUITY_ADJUSTMENTS: readonly EquityAdjustment[] = ["raw", "split", "dividend", "all"];

/** What a pane created from now on draws. */
export const NEW_PANE_EQUITY_ADJUSTMENT: EquityAdjustment = "split";
/** What a pane saved before the control existed was drawn as, and keeps. */
export const LEGACY_PANE_EQUITY_ADJUSTMENT: EquityAdjustment = "raw";
/** What every strategy test on a stock reads (backend `EQUITY_BACKTEST_ADJUSTMENT`). */
export const STRATEGY_EQUITY_ADJUSTMENT: EquityAdjustment = "split";

export const isEquityAdjustment = (value: unknown): value is EquityAdjustment =>
  (EQUITY_ADJUSTMENTS as readonly unknown[]).includes(value);

/** The pane's series name, as the legend and every result say it. */
export const EQUITY_ADJUSTMENT_LABEL: Readonly<Record<EquityAdjustment, string>> = {
  raw: "Raw",
  split: "Split-adjusted",
  dividend: "Dividend-adjusted",
  all: "Split + dividend adjusted",
};

/** One sentence per mode, for the control's options and tooltips. */
export const EQUITY_ADJUSTMENT_MEANING: Readonly<Record<EquityAdjustment, string>> = {
  raw: "The provider's own traded prices, unadjusted; what orders and alerts use. A split shows as a step.",
  split: "History before each split the provider reports is scaled to today's share count. For analysis, not order prices.",
  dividend: "History before each cash dividend the provider reports is scaled down by it. Splits are not applied.",
  all: "Both splits and cash dividends the provider reports are applied to earlier history.",
};

export function isEquitySymbol(symbol: string): boolean {
  const type = canonicalDisplayParts(symbol)?.type;
  return type === "stock" || type === "etf";
}

/** The adjustment a pane draws: its own, or raw for a pane saved before the field existed. */
export function paneEquityAdjustment(pane: { equityAdjustment?: EquityAdjustment }): EquityAdjustment {
  return pane.equityAdjustment ?? LEGACY_PANE_EQUITY_ADJUSTMENT;
}

/**
 * The adjustment a candle request for `symbol` carries: the pane's for a
 * stock/ETF, nothing for any other market — so a crypto or FX window's cache
 * key, request and behaviour are exactly what they were.
 */
export function requestAdjustment(symbol: string, adjustment: EquityAdjustment | undefined): EquityAdjustment | undefined {
  return adjustment !== undefined && isEquitySymbol(symbol) ? adjustment : undefined;
}

/** `Split-adjusted · IEX` — the series named the same way on the chart, a study and a result. */
export function equitySeriesLabel(adjustment: EquityAdjustment, feed = "iex"): string {
  return `${EQUITY_ADJUSTMENT_LABEL[adjustment]} · ${feed.toUpperCase()}`;
}

/**
 * What a strategy result says about its prices beside the chart it came from
 * (OWNER17 CH-01). Every strategy test on a stock is run on split-adjusted
 * bars (`EQUITY_BACKTEST_ADJUSTMENT`; no request chooses another), so when
 * the chart draws another series
 * the result says so in words instead of silently differing from it.
 */
export function strategySeriesNote(read: EquityAdjustment, chart: EquityAdjustment | undefined, source = "IEX"): {
  value: string; differs: string | null;
} {
  const value = `${EQUITY_ADJUSTMENT_LABEL[read]} · ${source}`;
  if (chart === undefined || chart === read) return { value, differs: null };
  return { value, differs: `The chart is drawing ${EQUITY_ADJUSTMENT_LABEL[chart].toLowerCase()} prices; `
    + `a strategy test always reads ${EQUITY_ADJUSTMENT_LABEL[read].toLowerCase()} bars, so before a split or dividend `
    + "the entry and exit prices here differ from the chart's bars." };
}

/**
 * Review M2: stamp the pane's series on every drawing this write ADDS or
 * MOVES — that is the series its anchors were placed on. A drawing whose
 * anchors did not change keeps what it had (absent = raw). Pure; returns the
 * same objects where nothing changed.
 */
export function stampDrawingSeries<T extends { id: string; points: unknown; priceSeries?: EquityAdjustment }>(
  previous: readonly T[], next: readonly T[], series: EquityAdjustment,
): T[] {
  const before = new Map(previous.map((drawing) => [drawing.id, drawing]));
  return next.map((drawing) => {
    const old = before.get(drawing.id);
    const placedHere = !old || (old.points !== drawing.points && JSON.stringify(old.points) !== JSON.stringify(drawing.points));
    return placedHere && drawing.priceSeries !== series ? { ...drawing, priceSeries: series } : drawing;
  });
}

/**
 * Review M2: the visible drawings on a stock pane that were placed on another
 * series than the one it draws, as the most common such series and its count.
 * Anchors are not rescaled, so before a split such a drawing sits off its bars;
 * the legend says so and offers that series back in one click.
 */
export function drawingSeriesMismatch(
  drawings: readonly { hidden?: boolean; priceSeries?: EquityAdjustment }[], pane: EquityAdjustment,
): { series: EquityAdjustment; count: number } | null {
  const counts = new Map<EquityAdjustment, number>();
  for (const drawing of drawings) {
    if (drawing.hidden) continue;
    const placed = drawing.priceSeries ?? LEGACY_PANE_EQUITY_ADJUSTMENT;
    if (placed !== pane) counts.set(placed, (counts.get(placed) ?? 0) + 1);
  }
  let best: { series: EquityAdjustment; count: number } | null = null;
  for (const [series, count] of counts) if (!best || count > best.count) best = { series, count };
  return best;
}
