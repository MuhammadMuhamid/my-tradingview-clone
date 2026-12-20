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
  technicals: "Technicals", seasonality: "Seasonality", asset: "Asset facts",
  filings: "Financials", derivatives: "Derivatives",
};

export const SECTION_PURPOSE: Record<AnalysisSection, string> = {
  technicals: "Technical Ratings (26 public inputs) and standard pivots for this listing's own bars.",
  seasonality: "How this listing's completed daily bars moved by calendar year and month. History, not a forecast.",
  asset: "Asset-level facts from public reference sources — about the asset, not this venue's listing.",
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
