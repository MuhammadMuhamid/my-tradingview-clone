/**
 * The research catalog: the listings an operator can choose to research, kept
 * apart from the chart's tracked `symbols` and apart from the registry.
 *
 * C-02: the only list the Shariah page could offer was the intersection of
 * the pairs this installation already tracks on the chart and Binance's
 * trading USDT pairs — three on a fresh database. This stores the whole
 * exchangeInfo answer the sync already fetches (`listExchangeSymbols`), so an
 * operator can choose any listed coin without opening it on a chart first.
 *
 * OWNER17 SH-01: Binance answers HTTP 451 from this host, so Binance Spot was
 * an empty list and every other market was "not supported". The crypto spot
 * venues the market-data registry already reads (`market/officialSpotAdapters`
 * — the same catalogue symbol search uses, no second market list) are now
 * researchable too. Each listing there is its OWN identity — venue + base +
 * quote + spot, the canonical instrument id — stored in
 * `shariah_asset_listing_mappings` (migration 073), never joined to another
 * venue's listing by ticker. Each venue is refreshed on its own: one venue
 * refusing (Binance's location refusal) never blocks the others, and nothing
 * is ever read from Binance through a mirror or another location.
 *
 * A catalog row is NOT a registry entry and carries no Shariah status. A
 * listing joins the registry only when it is selected for research
 * (`researchBatch.ts`), arriving UNSCREENED (REVIEW). Until then the gate
 * treats it exactly as before: no registry identity → BUY refused while
 * enforcing, SELL always allowed.
 *
 * Choosing a venue is not a methodology choice: the screening policy stays
 * TS_SHARIAH_V1 and its text is unchanged. Derivatives, securities and other
 * instruments stay unavailable for research with their plain reasons.
 */
import { venueRegistry } from "../market/venues";
import { OFFICIAL_SPOT_DEFINITIONS, type OfficialSpotDefinition } from "../market/officialSpotAdapters";
import { canonicalInstrumentId, type CanonicalInstrument } from "../market/model";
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
    "Not available. Trading Scene cannot read this venue's spot listings from this server, so none can be chosen. " +
    "A decision is always recorded against one exact listing (venue, pair and type), never a matching ticker on " +
    "another venue. Until a listing here is researched, buying it is treated as not screened (refused while Shariah " +
    "Mode is on); selling is never blocked.",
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
  /**
   * The market-data registry venue whose spot listings this option researches
   * (COINBASE, KRAKEN, …). Absent on Binance Spot USDT (its own legacy catalog)
   * and on markets that cannot be researched.
   */
  venueId?: string;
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
 * A crypto spot venue whose listings can be researched: one the market-data
 * registry reads through its official spot adapter. Coinbase and Kraken first
 * (SH-01), then every other spot adapter in the registry's own order.
 */
export interface SpotResearchVenue {
  /** The option id, and the `shariah_venue_listings.venue` key: `coinbase-spot`. */
  id: string;
  /** The registry venue id in the canonical instrument id: `COINBASE`. */
  venueId: string;
  /** The market-data provider whose catalogue is read: `coinbase-spot`. */
  providerId: string;
  label: string;
  /** Public catalogue on this server. False: the adapter needs a credential no one supplied. */
  readable: boolean;
  /** Why it cannot be read, in the adapter's own words; null when readable. */
  unreadableReason: string | null;
}

const SPOT_FIRST = ["COINBASE", "KRAKEN"];

