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
import { canonicalDisplayParts, isCanonicalInstrumentId, isTraditionalInstrumentId, tryStoredSymbol } from "@/lib/instrument";
import { parseResolution, type Resolution } from "@/lib/resolution";

export type AnalysisOrigin = "chart" | "screener" | "watchlist";
export type AnalysisSection = "technicals" | "seasonality" | "asset" | "filings" | "derivatives";

export const SECTION_LABEL: Record<AnalysisSection, string> = {
  technicals: "Technicals", seasonality: "Seasonality", asset: "Financials",
  filings: "Financials", derivatives: "Derivatives",
};

export const SECTION_PURPOSE: Record<AnalysisSection, string> = {
  technicals: "Technical Ratings (26 public inputs) and standard pivots for this listing's own bars.",
  seasonality: "How this listing's completed daily bars moved by calendar year and month. History, not a forecast.",
  asset: "Market fundamentals of the asset from public reference sources — about the asset, not this venue's listing.",
  filings: "A filing-based overview from SEC EDGAR: annual figures as reported, with the filing behind each.",
  derivatives: "Perpetual-contract figures per venue (open interest, funding, basis) — read-only context, separate from spot.",
};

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
    case "crypto_spot": return ["technicals", "seasonality", "asset", "derivatives"];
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
    capability: (kind) => isCrypto(kind)
      ? no("No on-chain data source connected yet",
        "Addresses, transactions, fees, hashrate and other on-chain metrics need a network-data source. None is connected yet; public sources (open block explorers and node APIs) are being evaluated. Nothing is estimated or scraped.", false)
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
    capability: (kind) => isCrypto(kind)
      ? no("No holder-distribution source connected yet",
        "Addresses with balance, balance bands and supply concentration need an on-chain holder-distribution source. None is connected yet; public options are being evaluated. No distribution is estimated.", false)
      : no("No ownership source connected yet",
        `Institutional and insider ownership for ${KIND_NOUN[kind]} needs a holdings source (for U.S. stocks, public SEC 13F/Form 4 filings are being evaluated). None is connected yet.`, false),
  },
  {
    id: "social", group: "fundamentals", label: "Social",
    capability: () => no("No social-data source connected yet",
      "Social volume, contributors and sentiment need a social-data source. None is connected yet; sources are being evaluated for terms of use. Nothing is scraped or estimated.", false),
  },
  { id: "technicals", group: "analysis", label: SECTION_LABEL.technicals, capability: () => yes("technicals") },
  { id: "seasonality", group: "analysis", label: SECTION_LABEL.seasonality, capability: () => yes("seasonality") },
  {
    id: "news", group: "analysis", label: "News",
    capability: () => no("No news feed connected yet",
      "No news feed is wired into this installation yet; sources are being evaluated for display rights. No headlines are scraped.", false),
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

function entryOf(cat: AnalysisCategory, symbol: string, ctx: ViewContext): InstrumentViewEntry {
  const cap = cat.capability(marketKind(symbol), symbol, ctx);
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
