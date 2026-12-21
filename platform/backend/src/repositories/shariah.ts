/**
 * Authoritative read boundary for the Shariah universe. This is the one
 * place later Screener, Chart, Research, Paper, live-trading and Bot
 * integrations should read Shariah state from — no downstream code should
 * query shariah_* tables directly.
 *
 * Deliberately read-heavy. There is still no generic "set classification"
 * write path here: `src/shariah/sync.ts` writes only UNSCREENED/REVIEW rows,
 * and the ONLY way a classification is ever published is
 * `src/shariah/publication.ts`, which requires a complete evidence-backed
 * review and appends immutable history. SH-2 adds read access to that history
 * and to the immutable universe snapshots below.
 */
import { query } from "../db/pool";
import {
  effectiveShariahStatus,
  type Classification,
  type Lifecycle,
  type PolicyVersion,
  type ProhibitedCategory,
} from "../shariah/policy";
import type { ShariahSnapshot, ShariahSnapshotMeta } from "../shariah/snapshot";
import { reuseOutdatedColumn, underlyingOf } from "../shariah/underlyingIdentity";
import { STRICT_HOLD_REASON, strictTimeHold, type StrictHold } from "../shariah/strictCompliance";
import type {
  ReviewPackPriorEvidence, ReviewPackPriorPublication,
} from "../shariah/reviewPack";

export interface ShariahAssetState {
  assetId: string;
  baseAsset: string;
  projectName: string | null;
  binanceAvailable: boolean;
  classification: Classification;
  lifecycle: Lifecycle;
  effectiveStatus: Classification;
  policyVersion: PolicyVersion;
  reason: string | null;
  prohibitedCategories: ProhibitedCategory[];
  reviewedAt: string | null;
  publishedAt: string | null;
  /** When the current registry row last changed. For STALE, when the prior decision was withdrawn. */
  updatedAt: string | null;
  /** The immutable publication the current state came from, when it came from one. */
  currentPublicationId: string | null;
  /**
   * OWNER17 SH-01: set only on a non-Binance spot listing identity (migration
   * 073). Its `binanceAvailable` is false — it is not the Binance listing — and
   * `listing.available` is its own venue's listing state.
   */
  listing?: ShariahListingIdentity;
  /**
   * OWNER17 SH-01 B1: the installation-wide decision this asset had before
   * accounts owned their decisions (`shariah_records`, frozen). A REFERENCE an
   * account may deliberately adopt — never this account's status, never read by
   * the gate. Null when there is no legacy publication.
   */
  legacyReference: ShariahLegacyReference | null;
  /**
   * R21 review MEDIUM-1: this account's decision here is a cross-venue reuse
   * whose source finding has changed, so `effectiveStatus` is REVIEW
   * (`underlyingIdentity.ts REUSE_OUTDATED_REASON`) until it is re-adopted.
   */
  reuseOutdated?: boolean;
  /**
   * R26 M-4: set when THIS account's strict compliance holds a settled decision
   * (expired, unknown age, conflicting); `effectiveStatus` is then REVIEW for new
   * exposure while `classification` still says what was published. Null when
   * strict compliance is off or the decision is not held.
   */
  strictHold?: StrictHold | null;
  strictHoldReason?: string | null;
}

export interface ShariahLegacyReference {
  classification: Classification;
  lifecycle: Lifecycle;
  publicationId: string;
  publishedAt: string | null;
  /** SCREENED legacy decisions can be adopted; STALE ones describe what may be another project. */
  adoptable: boolean;
}

/** One exact spot listing on a venue other than Binance: its own asset, never another venue's. */
export interface ShariahListingIdentity {
  venue: string;
  quoteAsset: string;
  symbol: string;
  instrumentId: string;
  available: boolean;
}

interface AssetStateRow {
  asset_id: string;
  base_asset: string;
  project_name: string | null;
  binance_available: boolean;
  classification: Classification | null;
  lifecycle: Lifecycle | null;
  policy_version: PolicyVersion | null;
  reason: string | null;
  prohibited_categories: ProhibitedCategory[] | null;
  reviewed_at: string | null;
  published_at: string | null;
  updated_at: string | Date | null;
  current_publication_id: string | number | null;
  legacy_classification?: Classification | null;
  legacy_lifecycle?: Lifecycle | null;
  legacy_publication_id?: string | number | null;
  legacy_published_at?: string | Date | null;
  reuse_outdated?: boolean | null;
  strict_compliance?: boolean | null;
  hard_expiry_days?: number | null;
}