export function spotResearchVenues(definitions: readonly Pick<OfficialSpotDefinition, "id" | "label" | "venueId" | "access">[]
  = OFFICIAL_SPOT_DEFINITIONS): SpotResearchVenue[] {
  // Review F5: Binance Spot USDT is its own legacy catalog (`binance-spot`); a
  // registry adapter for BINANCE must never become a second path to it.
  const out = definitions.filter((d) => d.venueId !== "BINANCE").map((d): SpotResearchVenue => {
    const venueLabel = venueRegistry.get(d.venueId)?.label ?? d.label;
    return {
      id: `${d.venueId.toLowerCase().replace(/_/g, "")}-spot`,
      venueId: d.venueId,
      providerId: d.id,
      label: `${venueLabel} — Spot`,
      readable: d.access.mode === "public",
      unreadableReason: d.access.mode === "public" ? null
        : "reason" in d.access && typeof d.access.reason === "string" ? d.access.reason : "not readable from this server",
    };
  });
  // And no generated key may ever equal the legacy Binance catalog key.
  const safe = out.filter((v) => v.id !== CATALOG_VENUE && v.id !== RESEARCH_VENUE.id);
  const rank = (v: SpotResearchVenue) => (SPOT_FIRST.includes(v.venueId) ? SPOT_FIRST.indexOf(v.venueId) : SPOT_FIRST.length);
  return safe.map((v, i) => ({ v, i })).sort((a, b) => rank(a.v) - rank(b.v) || a.i - b.i).map(({ v }) => v);
}

/** The researchable spot venue an option id names, or null (Binance Spot USDT and every other market). */
export function spotResearchVenue(id: unknown): SpotResearchVenue | null {
  if (typeof id !== "string") return null;
  return spotResearchVenues().find((v) => v.id === id && v.readable) ?? null;
}

/**
 * Every market the page can name, grouped by kind of instrument: Binance Spot
 * USDT first (its legacy catalog, unchanged), then each crypto spot venue the
 * registry reads (researchable when its catalogue is public on this server),
 * then every other venue the market-data registry knows (`market/venues.ts`)
 * — real venues, never an invented list — each with the plain reason it
 * cannot be researched.
 */
export function researchVenueOptions(): ResearchVenueOption[] {
  const known = new Set(venueRegistry.all().map((v) => v.id));
  const out: ResearchVenueOption[] = [option(RESEARCH_VENUE.id, RESEARCH_VENUE.label, "crypto_spot", true)];
  const spotVenues = new Set<string>();
  for (const v of spotResearchVenues()) {
    spotVenues.add(v.venueId);
    out.push({
      ...option(v.id, v.label, "crypto_spot", v.readable),
      ...(v.readable ? { venueId: v.venueId }
        : { reason: `Not available. ${v.unreadableReason}. ${INSTRUMENT_CLASS_REASON.crypto_spot.replace(/^Not available\. /, "")}` }),
    });
  }
  for (const v of venueRegistry.all()) {
    if (v.id === "BINANCE") continue;
    const cls = VENUE_CLASS[v.id] ?? "other";
    // A spot venue with a registry adapter is already listed above, as itself.
    if (cls === "crypto_spot" && spotVenues.has(v.id)) continue;
    const kind = cls === "crypto_spot" ? " — Spot" : "";
    out.push(option(v.id.toLowerCase(), `${v.label}${kind}`, cls));
  }
  for (const d of DERIVATIVE_MARKETS) if (known.has(d.venue)) out.push(option(d.id, d.label, "crypto_derivative"));
  const order: InstrumentClass[] = ["crypto_spot", "crypto_derivative", "security", "other"];
  return out.map((v, i) => ({ v, i })).sort((a, b) => (a.v.supported === b.v.supported ? 0 : a.v.supported ? -1 : 1)
    || order.indexOf(a.v.instrumentClass) - order.indexOf(b.v.instrumentClass) || a.i - b.i).map(({ v }) => v);
}

/** One exact spot listing on a registry venue, as stored in the catalog. */
export interface VenueSpotListing {
  baseAsset: string;
  quoteAsset: string;
  /** The venue's own spelling: SOL-USD, SOL/USD. */
  symbol: string;
  /** `instrument:v1:COINBASE:spot:SOL:USD:USD:spot` — the identity. */
  instrumentId: string;
}

const LISTING_TOKEN = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

/**
 * The listings a venue refresh stores, from the registry's own catalogue
 * answer: active crypto SPOT instruments of exactly that venue, each pair
 * once. No quote is folded into another and no pair is merged by base asset —
 * SOL-USD and SOL-USDC are two listings.
 */
