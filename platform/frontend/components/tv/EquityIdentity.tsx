"use client";

import { useEffect, useMemo, useState } from "react";
import { api, type EquityInstrumentResponse } from "@/lib/api";
import { canonicalDisplayParts, instrumentTypeLabel, isEquityInstrumentId } from "@/lib/instrument";
import { CloseGlyph, Dropdown } from "@/components/ui";
import {
  EQUITY_ADJUSTMENT_LABEL, EQUITY_ADJUSTMENT_MEANING, EQUITY_ADJUSTMENTS, equitySeriesLabel,
  isEquityAdjustment, STRATEGY_EQUITY_ADJUSTMENT, type EquityAdjustment,
} from "@/lib/equityAdjustment";

/** The details row for each series (raw keeps the wording the X-series contract pinned). */
const ADJUSTMENT_DETAIL: Readonly<Record<EquityAdjustment, string>> = {
  raw: "RAW · execution-compatible",
  split: "Split-adjusted · analysis only",
  dividend: "Dividend-adjusted · analysis only",
  all: "Split + dividend · analysis only",
};

const ADJUSTMENT_OPTIONS = EQUITY_ADJUSTMENTS.map((mode) => ({
  value: mode, label: EQUITY_ADJUSTMENT_LABEL[mode], title: EQUITY_ADJUSTMENT_MEANING[mode],
}));

/**
 * A stock/ETF pane's identity: venue, session, SERIES and feed.
 *
 * OWNER17 CH-01: the series (raw or adjusted) is the one control here — an
 * inline `Dropdown` in the status line, so a reader who sees a step in the
 * history can see which series it is and change it in place. The choice is
 * the pane's (`PaneState.equityAdjustment`), saved with the layout.
 */
