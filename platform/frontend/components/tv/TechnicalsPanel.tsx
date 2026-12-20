"use client";
/**
 * The chart's Technicals side panel (R23 C1): the focused pane's instrument,
 * opened on the pane's own timeframe, rendered by the shared TechnicalsView.
 * It loads only while open — the side panel unmounts it when closed.
 */
import type { Resolution } from "@/lib/resolution";
import { displaySymbol } from "@/lib/instrument";
import { TechnicalsView } from "@/components/technicals/TechnicalsView";
import Link from "next/link";
import { analysisHref, rememberAnalysisOrigin } from "@/lib/analysis/workspace";

export function TechnicalsPanel({ symbol, interval }: { symbol: string; interval: Resolution }) {
  return (
    <aside className="flex h-full w-[85vw] max-w-[360px] shrink-0 flex-col border-l border-border bg-surface md:w-[360px]"
      aria-label="Technicals">
      <header className="flex items-start gap-2 border-b border-border px-2.5 py-2">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xs font-semibold text-ink">
            Technicals <span className="font-normal text-ink-muted">· {displaySymbol(symbol)}</span>
          </h2>
          <p className="truncate text-[10px] text-ink-faint">Technical Ratings (26 inputs) and standard pivots</p>
        </div>
        {/* R23 §4: the whole read-only analysis workspace for this pane's listing; Back returns here. */}
        <Link href={analysisHref(symbol, "chart", interval)} data-open-analysis onClick={() => rememberAnalysisOrigin("chart")}
          data-tooltip="Open the analysis workspace — technicals, seasonality and, where available, fundamentals"
          className="tvc-control flex h-7 shrink-0 items-center rounded-md border border-border px-2 text-[11px] text-ink">
          Full analysis
        </Link>
      </header>
      {/* Keyed by instrument and pane timeframe: a new chart context starts fresh. */}
      <TechnicalsView key={`${symbol}|${interval}`} symbol={symbol} defaultTimeframe={interval} />
    </aside>
  );
}
