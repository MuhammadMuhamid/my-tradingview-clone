/**
 * R21 item 4 (owner decision R20-Q4): reuse an account's own research about an
 * underlying asset for another venue's spot listing of the SAME asset — only
 * where the curated mapping (`underlyingIdentity.ts`) positively verifies that
 * identity, and only by the account's explicit adoption, listing by listing.
 *
 * What it never does:
 * - group or adopt by ticker, name or quote: an unmapped listing (WBTC, BTC3L,
 *   a "BTC" on a venue the mapping does not list) is refused and is researched
 *   on its own, exactly as before;
 * - reach a derivative: only spot canonical ids are mappable, and R20-09's
 *   instrument-type rules are untouched (`gate.ts`);
 * - replace a decision the account made for that listing itself, or answer a
 *   listing that reappeared after being unavailable (STALE: research again);
 * - read or write another account's decisions;
 * - chain: a reused decision is never itself offered as a source, so every
 *   reuse names the account's original research.
 *
 * Each adoption APPENDS a publication owned by the account for the target
 * listing (`source = 'cross_venue_adoption'`, migration 094) that names the
 * original publication and the mapping entry/version, cites the same evidence
 * rows, and becomes the account's current record for that listing. The
 * original research is untouched.
 */
import type { ShariahDbClient } from "./sync";
import { upsertListingMapping } from "./sync";
import type { Classification, PolicyVersion } from "./policy";
import { CATALOG_VENUE, CATALOG_QUOTE, spotInstrumentId, spotResearchVenues } from "./catalog";
import { ShariahPublicationError, writeAccountRecord } from "./publication";
import { venueRegistry } from "../market/venues";
import {
  UNDERLYING_IDENTITY_ENTRIES, UNDERLYING_IDENTITY_VERSION, UNDERLYING_IDENTITY_REVIEWED_AT,
  mappingProvenance, parseInstrumentId, underlyingOf, type UnderlyingIdentityEntry,
} from "./underlyingIdentity";

export const MAX_CROSS_VENUE_ITEMS = 200;

const venueLabel = (venueId: string): string => venueRegistry.get(venueId)?.label ?? venueId;

/** The `shariah_venue_listings.venue` key of a registry venue's spot catalogue, or null. */
function catalogueKeyOf(venueId: string): string | null {
  if (venueId === "BINANCE") return CATALOG_VENUE;
  return spotResearchVenues().find((v) => v.venueId === venueId)?.id ?? null;
}

export interface CrossVenueSource {
  assetId: string; publicationId: string; venueId: string; venue: string; baseAsset: string; pair: string;
  classification: Classification; reviewedAt: string | null; publishedAt: string | null;
}

export type CrossVenueTargetStatus =
  | "adoptable" | "outdated" | "adopted" | "source" | "decided" | "stale" | "conflict" | "no_research";

export interface CrossVenueTarget {
  instrumentId: string; assetId: string | null; venueId: string; venue: string; baseAsset: string; pair: string;
  status: CrossVenueTargetStatus;
  /** The account's current decision for this listing, if any. */
  current: { classification: Classification; publicationId: string; source: string | null } | null;
  /** What adopting would apply here, when status is adoptable/outdated. */
  offerPublicationId: string | null;
  reason: string;
}

export interface CrossVenueEntryView {
  id: string; name: string; definition: string;
  listings: Array<{ venueId: string; venue: string; baseAsset: string; evidence: UnderlyingIdentityEntry["listings"][number]["evidence"] }>;
  sources: CrossVenueSource[];
  /** The account's own findings for this asset disagree: nothing is offered. */
  conflict: boolean;
  targets: CrossVenueTarget[];
}

export interface CrossVenueOverview {
  mappingVersion: string;
  reviewedAt: string;
  entries: CrossVenueEntryView[];
  /** Why other listings are never grouped. */
  notGrouped: string[];
}

const NOT_GROUPED = [
  "Only the assets below are verified as the same native asset across venues, from each venue's own asset metadata. Any other listing is researched on its own.",
  "A matching ticker, name or quote currency is never treated as the same asset: Kraken's XBT is Bitcoin only because Kraken's own metadata says so.",
  "Wrapped, bridged or liquid-staking tokens (such as WBTC, cbETH, stETH) and leveraged tokens (such as BTC3L, ETHUP) are different instruments, never grouped with the native asset.",
  "Derivatives (futures, perpetuals, options) never receive a spot finding; conventional derivatives are excluded by instrument type.",
  "Reusing a finding is your account's explicit decision for each exact listing; your own decision for a listing is never replaced.",
];

