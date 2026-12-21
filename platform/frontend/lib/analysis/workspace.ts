/**
 * The instrument analysis workspace (R23 §4): which exact listing it is
 * about, where it was opened from (so Back returns there), and which
 * sections apply to that market. Pure; parsing never acts.
 *
 * One workspace for every market: a section appears only when the market
 * type can have it — company filings for a U.S. stock, asset facts and
 * derivative context for a crypto spot listing, technicals and seasonality
 * wherever the listing has bars. Whether a crypto listing's asset identity is
 * VERIFIED is the server's answer (the curated mapping lives there); the
 * section shows that answer, including a refusal, rather than a copy of the
 * mapping drifting here.
 */
import { canonicalDisplayParts, canonicalizeLegacySpotSymbol, isCanonicalInstrumentId, isTraditionalInstrumentId, tryStoredSymbol } from "@/lib/instrument";
import { parseResolution, type Resolution } from "@/lib/resolution";

export type AnalysisOrigin = "chart" | "screener" | "watchlist";
export type AnalysisSection = "technicals" | "seasonality" | "asset" | "filings" | "derivatives" | "network" | "ownership";

export const SECTION_LABEL: Record<AnalysisSection, string> = {
  technicals: "Technicals", seasonality: "Seasonality", asset: "Asset facts",
  filings: "Financials", derivatives: "Derivatives", network: "Network", ownership: "Ownership",
};

export const SECTION_PURPOSE: Record<AnalysisSection, string> = {
  technicals: "Technical Ratings (26 public inputs) and standard pivots for this listing's own bars.",
  seasonality: "How this listing's completed daily bars moved by calendar year and month. History, not a forecast.",
  asset: "Asset-level facts from public reference sources — about the asset, not this venue's listing.",
  filings: "A filing-based overview from SEC EDGAR: annual figures as reported, with the filing behind each.",
  derivatives: "Perpetual-contract figures per venue (open interest, funding, basis) — read-only context, separate from spot.",
  network: "On-chain activity of the asset's network — addresses, transactions, fees and, for proof-of-work chains, mining.",
  ownership: "How the supply is held, as far as addresses show it — addresses with a balance and exchange holdings.",
};

/**
 * R25: which on-chain sections a VERIFIED crypto asset can have — the free
 * sources' coverage (Coin Metrics Community: Bitcoin and Ether; DefiLlama
 * fees: also Solana). Keyed by the asset code the curated identity mapping
 * covers (Kraken names Bitcoin XBT). The server still verifies the listing
 * and refuses with the reason; this only keeps an empty category out of the
 * menu.
 */
const ONCHAIN_SECTIONS: Readonly<Record<string, readonly AnalysisSection[]>> = {
  BTC: ["network", "ownership"], XBT: ["network", "ownership"], ETH: ["network", "ownership"], SOL: ["network"],
};

function onchainSections(symbol: string): AnalysisSection[] {
  const id = isCanonicalInstrumentId(symbol) ? symbol : canonicalizeLegacySpotSymbol(symbol);
  const base = id ? canonicalDisplayParts(id)?.base : undefined;
  return base ? [...(ONCHAIN_SECTIONS[base.toUpperCase()] ?? [])] : [];
}

const ORIGINS: readonly AnalysisOrigin[] = ["chart", "screener", "watchlist"];

export interface AnalysisLink {
  /** The listing as the chart stores it: an exact canonical id, or a Binance ticker. */
  symbol: string;
  from: AnalysisOrigin | null;
  /** The chart pane's timeframe, for the Technicals section's first view. */
  timeframe: Resolution | null;
  section: AnalysisSection | null;
}

export function analysisHref(symbol: string, from: AnalysisOrigin, timeframe?: Resolution | string | null): string {
  const q = new URLSearchParams({ symbol, from });
  if (timeframe && parseResolution(timeframe)) q.set("tf", String(timeframe));
  return `/analysis?${q.toString()}`;
}

export function parseAnalysisLink(search: string): AnalysisLink | null {
  const q = new URLSearchParams(search);
  const raw = (q.get("symbol") ?? "").trim();
  const symbol = isCanonicalInstrumentId(raw) ? raw : tryStoredSymbol(raw);
  if (!symbol) return null;
  const from = q.get("from");
  const tf = q.get("tf");
  const section = q.get("section");
  return {
    symbol,
    from: (ORIGINS as readonly string[]).includes(from ?? "") ? from as AnalysisOrigin : null,
    timeframe: tf && parseResolution(tf) ? tf as Resolution : null,
    section: section && section in SECTION_LABEL ? section as AnalysisSection : null,
  };
}

const ORIGIN_KEY = "ts.analysis.origin.v1";
const ORIGIN_TTL_MS = 30 * 60_000;

/**
 * Called by an entry link as it navigates: which page (exact path and query)
 * opened the workspace in THIS tab. Session-only, nothing about the account.
 */
export function rememberAnalysisOrigin(from: AnalysisOrigin): void {
  try {
    sessionStorage.setItem(ORIGIN_KEY, JSON.stringify({ from, path: `${window.location.pathname}${window.location.search}`, at: Date.now() }));
  } catch { /* storage unavailable: Back falls back to a plain link */ }
}

