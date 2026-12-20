/**
 * R21 item 4 (owner decision R20-Q4): a small, curated, evidence-backed
 * mapping of underlying assets whose identity has been POSITIVELY VERIFIED
 * across venues, so research about the underlying asset can be reused.
 *
 * Five things stay distinct, here and everywhere this mapping is read:
 *
 * 1. Underlying-asset research — the facts about e.g. Bitcoin itself.
 * 2. Venue identity — which venue's listing (Binance BTC, Kraken XBT, ...).
 *    A venue's own asset code is what identifies its listing; the mapping
 *    says, per venue code, which underlying asset that code IS, with the
 *    source that says so. Nothing is ever inferred from a ticker, a name or a
 *    quote currency: Kraken's "XBT" is Bitcoin only because Kraken's own asset
 *    metadata says so, and a "BTC" on a venue not listed here is not mapped.
 * 3. Instrument type — only SPOT ownership of the native asset is covered.
 *    A derivative, leveraged product or wrapped/bridged token is never in an
 *    entry; R20-09's type rules (derivatives EXCLUDED by type) still apply.
 * 4. Instrument-specific eligibility — each exact listing keeps its own
 *    registry identity and decision (migration 073).
 * 5. Account-specific approval — a reused finding reaches another listing only
 *    when THIS account explicitly adopts it for that listing
 *    (`crossVenueAdoption.ts`), recorded as a new publication naming the
 *    original research and this mapping's version.
 *
 * Changing an entry is a reviewed change: bump `version`, keep every source.
 * Evidence below was read from each venue's own public asset metadata on the
 * date given (no account, no credential).
 */

export const UNDERLYING_IDENTITY_VERSION = "TS_UNDERLYING_IDENTITY_V1";
export const UNDERLYING_IDENTITY_REVIEWED_AT = "2026-12-19";

export interface IdentityEvidence {
  /** The document or endpoint that states it. */
  document: string;
  publisher: string;
  url: string;
  /** When it was read (YYYY-MM-DD). */
  date: string;
  /** What the source says, in plain words. */
  statement: string;
}

export interface MappedVenueListing {
  /** Registry venue id (`market/venues.ts`): BINANCE, COINBASE, KRAKEN. */
  venueId: string;
  /** The venue's own base asset code, as the venue's catalogue spells it. */
  baseAsset: string;
  evidence: IdentityEvidence;
}

export interface UnderlyingIdentityEntry {
  /** Stable id of the underlying asset in this mapping. */
  id: string;
  name: string;
  /** What exactly is the same across these listings. */
  definition: string;
  listings: readonly MappedVenueListing[];
}

const BINANCE_COINS = "https://www.binance.com/bapi/capital/v1/public/capital/getNetworkCoinAll";
const BINANCE_DOC = "Binance public coin and network configuration (getNetworkCoinAll)";
const COINBASE_DOC = (c: string) => `Coinbase Exchange API — Get a currency (GET /currencies/${c})`;
const COINBASE_URL = (c: string) => `https://api.exchange.coinbase.com/currencies/${c}`;
const KRAKEN_DOC = "Kraken REST API — Get Asset Info (assetVersion=1), with Kraken Support “Cryptocurrencies Available on Kraken”";
const KRAKEN_URL = (a: string) => `https://api.kraken.com/0/public/Assets?assetVersion=1&asset=${a}`;
const READ = UNDERLYING_IDENTITY_REVIEWED_AT;