const iso = (v: unknown): string | null => v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v);

interface RecordRow {
  asset_id: string; lifecycle: string; classification: Classification; current_publication_id: string | null;
  source: string | null; adopted_from_publication_id: string | null; reviewed_at: unknown; published_at: unknown;
  b_base: string | null; l_venue: string | null; l_base: string | null; l_quote: string | null;
}

/**
 * The account's cross-venue picture for every mapping entry: its original
 * findings (sources) and every mapped spot listing it could apply them to,
 * each with its status and the plain reason. Reads only THIS account's rows.
 */
export async function crossVenueOverview(db: ShariahDbClient, userId: string): Promise<CrossVenueOverview> {
  const venues: string[] = [];
  const bases: string[] = [];
  for (const e of UNDERLYING_IDENTITY_ENTRIES) for (const l of e.listings) { venues.push(l.venueId); bases.push(l.baseAsset); }

  // The account's decisions on mapped listings (both registry identity tables).
  const records = (await db.query<RecordRow>(
    `SELECT r.asset_id::text, r.lifecycle, r.classification, r.current_publication_id::text,
            p.source, p.adopted_from_publication_id::text, p.reviewed_at, p.published_at,
            m.base_asset AS b_base, l.venue AS l_venue, l.base_asset AS l_base, l.quote_asset AS l_quote
       FROM shariah_account_records r
       LEFT JOIN shariah_publications p ON p.publication_id = r.current_publication_id AND p.owner_user_id = $1::uuid
       LEFT JOIN shariah_asset_binance_mappings m ON m.asset_id = r.asset_id
       LEFT JOIN shariah_asset_listing_mappings l ON l.asset_id = r.asset_id
      WHERE r.user_id = $1::uuid
        AND ((m.base_asset IS NOT NULL AND 'BINANCE' = ANY($2::text[]) AND m.base_asset = ANY($3::text[]))
          OR (l.venue IS NOT NULL AND (l.venue, l.base_asset) IN (SELECT * FROM unnest($2::text[], $3::text[]))))`,
    [userId, venues, bases])).rows;
  const recordOf = new Map(records.map((r) => [String(r.asset_id), r]));

  // Every mapped spot listing that exists now: Binance's registry, and each venue's catalogue.
  const binance = (await db.query<{ asset_id: string; base_asset: string }>(
    `SELECT asset_id::text, base_asset FROM shariah_asset_binance_mappings
      WHERE binance_available AND base_asset = ANY($1::text[]) ORDER BY base_asset`,
    [UNDERLYING_IDENTITY_ENTRIES.flatMap((e) => e.listings.filter((l) => l.venueId === "BINANCE").map((l) => l.baseAsset))])).rows;
  const otherKeys: string[] = [];
  const otherBases: string[] = [];
  const venueOfKey = new Map<string, string>();
  for (const e of UNDERLYING_IDENTITY_ENTRIES) {
    for (const l of e.listings) {
      if (l.venueId === "BINANCE") continue;
      const key = catalogueKeyOf(l.venueId);
      if (!key) continue;
      venueOfKey.set(key, l.venueId);
      otherKeys.push(key); otherBases.push(l.baseAsset);
    }
  }
  const catalogue = (await db.query<{ venue: string; base_asset: string; quote_asset: string }>(
    `SELECT venue, base_asset, quote_asset FROM shariah_venue_listings
      WHERE status = 'TRADING' AND (venue, base_asset) IN (SELECT * FROM unnest($1::text[], $2::text[]))
      ORDER BY venue, base_asset, quote_asset`, [otherKeys, otherBases])).rows
    .map((r) => ({ ...r, venueId: venueOfKey.get(r.venue)! }))
    .map((r) => ({ ...r, instrumentId: spotInstrumentId(r.venueId, r.base_asset, r.quote_asset) }));
  const identities = new Map((await db.query<{ instrument_id: string; asset_id: string; available: boolean }>(
    "SELECT instrument_id, asset_id::text, available FROM shariah_asset_listing_mappings WHERE instrument_id = ANY($1::text[])",
    [catalogue.map((r) => r.instrumentId)])).rows.map((r) => [r.instrument_id, r]));

  type Raw = { instrumentId: string; assetId: string | null; venueId: string; baseAsset: string; quote: string };
  const raws: Raw[] = [
    ...binance.map((b) => ({ instrumentId: spotInstrumentId("BINANCE", b.base_asset, CATALOG_QUOTE), assetId: String(b.asset_id),
      venueId: "BINANCE", baseAsset: b.base_asset, quote: CATALOG_QUOTE })),
    // A listing the registry knows as no longer available is not offered.
    ...catalogue.filter((r) => identities.get(r.instrumentId)?.available !== false).map((r) => ({
      instrumentId: r.instrumentId, assetId: identities.get(r.instrumentId)?.asset_id ?? null,
      venueId: r.venueId, baseAsset: r.base_asset, quote: r.quote_asset })),
  ];

  const entries: CrossVenueEntryView[] = UNDERLYING_IDENTITY_ENTRIES.map((entry) => {
    const inEntry = (venueId: string, base: string | null) => base !== null && underlyingOf(venueId, base)?.id === entry.id;
    const sources: CrossVenueSource[] = records
      .filter((r) => r.lifecycle === "SCREENED" && r.current_publication_id !== null && r.source !== null
        && r.source !== "cross_venue_adoption"
        && (r.b_base ? inEntry("BINANCE", r.b_base) : r.l_venue !== null && inEntry(r.l_venue, r.l_base)))
      .map((r) => {
        const venueId = r.b_base ? "BINANCE" : r.l_venue!;
        const base = (r.b_base ?? r.l_base)!;
        return { assetId: String(r.asset_id), publicationId: String(r.current_publication_id), venueId, venue: venueLabel(venueId),
          baseAsset: base, pair: `${base}/${r.b_base ? CATALOG_QUOTE : r.l_quote}`, classification: r.classification,
          reviewedAt: iso(r.reviewed_at), publishedAt: iso(r.published_at) };
      })
      .sort((a, b) => Date.parse(b.publishedAt ?? "") - Date.parse(a.publishedAt ?? "") || Number(b.publicationId) - Number(a.publicationId));
    const conflict = new Set(sources.map((s) => s.classification)).size > 1;
    const offer = conflict ? null : sources[0] ?? null;
    const targets = raws.filter((t) => inEntry(t.venueId, t.baseAsset)).map((t): CrossVenueTarget => {
      const rec = t.assetId === null ? undefined : recordOf.get(t.assetId);
      const current = rec && rec.current_publication_id !== null && rec.lifecycle === "SCREENED"
        ? { classification: rec.classification, publicationId: String(rec.current_publication_id), source: rec.source } : null;
      const base = { instrumentId: t.instrumentId, assetId: t.assetId, venueId: t.venueId, venue: venueLabel(t.venueId),
        baseAsset: t.baseAsset, pair: `${t.baseAsset}/${t.quote}`, current, offerPublicationId: null as string | null };
      if (rec && rec.lifecycle === "STALE") {
        return { ...base, current: null, status: "stale", reason: "This listing reappeared after being unavailable, so it may now be a different project: research it again." };
      }
      if (current && current.source !== "cross_venue_adoption") {
        return sources.some((s) => s.assetId === t.assetId)
          ? { ...base, status: "source", reason: "Your own research for this listing." }
          : { ...base, status: "decided", reason: "Your account already decided this listing itself; that decision is kept." };
      }
      if (sources.length === 0) return { ...base, status: "no_research", reason: `You have no finding for ${entry.name} yet. Research any one of these listings first.` };
      if (conflict) {
        return { ...base, status: "conflict", reason: `Your findings for ${entry.name} differ between listings (${sources.map((s) => `${s.venue} ${s.pair}: ${s.classification}`).join("; ")}). Decide this listing itself.` };
      }
      if (current && rec!.adopted_from_publication_id === offer!.publicationId) {
        return { ...base, status: "adopted", reason: `Reused from your ${offer!.venue} ${offer!.pair} research (decision #${offer!.publicationId}).` };
      }
      if (current) {
        return { ...base, status: "outdated", offerPublicationId: offer!.publicationId,
          reason: `Your research for ${entry.name} changed after you reused it here. Adopt the newer finding from ${offer!.venue} ${offer!.pair} (decision #${offer!.publicationId}) to update this listing.` };
      }
      return { ...base, status: "adoptable", offerPublicationId: offer!.publicationId,
        reason: `Can reuse your ${offer!.venue} ${offer!.pair} finding (${offer!.classification}, decision #${offer!.publicationId}).` };
    });
    return {
      id: entry.id, name: entry.name, definition: entry.definition,
      listings: entry.listings.map((l) => ({ venueId: l.venueId, venue: venueLabel(l.venueId), baseAsset: l.baseAsset, evidence: l.evidence })),
      sources, conflict, targets,
    };
  });
  return { mappingVersion: UNDERLYING_IDENTITY_VERSION, reviewedAt: UNDERLYING_IDENTITY_REVIEWED_AT, entries, notGrouped: NOT_GROUPED };
}

