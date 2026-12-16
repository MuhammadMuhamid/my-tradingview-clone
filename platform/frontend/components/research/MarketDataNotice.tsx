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

/**
 * `providerId` — where the chosen market's prices actually come from, when the
 * form knows it (Optimize's preview). The check is about Binance only, so a
 * search priced from Coinbase showed "Binance prices cannot be downloaded … a
 * search … will fail" directly above "Prices from Coinbase Exchange Spot" —
 * two sentences a first-time reader cannot reconcile (UX-02). Unknown
 * (`undefined`) keeps the warning: saying it needlessly is the safer error.
 */
export function MarketDataNotice({ providerId }: { providerId?: string } = {}) {
  const [reach, setReach] = useState<MarketDataReach | null>(null);
  useEffect(() => {
    let live = true;
    // An unanswered check says nothing: the run itself still reports its own failure.
    researchApi.marketDataSource().then((r) => { if (live) setReach(r); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (!reach || reach.state === "reachable" || !reach.sentence) return null;
  if (providerId !== undefined && providerId !== reach.provider) return null;
  return (
    <Notice tone={reach.state === "refused_here" ? "warn" : "info"} role="status">
      <span data-market-data-notice={reach.state} title={reach.detail ?? undefined}>{reach.sentence}</span>
    </Notice>
  );
}
