"use client";
/**
 * R25 Network, Ownership and Social views for a crypto spot listing's VERIFIED
 * asset. The server decides what can be shown (Coin Metrics Community,
 * DefiLlama, mempool.space, Wikimedia, CoinGecko) and says why the rest cannot;
 * this view draws the panels in the reference page's order and the reasons at
 * the end. Mining panels appear only for proof-of-work chains (server rule).
 * Addresses are not users or holders: every address panel says so.
 *
 * R26 visual parity — each view is organised like the reference's page:
 *  - Network: [Address activity | Network fees], [Transaction volume/count | Large transactions], FULL Miner revenue
 *    (Puell multiple | Daily revenue | Hashprice), FULL Hashrate and difficulty. No summary figures (the reference
 *    has none; each chart tags its latest value at the axis).
 *  - Ownership: [Addresses with balance | 1-year active supply], FULL Supply distribution, FULL Supply
 *    concentration; this product's exchange panels after them.
 *  - Social: figures first (the reference's AltRank / contributors / posts are a paid provider's — "Not shown";
 *    the figures we can source are shown under their own names), then the attention chart full width.
 */
import type { ReactNode } from "react";
import { api } from "@/lib/api";
import type { OnchainAnalysis, Panel } from "@/lib/analysis/types";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { formatValue } from "@/components/analysis/AnalyticsChart";
import { KeyFigures, PanelGrid, ViewFooter, ViewState, referenceOrder, resolveLayout, type KeyFigure, type LayoutBlock } from "@/components/analysis/analysisKit";

type Kind = "network" | "ownership" | "social";

/** The reference's order per view (a group's tabs follow it: Puell multiple · Daily revenue · Hashprice). */
export const ONCHAIN_ORDER: Record<Kind, string[]> = {
  network: ["address_activity", "fees", "transactions", "puell", "miner_revenue", "hashprice", "hashrate"],
  ownership: ["addresses_with_balance", "exchange_supply", "exchange_netflow"],
  social: ["wikipedia_views"],
};
/** Panels the reference draws full width (a long story or a group switch). */
export const ONCHAIN_FULL: Record<Kind, string[]> = {
  network: ["miner_revenue", "puell", "hashprice", "hashrate"], ownership: [], social: ["wikipedia_views"],
};

const CM_PAID = "published only under a paid Coin Metrics licence";
const LUNAR = "needs a paid LunarCrush data plan";
/** R26 review M1/M3: the reference's blocks per view, each drawn or kept in place as a "Not available" slot. */
export const ONCHAIN_LAYOUT: Record<Kind, readonly LayoutBlock[]> = {
  network: [
    { keys: ["address_activity"], slot: { title: "Address activity", description: "How many addresses use the network each day.", unavailable: ["address_activity"] } },
    { keys: ["fees"], slot: { title: "Network fees", description: "What users pay in network fees each day.", unavailable: ["fees"] } },
    { keys: ["transactions"], slot: { title: "Transaction count", description: "How many transactions the network confirms each day.", unavailable: ["transactions"] } },
    { keys: ["large_transactions"], slot: { title: "Large transactions", description: "Transactions over $100K each day, and their volume.", unavailable: ["large_transactions"], action: CM_PAID } },
    { keys: ["puell", "miner_revenue", "hashprice"], full: true, slot: { title: "Miner revenue", description: "What miners earn, to gauge potential sell pressure.", unavailable: ["miners"] } },
    { keys: ["hashrate"], full: true },
  ],
  ownership: [
    { keys: ["addresses_with_balance"], slot: { title: "Addresses with balance", description: "How many addresses hold the coin, and how fast that number grows.", unavailable: ["addresses_with_balance"] } },
    { keys: ["active_supply"], slot: { title: "1-year active supply", description: "The share of supply that moved in the past year.", unavailable: ["active_supply"], action: CM_PAID } },
    { keys: ["balance_bands"], full: true, slot: { title: "Supply distribution by balance", description: "How supply is split between small holders and whales, by balance size.", unavailable: ["balance_bands"], action: CM_PAID } },
    { keys: ["concentration"], full: true, slot: { title: "Supply concentration", description: "How much supply sits with the largest addresses.", unavailable: ["concentration"], action: CM_PAID } },
  ],
  social: [
    { keys: ["social_dominance"], full: true, slot: { title: "Social dominance vs. market cap dominance", description: "The coin's share of social-media attention against its share of market cap.", unavailable: ["social_dominance"], action: LUNAR } },
    { keys: ["sentiment"], full: true, slot: { title: "Engagement and sentiment", description: "Social post interactions, and whether sentiment leans positive or negative.", unavailable: ["sentiment"], action: LUNAR } },
    { keys: ["wikipedia_views"], full: true },
  ],
};

