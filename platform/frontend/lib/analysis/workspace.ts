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
export type AnalysisSection = "technicals" | "seasonality" | "asset" | "filings" | "derivatives" | "network" | "ownership" | "news" | "social";

export const SECTION_LABEL: Record<AnalysisSection, string> = {
  technicals: "Technicals", seasonality: "Seasonality", asset: "Financials",
  filings: "Financials", derivatives: "Derivatives", network: "Network", ownership: "Ownership",
  news: "News", social: "Social",
};

export const SECTION_PURPOSE: Record<AnalysisSection, string> = {
  technicals: "Technical Ratings (26 public inputs) and standard pivots for this listing's own bars.",
  seasonality: "How this listing's completed daily bars moved by calendar year and month. History, not a forecast.",
  asset: "Market fundamentals of the asset from public reference sources — about the asset, not this venue's listing.",
  filings: "A filing-based overview from SEC EDGAR: annual figures as reported, with the filing behind each.",
  derivatives: "Perpetual-contract figures per venue (open interest, funding, basis) — read-only context, separate from spot.",
  network: "On-chain activity of the asset's network — addresses, transactions, fees and, for proof-of-work chains, mining.",
  ownership: "How the supply is held, as far as addresses show it — addresses with a balance and exchange holdings.",
  news: "Recent coverage and disclosures — headlines link to their publishers; companies' own SEC filings.",
  social: "Public attention to the asset — page views of its Wikipedia article; not social-media sentiment.",
};

/**
 * R25 (fundamentals lane): which on-chain sections a VERIFIED crypto asset can
 * have — the free sources' coverage (Coin Metrics Community: Bitcoin and Ether;
 * DefiLlama chain fees: also Solana). Keyed by the asset code the curated
 * identity mapping covers (Kraken names Bitcoin XBT). The server still
 * verifies the listing and refuses with the reason; this only keeps an empty
 * category out of the menu.
 */
const ONCHAIN_SECTIONS: Readonly<Record<string, readonly AnalysisSection[]>> = {
  BTC: ["network", "ownership", "news", "social"], XBT: ["network", "ownership", "news", "social"],
  ETH: ["network", "ownership", "news", "social"], SOL: ["network", "news", "social"],
};

/** Venues whose own metadata verifies the asset on the server (shariah mapping + analysis extension). Others are refused there. */
const VERIFIED_VENUES: ReadonlySet<string> = new Set(["BINANCE", "COINBASE", "KRAKEN", "OKX", "GATEIO"]);

