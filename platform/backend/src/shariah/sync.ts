/**
 * Idempotent sync boundary: current Binance Spot exchange metadata + Trading
 * Scene's supported-symbol set -> the Shariah universe (shariah_assets /
 * shariah_asset_binance_mappings). No network calls happen here — callers
 * pass in already-fetched exchange metadata (see data/binanceRest.ts
 * `listExchangeSymbols`, which already scopes to Binance's SPOT permission).
 *
 * Discovery never classifies: a newly seen base asset is created UNSCREENED,
 * which is REVIEW under policy.ts effectiveShariahStatus. This module has no
 * path that writes 'ELIGIBLE' or 'EXCLUDED'.
 */
import type { QueryResult, QueryResultRow } from "pg";

export interface ShariahDbClient {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

/** One row of current Binance spot exchange metadata (see binanceRest.ExchangeSymbol). */
export interface BinanceSpotSymbolMeta {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  status: string;
}

/**
 * ACTIVE + SPOT + USDT-QUOTED + SUPPORTED BY TRADING SCENE, reduced to the
 * unique set of base assets. `supportedSymbols` is Trading Scene's own
 * tracked-pair set (the existing `symbols` table) — the "supported by
 * Trading Scene" authority; `exchangeSymbols` is expected to already be
 * SPOT-scoped, so ACTIVE here means Binance status === "TRADING".
 */
export function qualifyingBaseAssets(
  exchangeSymbols: readonly BinanceSpotSymbolMeta[],
  supportedSymbols: ReadonlySet<string>
): string[] {
  const bases = new Set<string>();
  for (const s of exchangeSymbols) {
    if (s.status !== "TRADING") continue;
    if (s.quoteAsset !== "USDT") continue;
    if (!supportedSymbols.has(s.symbol)) continue;
    bases.add(s.baseAsset);
  }
  return [...bases].sort();
}

export interface ShariahSyncResult {
  created: string[];
  reactivated: string[];
  deactivated: string[];
}

/**
 * Brings one base asset into the registry with the same rules a sync uses:
 * a new one is UNSCREENED (REVIEW), a reappearing one has any SCREENED record
 * forced to STALE. Exported so selecting an asset for research
 * (`researchBatch.ts`) adds it exactly as a sync would, and by no other rule.
 */
export async function upsertMapping(
  db: ShariahDbClient,
  baseAsset: string
): Promise<{ created: boolean; reactivated: boolean }> {
  const existing = await db.query<{ asset_id: string; binance_available: boolean }>(
    "SELECT asset_id, binance_available FROM shariah_asset_binance_mappings WHERE base_asset = $1",
    [baseAsset]
  );
  const row = existing.rows[0];

  if (row) {
    const wasInactive = row.binance_available === false;
    // reactivated_at is recorded for every lifecycle: an UNSCREENED asset has
    // no record to mark STALE, but research exported before the reappearance
    // may still describe a different project (researchBatch.ts refuses it).
    // clock_timestamp(), not now(): now() is when this transaction BEGAN, which
    // can precede an export that committed while this one waited for locks.
    await db.query(
      "UPDATE shariah_asset_binance_mappings SET binance_available = true, last_seen_at = now(), " +
        "reactivated_at = CASE WHEN binance_available THEN reactivated_at ELSE clock_timestamp() END WHERE base_asset = $1",
      [baseAsset]
    );
    if (wasInactive) {
      // A base symbol reappearing after being delisted may now belong to a
      // genuinely different project (ticker reuse). SH-1 has no evidence
      // path to tell "same project, briefly delisted" apart from "different
      // project reusing the ticker", so a previously published classification
      // must not keep silently applying. Fail closed: SCREENED -> STALE
      // forces effectiveShariahStatus back to REVIEW until manually re-screened.
      await db.query(
        "UPDATE shariah_records SET lifecycle = 'STALE', updated_at = now() WHERE asset_id = $1 AND lifecycle = 'SCREENED'",
        [row.asset_id]
      );
      // OWNER17 SH-01 B1: the reappearance is a venue fact, so every account's
      // own decision for this identity goes STALE too (fail closed, no account
      // chooses it for another).
      await db.query(
        "UPDATE shariah_account_records SET lifecycle = 'STALE', updated_at = now() WHERE asset_id = $1 AND lifecycle = 'SCREENED'",
        [row.asset_id]
      );
    }
    return { created: false, reactivated: wasInactive };
  }

  const asset = await db.query<{ asset_id: string }>(
    "INSERT INTO shariah_assets DEFAULT VALUES RETURNING asset_id"
  );
  const assetId = asset.rows[0]!.asset_id;
  await db.query(
    `INSERT INTO shariah_asset_binance_mappings (asset_id, base_asset, binance_available, last_seen_at)
     VALUES ($1, $2, true, now())
     ON CONFLICT (base_asset) DO UPDATE SET binance_available = true, last_seen_at = now(),
       reactivated_at = CASE WHEN shariah_asset_binance_mappings.binance_available
                             THEN shariah_asset_binance_mappings.reactivated_at ELSE clock_timestamp() END`,
    [assetId, baseAsset]
  );
  await db.query(
    `INSERT INTO shariah_records (asset_id, classification, lifecycle, policy_version)
     VALUES ($1, 'REVIEW', 'UNSCREENED', 'TS_SHARIAH_V1')
     ON CONFLICT (asset_id) DO NOTHING`,
    [assetId]
  );
  return { created: true, reactivated: false };
}

/**
 * Applies the current qualifying base-asset set. Repeated calls with the same
 * input are no-ops beyond `last_seen_at` bookkeeping: one base asset always
 * resolves to the same asset_id (base_asset is the mappings table's primary
 * key), and a base asset already known never gets a second shariah_assets row.
 *
 * Delisting only flips `binance_available`; it never deletes an asset,
 * mapping, or Shariah record. A base asset reactivated after being delisted
 * has any SCREENED record forced to STALE (fail-closed for ticker reuse —
 * see upsertMapping).
 */
export async function syncShariahUniverse(
  db: ShariahDbClient,
  qualifying: readonly string[]
): Promise<ShariahSyncResult> {
  const created: string[] = [];
  const reactivated: string[] = [];
  for (const baseAsset of qualifying) {
    const result = await upsertMapping(db, baseAsset);
    if (result.created) created.push(baseAsset);
    else if (result.reactivated) reactivated.push(baseAsset);
  }

  const deactivated = await db.query<{ base_asset: string }>(
    `UPDATE shariah_asset_binance_mappings SET binance_available = false
     WHERE binance_available = true AND base_asset <> ALL($1::text[])
     RETURNING base_asset`,
    [[...qualifying]]
  );

  return { created, reactivated, deactivated: deactivated.rows.map((r) => r.base_asset) };
}

/** One exact spot listing on a registry venue other than Binance (catalog.ts `VenueSpotListing`). */
export interface SpotListingIdentity {
  venueId: string;
  baseAsset: string;
  quoteAsset: string;
  symbol: string;
  instrumentId: string;
}

/**
 * OWNER17 SH-01: brings one exact non-Binance spot listing into the registry,
 * by the same rule `upsertMapping` uses for Binance: a new one gets its OWN
 * stable asset and an UNSCREENED (REVIEW) record. It never looks for, links to
 * or copies from another listing of the same coin — not on Binance, not on
 * this venue under another quote. Availability afterwards follows that
 * venue's own catalogue refresh (catalog.ts `refreshVenueCatalog`).
 */
export async function upsertListingMapping(
  db: ShariahDbClient,
  listing: SpotListingIdentity
): Promise<{ assetId: string; created: boolean }> {
  const existing = await db.query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_asset_listing_mappings WHERE instrument_id = $1", [listing.instrumentId]);
  if (existing.rows[0]) return { assetId: String(existing.rows[0].asset_id), created: false };
  const asset = await db.query<{ asset_id: string }>("INSERT INTO shariah_assets DEFAULT VALUES RETURNING asset_id");
  const assetId = String(asset.rows[0]!.asset_id);
  await db.query(
    `INSERT INTO shariah_asset_listing_mappings
       (asset_id, venue, base_asset, quote_asset, symbol, instrument_id, available, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, true, now())`,
    [assetId, listing.venueId, listing.baseAsset, listing.quoteAsset, listing.symbol, listing.instrumentId]);
  await db.query(
    `INSERT INTO shariah_records (asset_id, classification, lifecycle, policy_version)
     VALUES ($1, 'REVIEW', 'UNSCREENED', 'TS_SHARIAH_V1')
     ON CONFLICT (asset_id) DO NOTHING`,
    [assetId]);
  return { assetId, created: true };
}