export function EquityIdentity({ symbol, dense, adjustment = "raw", onAdjustment, scope = "pane", drawingMismatch = null }: {
  symbol: string; dense: boolean;
  /** The pane id, so each pane's series menu is its own popover. */
  scope?: string;
  /** The series this pane draws. */
  adjustment?: EquityAdjustment;
  /** Absent: the series is stated, not offered (a surface that cannot change it). */
  onAdjustment?: (next: EquityAdjustment) => void;
  /**
   * Review M2: this pane's drawings that were placed on another series. Their
   * anchors are not rescaled, so before a split they sit off these bars; the
   * note says so and offers that series back in one click.
   */
  drawingMismatch?: { series: EquityAdjustment; count: number } | null;
}) {
  const identity = useMemo(() => canonicalDisplayParts(symbol), [symbol]);
  const [metadata, setMetadata] = useState<EquityInstrumentResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!isEquityInstrumentId(symbol)) return;
    const controller = new AbortController();
    setMetadata(null); setError(null);
    void api.equityInstrument(symbol, controller.signal).then(setMetadata)
      .catch((cause) => { if (!controller.signal.aborted) setError((cause as Error).message); });
    return () => controller.abort();
  }, [symbol]);

  if (!identity || (identity.type !== "stock" && identity.type !== "etf")) return null;
  const equity = metadata?.instrument.equity;
  const type = instrumentTypeLabel(identity.type);
  const feed = equity?.marketData;
  /*
   * X-08: this read "IEX 0s delay" — a declared number presented as a
   * measurement, on a chart with no equity stream. The badge now names the
   * feed and its coverage; the provider's declared delay is in the details,
   * labelled as declared.
   */
  const coverage = feed ? (feed.feedCoverage === "single_venue" ? "single exchange" : "consolidated") : "feed pending";
  const declaredDelay = feed ? (feed.feedDelaySeconds === 0 ? "real-time per provider (not measured here)"
    : `${Math.round(feed.feedDelaySeconds / 60)} min per provider`) : "pending";

  const feedId = feed?.defaultFeed ?? "iex";
  const seriesTitle = `${equitySeriesLabel(adjustment, feedId)} — ${EQUITY_ADJUSTMENT_MEANING[adjustment]}`
    + (adjustment === STRATEGY_EQUITY_ADJUSTMENT ? ""
      : ` Strategy tests read ${EQUITY_ADJUSTMENT_LABEL[STRATEGY_EQUITY_ADJUSTMENT].toLowerCase()} bars, so before a split their prices differ from this chart's.`);
  const series = onAdjustment
    ? <Dropdown variant="inline" label="Price series" id={`equity-series:${scope}`}
        value={adjustment} options={ADJUSTMENT_OPTIONS} title={seriesTitle}
        onChange={(next) => { if (isEquityAdjustment(next)) onAdjustment(next); }} />
    : <span title={seriesTitle}>{EQUITY_ADJUSTMENT_LABEL[adjustment]}</span>;

  return (
    <div className="pointer-events-auto relative flex max-w-full items-center gap-1" data-equity-identity={type}
      data-equity-series={adjustment}>
      <button onClick={() => setOpen((value) => !value)} aria-expanded={open}
        /* R24b: the reference's status-chip grammar (its `Closed` chip) — a
           neutral rounded ground and muted type, not an accent badge. */
        className="flex h-5 shrink-0 items-center rounded-[4px] bg-state-active px-1.5 text-[10px] font-semibold tracking-wide text-ink-muted hover:text-ink"
        title={`${type} listing, session, feed and adjustment details`}>
        {type}
      </button>
      {/* Review L6: a group, not a live region — it holds the series control. */}
      {!dense && <span role="group" aria-label="Equity market-data semantics"
        className="flex min-w-0 items-center gap-1 whitespace-nowrap text-[10px] font-medium text-ink-muted">
        <span>{identity.venue}</span><span aria-hidden="true">·</span>
        <span title="Regular session only">REG</span><span aria-hidden="true">·</span>
        {series}<span aria-hidden="true">·</span>
        <span title={feed?.feedCoverage === "single_venue" ? "Single-venue coverage, not the consolidated tape" : undefined}>
          {feedId.toUpperCase()} · {coverage}
        </span>
      </span>}
      {/* A small pane drops the venue and feed, never the name of the series it draws. */}
      {dense && <span className="flex items-center whitespace-nowrap text-[10px] font-medium text-ink-muted">{series}</span>}
      {drawingMismatch && (() => {
        const placed = EQUITY_ADJUSTMENT_LABEL[drawingMismatch.series];
        const words = `${drawingMismatch.count} drawing${drawingMismatch.count === 1 ? " was" : "s were"} placed on ${placed.toLowerCase()} prices`;
        return (
          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] font-medium text-warn"
            data-drawing-series-note={drawingMismatch.series}
            title={`${words}. This chart draws ${EQUITY_ADJUSTMENT_LABEL[adjustment].toLowerCase()} prices and drawings are not rescaled, so before a split or dividend they can sit off the bars.`}>
            <span>{words}</span>
            {onAdjustment && (
              <button type="button" onClick={() => onAdjustment(drawingMismatch.series)}
                className="tvc-control h-5 rounded-md px-1 text-ink">Show {placed}</button>
            )}
          </span>
        );
      })()}
      {!dense && error && <span className="text-[10px] text-warn" title={error}>metadata unavailable</span>}
      {open && (
        <section aria-label={`${type} market details`}
          className="tvc-popover absolute left-0 top-6 z-50 w-[min(430px,calc(100vw-24px))] p-3 text-[11px] text-ink max-sm:fixed max-sm:left-3 max-sm:right-3 max-sm:top-28 max-sm:w-auto">
          <div className="flex items-start justify-between gap-3">
            <div><p className="font-semibold">{identity.base} · {type} · {identity.venue}</p>
              <p className="mt-0.5 text-ink-faint">USD · primary listing {equity?.primaryListing.mic ?? "MIC pending"}</p></div>
            <button onClick={() => setOpen(false)} aria-label="Close equity details"
              className="h-7 w-7 rounded text-ink-muted hover:bg-state-hover"><CloseGlyph /></button>
          </div>
          <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 border-t border-border pt-2 text-ink-muted">
            <dt>Chart session</dt><dd className="text-right font-medium text-ink">Regular · 09:30–16:00 ET</dd>
            <dt>Extended availability</dt><dd className="text-right text-ink">Pre 04:00–09:30 · After 16:00–20:00</dd>
            <dt>Calendar</dt><dd className="text-right text-ink">US_EQUITIES · holidays/early closes</dd>
            <dt>Adjustment</dt><dd className="text-right font-medium text-ink">{ADJUSTMENT_DETAIL[adjustment]}</dd>
            <dt>Strategy tests read</dt><dd className="text-right text-ink">{EQUITY_ADJUSTMENT_LABEL[STRATEGY_EQUITY_ADJUSTMENT]} · regular session</dd>
            <dt>Feed entitlement</dt><dd className="text-right text-ink">{feed?.feedEntitlement ?? "Alpaca Basic"}</dd>
            <dt>Feed coverage</dt><dd className="text-right text-ink">{feed?.feedCoverage === "single_venue" ? "IEX only" : "Consolidated"}</dd>
            <dt>Declared delay</dt><dd className="text-right text-ink">{declaredDelay}</dd>
            <dt>Historical embargo</dt><dd className="text-right text-ink">{feed ? `${feed.historicalEmbargoSeconds / 60} minutes` : "pending"}</dd>
            <dt>Corporate actions</dt><dd className="text-right text-ink">Explicit split/dividend events</dd>
            <dt>Short / borrow</dt><dd className="text-right text-ink">{equity
              ? `${equity.borrow.shortable} · ${equity.borrow.status.replaceAll("_", " ")}` : "unknown · never assumed"}</dd>
          </dl>
          <p className="mt-2 border-t border-border pt-2 text-[10px] leading-relaxed text-ink-faint">
            Extended-hours bars are excluded from this regular-session study set. Adjusted history is analysis-only and never substitutes for raw order/fill prices. Adjusted modes apply only the splits and dividends the provider reports, scaled to today&apos;s prices; a step with no reported action stays in the series. Overnight BOATS data is not mixed into IEX.
          </p>
        </section>
      )}
    </div>
  );
}