/**
 * The page this tab came from, when an entry link recorded it moments ago for
 * the same origin — then Back can be the browser's own back (scroll and page
 * state restored). Null when the workspace was opened any other way.
 */
export function recordedOrigin(from: AnalysisOrigin | null, now = Date.now()): string | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(ORIGIN_KEY) ?? "null") as { from?: string; path?: string; at?: number } | null;
    if (!raw || raw.from !== from || typeof raw.path !== "string" || !raw.path.startsWith("/") || raw.path.startsWith("//")) return null;
    if (typeof raw.at !== "number" || now - raw.at > ORIGIN_TTL_MS) return null;
    return raw.path.split("?")[0] === returnTarget(from).href ? raw.path : null;
  } catch { return null; }
}

export function forgetAnalysisOrigin(): void {
  try { sessionStorage.removeItem(ORIGIN_KEY); } catch { /* nothing to forget */ }
}

/** Where Back goes: the chart for the chart and its watchlist, else the Screener. */
export function returnTarget(from: AnalysisOrigin | null): { href: string; label: string } {
  return from === "screener" ? { href: "/screener", label: "Screener" } : { href: "/chart", label: "Chart" };
}

export type MarketKind = "crypto_spot" | "crypto_derivative" | "stock" | "etf" | "fx" | "commodity" | "index" | "traditional_future";

export function marketKind(symbol: string): MarketKind {
  const parts = canonicalDisplayParts(symbol);
  if (!parts) return "crypto_spot"; // a bare ticker is a Binance spot pair
  if (isTraditionalInstrumentId(symbol) && (parts.type === "future" || parts.type === "continuous_future")) return "traditional_future";
  switch (parts.type) {
    case "spot": return "crypto_spot";
    case "perpetual": case "future": return "crypto_derivative";
    case "stock": return "stock";
    case "etf": return "etf";
    case "fx_pair": return "fx";
    case "commodity": return "commodity";
    case "index": return "index";
    default: return "traditional_future";
  }
}

export function analysisSections(symbol: string): AnalysisSection[] {
  switch (marketKind(symbol)) {
    case "crypto_spot": return ["technicals", "seasonality", "asset", ...onchainSections(symbol), "derivatives"];
    case "crypto_derivative": return ["technicals", "seasonality", "derivatives"];
    case "stock": return ["technicals", "seasonality", "filings"];
    default: return ["technicals", "seasonality"];
  }
}

/**
 * The exact canonical id the reference endpoints take. A bare Binance ticker
 * is split at its quote asset the way legacy imports already are; the server
 * then admits it only through the verified mapping.
 */
export { canonicalizeLegacySpotSymbol as analysisInstrumentId } from "@/lib/instrument";

/*
 * ── R24 B: the instrument view switcher's catalogue ────────────────────────
 *
 * One list for every surface that offers instrument views: the chart
 * toolbar's switcher beside the symbol, the in-chart view host and the
 * /analysis page. A view is either AVAILABLE for this listing (it maps to one
 * of the sections above) or carries the specific reason it is not — a missing
 * licensed provider (an owner decision), or a market type the view does not
 * apply to. Nothing here is a placeholder that opens onto an empty page.
 */
export type InstrumentViewId =
  | "chart" | "fundamentals" | "network" | "derivatives" | "ownership" | "social"
  | "technicals" | "seasonality" | "news" | "community";

export type InstrumentViewGroup = "chart" | "fundamentals" | "analysis";

export const INSTRUMENT_VIEW_GROUP_LABEL: Record<InstrumentViewGroup, string> = {
  chart: "Chart", fundamentals: "Fundamentals", analysis: "Analysis",
};

export interface InstrumentViewEntry {
  id: InstrumentViewId;
  group: InstrumentViewGroup;
  /** What the row says — "Financials" for a company, "Asset facts" for a crypto asset. */
  label: string;
  /** The analysis section this view shows; null when the view is unavailable (or is the chart). */
  section: AnalysisSection | null;
  /** Short reason: the unavailable row's description (and the in-workspace notice). */
  reason: string | null;
  /**
   * R24b: the one- or two-word muted tag an unavailable row carries at its
   * right end ("Not connected", "Not applicable"), so the menu stays one line
   * per view as the reference's does; null when the view is available.
   */
  tag: string | null;
  /** The full reason (tooltip and the in-workspace notice). */
  detail: string | null;
  /** True when the missing piece is a provider/licence the owner would have to choose. */
  ownerDecision: boolean;
}

const VIEW_ORDER: ReadonlyArray<{ id: InstrumentViewId; group: InstrumentViewGroup }> = [
  { id: "chart", group: "chart" },
  { id: "fundamentals", group: "fundamentals" },
  { id: "network", group: "fundamentals" },
  { id: "derivatives", group: "fundamentals" },
  { id: "ownership", group: "fundamentals" },
  { id: "social", group: "fundamentals" },
  { id: "technicals", group: "analysis" },
  { id: "seasonality", group: "analysis" },
  { id: "news", group: "analysis" },
  { id: "community", group: "analysis" },
];

