/**
 * The research catalog: every Binance Spot USDT pair that is trading, kept
 * apart from the chart's tracked `symbols` and apart from the registry.
 *
 * C-02: the only list the Shariah page could offer was the intersection of
 * the pairs this installation already tracks on the chart and Binance's
 * trading USDT pairs — three on a fresh database. This stores the whole
 * exchangeInfo answer the sync already fetches (`listExchangeSymbols`), so an
 * operator can choose any listed coin without opening it on a chart first.
 *
 * A catalog row is NOT a registry entry and carries no Shariah status. An
 * asset joins the registry only when it is selected for research
 * (`researchBatch.ts`), through the same `upsertMapping` a sync uses. Until
 * then the gate treats it exactly as before: no registry identity → BUY
 * refused while enforcing, SELL always allowed.
 *
 * The venue is fixed (C-01). Every other market is listed by kind of
 * instrument with the plain reason it cannot be researched yet; choosing a
 * venue is not a methodology choice.
 */
import { venueRegistry } from "../market/venues";
import type { BinanceSpotSymbolMeta, ShariahDbClient } from "./sync";

export const CATALOG_VENUE = "binance-spot";
export const CATALOG_QUOTE = "USDT";

export const RESEARCH_VENUE = {
  id: "binance-spot-usdt",
  label: "Binance — Spot, USDT pairs",
} as const;

/** What kind of instrument a market trades. Screening methodology differs by kind. */
export type InstrumentClass = "crypto_spot" | "crypto_derivative" | "security" | "other";

export const INSTRUMENT_CLASS_LABEL: Record<InstrumentClass, string> = {
  crypto_spot: "Crypto assets (spot)",
  crypto_derivative: "Crypto derivatives (futures, perpetuals)",
  security: "Securities (stocks, ETFs)",
  other: "Other instruments (currencies, commodities, indices)",
};

/**
 * Why each kind of market cannot be researched yet, in plain words. None of
 * these is a ruling about the market; each is about what Trading Scene can
 * honestly do today.
 */
export const INSTRUMENT_CLASS_REASON: Record<InstrumentClass, string> = {
  crypto_spot:
    "Not supported yet. A decision is recorded against one exact Binance Spot listing. Using it for the same coin on " +
    "this exchange needs a verified link between the two listings, never a matching ticker, and that link is not built " +
    "yet. Until then buying there is treated as not screened (refused while Shariah Mode is on); selling is never blocked.",
  crypto_derivative:
    "Not available. Futures and perpetual contracts need their own screening methodology, reviewed by a qualified " +
    "scholar and approved by the owner. None is approved, so derivatives cannot be researched or classified here.",
  security:
    "Not available. Stocks and ETFs need a separate equity screening methodology (business activity and financial " +
    "ratios). None is approved yet, so they cannot be researched under TS_SHARIAH_V1, which covers crypto assets only.",
  other:
    "Not available. Currencies, commodities and indices are not covered by the screening policy TS_SHARIAH_V1.",
};

export interface ResearchVenueOption {
  id: string;
  label: string;
  supported: boolean;
  reason: string | null;
  instrumentClass: InstrumentClass;
  classLabel: string;
}

/** Venue id → kind of market, for the venues the market-data registry knows. */
const VENUE_CLASS: Record<string, InstrumentClass> = {
  BINANCE_US: "crypto_spot", COINBASE: "crypto_spot", KRAKEN: "crypto_spot", OKX: "crypto_spot", BYBIT: "crypto_spot",
  KUCOIN: "crypto_spot", GATEIO: "crypto_spot", ROBINHOOD: "crypto_spot",
  HYPERLIQUID: "crypto_derivative", CME: "crypto_derivative",
  NASDAQ: "security", NYSE: "security", ARCA: "security", AMEX: "security", BATS: "security",
  OANDA: "other", NYMEX: "other", COMEX: "other", CBOE_INDEX: "other", NASDAQ_INDEX: "other", DJ_INDEX: "other",
};

/** Derivative markets of venues whose spot market is listed above (same venue, different instrument). */
const DERIVATIVE_MARKETS: ReadonlyArray<{ venue: string; id: string; label: string }> = [
  { venue: "BINANCE", id: "binance-futures", label: "Binance — USDⓈ-M futures" },
  { venue: "BYBIT", id: "bybit-perpetuals", label: "Bybit — perpetual contracts" },
  { venue: "OKX", id: "okx-perpetuals", label: "OKX — perpetual contracts" },
];

const option = (id: string, label: string, cls: InstrumentClass, supported = false): ResearchVenueOption => ({
  id, label, supported, reason: supported ? null : INSTRUMENT_CLASS_REASON[cls],
  instrumentClass: cls, classLabel: INSTRUMENT_CLASS_LABEL[cls],
});

/**
 * Every market the page can name, grouped by kind of instrument: the
 * supported one first, then every other venue the market-data registry knows
 * (`market/venues.ts`) — real venues, never an invented list — each with the
 * plain reason it cannot be researched.
 */