export interface CrossVenueAdoptItem { instrumentId: string; fromPublicationId: string }

export interface CrossVenueAdoptionResult {
  adopted: Array<{ instrumentId: string; assetId: string; publicationId: string; adoptedFromPublicationId: string; classification: Classification }>;
  refused: Array<{ instrumentId: string; reason: string }>;
}

/** Validates the request shape; throws ShariahPublicationError with a plain message. */
export function parseCrossVenueItems(raw: unknown): CrossVenueAdoptItem[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CROSS_VENUE_ITEMS) {
    throw new ShariahPublicationError(`Choose 1 to ${MAX_CROSS_VENUE_ITEMS} listings, each with the finding to reuse.`);
  }
  const seen = new Set<string>();
  return raw.map((v) => {
    const o = (v ?? {}) as Record<string, unknown>;
    if (typeof o.instrumentId !== "string" || !/^[0-9]+$/.test(String(o.fromPublicationId ?? ""))) {
      throw new ShariahPublicationError("Each listing needs instrumentId and fromPublicationId.");
    }
    if (seen.has(o.instrumentId)) throw new ShariahPublicationError(`${o.instrumentId} is named twice.`);
    seen.add(o.instrumentId);
    return { instrumentId: o.instrumentId, fromPublicationId: String(o.fromPublicationId) };
  });
}