function onchainSections(symbol: string): AnalysisSection[] {
  const id = isCanonicalInstrumentId(symbol) ? symbol : canonicalizeLegacySpotSymbol(symbol);
  const parts = id ? canonicalDisplayParts(id) : null;
  // Only where the server will answer: a verified venue, and Kraken's own code for Bitcoin (XBT, not BTC).
  if (!parts || !VERIFIED_VENUES.has(parts.venue.toUpperCase())) return [];
  const base = parts.base.toUpperCase();
  if ((parts.venue.toUpperCase() === "KRAKEN") !== (base === "XBT") && (base === "XBT" || base === "BTC")) return [];
  return [...(ONCHAIN_SECTIONS[base] ?? [])];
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
    case "stock": return ["technicals", "seasonality", "filings", "news"];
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
 * ── R25: the instrument-analysis category registry ─────────────────────────
 *
 * ONE list for every surface that offers instrument views: the view switcher
 * in the symbol pill, the in-chart analysis workspace and the /analysis page.
 * Each category DECLARES its capability per market (crypto spot, crypto
 * contract, stock, ETF, FX, …): either it is available for this listing and
 * names the section it renders, or it is not — with the specific reason.
 *
 * Unavailable categories are NOT offered as entries (owner R25 §3C: no
 * cosmetic rows leading to placeholder screens; the menu must not mix what
 * works with what does not). They stay in this registry with their reason so
 * the workspace can answer "why is X not here?" honestly in one place, and so
 * a lane that connects a provider flips ONE capability function.
 *
 * To add or change a category: edit its entry in `ANALYSIS_CATEGORIES` (and,
 * for a new section, `AnalysisSection` + `SECTION_LABEL` + `SECTION_PURPOSE`
 * above and the renderer in components/analysis/InstrumentSection.tsx).
 */
export type InstrumentViewId =
  | "chart" | "fundamentals" | "network" | "derivatives" | "ownership" | "social"
  | "technicals" | "seasonality" | "news" | "community";

export type InstrumentViewGroup = "chart" | "fundamentals" | "analysis";

export const INSTRUMENT_VIEW_GROUP_LABEL: Record<InstrumentViewGroup, string> = {
  chart: "Chart", fundamentals: "Fundamentals", analysis: "Analysis",
};

/** What one category can show for one listing. */
export type ViewCapability =
  | { available: true; section: AnalysisSection | null }
  | {
    available: false;
    /** Short reason ("No on-chain data provider connected"). */
    reason: string;
    /** The full reason, for the coverage note and an opened-but-unavailable view. */
    detail: string;
    /** True when the missing piece is a provider/licence the owner would have to choose. */
    ownerDecision: boolean;
  };

/**
 * What the server has said about this listing, when it has: whether its crypto asset identity is
 * VERIFIED by the curated mapping (null = not known yet / not asked — then the market type decides).
 */
export interface ViewContext {
  cryptoVerified: boolean | null;
}
export const UNKNOWN_CONTEXT: ViewContext = { cryptoVerified: null };

export interface AnalysisCategory {
  id: InstrumentViewId;
  group: InstrumentViewGroup;
  label: string;
  capability: (kind: MarketKind, symbol: string, ctx: ViewContext) => ViewCapability;
}

const UNVERIFIED_REASON = "Asset not in the verified mapping";
const UNVERIFIED_DETAIL =
  "This listing's asset is not in Trading Scene's verified asset mapping yet, so no reference figures are shown for it — they are never matched by ticker. Open the same asset on a mapped venue, or see the chart.";

const KIND_NOUN: Record<MarketKind, string> = {
  crypto_spot: "crypto spot listings", crypto_derivative: "crypto contracts", stock: "stocks", etf: "ETFs",
  fx: "currency pairs", commodity: "metals and commodities", index: "indices", traditional_future: "futures",
};

const isCrypto = (kind: MarketKind): boolean => kind === "crypto_spot" || kind === "crypto_derivative";
const yes = (section: AnalysisSection | null): ViewCapability => ({ available: true, section });
const no = (reason: string, detail: string, ownerDecision: boolean): ViewCapability =>
  ({ available: false, reason, detail, ownerDecision });

export const ANALYSIS_CATEGORIES: readonly AnalysisCategory[] = [
  { id: "chart", group: "chart", label: "Chart", capability: () => yes(null) },
  {
    id: "fundamentals", group: "fundamentals", label: "Financials",
    capability: (kind, symbol, ctx) => {
      const sections = analysisSections(symbol);
      if (sections.includes("filings")) return yes("filings");
      if (kind === "crypto_spot" && ctx.cryptoVerified === false) return no(UNVERIFIED_REASON, UNVERIFIED_DETAIL, false);
      if (sections.includes("asset")) return yes("asset");
      if (kind === "crypto_derivative") {
        return no("Open the spot listing for Financials",
          "A contract has no asset record of its own. Financials are shown for a spot listing whose asset identity is verified.", false);
      }
      if (kind === "etf") {
        return no("Funds have no SEC company facts",
          "SEC EDGAR company facts cover operating companies, not funds; no fund-holdings provider is connected.", false);
      }
      return no(`Not applicable to ${KIND_NOUN[kind]}`,
        `There are no company financials or asset fundamentals for ${KIND_NOUN[kind]}.`, false);
    },
  },
  {
    id: "network", group: "fundamentals", label: "Network",
    capability: (kind, symbol) => analysisSections(symbol).includes("network") ? yes("network")
      : kind === "crypto_derivative" ? no("Open the spot listing", "Network data is about the asset; open a spot listing whose asset identity is verified.", false)
        : isCrypto(kind)
          ? no("Not covered by a free source",
            "No free source whose terms permit this use publishes network data for this asset (Coin Metrics' free tier covers Bitcoin and Ether; DefiLlama fees also Solana). A paid on-chain provider would be an owner decision; nothing is estimated or scraped.", true)
          : no("On-chain data applies to crypto only", `Network (on-chain) metrics do not exist for ${KIND_NOUN[kind]}.`, false),
  },
  {
    id: "derivatives", group: "fundamentals", label: "Derivatives",
    capability: (kind, symbol, ctx) => {
      if (kind === "crypto_spot" && ctx.cryptoVerified === false) return no(UNVERIFIED_REASON, UNVERIFIED_DETAIL, false);
      if (analysisSections(symbol).includes("derivatives")) return yes("derivatives");
      return kind === "stock" || kind === "etf"
        ? no("No options/futures data source connected",
          "Derivative context is shown for crypto perpetuals from the venues' public data. No equity options or single-stock futures provider is connected — adding one is an owner decision (licence and cost).", true)
        : no(`Not offered for ${KIND_NOUN[kind]}`,
          `Derivative context is offered for crypto listings only; no derivatives source is connected for ${KIND_NOUN[kind]}.`, false);
    },
  },
  {
    id: "ownership", group: "fundamentals", label: "Ownership",
    capability: (kind, symbol) => analysisSections(symbol).includes("ownership") ? yes("ownership")
      : kind === "crypto_derivative" ? no("Open the spot listing", "Ownership data is about the asset; open a spot listing whose asset identity is verified.", false)
        : isCrypto(kind)
      ? no("No free holder data for this asset",
        "Coin Metrics' free tier publishes addresses with balance and exchange holdings for Bitcoin and Ether only; balance bands, active supply and concentration are paid-tier everywhere. Adding a provider is an owner decision; no distribution is estimated.", true)
      : kind === "stock" ? no("Holdings tables not built yet",
        "Insider transactions (Form 4) and institutional holdings (13F) are public SEC filings — the same EDGAR source Financials and News already read, and News lists a company's own Form 4 filings. A holdings table built from them is not available yet; consolidated ownership percentages need a licensed holdings provider (none is connected). Nothing is estimated.", true)
      : no("No ownership data connected",
        `Institutional and insider ownership for ${KIND_NOUN[kind]} needs a licensed holdings provider (none is connected).`, true),
  },
  {
    id: "social", group: "fundamentals", label: "Social",
    capability: (_kind, symbol) => analysisSections(symbol).includes("social") ? yes("social") : no("No social-data provider connected",
      "Social rank, contributors, posts, dominance and sentiment history are only available from keyed, paid providers (LunarCrush, Santiment); CoinGecko's free API no longer returns community data. Adding one is an owner decision; nothing is scraped or estimated.", true),
  },
  { id: "technicals", group: "analysis", label: SECTION_LABEL.technicals, capability: () => yes("technicals") },
  { id: "seasonality", group: "analysis", label: SECTION_LABEL.seasonality, capability: () => yes("seasonality") },
  {
    id: "news", group: "analysis", label: "News",
    capability: (_kind, symbol) => analysisSections(symbol).includes("news") ? yes("news") : no("No news source for this market",
      "News is offered for verified crypto assets (GDELT's open article index) and U.S. stocks (the company's own SEC filings). No licensed news feed covers other markets; choosing one is an owner decision; no headlines are scraped.", true),
  },
  {
    id: "community", group: "analysis", label: "Community",
    capability: () => no("No community service",
      "Trading Scene has no community or public-ideas service, and building a public community platform is out of scope.", true),
  },
];

/** One category for one listing, flattened for rendering. */
export interface InstrumentViewEntry {
  id: InstrumentViewId;
  group: InstrumentViewGroup;
  label: string;
  available: boolean;
  /** The analysis section this view shows; null for the chart and for an unavailable view. */
  section: AnalysisSection | null;
  reason: string | null;
  detail: string | null;
  ownerDecision: boolean;
}

/** Sections that need only the listing's own bars; every other section describes the asset. */
const BAR_SECTIONS: ReadonlySet<string> = new Set(["technicals", "seasonality"]);

function entryOf(cat: AnalysisCategory, symbol: string, ctx: ViewContext): InstrumentViewEntry {
  const kind = marketKind(symbol);
  let cap = cat.capability(kind, symbol, ctx);
  // Review G1-2: every asset-level view of a crypto spot listing the server does not verify is not offered.
  if (cap.available && cap.section !== null && !BAR_SECTIONS.has(cap.section) && kind === "crypto_spot" && ctx.cryptoVerified === false) {
    cap = no(UNVERIFIED_REASON, UNVERIFIED_DETAIL, false);
  }
  return cap.available
    ? { id: cat.id, group: cat.group, label: cat.label, available: true, section: cap.section, reason: null, detail: null, ownerDecision: false }
    : { id: cat.id, group: cat.group, label: cat.label, available: false, section: null, reason: cap.reason, detail: cap.detail, ownerDecision: cap.ownerDecision };
}

/** One view for one listing: available (with its section) or the specific reason it is not. */
export function instrumentView(symbol: string, id: InstrumentViewId, ctx: ViewContext = UNKNOWN_CONTEXT): InstrumentViewEntry {
  return entryOf(ANALYSIS_CATEGORIES.find((c) => c.id === id)!, symbol, ctx);
}

/** Every category, in registry order, with its availability — the coverage record. */
export function instrumentViews(symbol: string, ctx: ViewContext = UNKNOWN_CONTEXT): InstrumentViewEntry[] {
  return ANALYSIS_CATEGORIES.map((c) => entryOf(c, symbol, ctx));
}

export function isInstrumentViewId(v: string): v is InstrumentViewId {
  return ANALYSIS_CATEGORIES.some((c) => c.id === v);
}

/** Only what this listing genuinely has — what menus and the workspace nav offer. */
export function offeredViews(symbol: string, ctx: ViewContext = UNKNOWN_CONTEXT): InstrumentViewEntry[] {
  return instrumentViews(symbol, ctx).filter((v) => v.available);
}

/** The view a section belongs to (the /analysis page's `section=` links use sections). */
export function viewForSection(section: AnalysisSection): InstrumentViewId {
  return section === "asset" || section === "filings" ? "fundamentals" : section;
}