export function researchVenueOptions(): ResearchVenueOption[] {
  const known = new Set(venueRegistry.all().map((v) => v.id));
  const out: ResearchVenueOption[] = [option(RESEARCH_VENUE.id, RESEARCH_VENUE.label, "crypto_spot", true)];
  for (const v of venueRegistry.all()) {
    if (v.id === "BINANCE") continue;
    const cls = VENUE_CLASS[v.id] ?? "other";
    const kind = cls === "crypto_spot" ? " — Spot" : "";
    out.push(option(v.id.toLowerCase(), `${v.label}${kind}`, cls));
  }
  for (const d of DERIVATIVE_MARKETS) if (known.has(d.venue)) out.push(option(d.id, d.label, "crypto_derivative"));
  const order: InstrumentClass[] = ["crypto_spot", "crypto_derivative", "security", "other"];
  return out.sort((a, b) => (a.supported === b.supported ? 0 : a.supported ? -1 : 1)
    || order.indexOf(a.instrumentClass) - order.indexOf(b.instrumentClass));
}

/** The pairs a refresh stores: USDT-quoted, status TRADING, one per base asset. */
export function tradingUsdtListings(exchangeSymbols: readonly BinanceSpotSymbolMeta[]): BinanceSpotSymbolMeta[] {
  const byBase = new Map<string, BinanceSpotSymbolMeta>();
  for (const s of exchangeSymbols) {
    if (s.quoteAsset !== CATALOG_QUOTE || s.status !== "TRADING") continue;
    if (typeof s.baseAsset !== "string" || s.baseAsset.length === 0) continue;
    if (!byBase.has(s.baseAsset)) byBase.set(s.baseAsset, s);
  }
  return [...byBase.values()].sort((a, b) => (a.baseAsset < b.baseAsset ? -1 : a.baseAsset > b.baseAsset ? 1 : 0));
}

export interface CatalogRefreshResult {
  listed: number;
  added: string[];
  noLongerListed: string[];
  refreshedAt: string;
}

/**
 * Applies one exchangeInfo answer to the catalog. The caller refuses an empty
 * answer before calling this (a degraded directory must not mark the whole
 * catalog unlisted). Never deletes: a pair Binance no longer lists keeps its
 * row with status NOT_LISTED.
 */
export async function refreshCatalog(
  db: ShariahDbClient, listings: readonly BinanceSpotSymbolMeta[], now = new Date()
): Promise<CatalogRefreshResult> {
  if (listings.length === 0) throw new Error("refusing to refresh the catalog from an empty listing");
  const at = now.toISOString();
  const bases = listings.map((l) => l.baseAsset);
  const inserted = await db.query<{ base_asset: string }>(
    `INSERT INTO shariah_venue_listings (venue, base_asset, quote_asset, symbol, status, first_seen_at, last_seen_at)
     SELECT $1, b.base_asset, $2, b.symbol, 'TRADING', $5, $5
       FROM unnest($3::text[], $4::text[]) AS b(base_asset, symbol)
     ON CONFLICT (venue, base_asset, quote_asset)
       DO UPDATE SET symbol = EXCLUDED.symbol, status = 'TRADING', last_seen_at = EXCLUDED.last_seen_at
     RETURNING base_asset, (xmax = 0) AS inserted`,
    [CATALOG_VENUE, CATALOG_QUOTE, bases, listings.map((l) => l.symbol), at]
  );
  const added = (inserted.rows as Array<{ base_asset: string; inserted?: boolean }>)
    .filter((r) => r.inserted === true).map((r) => r.base_asset).sort();
  const gone = await db.query<{ base_asset: string }>(
    `UPDATE shariah_venue_listings SET status = 'NOT_LISTED'
      WHERE venue = $1 AND quote_asset = $2 AND status <> 'NOT_LISTED' AND base_asset <> ALL($3::text[])
      RETURNING base_asset`,
    [CATALOG_VENUE, CATALOG_QUOTE, bases]
  );
  return {
    listed: listings.length,
    added,
    noLongerListed: gone.rows.map((r) => r.base_asset).sort(),
    refreshedAt: at,
  };
}

export interface CatalogListing {
  baseAsset: string;
  symbol: string;
  status: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

export async function listCatalog(db: ShariahDbClient): Promise<{ listings: CatalogListing[]; lastRefreshedAt: string | null }> {
  const { rows } = await db.query<{
    base_asset: string; symbol: string; status: string; first_seen_at: unknown; last_seen_at: unknown;
  }>(
    `SELECT base_asset, symbol, status, first_seen_at, last_seen_at
       FROM shariah_venue_listings WHERE venue = $1 AND quote_asset = $2 ORDER BY base_asset`,
    [CATALOG_VENUE, CATALOG_QUOTE]
  );
  let last: string | null = null;
  const listings = rows.map((r) => {
    const lastSeen = iso(r.last_seen_at);
    if (last === null || lastSeen > last) last = lastSeen;
    return { baseAsset: r.base_asset, symbol: r.symbol, status: r.status, firstSeenAt: iso(r.first_seen_at), lastSeenAt: lastSeen };
  });
  return { listings, lastRefreshedAt: last };
}
