"use client";
/**
 * One analysis section for one listing — the single renderer behind the
 * chart's in-workspace views (R24 B) and the /analysis page (R23 §4). Both
 * surfaces show the same components over the same reads; neither has a copy.
 */
import type { ReactNode } from "react";
import type { Resolution } from "@/lib/resolution";
import type { AnalysisSection } from "@/lib/analysis/workspace";
import type { EquityAdjustment } from "@/lib/equityAdjustment";
import { TechnicalsView } from "@/components/technicals/TechnicalsView";
import { SeasonalityView } from "@/components/analysis/SeasonalityView";
import { AssetFactsView } from "@/components/analysis/AssetFactsView";
import { FilingsView } from "@/components/analysis/FilingsView";
import { DerivativesView } from "@/components/analysis/DerivativesView";
import { OnchainView } from "@/components/analysis/OnchainView";
import { NewsView } from "@/components/analysis/NewsView";

export function InstrumentSection({ section, symbol, timeframe, adjustment }: {
  section: AnalysisSection;
  symbol: string;
  timeframe?: Resolution | null;
  /** The chart pane's stock/ETF price series, so Technicals rates what the chart draws. */
  adjustment?: EquityAdjustment;
}): ReactNode {
  switch (section) {
    case "technicals": return <TechnicalsView symbol={symbol} defaultTimeframe={timeframe} variant="wide" adjustment={adjustment} />;
    case "seasonality": return <SeasonalityView symbol={symbol} />;
    case "asset": return <AssetFactsView symbol={symbol} />;
    case "filings": return <FilingsView symbol={symbol} />;
    case "derivatives": return <DerivativesView symbol={symbol} />;
    case "network": return <OnchainView symbol={symbol} kind="network" />;
    case "ownership": return <OnchainView symbol={symbol} kind="ownership" />;
    case "social": return <OnchainView symbol={symbol} kind="social" />;
    case "news": return <NewsView symbol={symbol} />;
  }
}