export function venueSpotListings(venue: SpotResearchVenue, instruments: readonly CanonicalInstrument[]): VenueSpotListing[] {
  const byId = new Map<string, VenueSpotListing>();
  for (const i of instruments) {
    const id = i.identity;
    if (id.venueId !== venue.venueId || id.assetClass !== "crypto" || id.instrumentType !== "spot") continue;
    if (i.listing.status !== "active") continue;
    const base = String(id.baseAsset).toUpperCase();
    const quote = String(id.quoteAsset).toUpperCase();
    if (!LISTING_TOKEN.test(base) || !LISTING_TOKEN.test(quote) || String(id.settlementAsset).toUpperCase() !== quote) continue;
    const symbol = String(i.listing.providerSymbol ?? "").trim();
    if (symbol.length === 0 || symbol.length > 64) continue;
    const instrumentId = canonicalInstrumentId({ venueId: venue.venueId, instrumentType: "spot", baseAsset: base,
      quoteAsset: quote, settlementAsset: quote, series: { kind: "spot" } });
    if (!byId.has(instrumentId)) byId.set(instrumentId, { baseAsset: base, quoteAsset: quote, symbol, instrumentId });
  }
  return [...byId.values()].sort((a, b) => a.baseAsset.localeCompare(b.baseAsset) || a.quoteAsset.localeCompare(b.quoteAsset));
}

/** The canonical id of a spot listing on a registry venue (spot settles in its quote). */
export const spotInstrumentId = (venueId: string, base: string, quote: string): string =>
  `instrument:v1:${venueId}:spot:${base}:${quote}:${quote}:spot`;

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

// ── OWNER17 SH-01: one registry venue's spot listings ──────────────────────

export interface VenueCatalogRefreshResult extends CatalogRefreshResult {
  /** Researched listings this venue lists again after not listing them; a SCREENED decision went STALE. */
  relisted: string[];
}

const pairOf = (base: string, quote: string): string => `${base}/${quote}`;

/**
 * Applies one venue's catalogue answer to the catalog and to that venue's
 * registry identities, in one transaction (`db` must be a dedicated
 * connection). Like the Binance refresh it never deletes: a pair the venue no
 * longer lists keeps its row as NOT_LISTED and its identity becomes
 * unavailable (BUY refused while enforcing). A researched listing that comes
 * back is the ticker-reuse case the Binance sync already fails closed on: its
 * SCREENED record goes STALE and `reactivated_at` refuses older research.
 * Only rows of THIS venue are touched.
 */