/*
 * OWNER17 SH-01 B1: the state is THIS ACCOUNT's (`shariah_account_records`,
 * joined on the account parameter). An account with no row — including a
 * background path with no owning account, which binds NULL and so matches
 * nothing — reads UNSCREENED, i.e. REVIEW. The frozen installation-wide
 * `shariah_records` row is selected beside it only as the legacy reference.
 */
const STATE_COLUMNS = `
         r.classification, r.lifecycle, r.policy_version, r.reason,
         r.prohibited_categories, r.reviewed_at, r.published_at,
         r.updated_at, r.current_publication_id,
         g.classification AS legacy_classification, g.lifecycle AS legacy_lifecycle,
         g.current_publication_id AS legacy_publication_id, g.published_at AS legacy_published_at,
         cps.strict AS strict_compliance, cps.hard_expiry_days,${reuseOutdatedColumn("r")}`;

const accountJoins = (alias: "m" | "l", accountParam: string): string => `
    LEFT JOIN shariah_account_records r ON r.asset_id = ${alias}.asset_id AND r.user_id = ${accountParam}::uuid
    LEFT JOIN shariah_records g ON g.asset_id = ${alias}.asset_id
    LEFT JOIN shariah_account_compliance_policies cps ON cps.user_id = ${accountParam}::uuid`;

const selectAssetState = (accountParam: string): string => `
  SELECT m.asset_id, m.base_asset, a.project_name, m.binance_available,${STATE_COLUMNS}
    FROM shariah_asset_binance_mappings m
    JOIN shariah_assets a ON a.asset_id = m.asset_id${accountJoins("m", accountParam)}
`;

function toLegacyReference(row: AssetStateRow): ShariahLegacyReference | null {
  if (row.legacy_publication_id === null || row.legacy_publication_id === undefined) return null;
  const lifecycle = row.legacy_lifecycle ?? "UNSCREENED";
  return {
    classification: row.legacy_classification ?? "REVIEW",
    lifecycle,
    publicationId: String(row.legacy_publication_id),
    publishedAt: row.legacy_published_at instanceof Date ? row.legacy_published_at.toISOString()
      : row.legacy_published_at ?? null,
    adoptable: lifecycle === "SCREENED",
  };
}

function toAssetState(row: AssetStateRow): ShariahAssetState {
  const classification = row.classification ?? "REVIEW";
  const lifecycle = row.lifecycle ?? "UNSCREENED";
  const reuseOutdated = row.reuse_outdated === true;
  const published = effectiveShariahStatus({ classification, lifecycle, reuseOutdated });
  /*
   * R26 M-4: the account's strict compliance, applied HERE — the one read
   * boundary — so the gate, the status read, the Screener, the portfolio and
   * the console all agree. Time (expired / unknown age) and the account's own
   * frozen pre-account decision saying EXCLUDED (a conflicting source) are
   * decided per row; a conflicting decision on another venue's listing of the
   * same verified asset is added by `withCrossVenueConflicts`.
   */
  const strict = row.strict_compliance === true
    ? { strict: true, hardExpiryDays: row.hard_expiry_days ?? null } : null;
  const legacy = toLegacyReference(row);
  let strictHold: StrictHold | null = strict
    ? strictTimeHold({ lifecycle, effectiveStatus: published, reviewedAt: row.reviewed_at, publishedAt: row.published_at }, strict)
    : null;
  if (strict && strictHold === null && published === "ELIGIBLE"
      && legacy?.lifecycle === "SCREENED" && legacy.classification === "EXCLUDED") {
    strictHold = "conflicting";
  }
  return {
    // pool.ts parses int8 as a JS number; the identity is TEXT everywhere it is
    // used — and the Bot's contract refuses a non-string `assetId` in the signed
    // block, so a numeric one made every enforced BUY fail at the Bot (found by
    // the OWNER17 SH-01 B1 propagation test).
    assetId: String(row.asset_id),
    baseAsset: row.base_asset,
    projectName: row.project_name,
    binanceAvailable: row.binance_available,
    classification,
    lifecycle,
    effectiveStatus: strictHold ? "REVIEW" : published,
    policyVersion: row.policy_version ?? "TS_SHARIAH_V1",
    reason: row.reason,
    prohibitedCategories: row.prohibited_categories ?? [],
    reviewedAt: row.reviewed_at,
    publishedAt: row.published_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString()
      : row.updated_at === null ? null : String(row.updated_at),
    currentPublicationId: row.current_publication_id === null ? null : String(row.current_publication_id),
    legacyReference: legacy,
    reuseOutdated,
    ...(strict ? { strictHold, strictHoldReason: strictHold ? STRICT_HOLD_REASON[strictHold] : null } : {}),
  };
}

