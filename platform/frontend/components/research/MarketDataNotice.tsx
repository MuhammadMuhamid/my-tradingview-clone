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
import { researchApi, type MarketDataReach } from "@/lib/api";

export function MarketDataNotice() {
  const [reach, setReach] = useState<MarketDataReach | null>(null);
  useEffect(() => {
    let live = true;
    // An unanswered check says nothing: the run itself still reports its own failure.
    researchApi.marketDataSource().then((r) => { if (live) setReach(r); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (!reach || reach.state === "reachable" || !reach.sentence) return null;
  return (
    <Notice tone={reach.state === "refused_here" ? "warn" : "info"} role="status">
      <span data-market-data-notice={reach.state} title={reach.detail ?? undefined}>{reach.sentence}</span>
    </Notice>
  );
}