/** Why an instrument id is never a cross-venue target, or null when it is a mapped spot listing. */
export function refusalFor(instrumentId: string): string | null {
  const p = parseInstrumentId(instrumentId);
  if (!p) return "Not a listing id.";
  if (p.instrumentType !== "spot" || p.series !== "spot" || p.settlementAsset !== p.quoteAsset) {
    return `${p.baseAsset} ${p.instrumentType} on ${venueLabel(p.venueId)} is not spot ownership of an asset: a finding about the ` +
      "underlying asset never applies to it. Instrument type is decided separately (conventional derivatives are excluded by type).";
  }
  if (!underlyingOf(p.venueId, p.baseAsset)) {
    return `${p.baseAsset} on ${venueLabel(p.venueId)} is not in the verified identity mapping (${UNDERLYING_IDENTITY_VERSION}). ` +
      "A matching or similar ticker is never treated as the same asset: research this listing itself.";
  }
  if (p.venueId === "BINANCE" && p.quoteAsset !== CATALOG_QUOTE) return "Only Binance Spot USDT listings are in the registry.";
  return null;
}

/**
 * The account explicitly reuses findings for the listings it names. Every
 * condition is derived again here, under the registry locks; anything the
 * overview would not offer is refused per listing, with the reason. The caller
 * owns the transaction.
 */