/** The registry venue an asset state's listing is on: its own venue, else Binance Spot. */
const venueOfState = (state: ShariahAssetState): string => state.listing?.venue ?? "BINANCE";

/**
 * R26 M-4: under strict compliance, an ELIGIBLE decision CONFLICTS when the same
 * account has a settled EXCLUDED decision for another listing of the same
 * positively verified underlying asset (`underlyingIdentity.ts`; never a ticker
 * match). The ELIGIBLE one is then REVIEW for new exposure; the EXCLUDED one is
 * untouched. One extra query, only when some state is strict and ELIGIBLE.
 */
async function withCrossVenueConflicts(states: ShariahAssetState[], userId: string | null): Promise<ShariahAssetState[]> {
  if (!userId) return states;
  const candidates = states.filter((st) => st.strictHold === null && st.effectiveStatus === "ELIGIBLE"
    && underlyingOf(venueOfState(st), st.baseAsset) !== null);
  if (candidates.length === 0) return states;
  const { rows } = await query<{ asset_id: string | number; venue: string; base_asset: string }>(
    `SELECT r.asset_id, COALESCE(l.venue, 'BINANCE') AS venue, COALESCE(l.base_asset, m.base_asset) AS base_asset
       FROM shariah_account_records r
       LEFT JOIN shariah_asset_binance_mappings m ON m.asset_id = r.asset_id
       LEFT JOIN shariah_asset_listing_mappings l ON l.asset_id = r.asset_id
      WHERE r.user_id = $1::uuid AND r.lifecycle = 'SCREENED' AND r.classification = 'EXCLUDED'
        AND COALESCE(l.base_asset, m.base_asset) IS NOT NULL`, [userId]);
  const excluded = new Map<string, Set<string>>();
  for (const row of rows) {
    const entry = underlyingOf(row.venue, row.base_asset);
    if (!entry) continue;
    if (!excluded.has(entry.id)) excluded.set(entry.id, new Set());
    excluded.get(entry.id)!.add(String(row.asset_id));
  }
  if (excluded.size === 0) return states;
  return states.map((st) => {
    if (!candidates.includes(st)) return st;
    const others = excluded.get(underlyingOf(venueOfState(st), st.baseAsset)!.id);
    if (!others || [...others].every((id) => id === st.assetId)) return st;
    return { ...st, effectiveStatus: "REVIEW" as const, strictHold: "conflicting" as const,
      strictHoldReason: STRICT_HOLD_REASON.conflicting };
  });
}

async function oneWithConflicts(state: ShariahAssetState | null, userId: string | null): Promise<ShariahAssetState | null> {
  return state ? (await withCrossVenueConflicts([state], userId))[0]! : null;
}

interface ListingStateRow extends AssetStateRow {
  venue: string; quote_asset: string; symbol: string; instrument_id: string; available: boolean;
}

const selectListingState = (accountParam: string): string => `
  SELECT l.asset_id, l.base_asset, a.project_name, false AS binance_available,${STATE_COLUMNS},
         l.venue, l.quote_asset, l.symbol, l.instrument_id, l.available
    FROM shariah_asset_listing_mappings l
    JOIN shariah_assets a ON a.asset_id = l.asset_id${accountJoins("l", accountParam)}
`;

function toListingState(row: ListingStateRow): ShariahAssetState {
  // The listing's own decision, whatever its quote currency (owner decision 2026-12-18).
  return {
    ...toAssetState(row),
    listing: { venue: row.venue, quoteAsset: row.quote_asset, symbol: row.symbol,
      instrumentId: row.instrument_id, available: row.available },
  };
}