export async function refreshVenueCatalog(
  db: ShariahDbClient, venue: SpotResearchVenue, listings: readonly VenueSpotListing[], now = new Date()
): Promise<VenueCatalogRefreshResult> {
  if (listings.length === 0) throw new Error("refusing to refresh the catalog from an empty listing");
  const at = now.toISOString();
  const bases = listings.map((l) => l.baseAsset);
  const quotes = listings.map((l) => l.quoteAsset);
  await db.query("BEGIN");
  try {
    // Serialized with a listing export of the same venue (researchBatch.ts), then
    // the same identities an import or a publication locks, in asset-id order.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('shariah_listing_identity:' || $1))", [venue.venueId]);
    await db.query("SELECT asset_id FROM shariah_asset_listing_mappings WHERE venue = $1 ORDER BY asset_id FOR UPDATE",
      [venue.venueId]);
    const inserted = await db.query<{ base_asset: string; quote_asset: string; inserted?: boolean }>(
      `INSERT INTO shariah_venue_listings (venue, base_asset, quote_asset, symbol, status, first_seen_at, last_seen_at)
       SELECT $1, b.base_asset, b.quote_asset, b.symbol, 'TRADING', $5, $5
         FROM unnest($2::text[], $3::text[], $4::text[]) AS b(base_asset, quote_asset, symbol)
       ON CONFLICT (venue, base_asset, quote_asset)
         DO UPDATE SET symbol = EXCLUDED.symbol, status = 'TRADING', last_seen_at = EXCLUDED.last_seen_at
       RETURNING base_asset, quote_asset, (xmax = 0) AS inserted`,
      [venue.id, bases, quotes, listings.map((l) => l.symbol), at]);
    const added = inserted.rows.filter((r) => r.inserted === true).map((r) => pairOf(r.base_asset, r.quote_asset)).sort();
    const gone = await db.query<{ base_asset: string; quote_asset: string }>(
      `UPDATE shariah_venue_listings v SET status = 'NOT_LISTED'
        WHERE v.venue = $1 AND v.status <> 'NOT_LISTED'
          AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::text[]) AS b(base_asset, quote_asset)
                           WHERE b.base_asset = v.base_asset AND b.quote_asset = v.quote_asset)
        RETURNING base_asset, quote_asset`,
      [venue.id, bases, quotes]);
    const ids = listings.map((l) => l.instrumentId);
    await db.query(
      `UPDATE shariah_asset_listing_mappings SET available = false
        WHERE venue = $1 AND available AND instrument_id <> ALL($2::text[])`, [venue.venueId, ids]);
    const back = await db.query<{ asset_id: string; base_asset: string; quote_asset: string }>(
      `UPDATE shariah_asset_listing_mappings SET available = true, last_seen_at = now(), reactivated_at = clock_timestamp()
        WHERE venue = $1 AND NOT available AND instrument_id = ANY($2::text[])
        RETURNING asset_id, base_asset, quote_asset`, [venue.venueId, ids]);
    if (back.rows.length > 0) {
      await db.query(
        "UPDATE shariah_records SET lifecycle = 'STALE', updated_at = now() WHERE asset_id = ANY($1::bigint[]) AND lifecycle = 'SCREENED'",
        [back.rows.map((r) => r.asset_id)]);
      // OWNER17 SH-01 B1: and every account's own decision for those listings.
      await db.query(
        "UPDATE shariah_account_records SET lifecycle = 'STALE', updated_at = now() WHERE asset_id = ANY($1::bigint[]) AND lifecycle = 'SCREENED'",
        [back.rows.map((r) => r.asset_id)]);
    }
    await db.query(
      `UPDATE shariah_asset_listing_mappings SET last_seen_at = now()
        WHERE venue = $1 AND available AND instrument_id = ANY($2::text[])`, [venue.venueId, ids]);
    await db.query("COMMIT");
    return {
      listed: listings.length,
      added,
      noLongerListed: gone.rows.map((r) => pairOf(r.base_asset, r.quote_asset)).sort(),
      refreshedAt: at,
      relisted: back.rows.map((r) => pairOf(r.base_asset, r.quote_asset)).sort(),
    };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

/** One row of a registry venue's selection list: the listing, plus its own registry identity when it has one. */
export interface VenueCatalogRow extends CatalogListing {
  quoteAsset: string;
  instrumentId: string;
  assetId: string | null;
  available: boolean | null;
}

export async function listVenueCatalog(db: ShariahDbClient, venue: SpotResearchVenue):
  Promise<{ listings: VenueCatalogRow[]; lastRefreshedAt: string | null }> {
  const { rows } = await db.query<{
    base_asset: string; quote_asset: string; symbol: string; status: string; first_seen_at: unknown; last_seen_at: unknown;
    asset_id: string | null; available: boolean | null;
  }>(
    `SELECT v.base_asset, v.quote_asset, v.symbol, v.status, v.first_seen_at, v.last_seen_at, m.asset_id, m.available
       FROM shariah_venue_listings v
       LEFT JOIN shariah_asset_listing_mappings m
         ON m.venue = $2 AND m.base_asset = v.base_asset AND m.quote_asset = v.quote_asset
      WHERE v.venue = $1 ORDER BY v.base_asset, v.quote_asset`,
    [venue.id, venue.venueId]);
  let last: string | null = null;
  const listings = rows.map((r) => {
    const lastSeen = iso(r.last_seen_at);
    if (last === null || lastSeen > last) last = lastSeen;
    return {
      baseAsset: r.base_asset, quoteAsset: r.quote_asset, symbol: r.symbol, status: r.status,
      firstSeenAt: iso(r.first_seen_at), lastSeenAt: lastSeen,
      instrumentId: spotInstrumentId(venue.venueId, r.base_asset, r.quote_asset),
      assetId: r.asset_id === null ? null : String(r.asset_id), available: r.available,
    };
  });
  return { listings, lastRefreshedAt: last };
}