export const UNDERLYING_IDENTITY_ENTRIES: readonly UnderlyingIdentityEntry[] = Object.freeze([
  {
    id: "BTC",
    name: "Bitcoin",
    definition: "Spot holdings of bitcoin, the native asset of the Bitcoin network.",
    listings: [
      { venueId: "BINANCE", baseAsset: "BTC", evidence: { document: BINANCE_DOC, publisher: "Binance", url: BINANCE_COINS, date: READ,
        statement: "Coin BTC is named “Bitcoin”; its default network is BTC (“Bitcoin”) with no token contract. Other networks Binance lists for deposits are not what the BTC spot pair trades." } },
      { venueId: "COINBASE", baseAsset: "BTC", evidence: { document: COINBASE_DOC("BTC"), publisher: "Coinbase", url: COINBASE_URL("BTC"), date: READ,
        statement: "Currency BTC is named “Bitcoin” and lists the native “bitcoin” network (Coinbase also accepts some other networks for deposits)." } },
      { venueId: "KRAKEN", baseAsset: "XBT", evidence: { document: KRAKEN_DOC, publisher: "Kraken", url: KRAKEN_URL("XBT"), date: READ,
        statement: "Kraken's asset XXBT (code XBT, used in its pair names such as XBT/USD) has the display name BTC; Kraken Support lists Bitcoin (BTC) on the Bitcoin and Lightning networks." } },
    ],
  },
  {
    id: "ETH",
    name: "Ether (Ethereum)",
    definition: "Spot holdings of ether, the native asset of the Ethereum network.",
    listings: [
      { venueId: "BINANCE", baseAsset: "ETH", evidence: { document: BINANCE_DOC, publisher: "Binance", url: BINANCE_COINS, date: READ,
        statement: "Coin ETH is named “Ethereum”; its default network is ETH (“Ethereum (ERC20)”) with no token contract." } },
      { venueId: "COINBASE", baseAsset: "ETH", evidence: { document: COINBASE_DOC("ETH"), publisher: "Coinbase", url: COINBASE_URL("ETH"), date: READ,
        statement: "Currency ETH is named “Ether” and lists the native “ethereum” network with no contract address." } },
      { venueId: "KRAKEN", baseAsset: "ETH", evidence: { document: KRAKEN_DOC, publisher: "Kraken", url: KRAKEN_URL("ETH"), date: READ,
        statement: "Kraken's asset XETH (code ETH) has the display name ETH; Kraken Support lists Ethereum (ETH), native on Ethereum." } },
    ],
  },
  {
    id: "SOL",
    name: "Solana",
    definition: "Spot holdings of SOL, the native asset of the Solana network.",
    listings: [
      { venueId: "BINANCE", baseAsset: "SOL", evidence: { document: BINANCE_DOC, publisher: "Binance", url: BINANCE_COINS, date: READ,
        statement: "Coin SOL is named “Solana”; its default network is SOL (“Solana”) with no token contract." } },
      { venueId: "COINBASE", baseAsset: "SOL", evidence: { document: COINBASE_DOC("SOL"), publisher: "Coinbase", url: COINBASE_URL("SOL"), date: READ,
        statement: "Currency SOL is named “Solana” and lists the native “solana” network with no contract address." } },
      { venueId: "KRAKEN", baseAsset: "SOL", evidence: { document: KRAKEN_DOC, publisher: "Kraken", url: KRAKEN_URL("SOL"), date: READ,
        statement: "Kraken's asset SOL has the display name SOL; Kraken Support lists Solana (SOL) on the Solana network." } },
    ],
  },
]);

// One venue code belongs to at most one entry, and every entry is fully sourced.
(() => {
  const seen = new Set<string>();
  for (const e of UNDERLYING_IDENTITY_ENTRIES) {
    for (const l of e.listings) {
      const key = `${l.venueId}:${l.baseAsset}`;
      if (seen.has(key)) throw new Error(`underlying identity mapping lists ${key} twice`);
      seen.add(key);
      const ev = l.evidence;
      if (![ev.document, ev.publisher, ev.url, ev.date, ev.statement].every((v) => typeof v === "string" && v.trim().length > 0)) {
        throw new Error(`underlying identity mapping ${key} has incomplete evidence`);
      }
    }
    if (new Set(e.listings.map((l) => l.venueId)).size !== e.listings.length) {
      throw new Error(`underlying identity mapping ${e.id} lists one venue twice`);
    }
  }
})();

/**
 * The verified underlying asset of one venue's SPOT asset code, or null. Only
 * an exact (venue, venue code) pair listed in the mapping answers; another
 * instrument type never does.
 */
export function underlyingOf(venueId: string, baseAsset: string, instrumentType: string = "spot"): UnderlyingIdentityEntry | null {
  if (instrumentType !== "spot") return null;
  return UNDERLYING_IDENTITY_ENTRIES.find((e) => e.listings.some((l) => l.venueId === venueId && l.baseAsset === baseAsset)) ?? null;
}