const KIND_NOUN: Record<MarketKind, string> = {
  crypto_spot: "crypto spot listings", crypto_derivative: "crypto contracts", stock: "stocks", etf: "ETFs",
  fx: "currency pairs", commodity: "metals and commodities", index: "indices", traditional_future: "futures",
};

function unavailable(id: InstrumentViewId, group: InstrumentViewGroup, label: string,
  reason: string, detail: string, ownerDecision: boolean, tag?: string): InstrumentViewEntry {
  return {
    id, group, label, section: null, reason, detail, ownerDecision,
    tag: tag ?? (ownerDecision ? "Not connected" : "Not applicable"),
  };
}

/** One view for one listing: available (with its section) or the specific reason it is not. */
export function instrumentView(symbol: string, id: InstrumentViewId): InstrumentViewEntry {
  const kind = marketKind(symbol);
  const sections = analysisSections(symbol);
  const group = VIEW_ORDER.find((v) => v.id === id)!.group;
  const ok = (label: string, section: AnalysisSection | null): InstrumentViewEntry =>
    ({ id, group, label, section, reason: null, detail: null, ownerDecision: false, tag: null });
  const crypto = kind === "crypto_spot" || kind === "crypto_derivative";
  switch (id) {
    case "chart": return ok("Chart", null);
    case "technicals": return ok(SECTION_LABEL.technicals, "technicals");
    case "seasonality": return ok(SECTION_LABEL.seasonality, "seasonality");
    case "fundamentals":
      if (sections.includes("filings")) return ok(SECTION_LABEL.filings, "filings");
      if (sections.includes("asset")) return ok(SECTION_LABEL.asset, "asset");
      if (kind === "crypto_derivative") {
        return unavailable(id, group, SECTION_LABEL.asset, "Open the spot listing for asset facts",
          "A contract has no asset record of its own. Asset facts are shown for a spot listing whose asset identity is verified.", false, "Spot only");
      }
      if (kind === "etf") {
        return unavailable(id, group, SECTION_LABEL.filings, "Funds have no SEC company facts",
          "SEC EDGAR company facts cover operating companies, not funds; no fund-holdings provider is connected.", false);
      }
      return unavailable(id, group, "Fundamentals", `Not applicable to ${KIND_NOUN[kind]}`,
        `There are no company financials or asset facts for ${KIND_NOUN[kind]}.`, false);
    case "derivatives":
      if (sections.includes("derivatives")) return ok(SECTION_LABEL.derivatives, "derivatives");
      return unavailable(id, group, SECTION_LABEL.derivatives,
        kind === "stock" || kind === "etf" ? "No options/futures data source connected" : `Not offered for ${KIND_NOUN[kind]}`,
        kind === "stock" || kind === "etf"
          ? "Derivative context is shown for crypto perpetuals from the venues' public data. No equity options or single-stock futures provider is connected — adding one is an owner decision (licence and cost)."
          : `Derivative context is offered for crypto listings only; no derivatives source is connected for ${KIND_NOUN[kind]}.`,
        kind === "stock" || kind === "etf");
    case "network":
    case "ownership": {
      const label = SECTION_LABEL[id];
      if (sections.includes(id)) return ok(label, id);
      if (kind === "crypto_derivative") {
        return unavailable(id, group, label, "Open the spot listing", `${label} data is about the asset; open a spot listing whose asset identity is verified.`, false, "Spot only");
      }
      return crypto
        ? unavailable(id, group, label, "Not covered by a free source",
          `No free source whose terms permit this use publishes ${id === "network" ? "network (on-chain)" : "holder"} data for this asset (Coin Metrics' free tier covers Bitcoin and Ether; DefiLlama fees also Solana). A paid on-chain provider would be an owner decision; nothing is estimated or scraped.`, true)
        : unavailable(id, group, label, "On-chain data applies to crypto only",
          `${label} (on-chain) metrics do not exist for ${KIND_NOUN[kind]}.`, false);
    }
    case "social":
      return unavailable(id, group, "Social", "No social-data provider connected",
        "Social rank, contributors, posts, dominance and sentiment history are only available from keyed, paid providers (LunarCrush, Santiment); CoinGecko's free API no longer returns community data. Adding one is an owner decision; nothing is scraped or estimated.", true);
    case "news":
      return unavailable(id, group, "News", "No news feed connected",
        "No licensed news provider is wired into this installation. Choosing one (licence, cost, display rights) is an owner decision; no headlines are scraped.", true);
    case "community":
      return unavailable(id, group, "Community", "No community service",
        "Trading Scene has no community or public-ideas service, and building a public community platform is out of scope.", true, "Not offered");
  }
}

/** Every view, in menu order, for this listing. */
export function instrumentViews(symbol: string): InstrumentViewEntry[] {
  return VIEW_ORDER.map((v) => instrumentView(symbol, v.id));
}

/** The view a section belongs to (the /analysis page's tabs use sections). */
export function viewForSection(section: AnalysisSection): InstrumentViewId {
  return section === "asset" || section === "filings" ? "fundamentals" : section;
}