/**
 * OWNER17 SH-01: the exact non-Binance spot listing a canonical instrument id
 * names, while its venue still lists it. The id is the whole identity — no
 * ticker, quote or venue is ever substituted, so another venue's decision for
 * the same coin can never answer here.
 */
export async function getActiveListingAssetByInstrumentId(
  instrumentId: string, userId: string | null,
): Promise<ShariahAssetState | null> {
  const { rows } = await query<ListingStateRow>(
    `${selectListingState("$2")} WHERE l.instrument_id = $1 AND l.available`, [instrumentId, userId]);
  return oneWithConflicts(rows[0] ? toListingState(rows[0]) : null, userId);
}

/** Every registry identity of one non-Binance venue's spot listings, available or not. */
export async function listListingAssets(venueId: string, userId: string | null): Promise<ShariahAssetState[]> {
  const { rows } = await query<ListingStateRow>(
    `${selectListingState("$2")} WHERE l.venue = $1 ORDER BY l.base_asset, l.quote_asset`, [venueId, userId]);
  return withCrossVenueConflicts(rows.map(toListingState), userId);
}

/** Resolve by current Binance base symbol, e.g. "BTC" for BTCUSDT. */
export async function getAssetByBaseSymbol(baseAsset: string, userId: string | null): Promise<ShariahAssetState | null> {
  const { rows } = await query<AssetStateRow>(
    `${selectAssetState("$2")} WHERE m.base_asset = $1`,
    [baseAsset.toUpperCase(), userId]
  );
  return oneWithConflicts(rows[0] ? toAssetState(rows[0]) : null, userId);
}

/** Enforcement never inherits a classification from a delisted Binance alias. */
export async function getActiveBinanceAssetByBaseSymbol(
  baseAsset: string, userId: string | null,
): Promise<ShariahAssetState | null> {
  const { rows } = await query<AssetStateRow>(
    `${selectAssetState("$2")} WHERE m.base_asset = $1 AND m.binance_available`, [baseAsset, userId]);
  return oneWithConflicts(rows[0] ? toAssetState(rows[0]) : null, userId);
}

/** Resolve by stable identity — the form every mutation path uses, since ticker text is not identity. */
export async function getAssetById(assetId: string, userId: string | null): Promise<ShariahAssetState | null> {
  const { rows } = await query<AssetStateRow>(
    `${selectAssetState("$2")} WHERE m.asset_id = $1`,
    [assetId, userId]
  );
  if (rows[0]) return oneWithConflicts(toAssetState(rows[0]), userId);
  const listing = await query<ListingStateRow>(`${selectListingState("$2")} WHERE l.asset_id = $1`, [assetId, userId]);
  return oneWithConflicts(listing.rows[0] ? toListingState(listing.rows[0]) : null, userId);
}

/** Every base asset currently qualifying as active Binance Spot USDT + Trading Scene supported. */
export async function listActiveUniverse(userId: string | null): Promise<ShariahAssetState[]> {
  const { rows } = await query<AssetStateRow>(
    `${selectAssetState("$1")} WHERE m.binance_available ORDER BY m.base_asset`, [userId]
  );
  return withCrossVenueConflicts(rows.map(toAssetState), userId);
}

/** Every known base asset, including delisted ones (history is never deleted). */
export async function listAllAssets(userId: string | null): Promise<ShariahAssetState[]> {
  const { rows } = await query<AssetStateRow>(`${selectAssetState("$1")} ORDER BY m.base_asset`, [userId]);
  return withCrossVenueConflicts(rows.map(toAssetState), userId);
}

/** Active assets whose effective status is the given public classification. */
export async function listActiveByEffectiveStatus(status: Classification, userId: string | null): Promise<ShariahAssetState[]> {
  const all = await listActiveUniverse(userId);
  return all.filter((a) => a.effectiveStatus === status);
}

/** Active assets needing screening attention: never screened, or screened but stale. */
export async function listMaintenanceCandidates(userId: string | null): Promise<ShariahAssetState[]> {
  const all = await listActiveUniverse(userId);
  return all.filter((a) => a.lifecycle === "UNSCREENED" || a.lifecycle === "STALE");
}