/** The parts of a canonical instrument id this mapping needs, or null when it is not one. */
export function parseInstrumentId(instrumentId: unknown): {
  venueId: string; instrumentType: string; baseAsset: string; quoteAsset: string; settlementAsset: string; series: string;
} | null {
  if (typeof instrumentId !== "string" || instrumentId.length > 200) return null;
  const parts = instrumentId.split(":");
  if (parts.length < 8 || parts[0] !== "instrument" || parts[1] !== "v1") return null;
  const [venueId, instrumentType, baseAsset, quoteAsset, settlementAsset] = parts.slice(2, 7) as [string, string, string, string, string];
  if (!/^[A-Z][A-Z0-9_]{1,23}$/.test(venueId) || !/^[a-z_]+$/.test(instrumentType)) return null;
  if (![baseAsset, quoteAsset, settlementAsset].every((t) => /^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(t))) return null;
  return { venueId, instrumentType, baseAsset, quoteAsset, settlementAsset, series: parts.slice(7).join(":") };
}

/**
 * Review R21 MEDIUM-1: a cross-venue reuse stands only while the finding it
 * reused is still the account's current decision for a still-listed source
 * listing. This SQL column (for an account record aliased `r`) is true when it
 * is not — the source was re-published, superseded, withdrawn (STALE) or its
 * listing is gone — and `policy.ts effectiveShariahStatus` then reads REVIEW.
 * Nothing is written: re-adopting the newer finding restores a settled status.
 */
export const reuseOutdatedColumn = (r: string): string => `
  COALESCE((SELECT NOT EXISTS (
      SELECT 1 FROM shariah_account_records sr
        LEFT JOIN shariah_asset_binance_mappings sm ON sm.asset_id = sr.asset_id
        LEFT JOIN shariah_asset_listing_mappings sl ON sl.asset_id = sr.asset_id
       WHERE sr.user_id = ${r}.user_id AND sr.current_publication_id = cp.adopted_from_publication_id
         AND sr.lifecycle = 'SCREENED' AND (sm.binance_available OR sl.available))
     FROM shariah_publications cp
    WHERE cp.publication_id = ${r}.current_publication_id AND cp.source = 'cross_venue_adoption'), false) AS reuse_outdated`;

export const REUSE_OUTDATED_REASON = "This listing's decision reused your research on another venue, and that research has " +
  "since changed (re-published, out of date, or its listing is gone): the finding this reused has changed; review again. " +
  "Until you re-adopt the newer finding or decide this listing yourself it counts as REVIEW.";

/** The provenance recorded on a cross-venue adoption (migration 094): which mapping, which entry, which listings. */
export interface IdentityMappingProvenance {
  version: string;
  entryId: string;
  entryName: string;
  from: { venueId: string; baseAsset: string; evidence: IdentityEvidence };
  to: { venueId: string; baseAsset: string; evidence: IdentityEvidence };
}

export function mappingProvenance(entry: UnderlyingIdentityEntry, from: { venueId: string; baseAsset: string },
  to: { venueId: string; baseAsset: string }): IdentityMappingProvenance {
  const of = (v: { venueId: string; baseAsset: string }) => {
    const l = entry.listings.find((x) => x.venueId === v.venueId && x.baseAsset === v.baseAsset);
    if (!l) throw new Error(`${v.venueId}:${v.baseAsset} is not in mapping entry ${entry.id}`);
    return { venueId: l.venueId, baseAsset: l.baseAsset, evidence: l.evidence };
  };
  return { version: UNDERLYING_IDENTITY_VERSION, entryId: entry.id, entryName: entry.name, from: of(from), to: of(to) };
}

/**
 * For a V2 research file: the verified underlying of a subject's venue asset,
 * as the researcher should read it. Absent (undefined) for an unmapped asset,
 * so unmapped subjects are exported exactly as before.
 */
export function exportUnderlying(venueId: string, baseAsset: string) {
  const entry = underlyingOf(venueId, baseAsset);
  if (!entry) return undefined;
  return {
    mappingVersion: UNDERLYING_IDENTITY_VERSION,
    id: entry.id,
    name: entry.name,
    definition: entry.definition,
    statement: `${baseAsset} on this venue is positively verified as ${entry.name} (${entry.definition.replace(/\.$/, "")}). ` +
      "Research that underlying asset. The same verified asset is listed as: " +
      entry.listings.map((l) => `${l.baseAsset} on ${l.venueId}`).join(", ") +
      ". An approved finding can later be adopted by the account for each of those exact spot listings, one by one; " +
      "it never applies to a derivative, leveraged, wrapped or bridged product or to any other token.",
    sources: entry.listings.map((l) => ({ venueId: l.venueId, baseAsset: l.baseAsset, ...l.evidence })),
  };
}