export async function adoptCrossVenueFindingsWithin(db: ShariahDbClient, input: {
  userId: string; adoptedBy: string; items: readonly CrossVenueAdoptItem[];
}): Promise<CrossVenueAdoptionResult> {
  if (typeof input.adoptedBy !== "string" || input.adoptedBy.trim().length === 0) {
    throw new ShariahPublicationError("an adoption requires the adopting operator identity");
  }
  const result: CrossVenueAdoptionResult = { adopted: [], refused: [] };
  const valid = input.items.filter((i) => {
    const reason = refusalFor(i.instrumentId);
    if (reason) result.refused.push({ instrumentId: i.instrumentId, reason });
    return reason === null;
  });
  if (valid.length === 0) return result;

  // Lock order: per-venue identity creation lock, then Binance mapping rows, then listing rows (by id).
  const listingVenues = [...new Set(valid.map((i) => parseInstrumentId(i.instrumentId)!.venueId).filter((v) => v !== "BINANCE"))].sort();
  for (const v of listingVenues) await db.query("SELECT pg_advisory_xact_lock(hashtext('shariah_listing_identity:' || $1))", [v]);
  const mappedBinance = UNDERLYING_IDENTITY_ENTRIES.flatMap((e) => e.listings.filter((l) => l.venueId === "BINANCE").map((l) => l.baseAsset));
  await db.query("SELECT 1 FROM shariah_asset_binance_mappings WHERE base_asset = ANY($1::text[]) ORDER BY asset_id FOR UPDATE", [mappedBinance]);
  await db.query("SELECT 1 FROM shariah_asset_listing_mappings WHERE venue = ANY($1::text[]) ORDER BY asset_id FOR UPDATE", [listingVenues]);

  const overview = await crossVenueOverview(db, input.userId);
  for (const item of valid) {
    const p = parseInstrumentId(item.instrumentId)!;
    const entry = underlyingOf(p.venueId, p.baseAsset)!;
    const view = overview.entries.find((e) => e.id === entry.id)!;
    const target = view.targets.find((t) => t.instrumentId === item.instrumentId);
    if (!target) {
      result.refused.push({ instrumentId: item.instrumentId, reason: `${p.baseAsset}/${p.quoteAsset} is not listed on ${venueLabel(p.venueId)} now. Refresh that market's list and try again.` });
      continue;
    }
    if (target.status !== "adoptable" && target.status !== "outdated") {
      result.refused.push({ instrumentId: item.instrumentId, reason: target.reason });
      continue;
    }
    if (target.offerPublicationId !== item.fromPublicationId) {
      result.refused.push({ instrumentId: item.instrumentId,
        reason: `Decision #${item.fromPublicationId} is not your current finding for ${entry.name}; review the offer again (current: #${target.offerPublicationId}).` });
      continue;
    }
    const source = view.sources.find((s) => s.publicationId === item.fromPublicationId)!;
    let assetId = target.assetId;
    if (assetId === null) {
      const symbol = (await db.query<{ symbol: string }>(
        "SELECT symbol FROM shariah_venue_listings WHERE venue = $1 AND base_asset = $2 AND quote_asset = $3",
        [catalogueKeyOf(p.venueId), p.baseAsset, p.quoteAsset])).rows[0]!.symbol;
      assetId = (await upsertListingMapping(db, { venueId: p.venueId, baseAsset: p.baseAsset, quoteAsset: p.quoteAsset,
        symbol, instrumentId: item.instrumentId })).assetId;
    }
    const original = (await db.query<{ policy_version: PolicyVersion; classification: Classification; reason: string;
      prohibited_categories: string[] | null; reviewed_at: unknown; project_name_at_publication: string | null }>(
      `SELECT policy_version, classification, reason, prohibited_categories, reviewed_at, project_name_at_publication
         FROM shariah_publications WHERE publication_id = $1 AND owner_user_id = $2::uuid`,
      [source.publicationId, input.userId])).rows[0];
    if (!original) throw new Error("source publication vanished under lock");
    const provenance = mappingProvenance(entry, { venueId: source.venueId, baseAsset: source.baseAsset }, { venueId: p.venueId, baseAsset: p.baseAsset });
    const reason = `Reused from your research on ${source.venue} ${source.pair} (decision #${source.publicationId}): ` +
      `${p.baseAsset} on ${venueLabel(p.venueId)} is verified as the same ${entry.name} by ${UNDERLYING_IDENTITY_VERSION} (entry ${entry.id}). ` +
      `Original reason: ${original.reason}`;
    const inserted = (await db.query<{ publication_id: string; published_at: unknown }>(
      `INSERT INTO shariah_publications (
         asset_id, policy_version, classification, lifecycle, reason, prohibited_categories,
         base_asset_at_publication, project_name_at_publication, reviewed_at, published_by,
         source, published_at, owner_user_id, adopted_from_publication_id, identity_mapping)
       VALUES ($1, $2, $3, 'SCREENED', $4, $5, $6, $7, $8, $9, 'cross_venue_adoption', clock_timestamp(), $10, $11, $12)
       RETURNING publication_id, published_at`,
      [assetId, original.policy_version, original.classification, reason, original.prohibited_categories,
        p.baseAsset, original.project_name_at_publication, original.reviewed_at, input.adoptedBy.trim(),
        input.userId, source.publicationId, JSON.stringify(provenance)])).rows[0]!;
    const publicationId = String(inserted.publication_id);
    await db.query(
      `INSERT INTO shariah_publication_evidence (publication_id, evidence_id)
       SELECT $1, evidence_id FROM shariah_publication_evidence WHERE publication_id = $2`,
      [publicationId, source.publicationId]);
    await writeAccountRecord(db, {
      userId: input.userId, assetId, classification: original.classification, policyVersion: original.policy_version,
      reason, categories: original.prohibited_categories ?? [], reviewedAt: original.reviewed_at,
      publishedAt: inserted.published_at, publicationId,
    });
    result.adopted.push({ instrumentId: item.instrumentId, assetId, publicationId,
      adoptedFromPublicationId: source.publicationId, classification: original.classification });
  }
  return result;
}