export interface ShariahEvidenceInput {
  assetId: string;
  /** OWNER17 SH-01 B1: the account that recorded it. Absent only on legacy rows. */
  createdByUser?: string | null;
  url?: string | null;
  title?: string | null;
  publisher?: string | null;
  retrievedAt?: string | null;
  excerpt?: string | null;
}

export interface ShariahEvidenceRecord extends ShariahEvidenceInput {
  id: string;
  createdAt: string;
}

interface EvidenceRow {
  id: string;
  asset_id: string;
  url: string | null;
  title: string | null;
  publisher: string | null;
  retrieved_at: string | null;
  excerpt: string | null;
  created_at: string;
}

function toEvidence(row: EvidenceRow): ShariahEvidenceRecord {
  return {
    id: row.id,
    assetId: row.asset_id,
    url: row.url,
    title: row.title,
    publisher: row.publisher,
    retrievedAt: row.retrieved_at,
    excerpt: row.excerpt,
    createdAt: row.created_at,
  };
}

/** Records a factual evidence note. No AI collection/review happens here — the caller supplies the content. */
export async function addEvidence(input: ShariahEvidenceInput): Promise<ShariahEvidenceRecord> {
  const { rows } = await query<EvidenceRow>(
    `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at, excerpt, created_by_user)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [input.assetId, input.url ?? null, input.title ?? null, input.publisher ?? null,
      input.retrievedAt ?? null, input.excerpt ?? null, input.createdByUser ?? null]
  );
  return toEvidence(rows[0]!);
}

/** Review L3: how many evidence notes this account holds (its own rows only). */
export async function countEvidenceOf(userId: string): Promise<number> {
  const { rows } = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM shariah_evidence WHERE created_by_user = $1::uuid", [userId]);
  return rows[0]?.n ?? 0;
}

/** This account's evidence for the asset, plus legacy (installation-wide) rows. Never another account's. */
export async function listEvidence(assetId: string, userId: string | null): Promise<ShariahEvidenceRecord[]> {
  const { rows } = await query<EvidenceRow>(
    `SELECT * FROM shariah_evidence
      WHERE asset_id = $1 AND (created_by_user IS NULL OR created_by_user = $2::uuid)
      ORDER BY created_at`,
    [assetId, userId]
  );
  return rows.map(toEvidence);
}

/**
 * R21 item 4: evidence of ANOTHER asset that this account's own publications
 * of `assetId` cite — the original research a cross-venue reuse names. Only
 * this account's publications and its own (or legacy) evidence rows.
 */
export async function listCitedEvidenceFromOtherAssets(assetId: string, userId: string | null): Promise<ShariahEvidenceRecord[]> {
  const { rows } = await query<EvidenceRow>(
    `SELECT DISTINCT e.* FROM shariah_publications p
       JOIN shariah_publication_evidence pe ON pe.publication_id = p.publication_id
       JOIN shariah_evidence e ON e.id = pe.evidence_id
      WHERE p.asset_id = $1 AND p.owner_user_id = $2::uuid AND e.asset_id <> $1
        AND (e.created_by_user IS NULL OR e.created_by_user = $2::uuid)
      ORDER BY e.created_at`,
    [assetId, userId]
  );
  return rows.map(toEvidence);
}

// ── SH-2: published-decision history ────────────────────────────────────────

export interface ShariahPublicationRecord {
  publicationId: string;
  assetId: string;
  policyVersion: PolicyVersion;
  classification: Classification;
  lifecycle: "SCREENED";
  reason: string;
  prohibitedCategories: ProhibitedCategory[];
  baseAssetAtPublication: string | null;
  projectNameAtPublication: string | null;
  reviewedAt: string;
  publishedAt: string;
  publishedBy: string;
  /** `shariah_evidence.id` values cited by this decision. */
  evidenceIds: string[];
  /**
   * How this decision reached the product: typed by the operator, or imported
   * from a validated review pack. `null` on rows published before the column
   * existed (migration 043) — unknown, and deliberately never guessed.
   *
   * It was written on every publication and read by nothing, so the one
   * question the column exists to answer — "which of these came out of a
   * research pack?" — still could not be asked from the product.
   */
  source: PublicationSource | null;
  /**
   * OWNER17 SH-01 B1: `account` — this account's own decision (typed, imported
   * or adopted); `legacy` — the installation-wide history from before accounts
   * owned decisions, shown as a reference only.
   */
  scope: "account" | "legacy";
  /** For an adoption: the legacy publication it adopted (the original source). */
  adoptedFromPublicationId: string | null;
  /**
   * OWNER17 SH-01 B2: for an account import, where the decision came from as
   * the imported file stated it (source label, export id, origin, dates) —
   * recorded beside this account's adoption, never a ruling.
   */
  importedFrom: Record<string, unknown> | null;
  /**
   * R21 item 4: for a cross-venue reuse, the identity mapping version and
   * entry that verified the target listing as the same underlying asset as
   * the original research (`adoptedFromPublicationId`), with both sources.
   */
  identityMapping: Record<string, unknown> | null;
}

export type PublicationSource = "manual" | "review_import" | "legacy_adoption" | "account_import" | "cross_venue_adoption";

/** Anything but the values the CHECK constraint admits reads as unknown. */
function toPublicationSource(value: unknown): PublicationSource | null {
  return value === "manual" || value === "review_import" || value === "legacy_adoption" || value === "account_import"
    || value === "cross_venue_adoption" ? value : null;
}

export interface PublicationRow {
  publication_id: string;
  asset_id: string;
  policy_version: PolicyVersion;
  classification: Classification;
  reason: string;
  prohibited_categories: ProhibitedCategory[] | null;
  base_asset_at_publication: string | null;
  project_name_at_publication: string | null;
  reviewed_at: string;
  published_at: string;
  published_by: string;
  source: string | null;
  evidence_ids: (string | number)[] | null;
  owner_user_id?: string | null;
  adopted_from_publication_id?: string | number | null;
  import_source?: Record<string, unknown> | null;
  identity_mapping?: Record<string, unknown> | null;
}

/** Exported so the row mapping — `source` included — is provable without PostgreSQL. */
export function toPublication(row: PublicationRow): ShariahPublicationRecord {
  return {
    publicationId: String(row.publication_id),
    assetId: String(row.asset_id),
    policyVersion: row.policy_version,
    classification: row.classification,
    lifecycle: "SCREENED",
    reason: row.reason,
    prohibitedCategories: row.prohibited_categories ?? [],
    baseAssetAtPublication: row.base_asset_at_publication,
    projectNameAtPublication: row.project_name_at_publication,
    reviewedAt: row.reviewed_at,
    publishedAt: row.published_at,
    publishedBy: row.published_by,
    evidenceIds: (row.evidence_ids ?? []).map(String),
    source: toPublicationSource(row.source),
    scope: row.owner_user_id ? "account" : "legacy",
    adoptedFromPublicationId: row.adopted_from_publication_id == null ? null : String(row.adopted_from_publication_id),
    importedFrom: row.import_source ?? null,
    identityMapping: row.identity_mapping ?? null,
  };
}

const SELECT_PUBLICATION = `
  SELECT p.*,
         COALESCE(
           (SELECT array_agg(pe.evidence_id ORDER BY pe.evidence_id)
              FROM shariah_publication_evidence pe
             WHERE pe.publication_id = p.publication_id),
           '{}'::bigint[]
         ) AS evidence_ids
    FROM shariah_publications p
`;

/**
 * The immutable decision history for one asset, newest first: this account's
 * own publications and the legacy installation-wide ones (`scope: "legacy"`).
 * Another account's decisions are never listed.
 */
export async function listPublications(assetId: string, userId: string | null): Promise<ShariahPublicationRecord[]> {
  const { rows } = await query<PublicationRow>(
    `${SELECT_PUBLICATION} WHERE p.asset_id = $1 AND (p.owner_user_id IS NULL OR p.owner_user_id = $2::uuid)
      ORDER BY p.published_at DESC, p.publication_id DESC`,
    [assetId, userId]
  );
  return rows.map(toPublication);
}

// ── SH-2: immutable universe snapshots ──────────────────────────────────────

interface SnapshotRow {
  snapshot_id: string;
  policy_version: PolicyVersion;
  content_hash: string;
  entry_count: number;
  created_at: string;
  created_by: string | null;
  owner_user_id?: string | null;
}

interface SnapshotEntryRow {
  asset_id: string | number;
  base_asset: string;
  effective_status: Classification;
  classification: Classification;
  lifecycle: Lifecycle;
  binance_available: boolean;
  policy_version: PolicyVersion;
  publication_id: string | number | null;
}

function toSnapshotMeta(row: SnapshotRow): ShariahSnapshotMeta {
  return {
    snapshotId: String(row.snapshot_id),
    policyVersion: row.policy_version,
    contentHash: row.content_hash,
    entryCount: row.entry_count,
    createdAt: row.created_at,
    createdBy: row.created_by,
    scope: row.owner_user_id ? "account" : "legacy",
  };
}

/**
 * OWNER17 SH-01 B1: this account's snapshots (its own decisions, frozen) and
 * the legacy installation-wide ones, labelled. Never another account's.
 */
export async function listSnapshots(userId: string | null, limit = 50): Promise<ShariahSnapshotMeta[]> {
  const { rows } = await query<SnapshotRow>(
    `SELECT * FROM shariah_universe_snapshots
      WHERE owner_user_id IS NULL OR owner_user_id = $2::uuid
      ORDER BY created_at DESC, snapshot_id DESC
      LIMIT $1`,
    [Math.max(1, Math.min(500, Math.trunc(limit))), userId]
  );
  return rows.map(toSnapshotMeta);
}

/** This account's newest OWN snapshot; a legacy one is never "the latest" for an account. */
export async function getLatestSnapshotMeta(userId: string | null): Promise<ShariahSnapshotMeta | null> {
  if (userId === null) return null;
  const { rows } = await query<SnapshotRow>(
    `SELECT * FROM shariah_universe_snapshots WHERE owner_user_id = $1::uuid
      ORDER BY created_at DESC, snapshot_id DESC LIMIT 1`, [userId]);
  return rows[0] ? toSnapshotMeta(rows[0]) : null;
}

/**
 * The full frozen snapshot: metadata plus its membership, read entirely from
 * the snapshot tables. There is deliberately no join to
 * `shariah_asset_binance_mappings` or `shariah_records` here — that is what
 * makes an old snapshot mean the same thing after a later rename, delisting or
 * re-screening.
 */
export async function getSnapshot(snapshotId: string, userId: string | null): Promise<ShariahSnapshot | null> {
  const meta = await query<SnapshotRow>(
    `SELECT * FROM shariah_universe_snapshots
      WHERE snapshot_id = $1 AND (owner_user_id IS NULL OR owner_user_id = $2::uuid)`,
    [snapshotId, userId]
  );
  if (!meta.rows[0]) return null;

  const entries = await query<SnapshotEntryRow>(
    `SELECT asset_id, base_asset, effective_status, classification, lifecycle,
            binance_available, policy_version, publication_id
       FROM shariah_universe_snapshot_entries
      WHERE snapshot_id = $1
      ORDER BY position`,
    [snapshotId]
  );

  return {
    ...toSnapshotMeta(meta.rows[0]),
    entries: entries.rows.map((e) => ({
      assetId: String(e.asset_id),
      baseAsset: e.base_asset,
      effectiveStatus: e.effective_status,
      classification: e.classification,
      lifecycle: e.lifecycle,
      binanceAvailable: e.binance_available,
      policyVersion: e.policy_version,
      publicationId: e.publication_id === null ? null : String(e.publication_id),
    })),
  };
}

// ── Batch review workflow (review pack export) ──────────────────────────────

/**
 * The prior context a `TS_SHARIAH_REVIEW_PACK_V1` batch carries: the latest
 * published decision per asset, and a reference list of the evidence already on
 * file. Both are CONTEXT FOR A RESEARCHER, never an answer to copy forward —
 * reviewImport.ts has no field that can cite either of them, and a STALE asset
 * additionally requires evidence retrieved after it went stale.
 */
export async function loadReviewPackContext(assetIds: readonly string[], userId: string | null): Promise<{
  publications: Map<string, ReviewPackPriorPublication>;
  evidence: Map<string, ReviewPackPriorEvidence[]>;
}> {
  const publications = new Map<string, ReviewPackPriorPublication>();
  const evidence = new Map<string, ReviewPackPriorEvidence[]>();
  const ids = [...new Set(assetIds.filter((id) => /^[0-9]+$/.test(id)))];
  if (ids.length === 0) return { publications, evidence };

  // DISTINCT ON keeps only the newest publication per asset — the pack shows
  // what Trading Scene last said, not the whole history. OWNER17 SH-01 B1:
  // this account's own newest decision, else the legacy one; never another
  // account's.
  const latest = await query<PublicationRow>(
    `SELECT DISTINCT ON (p.asset_id) p.*, '{}'::bigint[] AS evidence_ids
       FROM shariah_publications p
      WHERE p.asset_id = ANY($1::bigint[]) AND (p.owner_user_id IS NULL OR p.owner_user_id = $2::uuid)
      ORDER BY p.asset_id, (p.owner_user_id IS NULL), p.published_at DESC, p.publication_id DESC`,
    [ids, userId]
  );
  for (const row of latest.rows) {
    publications.set(String(row.asset_id), {
      publicationId: String(row.publication_id),
      classification: row.classification,
      policyVersion: row.policy_version,
      reason: row.reason,
      prohibitedCategories: row.prohibited_categories ?? [],
      reviewedAt: String(row.reviewed_at),
      publishedAt: String(row.published_at),
    });
  }

  const cited = await query<EvidenceRow>(
    `SELECT * FROM shariah_evidence
      WHERE asset_id = ANY($1::bigint[]) AND (created_by_user IS NULL OR created_by_user = $2::uuid)
      ORDER BY asset_id, created_at, id`,
    [ids, userId]
  );
  for (const row of cited.rows) {
    const list = evidence.get(String(row.asset_id)) ?? [];
    // Reference only: no excerpt body. A researcher must re-verify and cite for
    // themselves; there is no import field that can reuse an evidence id.
    list.push({
      evidenceId: String(row.id),
      url: row.url,
      title: row.title,
      publisher: row.publisher,
      retrievedAt: row.retrieved_at,
    });
    evidence.set(String(row.asset_id), list);
  }

  return { publications, evidence };
}


/**
 * Append the record of a Shariah Mode change.
 *
 * Deliberately best-effort at the call site: a mode change must never fail
 * because its audit row did, so the caller logs and continues on error. The
 * change itself is the safety-critical act; the record of it is how an
 * operator answers "who turned this off, and did the Bot's floor move too?" —
 * which `app_settings`, a single mutable row with one `updated_at`, could not.
 */
export async function recordShariahModeChange(input: {
  /** OWNER17 SH-01 B1: whose Mode changed. */
  userId: string;
  fromMode: string;
  toMode: string;
  changedBy: string;
  botFloorPushed: boolean;
  policyVersion: string;
}): Promise<void> {
  await query(
    `INSERT INTO shariah_mode_changes
       (from_mode, to_mode, changed_by, bot_floor_pushed, policy_version, user_id)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [input.fromMode, input.toMode, input.changedBy, input.botFloorPushed, input.policyVersion, input.userId],
  );
}

export interface ShariahModeChange {
  id: string;
  fromMode: string;
  toMode: string;
  changedBy: string;
  botFloorPushed: boolean;
  policyVersion: string;
  changedAt: string;
  /** `legacy`: an installation-wide change from before accounts owned their Mode. */
  scope: "account" | "legacy";
}

/** This account's Mode changes plus the legacy installation-wide ones. Never another account's. */
export async function listShariahModeChanges(userId: string | null, limit = 50): Promise<ShariahModeChange[]> {
  const { rows } = await query<{
    id: string; from_mode: string; to_mode: string; changed_by: string;
    bot_floor_pushed: boolean; policy_version: string; changed_at: Date; user_id: string | null;
  }>(
    `SELECT * FROM shariah_mode_changes WHERE user_id IS NULL OR user_id = $2::uuid
      ORDER BY changed_at DESC, id DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 200), userId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    fromMode: r.from_mode,
    toMode: r.to_mode,
    changedBy: r.changed_by,
    botFloorPushed: r.bot_floor_pushed,
    policyVersion: r.policy_version,
    changedAt: r.changed_at.toISOString(),
    scope: r.user_id ? "account" : "legacy",
  }));
}