/** The newest value of a panel's first metric series, with the change over 30 days. Exported for tests. */
export function latestFigure(p: Panel, seriesKey?: string, label?: string): KeyFigure | null {
  const s = p.series.find((x) => (seriesKey ? x.key === seriesKey : x.role === "metric"));
  if (!s) return null;
  let i = s.values.length - 1;
  while (i >= 0 && s.values[i] === null) i--;
  if (i < 0) return null;
  const v = s.values[i]!;
  // Daily counts swing with the weekday: compare 7-day averages, not two single days.
  const avg7 = (end: number) => {
    const w = s.values.slice(Math.max(0, end - 6), end + 1).filter((x): x is number => x !== null);
    return w.length >= 5 ? w.reduce((a, b) => a + b, 0) / w.length : null;
  };
  const now7 = avg7(i), prev7 = i >= 36 ? avg7(i - 30) : null;
  const change = now7 !== null && prev7 !== null && prev7 !== 0 && s.unit !== "%" ? ((now7 - prev7) / Math.abs(prev7)) * 100 : null;
  const on = new Date(s.t0 + i * 86_400_000).toISOString().slice(0, 10);
  return { key: `${p.key}:${s.key}`, label: label ?? s.label, value: formatValue(v, s.unit),
    // Short enough for one line under the number; the exact comparison is in the tooltip.
    sub: change === null ? `on ${on}` : `${change >= 0 ? "+" : "−"}${Math.abs(change).toFixed(1)}% vs 30 d ago`,
    help: change === null ? `${s.label} on ${on} (daily).`
      : `${s.label} on ${on} (daily). Change: the 7-day average to ${on} against the 7-day average 30 days earlier (daily counts swing with the weekday).` };
}

/** Social's figures: what we can source, each under its own name (never in a paid measure's place). Exported for tests. */
export function socialFigures(a: OnchainAnalysis): KeyFigure[] {
  const out: KeyFigure[] = [];
  const views = a.panels.find((p) => p.key === "wikipedia_views");
  const pv = views ? latestFigure(views, "wikipedia_views", "Wikipedia page views per day") : null;
  if (pv) out.push(pv);
  const c = a.community;
  if (c?.watchlistUsers != null) out.push({ key: "watchlist_users", label: "CoinGecko watchlists", value: c.watchlistUsers.toLocaleString("en-US"),
    sub: "CoinGecko users with it in a watchlist or portfolio", help: "CoinGecko's watchlist_portfolio_users for the asset, today. Interest among one site's users, not a holder count." });
  if (c?.sentimentUpPct != null) out.push({ key: "sentiment_votes", label: "CoinGecko sentiment votes", value: `${c.sentimentUpPct.toFixed(0)}% up`,
    sub: "share of today's up-votes on its CoinGecko page", help: "CoinGecko's sentiment_votes_up_percentage: visitors' up/down votes on the asset's page today. A poll of one site's visitors — not social-media sentiment." });
  return out;
}

export function OnchainView({ symbol, kind }: { symbol: string; kind: Kind }): ReactNode {
  const id = analysisInstrumentId(symbol) ?? symbol;
  const [load, retry] = useSectionLoad(`${kind}|${id}`, (signal) => api.analysisOnchain(kind, id, signal));
  const noun = kind === "network" ? "network data" : kind === "ownership" ? "ownership data" : "attention data";
  if (load.status !== "ready") return <ViewState state={load} what={noun} retry={retry} />;
  const a: OnchainAnalysis = load.value;
  const panels = referenceOrder(a.panels, ONCHAIN_ORDER[kind]);
  const figures = kind === "social" ? socialFigures(a) : [];
  const { slotted } = resolveLayout(panels, a.unavailable, ONCHAIN_LAYOUT[kind]);
  return (
    <div data-onchain={kind}>
      <KeyFigures label={`${a.identity.entryName} ${kind} figures`} items={figures} />
      <div className={figures.length > 0 ? "mt-[84px]" : ""}>
        <PanelGrid panels={panels} sources={a.sources} full={ONCHAIN_FULL[kind]} layout={ONCHAIN_LAYOUT[kind]} unavailable={a.unavailable} />
      </div>
      {/* Social: what is missing IS most of the story (no permissible social-media source) — the reasons start open. */}
      <ViewFooter what={a.identity.entryName} sources={a.sources} panels={a.panels} notShown={a.unavailable.filter((u) => !slotted.has(u.key))} inPlace={slotted.size} notShownOpen={kind === "social"}>
        <p>{a.identity.entryName}: {kind === "network"
          ? "on-chain activity of the network, by UTC day."
          : kind === "ownership" ? "how the supply is held, as far as addresses show it — addresses are not owners. Coin Metrics marks recent exchange figures \"flash\" (preliminary); they can be revised."
            : "public attention, not social-media activity or sentiment."}</p>
      </ViewFooter>
    </div>
  );
}
