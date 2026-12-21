"use client";
/**
 * RES-01: say up front, on the Backtest and Optimize forms, when this server
 * cannot download Binance prices — instead of letting a run fail after it was
 * queued. From some regions (the United States among them) Binance answers
 * HTTP 451. Binance stays selectable: a server that can reach it shows nothing
 * here, and one that cannot can still run over dates it has already stored.
 *
 * The provider's own text is the tooltip, never the sentence (UI contract).
 */
import { useEffect, useState } from "react";
import { Notice } from "@/components/ui";
import { researchApi, type MarketDataReach, type ResearchMarkets } from "@/lib/api";
import { marketVenue } from "@/lib/researchMarkets";

/**
 * `providerId` — where the chosen market's prices actually come from, when the
 * form knows it (Optimize's preview). The check is about Binance only, so a
 * search priced from Coinbase showed "Binance prices cannot be downloaded … a
 * search … will fail" directly above "Prices from Coinbase Exchange Spot" —
 * two sentences a first-time reader cannot reconcile (UX-02). Unknown
 * (`undefined`) keeps the warning: saying it needlessly is the safer error.
 */
/*
 * RESBT-02 (lead, J-RESEARCH): the Binance sentence stood above a Coinbase
 * market — "Binance prices cannot be downloaded … will fail" — when nothing
 * about the run touched Binance. With `symbol` given, the Binance notice is
 * said only for a Binance market; any other market gets its own source and
 * how far back it serves.
 */
export function MarketDataNotice({ providerId, symbol, markets }: {
  providerId?: string; symbol?: string; markets?: ResearchMarkets | null;
} = {}) {
  const [reach, setReach] = useState<MarketDataReach | null>(null);
  useEffect(() => {
    let live = true;
    // An unanswered check says nothing: the run itself still reports its own failure.
    researchApi.marketDataSource().then((r) => { if (live) setReach(r); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (symbol !== undefined && marketVenue(symbol) !== "BINANCE") {
    const source = markets?.sources?.[marketVenue(symbol)];
    if (!source) return null;
    return (
      /* R25 (pages review F1): where the prices come from is a fact about the market, said quietly under the fields — not a boxed notice. */
      <p role="status" className="text-[12.5px] leading-snug text-ink-muted">
        <span data-market-source={marketVenue(symbol)}>Prices from {source.providerLabel}. {source.history}</span>
      </p>
    );
  }
  if (!reach || reach.state === "reachable" || !reach.sentence) return null;
  if (providerId !== undefined && providerId !== reach.provider) return null;
  return (
    <Notice tone={reach.state === "refused_here" ? "warn" : "info"} role="status">
      <span data-market-data-notice={reach.state} title={reach.detail ?? undefined}>{reach.sentence}</span>
    </Notice>
  );
}
