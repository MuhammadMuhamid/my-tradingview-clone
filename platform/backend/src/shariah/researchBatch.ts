/**
 * Research batches: a stable record of what was exported for research, the
 * returned files kept as server-side drafts, and the batch owner's explicit
 * approval of those drafts.
 *
 * What this module deliberately does NOT do:
 *
 * - It classifies nothing and publishes nothing by itself. A returned file is
 *   validated and stored as a DRAFT; drafts are never read by the gate, the
 *   Bot floor or snapshots. Approval hands each file, unchanged in meaning, to
 *   the shared review importer — the existing import/publication path with
 *   its closed schema, registry checks, STALE rule and per-asset
 *   acknowledgement — and to nothing else.
 * - It adds no rule. The only checks it adds to the existing validator are
 *   about the FILE (does it belong to this batch, does it answer exactly the
 *   assets it was given) — never about the classification.
 *
 * Identity (CONTRACTS.md): batch `SB-YYYY-MM-DD-NN`, file `<batch>-F<n>`,
 * assets ordered by ticker then asset id, split by `allocation.ts`. Each file
 * is stored as the exact text handed out, with its sha256, so a re-download
 * returns identical bytes.
 *
 * Pack format: `TS_SHARIAH_REVIEW_PACK_V1`, extended additively with
 * `batchId`, `fileId`, `fileNo`, `fileCount` and `venue`. A returned file
 * echoes `batchId` and `fileId` beside the unchanged V1 result body; those two
 * keys are taken off before the V1 validator runs, so the original V1 validation contract stays intact. A V1 file with
 * no batch id is still accepted here and matched to a file by its assets.
 */
import { createHash } from "node:crypto";
import { TS_SHARIAH_V1 } from "./policy";
import {
  INSTRUCTIONS_V2, MAX_REVIEW_BATCH_SIZE, REVIEW_PACK_FORMAT, REVIEW_PACK_FORMAT_V2, REVIEW_RESULTS_FORMAT,
  RESULT_CONTRACT_REQUIRED_V2, TS_SHARIAH_V1_RESEARCH_QUESTIONS_R2, buildReviewPack, needsReview, packPremisesV2,
  resultExampleV2,
  type ReviewPackPriorEvidence, type ReviewPackPriorPublication, type ReviewPackSource,
} from "./reviewPack";
import {
  CLASSIFICATIONS, PROHIBITED_CATEGORIES, TS_SHARIAH_V1_INTERPRETATION_RULES,
} from "./policy";
import {
  expandSubjectResults, groupResearchSubjects, identityChecks, type ResearchSubject, type SubjectMembers,
} from "./researchSubjects";
import {
  ShariahReviewImportError, importShariahReviewResultsWithin, loadImportRegistry, lockImportMappings, parseReviewResults,
  requiresUncertaintyAcknowledgement, validateAgainstRegistry,
  type ImportRegistryAsset, type ParsedReviewResults, type ReviewImportIssue, type ReviewImportSummary,
} from "./reviewImport";
import { ShariahPublicationError } from "./publication";
import { allocateFiles, splitBySizes, type AllocationRequest } from "./allocation";
import {
  CATALOG_QUOTE, CATALOG_VENUE, RESEARCH_VENUE, spotResearchVenues, type SpotResearchVenue,
} from "./catalog";
import { upsertListingMapping, upsertMapping, type ShariahDbClient } from "./sync";
import { venueRegistry } from "../market/venues";
import { exportUnderlying } from "./underlyingIdentity";
import { buildZip } from "./zip";
import {
  REQUIRED_RESEARCH_FIELDS, REQUIRED_RESEARCH_FIELDS_V2, parseResearchFieldSelection, researchFieldOf, stripAdditionalFields,
  type AdditionalFields, type ResearchFieldOption,
} from "./researchFields";
import type { Classification, Lifecycle, PolicyVersion } from "./policy";

/** Review L3: open research batches one account may hold at once. */
export const MAX_OPEN_BATCHES_PER_ACCOUNT = 20;

export class ResearchBatchError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ResearchBatchError";
  }
}

export const BATCH_ID_PATTERN = /^SB-\d{4}-\d{2}-\d{2}-\d{2,}$/;
export const fileIdOf = (batchId: string, fileNo: number): string => `${batchId}-F${fileNo}`;
export const fileNameOf = (batchId: string, fileNo: number): string => `${fileIdOf(batchId, fileNo)}.json`;

export const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/** Who is asking. A batch and its drafts are its creating account's alone (OWNER17 SH-01 B1), for every account. */
export interface BatchViewer {
  userId: string;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

// ── ordering and the batch id ──────────────────────────────────────────────

export function orderForBatch<T extends { assetId: string; baseAsset: string }>(assets: readonly T[]): T[] {
  return [...assets].sort((a, b) =>
    a.baseAsset < b.baseAsset ? -1 : a.baseAsset > b.baseAsset ? 1 : Number(a.assetId) - Number(b.assetId));
}

/** The next free id for that UTC day. Call inside the creating transaction. */
export async function nextBatchId(db: ShariahDbClient, now: Date): Promise<string> {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('shariah_research_batch_id'))");
  const day = now.toISOString().slice(0, 10);
  const { rows } = await db.query<{ last: number | string | null }>(
    `SELECT max(substring(batch_id from 15)::int) AS last FROM shariah_research_batches WHERE batch_id LIKE $1`,
    [`SB-${day}-%`]
  );
  const next = Number(rows[0]?.last ?? 0) + 1;
  return `SB-${day}-${String(next).padStart(2, "0")}`;
}

// ── the exported file ──────────────────────────────────────────────────────

const batchInstructions = (batchId: string, fileId: string, fileNo: number, fileCount: number): string[] => [
  `This is file ${fileNo} of ${fileCount} in research batch ${batchId}. Return exactly ONE results document for THIS file only.`,
  `Copy "batchId": "${batchId}" and "fileId": "${fileId}" verbatim to the top level of your results document.`,
  "Answer every asset in `assets` and no other asset. Do not add, drop, merge or rename assets.",
  "Each asset is one exact listing (`listing`: venue, market, pair and instrumentId). Research the project behind THAT listing — not another token that happens to use the same ticker elsewhere.",
  "Answer only from sources you cite. When something cannot be established from a source, say it is unknown and use REVIEW — do not guess.",
];

export interface BatchFileAsset extends ReviewPackSource {
  priorPublication: ReviewPackPriorPublication | null;
  priorEvidence: ReviewPackPriorEvidence[];
  /**
   * OWNER17 SH-01: the exact non-Binance spot listing this asset IS. Absent on
   * a Binance Spot USDT asset, whose file is byte-identical to before. When
   * present, `binanceAvailable` carries this listing's own venue state and the
   * file says `listedOnVenue` instead (it is not the Binance listing).
   */
  venueListing?: { venueId: string; quoteAsset: string; symbol: string; instrumentId: string };
}

/** What a batch file names as its market. */
export interface BatchVenue { id: string; label: string }

/** The plain venue name for a registry venue id (COINBASE → Coinbase). */
export const venueName = (venueId: string): string => venueRegistry.get(venueId)?.label ?? venueId;

/** The market a stored batch was exported from: Binance Spot USDT, or one registry spot venue. */
export function batchVenueOf(id: string): BatchVenue {
  const spot = spotResearchVenues().find((v) => v.id === id);
  return spot ? { id: spot.id, label: spot.label } : { id: RESEARCH_VENUE.id, label: RESEARCH_VENUE.label };
}

const listingBatchInstructions = (venue: BatchVenue): string[] => [
  `Every asset in this file is a listing on ${venue.label}, not on Binance. Each one is the base asset of that exact listing ` +
    "(`listing.pair`, `listing.instrumentId`); research the project behind it. A decision recorded from your answer applies to that listing only.",
  // Review F2: the premises are the policy's own text, kept unchanged; say what they mean for this file.
  "`policy.premises` describe the policy's original scope (Binance Spot, USDT as the quote asset). They do not change your task: " +
    "answer `policy.questions` about each listing's base asset, apply the rest of `policy` exactly as written, and do not judge the venue or the quote asset.",
];

function listingReviewReason(asset: BatchFileAsset, venue: string, pair: string, fallback: string): string {
  if (asset.lifecycle === "STALE") {
    return `STALE — this listing (${pair} on ${venue}) reappeared after being unavailable, so the previous published ` +
      "decision may describe a DIFFERENT project reusing the ticker. The prior decision is void. A FULL FRESH SCREENING " +
      "is required; do not reconfirm or copy the previous classification.";
  }
  if (asset.lifecycle === "UNSCREENED") return `UNSCREENED — this exact listing (${pair} on ${venue}) has never been screened.`;
  return fallback;
}

/**
 * One file of a batch in the V1 layout (one entry per exact listing), as
 * batches exported before R20-07 were written. New batches use
 * `buildBatchFileV2`; this stays so the bytes of an earlier V1 batch can be
 * reproduced exactly (tests, recovery). A stored V1 file is never rebuilt —
 * its exported text is kept and served as it was. Pure.
 */
export function buildBatchFile(input: {
  batchId: string; fileNo: number; fileCount: number; generatedAt: string;
  needsReviewTotal: number; assets: readonly BatchFileAsset[];
  /** Optional research fields chosen at export (researchFields.ts). Empty: none. */
  researchFields?: readonly string[];
  /** OWNER17 SH-01: the registry spot venue of a listing batch. Absent: Binance Spot USDT, unchanged. */
  venue?: BatchVenue;
}) {
  const venue = input.venue ?? { id: RESEARCH_VENUE.id, label: RESEARCH_VENUE.label };
  const listingBatch = input.assets.some((a) => a.venueListing !== undefined);
  const fileId = fileIdOf(input.batchId, input.fileNo);
  const base = buildReviewPack(input.assets, {
    generatedAt: input.generatedAt, batchSize: input.assets.length, needsReviewTotal: input.needsReviewTotal,
  });
  const optional = (input.researchFields ?? []).map((k) => researchFieldOf(k)).filter((f): f is ResearchFieldOption => f !== null);
  // Only a batch that asked for extra fields carries the extra keys, so a
  // batch without them is byte-identical to what SHARIAH-01 exported.
  const fieldsPart = optional.length === 0 ? {} : {
    researchFields: {
      required: REQUIRED_RESEARCH_FIELDS,
      optional: optional.map((f) => ({ key: f.key, label: f.label, question: f.question })),
    },
  };
  const fieldInstructions = optional.length === 0 ? [] : [
    `This batch also asks for ${optional.length} extra research field(s), listed in \`researchFields.optional\`. ` +
      "Put them in each result under `additionalFields`, one key per field (text, or null when it cannot be established from a source). " +
      "They are context for the reviewer only; they never replace the required answers, the classification or the evidence.",
  ];
  const example = base.resultContract.example as { results: Array<Record<string, unknown>> } & Record<string, unknown>;
  const exampleWithFields = optional.length === 0 ? example : {
    ...example,
    results: example.results.map((r) => ({ ...r, additionalFields: Object.fromEntries(optional.map((f) => [f.key, `Answer to: ${f.label}`])) })),
  };
  return {
    format: REVIEW_PACK_FORMAT,
    policyVersion: base.policyVersion,
    batchId: input.batchId,
    fileId,
    fileNo: input.fileNo,
    fileCount: input.fileCount,
    venue: { id: venue.id, label: venue.label },
    ...fieldsPart,
    generatedAt: base.generatedAt,
    batchSize: base.batchSize,
    assetCount: base.assetCount,
    needsReviewTotal: base.needsReviewTotal,
    policy: base.policy,
    instructions: [...base.instructions, ...batchInstructions(input.batchId, fileId, input.fileNo, input.fileCount),
      ...(listingBatch ? listingBatchInstructions(venue) : []),
      ...fieldInstructions],
    resultContract: {
      ...base.resultContract,
      required: [
        `batchId (top level) — copy "${input.batchId}" verbatim`,
        `fileId (top level) — copy "${fileId}" verbatim`,
        ...base.resultContract.required,
        ...(optional.length === 0 ? [] : [
          `additionalFields (per result) — an object with exactly these keys: ${optional.map((f) => f.key).join(", ")}; each value is text or null`,
        ]),
      ],
      example: { batchId: input.batchId, fileId, ...exampleWithFields },
    },
    // The exact listing researched, so a ticker reused elsewhere cannot be confused with it.
    assets: base.assets.map((a) => {
      const source = input.assets.find((s) => String(s.assetId) === a.assetId);
      const listing = source?.venueListing;
      if (!listing) return { ...a, listing: listingIdentity(a.baseAsset) };
      const { binanceAvailable, ...rest } = a;
      const pair = `${a.baseAsset}/${listing.quoteAsset}`;
      return {
        ...rest,
        listedOnVenue: binanceAvailable,
        reviewReason: listingReviewReason(source!, venueName(listing.venueId), pair, a.reviewReason),
        listing: venueListingIdentity(listing.venueId, a.baseAsset, listing.quoteAsset, listing.symbol, listing.instrumentId),
      };
    }),
  };
}

/** OWNER17 SH-01: one exact spot listing on a registry venue, in the same form as `listingIdentity`. */
export function venueListingIdentity(venueId: string, baseAsset: string, quoteAsset: string, symbol: string, instrumentId: string) {
  return {
    venue: venueName(venueId),
    market: "Spot",
    instrumentClass: "crypto asset (spot)",
    pair: `${baseAsset}/${quoteAsset}`,
    symbol,
    instrumentId,
  };
}

/** The exact Binance Spot USDT listing an asset was exported as (the gate's own identity form). */
export function listingIdentity(baseAsset: string) {
  return {
    venue: "Binance",
    market: "Spot",
    instrumentClass: "crypto asset (spot)",
    pair: `${baseAsset}/${CATALOG_QUOTE}`,
    instrumentId: `instrument:v1:BINANCE:spot:${baseAsset}:${CATALOG_QUOTE}:${CATALOG_QUOTE}:spot`,
  };
}

// ── R20-07: the V2 file — one research subject per confirmed underlying asset ──

const pairOfAsset = (a: BatchFileAsset): string => `${a.baseAsset}/${a.venueListing?.quoteAsset ?? CATALOG_QUOTE}`;
const listJoin = (xs: readonly string[]): string =>
  xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

function subjectReviewReason(members: readonly BatchFileAsset[], venueLabel: string): string {
  const pairs = (xs: readonly BatchFileAsset[]) => listJoin(xs.map(pairOfAsset));
  const stale = members.filter((m) => m.lifecycle === "STALE");
  if (stale.length > 0) {
    return `STALE — ${pairs(stale)} on ${venueLabel} reappeared after being unavailable, so the previous published ` +
      "decision may describe a DIFFERENT project reusing the ticker. The prior decision is void. A FULL FRESH SCREENING " +
      "is required; do not reconfirm or copy the previous classification.";
  }
  const unscreened = members.filter((m) => m.lifecycle === "UNSCREENED");
  if (unscreened.length > 0) {
    const rest = unscreened.length < members.length
      ? " Other listings of this asset already carry a decision of this account; it is context only." : "";
    return `UNSCREENED — ${pairs(unscreened)} on ${venueLabel} ${unscreened.length === 1 ? "has" : "have"} never been screened.${rest}`;
  }
  if (members.some((m) => m.effectiveStatus === "REVIEW")) {
    return "REVIEW — a previous screening concluded the evidence was insufficient, conflicting or " +
      "materially ambiguous. New or better sources may now settle it.";
  }
  return "Included by explicit request; this asset already carries a settled published classification.";
}

/** One subject entry of a V2 file: the asset, researched once, and every exact listing it maps. */
function subjectEntry(subject: ResearchSubject<BatchFileAsset>, venue: BatchVenue, listedBases: ReadonlySet<string>) {
  const members = subject.members;
  const underlying = exportUnderlying(members[0]?.venueListing?.venueId ?? "BINANCE", subject.baseAsset);
  const stale = members.filter((m) => m.lifecycle === "STALE" && m.updatedAt);
  const staleSince = stale.length === 0 ? null
    : stale.map((m) => m.updatedAt!).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  const evidence = new Map<string, ReviewPackPriorEvidence>();
  for (const m of members) for (const e of m.priorEvidence) if (!evidence.has(e.evidenceId)) evidence.set(e.evidenceId, e);
  return {
    assetId: subject.key,
    baseAsset: subject.baseAsset,
    projectName: members.find((m) => m.projectName)?.projectName ?? null,
    reviewReason: subjectReviewReason(members, venue.label),
    requiresFullFreshScreening: members.some((m) => m.lifecycle === "STALE"),
    staleSince,
    identity: {
      basis: members.length === 1
        ? `One exact listing on ${venue.label}.`
        : `${members.length} exact listings of ${subject.baseAsset} on ${venue.label}: the same venue asset, differing only in quote currency.`,
      checks: identityChecks(subject.baseAsset, listedBases),
      // R21 item 4: only for an asset the curated mapping verifies across venues; absent otherwise (unchanged).
      ...(underlying ? { underlying } : {}),
    },
    listings: members.map((m) => ({
      assetId: String(m.assetId),
      ...(m.venueListing
        ? venueListingIdentity(m.venueListing.venueId, m.baseAsset, m.venueListing.quoteAsset, m.venueListing.symbol, m.venueListing.instrumentId)
        : listingIdentity(m.baseAsset)),
      listedOnVenue: m.binanceAvailable,
      lifecycle: m.lifecycle,
      classification: m.classification,
      effectiveStatus: m.effectiveStatus,
      policyVersion: m.policyVersion,
      priorPublication: m.priorPublication ?? null,
    })),
    priorEvidence: [...evidence.values()],
  };
}

/**
 * One file of a batch in `TS_SHARIAH_REVIEW_PACK_V2` (R20-07). Pure. The
 * policy block is TS_SHARIAH_V1's own lists verbatim; the premises name the
 * actual venue; each `assets` entry is one research subject. The results
 * contract is the unchanged V1 one: one result per entry, keyed by its
 * `assetId`.
 */
export function buildBatchFileV2(input: {
  batchId: string; fileNo: number; fileCount: number; generatedAt: string; needsReviewTotal: number;
  subjects: readonly ResearchSubject<BatchFileAsset>[];
  venue: BatchVenue;
  /** The base assets the venue lists, for the identity checks (`researchSubjects.ts`). */
  listedBases: ReadonlySet<string>;
  researchFields?: readonly string[];
}) {
  const fileId = fileIdOf(input.batchId, input.fileNo);
  const optional = (input.researchFields ?? []).map((k) => researchFieldOf(k)).filter((f): f is ResearchFieldOption => f !== null);
  const example = resultExampleV2(input.generatedAt) as { results: Array<Record<string, unknown>> } & Record<string, unknown>;
  const exampleWithFields = optional.length === 0 ? example : {
    ...example,
    results: example.results.map((r) => ({ ...r, additionalFields: Object.fromEntries(optional.map((f) => [f.key, `<${f.label}, or null>`])) })),
  };
  return {
    format: REVIEW_PACK_FORMAT_V2,
    policyVersion: TS_SHARIAH_V1,
    batchId: input.batchId,
    fileId,
    fileNo: input.fileNo,
    fileCount: input.fileCount,
    venue: { id: input.venue.id, label: input.venue.label },
    ...(optional.length === 0 ? {} : { researchFields: {
      required: REQUIRED_RESEARCH_FIELDS_V2,
      optional: optional.map((f) => ({ key: f.key, label: f.label, question: f.question })),
    } }),
    generatedAt: input.generatedAt,
    /** Research subjects in this file: one result each. */
    assetCount: input.subjects.length,
    /** Exact listings those subjects map. */
    listingCount: input.subjects.reduce((n, s) => n + s.members.length, 0),
    needsReviewTotal: input.needsReviewTotal,
    policy: {
      version: TS_SHARIAH_V1,
      premises: packPremisesV2(input.venue.label),
      questions: TS_SHARIAH_V1_RESEARCH_QUESTIONS_R2,
      prohibitedCategories: PROHIBITED_CATEGORIES,
      interpretationRules: TS_SHARIAH_V1_INTERPRETATION_RULES,
      classifications: CLASSIFICATIONS,
    },
    instructions: [
      ...INSTRUCTIONS_V2,
      `This is file ${input.fileNo} of ${input.fileCount} in research batch ${input.batchId}. Return exactly ONE results document for THIS file only.`,
      `Copy "batchId": "${input.batchId}" and "fileId": "${fileId}" verbatim to the top level of your results document.`,
      "Answer every subject in `assets` and no other. Do not add, drop, merge, split or rename subjects.",
      "Answer only from sources you cite. When something material to the decision cannot be established from a source, say it is unknown and use REVIEW — do not guess.",
      ...(optional.length === 0 ? [] : [
        `This batch also asks for ${optional.length} optional research field(s), listed in \`researchFields.optional\`. ` +
          "Put them in each result under `additionalFields`, one key per field: text, or null when it cannot be established from a source. " +
          "They are context for the reviewer only. A null optional field is normal and is never by itself a reason for REVIEW; " +
          "any fact that matters to the decision belongs in the required answers, with its source, whether or not a related optional field was asked for.",
      ]),
    ],
    resultContract: {
      format: REVIEW_RESULTS_FORMAT,
      policyVersion: TS_SHARIAH_V1,
      required: [
        `batchId (top level) — copy "${input.batchId}" verbatim`,
        `fileId (top level) — copy "${fileId}" verbatim`,
        ...RESULT_CONTRACT_REQUIRED_V2,
        ...(optional.length === 0 ? [] : [
          `additionalFields (per result) — an object with exactly these keys: ${optional.map((f) => f.key).join(", ")}; each value is text or null`,
        ]),
      ],
      example: { batchId: input.batchId, fileId, ...exampleWithFields },
    },
    assets: input.subjects.map((s) => subjectEntry(s, input.venue, input.listedBases)),
  };
}

export const serializeFile = (document: unknown): string => `${JSON.stringify(document, null, 2)}\n`;

// ── creating a batch ───────────────────────────────────────────────────────

interface StateRow {
  asset_id: string; base_asset: string; project_name: string | null; binance_available: boolean;
  classification: Classification | null; lifecycle: Lifecycle | null; policy_version: PolicyVersion | null;
  updated_at: unknown;
}

function toSource(row: StateRow): ReviewPackSource {
  const classification = row.classification ?? "REVIEW";
  const lifecycle = row.lifecycle ?? "UNSCREENED";
  return {
    assetId: String(row.asset_id),
    baseAsset: row.base_asset,
    projectName: row.project_name,
    binanceAvailable: row.binance_available,
    classification,
    lifecycle,
    effectiveStatus: lifecycle !== "SCREENED" ? "REVIEW" : classification,
    policyVersion: row.policy_version ?? TS_SHARIAH_V1,
    updatedAt: row.updated_at === null || row.updated_at === undefined ? null : iso(row.updated_at),
  };
}

export interface ReviewPackContextLoader {
  /** OWNER17 SH-01 B1: prior context of THIS account (its own decisions, else legacy), never another's. */
  (assetIds: readonly string[], userId: string): Promise<{
    publications: Map<string, ReviewPackPriorPublication>;
    evidence: Map<string, ReviewPackPriorEvidence[]>;
  }>;
}

export interface CreateBatchInput {
  viewer: BatchViewer;
  createdBy: string;
  /** Binance Spot USDT: base tickers. Ignored for a listing batch. */
  baseAssets: readonly string[];
  /**
   * OWNER17 SH-01: a batch of exact listings on one registry spot venue
   * (`catalog.ts spotResearchVenue`). Absent: the Binance Spot USDT batch, unchanged.
   */
  listingVenue?: SpotResearchVenue;
  /** The canonical instrument ids chosen on `listingVenue` (`parseInstrumentSelection`). */
  instrumentIds?: readonly string[];
  split: AllocationRequest;
  /** Include assets already out in another open batch. Off unless the operator says so. */
  includeAlreadyOut: boolean;
  /** Optional research fields (researchFields.ts keys). The policy's required answers are always asked. */
  researchFields?: readonly string[];
  now?: Date;
  loadContext: ReviewPackContextLoader;
}

export interface CreatedBatch {
  batchId: string;
  /** Exact listings exported. */
  assetCount: number;
  /** R20-07: research subjects (one result each) those listings form. */
  subjectCount: number;
  fileCount: number;
  files: Array<{ fileNo: number; fileId: string; assetCount: number; subjectCount: number; sha256: string }>;
  addedToRegistry: string[];
  researchFields: string[];
}

const BASE_ASSET = /^[A-Z0-9]{1,20}$/;

export function parseBaseAssetSelection(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ResearchBatchError("Select at least one asset before exporting research files.", 400);
  }
  const out: string[] = [];
  for (const v of raw) {
    const base = typeof v === "string" ? v.trim().toUpperCase() : "";
    if (!BASE_ASSET.test(base)) throw new ResearchBatchError(`${JSON.stringify(v)} is not a ticker.`, 400);
    if (out.includes(base)) throw new ResearchBatchError(`${base} is selected more than once.`, 400);
    out.push(base);
  }
  if (out.length > 2000) throw new ResearchBatchError("Select at most 2000 assets in one batch.", 400);
  return out;
}

const SPOT_TOKEN = "[A-Z0-9][A-Z0-9._-]{0,31}";

/**
 * OWNER17 SH-01: the exact listings chosen on one registry spot venue, by
 * canonical instrument id. An id of another venue, another instrument type or
 * a malformed one is refused — never reinterpreted as a ticker.
 */
export function parseInstrumentSelection(raw: unknown, venue: SpotResearchVenue): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ResearchBatchError("Select at least one asset before exporting research files.", 400);
  }
  const pattern = new RegExp(`^instrument:v1:${venue.venueId}:spot:(${SPOT_TOKEN}):(${SPOT_TOKEN}):(${SPOT_TOKEN}):spot$`);
  const out: string[] = [];
  for (const v of raw) {
    const id = typeof v === "string" ? v.trim() : "";
    const m = pattern.exec(id);
    if (!m || m[2] !== m[3]) {
      throw new ResearchBatchError(`${JSON.stringify(v)} is not a ${venue.label} listing.`, 400);
    }
    if (out.includes(id)) throw new ResearchBatchError(`${m[1]}/${m[2]} is selected more than once.`, 400);
    out.push(id);
  }
  if (out.length > 2000) throw new ResearchBatchError("Select at most 2000 assets in one batch.", 400);
  return out;
}

interface ResolvedSelection {
  sources: BatchFileAsset[] | ReviewPackSource[];
  addedToRegistry: string[];
  needsReviewTotal: number;
  venue: BatchVenue;
}

/** The export time, read from the database clock AFTER the locks (see the Binance path). */
async function exportClock(db: ShariahDbClient, input: CreateBatchInput): Promise<Date> {
  return input.now ?? (await db.query<{ at: Date }>(
    "SELECT date_trunc('milliseconds', clock_timestamp()) AS at")).rows[0]!.at;
}

/** Binance Spot USDT, exactly as SHARIAH-01 resolved it. Runs inside the creating transaction. */
async function resolveBinanceSelection(db: ShariahDbClient, input: CreateBatchInput, bases: string[]):
  Promise<ResolvedSelection & { now: Date }> {
  // Same lock order as the sync and the import (mapping identities, by id).
  await db.query("SELECT m.asset_id FROM shariah_asset_binance_mappings m ORDER BY m.asset_id FOR UPDATE");
  // The export time is read from the database clock AFTER the lock, so every
  // relisting or publication ordered after this export (reactivated_at and
  // published_at are clock_timestamp() under the same row locks) is later
  // than it. Truncated to the millisecond JS compares at; see changedSinceExport.
  const now = await exportClock(db, input);
  const mapped = await db.query<{ base_asset: string; asset_id: string }>(
    "SELECT base_asset, asset_id FROM shariah_asset_binance_mappings WHERE base_asset = ANY($1::text[])", [bases]);
  const known = new Map(mapped.rows.map((r) => [r.base_asset, String(r.asset_id)]));
  const missing = bases.filter((b) => !known.has(b));
  const listed = missing.length === 0 ? new Set<string>() : new Set((await db.query<{ base_asset: string }>(
    `SELECT base_asset FROM shariah_venue_listings
      WHERE venue = $1 AND quote_asset = $2 AND status = 'TRADING' AND base_asset = ANY($3::text[])`,
    [CATALOG_VENUE, CATALOG_QUOTE, missing])).rows.map((r) => r.base_asset));
  const unknown = missing.filter((b) => !listed.has(b));
  if (unknown.length > 0) {
    throw new ResearchBatchError(
      `Not in the Binance Spot USDT list: ${unknown.join(", ")}. Select Refresh available assets and try again.`,
      400, { unknown });
  }

  // Already out for research in an open batch, and not yet approved? Matched
  // by the Binance asset id, never the ticker: a Coinbase SOL-USD batch is not
  // the Binance SOL asset being out (OWNER17 SH-01). A base not yet in the
  // registry has no asset id and cannot be out.
  const out = await db.query<{ base_asset: string; batch_id: string; created_by_user: string }>(
    `SELECT ba.base_asset, ba.batch_id, b.created_by_user FROM shariah_research_batch_assets ba
       JOIN shariah_research_batches b ON b.batch_id = ba.batch_id
      WHERE b.status = 'open' AND ba.state NOT IN ('approved', 'rejected') AND ba.asset_id = ANY($1::bigint[])
        AND b.created_by_user = $2
      ORDER BY ba.base_asset, ba.batch_id`, [[...known.values()], input.viewer.userId]);
  assertNotAlreadyOut(out.rows, input.includeAlreadyOut, input.viewer);

  // Selecting an asset for research is what brings it into the registry —
  // through the same function a sync uses, so it arrives UNSCREENED (REVIEW).
  const addedToRegistry: string[] = [];
  for (const base of missing) {
    const result = await upsertMapping(db, base);
    if (result.created) addedToRegistry.push(base);
  }

  const states = await db.query<StateRow>(
    `SELECT m.asset_id, m.base_asset, a.project_name, m.binance_available,
            r.classification, r.lifecycle, r.policy_version, r.updated_at
       FROM shariah_asset_binance_mappings m
       JOIN shariah_assets a ON a.asset_id = m.asset_id
       LEFT JOIN shariah_account_records r ON r.asset_id = m.asset_id AND r.user_id = $2::uuid
      WHERE m.base_asset = ANY($1::text[])`, [bases, input.viewer.userId]);
  const sources = orderForBatch(states.rows.map(toSource));
  if (sources.length !== bases.length) throw new Error("registry rows do not match the selection");
  const totals = await db.query<StateRow>(
    `SELECT m.asset_id, m.base_asset, NULL AS project_name, m.binance_available,
            r.classification, r.lifecycle, r.policy_version, r.updated_at
       FROM shariah_asset_binance_mappings m
       LEFT JOIN shariah_account_records r ON r.asset_id = m.asset_id AND r.user_id = $1::uuid
      WHERE m.binance_available`, [input.viewer.userId]);
  const needsReviewTotal = totals.rows.map(toSource).filter(needsReview).length;
  return { now, sources, addedToRegistry, needsReviewTotal, venue: { id: RESEARCH_VENUE.id, label: RESEARCH_VENUE.label } };
}

/**
 * Refuses an export of assets already out, unless the operator includes them.
 * OWNER17 SH-01 B1: research is per account, so only THIS account's open
 * batches count (the queries above filter by creator); another account's
 * research never blocks or reveals anything here. The "another account's
 * batch" wording (review F6) remains as a defensive fallback only.
 */
function assertNotAlreadyOut(rows: ReadonlyArray<{ base_asset: string; batch_id: string; created_by_user: string }>,
  includeAlreadyOut: boolean, viewer: BatchViewer): void {
  if (rows.length === 0 || includeAlreadyOut) return;
  const visible = (r: { created_by_user: string }) => r.created_by_user === viewer.userId;
  const named = [...new Set(rows.filter(visible).map((r) => r.batch_id))];
  const where = [...named, ...(rows.some((r) => !visible(r)) ? ["another account's batch"] : [])].join(", ");
  throw new ResearchBatchError(
    `${rows.length} of these ${rows.length === 1 ? "is" : "are"} already out for research in ${where} (not returned yet). Leave them out, or include them anyway.`,
    409, { alreadyOut: rows.map((r) => ({ baseAsset: r.base_asset, batchId: visible(r) ? r.batch_id : null })) });
}

interface ListingStateRow extends StateRow { quote_asset: string; symbol: string; instrument_id: string; venue: string }

/**
 * OWNER17 SH-01: exact listings on one registry spot venue. Each listing
 * resolves to ITS OWN identity (`shariah_asset_listing_mappings`), created
 * UNSCREENED when first selected; nothing is looked up by ticker. Runs inside
 * the creating transaction.
 */
async function resolveListingSelection(db: ShariahDbClient, input: CreateBatchInput, venue: SpotResearchVenue,
  ids: string[]): Promise<ResolvedSelection & { now: Date }> {
  // New identities are inserted below; serialize per venue so two exports of a
  // never-seen listing cannot both try to create it (row locks cover only existing rows).
  await db.query("SELECT pg_advisory_xact_lock(hashtext('shariah_listing_identity:' || $1))", [venue.venueId]);
  await db.query("SELECT asset_id FROM shariah_asset_listing_mappings WHERE venue = $1 ORDER BY asset_id FOR UPDATE",
    [venue.venueId]);
  const now = await exportClock(db, input);
  const listed = new Map((await db.query<{ base_asset: string; quote_asset: string; symbol: string }>(
    "SELECT base_asset, quote_asset, symbol FROM shariah_venue_listings WHERE venue = $1 AND status = 'TRADING'",
    [venue.id])).rows.map((r) => [`instrument:v1:${venue.venueId}:spot:${r.base_asset}:${r.quote_asset}:${r.quote_asset}:spot`, r]));
  const mapped = new Map((await db.query<{ instrument_id: string; asset_id: string; available: boolean }>(
    "SELECT instrument_id, asset_id, available FROM shariah_asset_listing_mappings WHERE instrument_id = ANY($1::text[])",
    [ids])).rows.map((r) => [r.instrument_id, r]));
  // A listing must be listed now (a researched one the venue dropped is not exported again until it returns).
  const unknown = ids.filter((id) => !listed.has(id) || mapped.get(id)?.available === false);
  if (unknown.length > 0) {
    const pairs = unknown.map((id) => id.split(":").slice(4, 6).join("/"));
    throw new ResearchBatchError(
      `Not in the ${venue.label} list: ${pairs.join(", ")}. Select Refresh available assets and try again.`,
      400, { unknown: pairs });
  }
  const out = await db.query<{ base_asset: string; batch_id: string; created_by_user: string }>(
    `SELECT ba.base_asset || '/' || l.quote_asset AS base_asset, ba.batch_id, b.created_by_user FROM shariah_research_batch_assets ba
       JOIN shariah_research_batches b ON b.batch_id = ba.batch_id
       JOIN shariah_asset_listing_mappings l ON l.asset_id = ba.asset_id
      WHERE b.status = 'open' AND ba.state NOT IN ('approved', 'rejected') AND l.instrument_id = ANY($1::text[])
        AND b.created_by_user = $2
      ORDER BY 1, ba.batch_id`, [ids, input.viewer.userId]);
  assertNotAlreadyOut(out.rows, input.includeAlreadyOut, input.viewer);

  const addedToRegistry: string[] = [];
  for (const id of ids) {
    if (mapped.has(id)) continue;
    const l = listed.get(id)!;
    const result = await upsertListingMapping(db, { venueId: venue.venueId, baseAsset: l.base_asset,
      quoteAsset: l.quote_asset, symbol: l.symbol, instrumentId: id });
    if (result.created) addedToRegistry.push(`${l.base_asset}/${l.quote_asset}`);
  }

  const states = await db.query<ListingStateRow>(
    `SELECT l.asset_id, l.base_asset, a.project_name, l.available AS binance_available,
            r.classification, r.lifecycle, r.policy_version, r.updated_at,
            l.quote_asset, l.symbol, l.instrument_id, l.venue
       FROM shariah_asset_listing_mappings l
       JOIN shariah_assets a ON a.asset_id = l.asset_id
       LEFT JOIN shariah_account_records r ON r.asset_id = l.asset_id AND r.user_id = $2::uuid
      WHERE l.instrument_id = ANY($1::text[])`, [ids, input.viewer.userId]);
  const sources = orderForBatch(states.rows.map((row): BatchFileAsset => ({
    ...toSource(row), priorPublication: null, priorEvidence: [],
    venueListing: { venueId: row.venue, quoteAsset: row.quote_asset, symbol: row.symbol, instrumentId: row.instrument_id },
  })));
  if (sources.length !== ids.length) throw new Error("registry rows do not match the selection");
  const totals = await db.query<StateRow>(
    `SELECT l.asset_id, l.base_asset, NULL AS project_name, l.available AS binance_available,
            r.classification, r.lifecycle, r.policy_version, r.updated_at
       FROM shariah_asset_listing_mappings l
       LEFT JOIN shariah_account_records r ON r.asset_id = l.asset_id AND r.user_id = $2::uuid
      WHERE l.venue = $1 AND l.available`, [venue.venueId, input.viewer.userId]);
  const needsReviewTotal = totals.rows.map(toSource).filter(needsReview).length;
  return { now, sources, addedToRegistry, needsReviewTotal, venue: { id: venue.id, label: venue.label } };
}

/** `db` must be a dedicated connection: this runs one transaction. */
export async function createResearchBatch(db: ShariahDbClient, input: CreateBatchInput): Promise<CreatedBatch> {
  const listingVenue = input.listingVenue ?? null;
  const keys = listingVenue ? [...(input.instrumentIds ?? [])] : [...input.baseAssets];
  let researchFields: string[];
  try {
    researchFields = parseResearchFieldSelection(input.researchFields ?? []);
  } catch (error) {
    throw new ResearchBatchError((error as Error).message, 400);
  }
  // The split is checked before anything is written or locked (and again per
  // research subject below, once the listings are grouped).
  // Only "too many per file" can still change: grouped listings may fit.
  const precheck = allocateFiles(keys.length, input.split);
  if (!precheck.ok && !precheck.tooLarge) throw new ResearchBatchError(precheck.error, 400);

  await db.query("BEGIN");
  try {
    // Review L3: a bounded number of open batches per account, refused before any registry lock is taken.
    const open = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shariah_research_batches WHERE created_by_user = $1 AND status = 'open'",
      [input.viewer.userId]);
    if ((open.rows[0]?.n ?? 0) >= MAX_OPEN_BATCHES_PER_ACCOUNT) {
      throw new ResearchBatchError(
        `Your account already has ${MAX_OPEN_BATCHES_PER_ACCOUNT} open research batches. Finish or close one first.`, 409);
    }
    const resolved = listingVenue
      ? await resolveListingSelection(db, input, listingVenue, keys)
      : await resolveBinanceSelection(db, input, keys);
    const { now, sources, addedToRegistry, needsReviewTotal, venue } = resolved;

    const context = await input.loadContext(sources.map((s) => s.assetId), input.viewer.userId);
    // R20-07: one research subject per venue asset (its listings across quotes);
    // the split is by subject, so a subject is never spread over two files.
    const subjects = groupResearchSubjects((sources as BatchFileAsset[]).map((s): BatchFileAsset => ({
      ...s,
      priorPublication: context.publications.get(s.assetId) ?? null,
      priorEvidence: context.evidence.get(s.assetId) ?? [],
    })));
    const allocation = allocateFiles(subjects.length, input.split);
    if (!allocation.ok && subjects.length === keys.length) throw new ResearchBatchError(allocation.error, 400);
    if (!allocation.ok) {
      throw new ResearchBatchError(`Your ${keys.length} listings are ${subjects.length} research subject${subjects.length === 1 ? "" : "s"} ` +
        `(each asset's pairs on one market are researched together). ${allocation.error.replace(/\basset(s?)\b/g, "subject$1")}`, 400);
    }
    const listedBases = new Set((await db.query<{ base_asset: string }>(
      "SELECT DISTINCT base_asset FROM shariah_venue_listings WHERE venue = $1 AND status = 'TRADING'",
      [listingVenue ? listingVenue.id : CATALOG_VENUE])).rows.map((r) => r.base_asset));
    const batchId = await nextBatchId(db, now);
    const generatedAt = now.toISOString();
    const chunks = splitBySizes(subjects, allocation.sizes);

    await db.query(
      `INSERT INTO shariah_research_batches
         (batch_id, created_by_user, created_by, created_at, venue, policy_version, asset_count, file_count, research_fields)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [batchId, input.viewer.userId, input.createdBy, generatedAt, venue.id, TS_SHARIAH_V1,
        sources.length, chunks.length, researchFields]);
    const files: CreatedBatch["files"] = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const fileNo = i + 1;
      const fileSubjects = chunks[i]!;
      const listings = fileSubjects.flatMap((s) => s.members.map((m) => ({ ...m, subjectKey: s.key })));
      const text = serializeFile(buildBatchFileV2({
        batchId, fileNo, fileCount: chunks.length, generatedAt, needsReviewTotal, subjects: fileSubjects,
        venue, listedBases, researchFields,
      }));
      const hash = sha256(text);
      await db.query(
        `INSERT INTO shariah_research_batch_files (batch_id, file_no, file_id, asset_count, pack_text, pack_sha256)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        // The file's own count is its results (subjects), within the importer's per-file limit.
        [batchId, fileNo, fileIdOf(batchId, fileNo), fileSubjects.length, text, hash]);
      await db.query(
        `INSERT INTO shariah_research_batch_assets (batch_id, file_no, asset_id, base_asset, subject_asset_id)
         SELECT $1, $2, a.asset_id, a.base_asset, a.subject_asset_id
           FROM unnest($3::bigint[], $4::text[], $5::bigint[]) AS a(asset_id, base_asset, subject_asset_id)`,
        [batchId, fileNo, listings.map((a) => a.assetId), listings.map((a) => a.baseAsset), listings.map((a) => a.subjectKey)]);
      files.push({ fileNo, fileId: fileIdOf(batchId, fileNo), assetCount: listings.length, subjectCount: fileSubjects.length, sha256: hash });
    }
    await db.query("COMMIT");
    return { batchId, assetCount: sources.length, subjectCount: subjects.length, fileCount: chunks.length, files, addedToRegistry, researchFields };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

// ── reading batches ────────────────────────────────────────────────────────

interface BatchRow {
  batch_id: string; created_by_user: string; created_by: string; created_at: unknown;
  venue: string; policy_version: string; asset_count: number; file_count: number; status: "open" | "closed";
  research_fields: string[] | null;
}

const fieldsOf = (batch: BatchRow): string[] => batch.research_fields ?? [];
const fieldOptionsOf = (batch: BatchRow) => fieldsOf(batch).map((k) => researchFieldOf(k))
  .filter((f): f is ResearchFieldOption => f !== null).map((f) => ({ key: f.key, label: f.label }));

interface FileRow {
  batch_id: string; file_no: number; file_id: string; asset_count: number; pack_text?: string; pack_sha256: string;
  result_text: string | null; result_sha256: string | null; returned_at: unknown; returned_by: string | null;
  last_issues: BatchIssue[] | null; last_attempt_at: unknown; approved_at: unknown; approved_by: string | null;
}

interface AssetRow {
  batch_id: string; file_no: number; asset_id: string; base_asset: string; state: string;
  /** R20-07: the research subject this listing belongs to; null in a V1 (per-listing) batch. */
  subject_asset_id: string | null;
}

/**
 * Subject key → its listing ids (ascending, the key first), from the batch's
 * own export rows. Empty for a V1 batch: each listing is its own result, as
 * it was when that batch was exported.
 */
export function subjectMembersOf(rows: readonly Pick<AssetRow, "asset_id" | "subject_asset_id">[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of [...rows].sort((a, b) => Number(a.asset_id) - Number(b.asset_id))) {
    if (r.subject_asset_id === null || r.subject_asset_id === undefined) continue;
    const key = String(r.subject_asset_id);
    out.set(key, [...(out.get(key) ?? []), String(r.asset_id)]);
  }
  return out;
}

/** The rows a returned file answers: one per research subject (V2), or one per listing (V1). */
const answerRows = (rows: readonly AssetRow[]): AssetRow[] =>
  rows.filter((r) => r.subject_asset_id === null || r.subject_asset_id === undefined || String(r.subject_asset_id) === String(r.asset_id));

export interface BatchIssue { assetId: string | null; baseAsset: string | null; message: string }

export type FileState = "not_returned" | "ready" | "needs_attention" | "approved" | "rejected";

async function loadVisibleBatch(db: ShariahDbClient, batchId: string, viewer: BatchViewer, lock = false): Promise<BatchRow> {
  if (!BATCH_ID_PATTERN.test(batchId)) throw new ResearchBatchError("Batch not found.", 404);
  const { rows } = await db.query<BatchRow>(
    `SELECT * FROM shariah_research_batches WHERE batch_id = $1${lock ? " FOR UPDATE" : ""}`, [batchId]);
  const batch = rows[0];
  // Someone else's batch is reported exactly like a missing one. OWNER17 SH-01
  // B1: for every role — research is the account's own, and an administrator
  // approving another account's batch would publish that research as the
  // administrator's decision and consume the other account's batch.
  if (!batch || batch.created_by_user !== viewer.userId) {
    throw new ResearchBatchError("Batch not found.", 404);
  }
  return batch;
}

const FILE_COLUMNS = `batch_id, file_no, file_id, asset_count, pack_sha256, result_text, result_sha256, returned_at,
  returned_by, last_issues, last_attempt_at, approved_at, approved_by`;

/** `allRejected`: every asset of the file was rejected, so nothing in it waits for approval. */
function fileState(f: FileRow, allRejected = false): FileState {
  if (f.approved_at) return "approved";
  if (allRejected) return "rejected";
  if (f.result_text) return "ready";
  if (f.last_issues && f.last_issues.length > 0) return "needs_attention";
  return "not_returned";
}

const visibleWhere = (viewer: BatchViewer): { sql: string; params: unknown[] } =>
  ({ sql: "WHERE b.created_by_user = $1", params: [viewer.userId] });

export async function listBatches(db: ShariahDbClient, viewer: BatchViewer) {
  const where = visibleWhere(viewer);
  const { rows } = await db.query<BatchRow & { outstanding: string; returned: string; approved: string; rejected: string; subjects: string }>(
    `SELECT b.*,
            count(*) FILTER (WHERE ba.state = 'outstanding') AS outstanding,
            count(*) FILTER (WHERE ba.state = 'returned') AS returned,
            count(*) FILTER (WHERE ba.state = 'approved') AS approved,
            count(*) FILTER (WHERE ba.state = 'rejected') AS rejected,
            count(DISTINCT coalesce(ba.subject_asset_id, ba.asset_id)) AS subjects
       FROM shariah_research_batches b
       JOIN shariah_research_batch_assets ba ON ba.batch_id = b.batch_id
       ${where.sql}
      GROUP BY b.batch_id ORDER BY b.created_at DESC, b.batch_id DESC LIMIT 100`, where.params);
  return rows.map((b) => ({
    batchId: b.batch_id,
    createdAt: iso(b.created_at),
    createdBy: b.created_by,
    status: b.status,
    assetCount: Number(b.asset_count),
    subjectCount: Number(b.subjects),
    fileCount: Number(b.file_count),
    researchFields: fieldOptionsOf(b),
    counts: { outstanding: Number(b.outstanding), returned: Number(b.returned), approved: Number(b.approved), rejected: Number(b.rejected) },
  }));
}

export async function getBatchDetail(db: ShariahDbClient, batchId: string, viewer: BatchViewer) {
  const batch = await loadVisibleBatch(db, batchId, viewer);
  const files = (await db.query<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM shariah_research_batch_files WHERE batch_id = $1 ORDER BY file_no`, [batchId])).rows;
  const assets = (await db.query<AssetRow>(
    "SELECT * FROM shariah_research_batch_assets WHERE batch_id = $1 ORDER BY file_no, base_asset, asset_id", [batchId])).rows;
  return {
    batchId: batch.batch_id,
    createdAt: iso(batch.created_at),
    createdBy: batch.created_by,
    status: batch.status,
    venue: batchVenueOf(batch.venue),
    policyVersion: batch.policy_version,
    assetCount: Number(batch.asset_count),
    subjectCount: answerRows(assets).length,
    fileCount: Number(batch.file_count),
    researchFields: fieldOptionsOf(batch),
    files: files.map((f) => ({
      fileNo: Number(f.file_no),
      fileId: f.file_id,
      fileName: fileNameOf(batch.batch_id, Number(f.file_no)),
      // Listings in the file; `subjectCount` is how many results it takes (equal in a V1 file).
      assetCount: assets.filter((a) => Number(a.file_no) === Number(f.file_no)).length,
      subjectCount: answerRows(assets.filter((a) => Number(a.file_no) === Number(f.file_no))).length,
      sha256: f.pack_sha256,
      state: fileState(f, assets.filter((a) => Number(a.file_no) === Number(f.file_no)).every((a) => a.state === "rejected")),
      returnedAt: f.returned_at ? iso(f.returned_at) : null,
      approvedAt: f.approved_at ? iso(f.approved_at) : null,
      lastAttemptAt: f.last_attempt_at ? iso(f.last_attempt_at) : null,
      lastIssues: f.last_issues ?? [],
      assets: assets.filter((a) => Number(a.file_no) === Number(f.file_no))
        .map((a) => ({ assetId: String(a.asset_id), baseAsset: a.base_asset, state: a.state,
          subjectAssetId: a.subject_asset_id === null ? null : String(a.subject_asset_id) })),
    })),
  };
}

export async function getBatchFileText(
  db: ShariahDbClient, batchId: string, fileNo: number, viewer: BatchViewer
): Promise<{ name: string; text: string; sha256: string }> {
  await loadVisibleBatch(db, batchId, viewer);
  const { rows } = await db.query<{ pack_text: string; pack_sha256: string }>(
    "SELECT pack_text, pack_sha256 FROM shariah_research_batch_files WHERE batch_id = $1 AND file_no = $2",
    [batchId, fileNo]);
  if (!rows[0]) throw new ResearchBatchError("File not found.", 404);
  return { name: fileNameOf(batchId, fileNo), text: rows[0].pack_text, sha256: rows[0].pack_sha256 };
}

// ── the ZIP: every file plus the three documents ───────────────────────────

export function readMeFirst(batchId: string, files: ReadonlyArray<{ name: string; assetCount: number; sha256: string }>,
  venue?: BatchVenue,
  /** R20-07: a V2 batch's research subjects and listings. Absent: a V1 batch, described as it was exported. */
  grouped?: { subjects: number; listings: number }): string {
  const subjectCount = grouped?.subjects;
  const listings = grouped?.listings ?? files.reduce((a, f) => a + f.assetCount, 0);
  const label = venue?.label ?? RESEARCH_VENUE.label;
  const what = subjectCount !== undefined
    ? `${subjectCount} research subject(s) — one underlying asset each, researched once — covering ${listings} exact ${label} listing(s)`
    : `${listings} ${venue && venue.id !== RESEARCH_VENUE.id
      ? `exact ${venue.label} listings (each pair is its own asset)` : "Binance Spot USDT base assets"}`;
  return [
    `Trading Scene — Shariah research batch ${batchId}`,
    "",
    "WHAT THIS IS",
    `${files.length} research file(s) listing ${what} to research under screening policy ${TS_SHARIAH_V1}.`,
    "Trading Scene does not issue religious rulings. Nothing in these files is a classification.",
    "",
    "WHAT TO DO",
    "1. Open AI_RESEARCH_INSTRUCTIONS.md and paste it into your research assistant (or give it to a person).",
    "2. Give it ONE research file at a time. It returns ONE JSON results document for that file.",
    "3. Save each answer as a .json file. RETURN_TEMPLATE.json shows the shape.",
    "4. In Trading Scene, open Shariah > Research > 3 Import results and choose all returned files at once (any order).",
    "5. Review them under 4 Approve. Nothing changes until you approve.",
    ...(subjectCount !== undefined ? [
      "   Approving a subject's result records it for each of its listings; you can still reject any single listing first.",
    ] : []),
    "",
    "WHAT NOT TO DO",
    "- Do not edit the research files, merge them, or move assets between them.",
    "- Do not add or drop assets in a results document.",
    "- Do not accept an answer that cites no sources. An AI statement is not evidence.",
    "",
    "FILES (sha256)",
    ...files.map((f) => `${f.name}  ${f.assetCount} ${grouped ? "research subjects" : "assets"}  ${f.sha256}`),
    "",
  ].join("\n");
}

export function aiResearchInstructions(batchId: string): string {
  return [
    `# Shariah screening research — batch ${batchId}`,
    "",
    "Paste everything below into your research assistant, then attach ONE research file (`" + batchId + "-F<n>.json`).",
    "",
    "---",
    "",
    `You are helping research crypto assets under the written screening policy **${TS_SHARIAH_V1}** contained in the attached file (\`policy\`). You are not issuing a religious ruling.`,
    "",
    "Rules:",
    "1. Follow `instructions`, `policy.questions`, `policy.prohibitedCategories` and `policy.interpretationRules` in the attached file exactly. Do not invent categories, thresholds or rules.",
    "2. **Cite sources.** Every claim that drives a classification must cite a real, reachable URL you actually read, with its title, publisher and retrieval time.",
    "3. **Say unknown rather than guess.** If a source does not establish something, say so in the answer and classify REVIEW.",
    "4. Return **exactly one JSON document per input file** — no prose, no markdown fence, no commentary.",
    "5. Copy `batchId` and `fileId` from the attached file to the top level of your answer, verbatim.",
    "6. **Do not add or drop assets.** Answer every asset in `assets`, once, using its `assetId` and `baseAsset` verbatim.",
    "7. Use only these classifications: ELIGIBLE (needs evidence, no categories), EXCLUDED (needs a category and evidence), REVIEW (unclear, mixed or thin evidence).",
    "",
    "The exact result shape is in the attached file under `resultContract` (and in RETURN_TEMPLATE.json).",
    "",
  ].join("\n");
}

export function returnTemplate(batchId: string, researchFields: readonly string[] = []): string {
  const extra = researchFields.length === 0 ? {}
    : { additionalFields: Object.fromEntries(researchFields.map((k) => [k, "text, or null when unknown"])) };
  return serializeFile({
    format: REVIEW_RESULTS_FORMAT,
    policyVersion: TS_SHARIAH_V1,
    batchId,
    fileId: `${batchId}-F1 (copy the fileId of the file you answered)`,
    researchCompletedAt: "ISO-8601 time the research finished, e.g. 2026-12-14T16:20:00Z",
    results: [{
      assetId: "copy from the file",
      baseAsset: "copy from the file",
      policyVersion: TS_SHARIAH_V1,
      classification: "ELIGIBLE | EXCLUDED | REVIEW",
      answers: {
        project: "", tokenFunction: "", rightsExposure: "",
        coreActivities: "", prohibitedEvidence: "", evidenceSufficiency: "",
      },
      reason: "",
      prohibitedCategories: [],
      evidence: [{ url: "https://…", title: "", publisher: "", retrievedAt: "ISO-8601", note: "" }],
      unresolvedUncertainties: [],
      ...extra,
    }],
  });
}

export async function buildBatchZip(db: ShariahDbClient, batchId: string, viewer: BatchViewer): Promise<{ name: string; zip: Buffer }> {
  const batch = await loadVisibleBatch(db, batchId, viewer);
  const assetRows = (await db.query<AssetRow>(
    "SELECT * FROM shariah_research_batch_assets WHERE batch_id = $1", [batchId])).rows;
  const grouped = assetRows.some((a) => a.subject_asset_id !== null)
    ? { subjects: answerRows(assetRows).length, listings: assetRows.length } : undefined;
  const { rows } = await db.query<{ file_no: number; pack_text: string; pack_sha256: string; asset_count: number }>(
    "SELECT file_no, pack_text, pack_sha256, asset_count FROM shariah_research_batch_files WHERE batch_id = $1 ORDER BY file_no",
    [batchId]);
  const files = rows.map((r) => ({
    name: fileNameOf(batchId, Number(r.file_no)), text: r.pack_text, sha256: r.pack_sha256, assetCount: Number(r.asset_count),
  }));
  const zip = buildZip([
    { name: "READ_ME_FIRST.txt", data: readMeFirst(batchId, files, batchVenueOf(batch.venue), grouped) },
    { name: "AI_RESEARCH_INSTRUCTIONS.md", data: aiResearchInstructions(batchId) },
    { name: "RETURN_TEMPLATE.json", data: returnTemplate(batchId, fieldsOf(batch)) },
    ...files.map((f) => ({ name: f.name, data: f.text })),
  ], new Date(iso(batch.created_at)));
  return { name: `${batchId}.zip`, zip };
}

// ── importing a returned file into the draft ───────────────────────────────

export interface ImportedFileReport {
  fileName: string | null;
  fileNo: number | null;
  fileId: string | null;
  status: "ready" | "needs_attention";
  /** True when this exact file was already saved — nothing changed. */
  unchanged: boolean;
  legacy: boolean;
  notice: string | null;
  issues: BatchIssue[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Takes the batch envelope off; the rest is a V1 results document for the existing validator. */
export function splitEnvelope(raw: Record<string, unknown>): {
  batchId: unknown; fileId: unknown; hasEnvelope: boolean; v1: Record<string, unknown>;
} {
  const { batchId, fileId, ...v1 } = raw;
  return { batchId, fileId, hasEnvelope: batchId !== undefined || fileId !== undefined, v1 };
}

const ANSWER_QUESTION: Record<string, string> = {
  project: "What is this project or asset?",
  tokenFunction: "What does the token do?",
  rightsExposure: "What rights or economic exposure does it give?",
  coreActivities: "What are the project's core activities?",
  prohibitedEvidence: "Is there evidence of a prohibited category?",
  evidenceSufficiency: "Is the evidence sufficient?",
};
const DATE_EXAMPLE = "Use a date and time such as 2026-12-14T16:20:00Z.";

/**
 * The validator's technical sentence, rewritten for the person fixing the file
 * (or for the assistant they hand it back to). The field is kept in brackets
 * so the fix can be made exactly. Unknown messages pass through unchanged.
 */
export function plainValidationMessage(raw: string): string {
  const m = (re: RegExp) => re.exec(raw);
  let x: RegExpExecArray | null;
  if ((x = m(/^answers\.(\w+) (must be a string|must not be empty)$/))) {
    return `The answer to "${ANSWER_QUESTION[x[1]!] ?? x[1]}" is missing. Every one of the six policy questions needs an answer (field answers.${x[1]}).`;
  }
  if ((x = m(/^answers\.(\w+) exceeds (\d+) characters$/))) {
    return `The answer to "${ANSWER_QUESTION[x[1]!] ?? x[1]}" is longer than ${x[2]} characters (field answers.${x[1]}).`;
  }
  if (/^answers must be an object/.test(raw)) return "The six policy answers are missing (field answers).";
  if ((x = m(/^answers has an unrecognised field (".*")$/))) return `The answers include ${x[1]}, which the policy does not ask. Remove it.`;
  if ((x = m(/^evidence\[(\d+)\]\.url /))) return `Source ${Number(x[1]) + 1}: the link is not a valid web address; it must start with http:// or https:// (field evidence[${x[1]}].url).`;
  if ((x = m(/^evidence\[(\d+)\]\.retrievedAt cannot be in the future$/))) return `Source ${Number(x[1]) + 1}: the date it was read is in the future (field evidence[${x[1]}].retrievedAt).`;
  if ((x = m(/^evidence\[(\d+)\]\.retrievedAt /))) return `Source ${Number(x[1]) + 1}: the date it was read is missing or not a date. ${DATE_EXAMPLE} (field evidence[${x[1]}].retrievedAt)`;
  if ((x = m(/^evidence\[(\d+)\]\.(title|publisher|note) (must be a string|must not be empty)$/))) return `Source ${Number(x[1]) + 1}: the ${x[2]} is missing (field evidence[${x[1]}].${x[2]}).`;
  if ((x = m(/^evidence\[(\d+)\] must be an object$/))) return `Source ${Number(x[1]) + 1} is not in the expected form { url, title, publisher, retrievedAt, note }.`;
  if ((x = m(/^evidence\[(\d+)\] has an unrecognised field (".*")$/))) return `Source ${Number(x[1]) + 1} has an extra field ${x[2]}. Remove it.`;
  if ((x = m(/^unrecognised field (".*?") — /))) return `The result has a field the results format does not allow: ${x[1]}. Remove it.`;
  if ((x = m(/^unrecognised top-level field (".*")$/))) return `The file has a top-level field the results format does not allow: ${x[1]}. Remove it.`;
  if (/^assetId must be the numeric id/.test(raw)) return "The asset id is missing or is not the number given in the research file. Copy assetId exactly.";
  if (/^baseAsset must be the base symbol/.test(raw)) return "The ticker (baseAsset) is missing. Copy it exactly from the research file.";
  if ((x = m(/^classification must be ELIGIBLE, EXCLUDED or REVIEW, got (.*)$/))) return `The classification must be ELIGIBLE, EXCLUDED or REVIEW; the file says ${x[1]}.`;
  if ((x = m(/^prohibitedCategories contains (".*?"), which is not a/))) return `${x[1]} is not one of the policy's prohibited categories. Use only the categories listed in the research file.`;
  if (raw === "EXCLUDED requires at least one prohibited category") return "An Excluded result must name at least one prohibited category.";
  if (raw === "EXCLUDED requires at least one evidence entry") return "An Excluded result must cite at least one source.";
  if (/^ELIGIBLE requires at least one evidence entry/.test(raw)) return "An Eligible result must cite at least one source. Finding nothing wrong is not proof of eligibility.";
  if (raw === "ELIGIBLE cannot carry prohibited categories") return "An Eligible result cannot list prohibited categories. Choose Excluded or Needs review (REVIEW) instead.";
  if (/^reason (must be a string|must not be empty)$/.test(raw)) return "The reason for the classification is missing (field reason).";
  if (/^researchCompletedAt cannot be in the future$/.test(raw)) return "The time the research finished is in the future (field researchCompletedAt).";
  if (/^researchCompletedAt /.test(raw)) return `The time the research finished is missing or not a date. ${DATE_EXAMPLE} (field researchCompletedAt)`;
  if (raw === "results must be an array") return "The file has no list of results (field results).";
  if (/^results is empty/.test(raw)) return "The file's list of results is empty.";
  if ((x = m(/^results has (\d+) entries, more than the (\d+) allowed/))) return `The file has ${x[1]} results; one file holds at most ${x[2]}.`;
  if (/^duplicate result for assetId/.test(raw)) return "This asset is answered twice in the file. Answer each asset once.";
  if (raw === "the imported file must be a single JSON object") return "This file is not a single JSON object.";
  if ((x = m(/^unknown assetId (\d+)/))) return `Asset ${x[1]} is not known to Trading Scene. Copy assetId exactly from the research file.`;
  if ((x = m(/^baseAsset mismatch: assetId (\d+) is (\S+) in the registry, the file says (\S+)$/))) return `Ticker mismatch: asset ${x[1]} is ${x[2]}, but the file says ${x[3]}.`;
  if ((x = m(/^(\S+) is STALE and requires a FULL fresh screening: at least one evidence entry must have been retrieved at or after (\S+)\./))) {
    return `${x[1]} was relisted, so it needs completely fresh research: at least one source must have been read on or after ${plainTime(x[2]!)}. The earlier decision cannot simply be repeated.`;
  }
  return raw;
}

/** The validator's words, in a reader's terms where we know a clearer sentence. */
function plainIssue(issue: ReviewImportIssue): BatchIssue {
  let message = issue.message;
  if (/^policyVersion must be TS_SHARIAH_V1/.test(message)) {
    message = `This file was answered under a different policy (${message.replace(/^.*got /, "")}). This batch uses ${TS_SHARIAH_V1}.`;
  } else if (/^format must be/.test(message)) {
    message = `This is not a results file: its format is ${message.replace(/^.*got /, "")}, but a results file says "${REVIEW_RESULTS_FORMAT}".`;
  } else {
    message = plainValidationMessage(message);
  }
  return { assetId: issue.assetId, baseAsset: issue.baseAsset, message };
}

const plainTime = (at: string): string => at.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC");

/**
 * What changed for an asset after this batch was exported, read from the
 * registry (never the file). Either one makes the file's research older than
 * what the registry now knows, so it may not be published:
 *  - the ticker reappeared on Binance after being unavailable (any lifecycle —
 *    an UNSCREENED asset has no STALE record to show it), so it may be a
 *    different project;
 *  - a decision for the asset was published after the export, so approving
 *    this file would silently replace newer research with older research;
 *  - another batch's result for the asset was REJECTED after the export. A
 *    rejection publishes nothing, so it never moves `lastPublishedAt`; without
 *    this check an older parallel batch could publish over a newer review
 *    that an administrator had just turned down (SHARIAH-02 review F1).
 * `staleSince` is kept as a fallback for reactivations recorded before
 * `reactivated_at` existed.
 */
function changedSinceExport(
  results: ReadonlyArray<{ assetId: string; baseAsset: string }>,
  registry: ReadonlyMap<string, ImportRegistryAsset>,
  exportedAtRaw: unknown,
  rejections: ReadonlyMap<string, readonly OtherRejection[]> = new Map(),
): BatchIssue[] {
  const exportedAt = Date.parse(iso(exportedAtRaw));
  // At or after: the export time is truncated to the millisecond, so an event
  // in that same millisecond is treated as after it (refused, fail closed).
  const after = (at: string | null | undefined): boolean => !!at && Date.parse(at) >= exportedAt;
  const issues: BatchIssue[] = [];
  for (const r of results) {
    const asset = registry.get(r.assetId);
    if (!asset) continue; // reported by validateAgainstRegistry
    if (after(asset.reactivatedAt) || (asset.lifecycle === "STALE" && after(asset.staleSince))) {
      issues.push({ assetId: r.assetId, baseAsset: r.baseAsset,
        message: `${r.baseAsset} was relisted on ${asset.listingVenue ? venueName(asset.listingVenue) : "Binance"} after this file was exported, so it may now be a different project. Export it again in a new batch.` });
    } else if (after(asset.lastPublishedAt)) {
      issues.push({ assetId: r.assetId, baseAsset: r.baseAsset,
        message: `A newer decision for ${r.baseAsset} was published on ${plainTime(asset.lastPublishedAt!)}, after this file was exported. ` +
          "This file's research is older and cannot replace it. Export the asset again in a new batch if it needs another review." });
    } else {
      const newer = (rejections.get(r.assetId) ?? []).find((x) => after(x.decidedAt));
      if (newer) {
        issues.push({ assetId: r.assetId, baseAsset: r.baseAsset,
          message: `A newer review of ${r.baseAsset} was rejected on ${plainTime(newer.decidedAt)} in ${newer.batchId} by ${newer.decidedBy} ` +
            `("${newer.note}"), after this file was exported. This file's research is older and cannot replace that decision. ` +
            "Export the asset again in a new batch if it needs another review." });
      }
    }
  }
  return issues;
}

/** A rejection of this asset recorded in ANOTHER batch (newest first). */
export interface OtherRejection { batchId: string; decidedAt: string; decidedBy: string; note: string }

/**
 * Rejections of these assets recorded in other batches. Read after the
 * mapping locks are held (a rejection takes the same locks), so a rejection
 * committed before this point is always seen.
 */
async function rejectionsElsewhere(db: ShariahDbClient, assetIds: readonly string[], batchId: string | null,
  userId: string): Promise<Map<string, OtherRejection[]>> {
  const out = new Map<string, OtherRejection[]>();
  const ids = [...new Set(assetIds.filter((id) => /^[0-9]+$/.test(id)))];
  if (ids.length === 0) return out;
  const { rows } = await db.query<{ asset_id: string; batch_id: string; decided_at: unknown; decided_by: string; note: string | null }>(
    `SELECT asset_id, batch_id, decided_at, decided_by, note FROM shariah_research_decisions
      WHERE decision = 'rejected' AND batch_id IS DISTINCT FROM $2::text AND asset_id = ANY($1::bigint[])
        AND decided_by_user = $3
      ORDER BY decided_at DESC, decision_id DESC`, [ids, batchId, userId]);
  for (const r of rows) {
    const key = String(r.asset_id);
    out.set(key, [...(out.get(key) ?? []), { batchId: r.batch_id, decidedAt: iso(r.decided_at), decidedBy: r.decided_by, note: r.note ?? "" }]);
  }
  return out;
}

/**
 * The legacy single-file import (review-results/preview and /import) has no
 * batch export time, so the file is dated by its own `packGeneratedAt ??
 * researchCompletedAt`. A batch rejection of an asset at or after that date
 * refuses the file: older research cannot replace a newer rejection on this
 * path either (SHARIAH-02 review R2). A file with no usable date is treated as
 * older than every rejection. The import calls this after the mapping locks
 * (a rejection takes the same locks), inside the publishing transaction.
 */
export async function refuseOlderThanRejections(
  db: ShariahDbClient,
  parsed: Pick<ParsedReviewResults, "results" | "researchCompletedAt" | "packGeneratedAt">,
  /** OWNER17 SH-01 B1: only this account's own rejections count. */
  userId: string,
): Promise<void> {
  const fileDateRaw = parsed.packGeneratedAt ?? parsed.researchCompletedAt ?? null;
  const fileDate = fileDateRaw ? Date.parse(fileDateRaw) : Number.NaN;
  const rejections = await rejectionsElsewhere(db, parsed.results.map((r) => r.assetId), null, userId);
  const issues: ReviewImportIssue[] = [];
  parsed.results.forEach((r, index) => {
    const newer = (rejections.get(r.assetId) ?? [])
      .find((x) => Number.isNaN(fileDate) || Date.parse(x.decidedAt) >= fileDate);
    if (!newer) return;
    issues.push({ index, assetId: r.assetId, baseAsset: r.baseAsset,
      message: `A review of ${r.baseAsset} was rejected on ${plainTime(newer.decidedAt)} in ${newer.batchId} by ${newer.decidedBy} ` +
        `("${newer.note}"). This file's research is ${fileDateRaw ? `dated ${plainTime(fileDateRaw)}, which is not newer` : "undated, so it counts as older"}, ` +
        "so it cannot replace that decision. Nothing was published. Research the asset again in a new batch." });
  });
  if (issues.length > 0) throw new ShariahReviewImportError(issues);
}

async function inBatchTransaction<T>(db: ShariahDbClient, fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await fn();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

type ImportBatchFileInput = {
  batchId: string; viewer: BatchViewer; importedBy: string; document: unknown; fileName?: string | null; now?: Date;
};

export async function importBatchResultFile(db: ShariahDbClient, input: ImportBatchFileInput): Promise<ImportedFileReport> {
  return inBatchTransaction(db, () => importBatchResultFileWithin(db, input));
}

async function importBatchResultFileWithin(db: ShariahDbClient, input: ImportBatchFileInput): Promise<ImportedFileReport> {
  const batch = await loadVisibleBatch(db, input.batchId, input.viewer, true);
  const report = (over: Partial<ImportedFileReport>): ImportedFileReport => ({
    fileName: input.fileName ?? null, fileNo: null, fileId: null, status: "needs_attention",
    unchanged: false, legacy: false, notice: null, issues: [], ...over,
  });
  const docIssue = (message: string): BatchIssue[] => [{ assetId: null, baseAsset: null, message }];
  if (batch.status !== "open") {
    return report({ issues: docIssue(`Batch ${batch.batch_id} is closed; nothing was changed.`) });
  }
  if (!isRecord(input.document)) {
    return report({ issues: docIssue("This file is not a single JSON object. Upload the results document exactly as returned.") });
  }

  const files = (await db.query<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM shariah_research_batch_files WHERE batch_id = $1 ORDER BY file_no`, [batch.batch_id])).rows;
  const assets = (await db.query<AssetRow>(
    "SELECT * FROM shariah_research_batch_assets WHERE batch_id = $1", [batch.batch_id])).rows;
  const fileOfAsset = new Map(assets.map((a) => [String(a.asset_id), Number(a.file_no)]));
  // R20-07: a V2 file answers one result per research subject; V1, one per listing.
  const members = subjectMembersOf(assets);

  const envelope = splitEnvelope(input.document);
  let fileNo: number | null = null;
  let notice: string | null = null;
  if (envelope.hasEnvelope) {
    if (envelope.batchId !== batch.batch_id) {
      return report({ issues: docIssue(typeof envelope.batchId === "string"
        ? `This file belongs to batch ${envelope.batchId}, not ${batch.batch_id}. Import it into its own batch.`
        : `This file has no valid batchId; expected "${batch.batch_id}".`) });
    }
    const match = typeof envelope.fileId === "string"
      ? new RegExp(`^${batch.batch_id}-F([1-9]\\d*)$`).exec(envelope.fileId) : null;
    const no = match ? Number(match[1]) : NaN;
    if (!files.some((f) => Number(f.file_no) === no)) {
      return report({ issues: docIssue(`fileId ${JSON.stringify(envelope.fileId ?? null)} is not one of the ${files.length} files of batch ${batch.batch_id}.`) });
    }
    fileNo = no;
  }

  // The optional research fields come off first (they are not part of the
  // V1 contract); then the existing closed-schema validator, unchanged.
  const extra = stripAdditionalFields(envelope.v1, fieldsOf(batch));
  let parsed: ParsedReviewResults;
  try {
    parsed = parseReviewResults(extra.v1);
  } catch (error) {
    if (!(error instanceof ShariahReviewImportError)) throw error;
    return report({ fileNo, fileId: fileNo ? fileIdOf(batch.batch_id, fileNo) : null,
      legacy: !envelope.hasEnvelope, issues: await recordAttempt(db, batch.batch_id, fileNo,
        [...extra.issues.map(plainIssue), ...error.issues.map(plainIssue)], input.now) });
  }

  if (fileNo === null) {
    // V1 compatibility: no batch id, so match the file by its assets.
    const answered = new Set(parsed.results.map((r) => r.assetId));
    const candidate = files.find((f) => {
      const own = answerRows(assets.filter((a) => Number(a.file_no) === Number(f.file_no))).map((a) => String(a.asset_id));
      return own.length === answered.size && own.every((id) => answered.has(id));
    });
    if (!candidate) {
      return report({ legacy: true, issues: docIssue(
        `This older-format file has no batch id, and its assets do not match exactly one file of batch ${batch.batch_id}. ` +
        "Use the file's own batch, or re-export the assets.") });
    }
    // Without an envelope nothing binds the file to this export, so a results
    // file from an earlier pack with the same assets would match. Refuse one
    // whose pack (or, if it names none, whose research) predates the export.
    const startedAt = parsed.packGeneratedAt ?? parsed.researchCompletedAt;
    if (!(Date.parse(startedAt) >= Date.parse(iso(batch.created_at)))) {
      return report({ legacy: true, issues: docIssue(
        `This older-format file has no batch id, and its ${parsed.packGeneratedAt ? "pack was generated" : "research was completed"} ` +
        `on ${plainTime(new Date(Date.parse(startedAt)).toISOString())}, before batch ${batch.batch_id} was exported. ` +
        "It may be earlier research for the same assets. Use the batch's own files (they carry the batch id).") });
    }
    fileNo = Number(candidate.file_no);
    notice = `This file has no batch id; it was matched by its assets to ${fileIdOf(batch.batch_id, fileNo)}.`;
  }

  const file = files.find((f) => Number(f.file_no) === fileNo)!;
  const fileId = fileIdOf(batch.batch_id, fileNo);
  const own = assets.filter((a) => Number(a.file_no) === fileNo);
  if (!file.approved_at && own.every((a) => a.state === "rejected")) {
    return report({ fileNo, fileId, legacy: notice !== null, issues: docIssue(
      `Every asset in ${fileId} was already rejected, so nothing in it can be approved. ` +
      "To research these assets again, select them and export a new batch.") });
  }
  const rejectedHere = own.filter((a) => a.state === "rejected").map((a) => a.base_asset);
  const expected = new Map(answerRows(own).map((a) => [String(a.asset_id), a.base_asset]));
  const issues: BatchIssue[] = [...extra.issues.map(plainIssue)];
  for (const r of parsed.results) {
    const exportedAs = expected.get(r.assetId);
    const subjectKey = assets.find((a) => String(a.asset_id) === r.assetId)?.subject_asset_id;
    if (exportedAs === undefined && subjectKey !== null && subjectKey !== undefined && String(subjectKey) !== r.assetId) {
      // R20-07: a listing id where its subject's id belongs.
      issues.push({ assetId: r.assetId, baseAsset: r.baseAsset, message: `Asset ${r.assetId} is one listing of the research ` +
        `subject ${subjectKey} (${r.baseAsset}). Answer each subject once, using the subject's assetId ${subjectKey}.` });
    } else if (exportedAs === undefined) {
      const other = fileOfAsset.get(r.assetId);
      issues.push({ assetId: r.assetId, baseAsset: r.baseAsset, message: other !== undefined
        ? `${r.baseAsset} belongs to ${fileIdOf(batch.batch_id, other)}, not ${fileId}. Each asset is answered only in its own file.`
        : `${r.baseAsset} (asset ${r.assetId}) was not in this file. Do not add assets.` });
    } else if (exportedAs !== r.baseAsset) {
      issues.push({ assetId: r.assetId, baseAsset: r.baseAsset,
        message: `Ticker mismatch: asset ${r.assetId} was exported as ${exportedAs}, but the file says ${r.baseAsset}.` });
    }
  }
  const answered = new Set(parsed.results.map((r) => r.assetId));
  for (const [assetId, base] of expected) {
    if (!answered.has(assetId)) {
      issues.push({ assetId, baseAsset: base, message: `No answer for ${base}. Every asset in the file must be answered.` });
    }
  }

  // R20-07: from here each subject result is checked once per listing it
  // maps — identity, STALE evidence and "changed since export" are per exact
  // listing, exactly as for a V1 file.
  const perListing = members.size === 0 ? parsed
    : { ...parsed, results: expandSubjectResults(parsed.results, parsed.results, members).parsed };
  // The registry checks the existing import applies (identity, STALE evidence) …
  const registry = await loadImportRegistry(db, perListing.results.map((r) => r.assetId), input.viewer.userId);
  try {
    validateAgainstRegistry(perListing, registry);
  } catch (error) {
    if (!(error instanceof ShariahReviewImportError)) throw error;
    issues.push(...error.issues.map(plainIssue));
  }
  // … plus what changed since this export: relisted, or a newer decision
  // published. An approved file's own publications are newer than the export
  // by definition; it is answered below ("Already approved").
  if (!file.approved_at) {
    issues.push(...changedSinceExport(perListing.results, registry, batch.created_at,
      await rejectionsElsewhere(db, perListing.results.map((r) => r.assetId), batch.batch_id, batch.created_by_user)));
  }

  if (issues.length > 0) {
    return report({ fileNo, fileId, legacy: notice !== null, notice,
      issues: await recordAttempt(db, batch.batch_id, fileNo, issues, input.now) });
  }

  const text = JSON.stringify(input.document);
  const hash = sha256(text);
  if (file.approved_at) {
    return hash === file.result_sha256
      ? report({ fileNo, fileId, status: "ready", unchanged: true, legacy: notice !== null, notice: "Already approved — nothing changed." })
      : report({ fileNo, fileId, legacy: notice !== null, issues: docIssue(`${fileId} has already been approved; a different version cannot replace it.`) });
  }
  if (hash === file.result_sha256) {
    return report({ fileNo, fileId, status: "ready", unchanged: true, legacy: notice !== null,
      notice: notice ?? "Already saved — nothing changed." });
  }
  const replaced = file.result_text !== null;
  await db.query(
    `UPDATE shariah_research_batch_files
        SET result_text = $3, result_sha256 = $4, returned_at = $5, returned_by = $6,
            last_issues = NULL, last_attempt_at = $5
      WHERE batch_id = $1 AND file_no = $2 AND approved_at IS NULL`,
    [batch.batch_id, fileNo, text, hash, (input.now ?? new Date()).toISOString(), input.importedBy]);
  await db.query(
    "UPDATE shariah_research_batch_assets SET state = 'returned' WHERE batch_id = $1 AND file_no = $2 AND state = 'outstanding'",
    [batch.batch_id, fileNo]);
  return report({ fileNo, fileId, status: "ready", legacy: notice !== null,
    notice: [notice, replaced ? "This replaced the earlier upload of this file." : null,
      rejectedHere.length > 0 ? `${[...new Set(rejectedHere)].join(", ")} ${rejectedHere.length === 1 ? "was" : "were"} rejected earlier and stay rejected; this upload does not reopen ${rejectedHere.length === 1 ? "it" : "them"}.` : null,
    ].filter(Boolean).join(" ") || null });
}

async function recordAttempt(
  db: ShariahDbClient, batchId: string, fileNo: number | null, issues: BatchIssue[], now?: Date
): Promise<BatchIssue[]> {
  if (fileNo !== null) {
    await db.query(
      `UPDATE shariah_research_batch_files SET last_issues = $3::jsonb, last_attempt_at = $4
        WHERE batch_id = $1 AND file_no = $2 AND approved_at IS NULL`,
      [batchId, fileNo, JSON.stringify(issues.slice(0, 200)), (now ?? new Date()).toISOString()]);
  }
  return issues;
}

// ── the draft, for the approval screen ─────────────────────────────────────

/**
 * A stored (already validated) returned file: the V1 document, its parse, and
 * the extra fields by result. R20-07: in a V2 batch each subject result is
 * expanded to one result per mapped listing (`members`), so approval,
 * rejection and history stay per exact listing. The document is not
 * re-parsed after expansion (a file of up to 100 subjects may map more than
 * 100 listings); approval publishes it in parts the importer accepts.
 */
function draftDocument(resultText: string, researchFields: readonly string[], members: SubjectMembers = new Map()): {
  v1: Record<string, unknown>; parsed: ParsedReviewResults; extras: Array<AdditionalFields | null>;
} {
  const extra = stripAdditionalFields(splitEnvelope(JSON.parse(resultText) as Record<string, unknown>).v1, researchFields);
  const parsed = parseReviewResults(extra.v1);
  if (members.size === 0) return { v1: extra.v1, parsed, extras: extra.extras };
  const x = expandSubjectResults(extra.v1.results as unknown[], parsed.results, members);
  return {
    v1: { ...extra.v1, results: x.raw },
    parsed: { ...parsed, results: x.parsed },
    extras: x.sourceIndex.map((i) => extra.extras[i] ?? null),
  };
}

interface ListingRow { asset_id: string; subject_asset_id: string | null; base_asset: string; venue: string | null; quote_asset: string | null }

/** The batch's listings with their exact venue/pair, and its subject mapping (empty for V1). */
async function batchListings(db: ShariahDbClient, batchId: string): Promise<{
  members: Map<string, string[]>; listingOf: Map<string, { venue: string; pair: string }>;
}> {
  const { rows } = await db.query<ListingRow>(
    `SELECT ba.asset_id, ba.subject_asset_id, ba.base_asset, l.venue, l.quote_asset
       FROM shariah_research_batch_assets ba
       LEFT JOIN shariah_asset_listing_mappings l ON l.asset_id = ba.asset_id
      WHERE ba.batch_id = $1`, [batchId]);
  return {
    members: subjectMembersOf(rows),
    listingOf: new Map(rows.map((r) => [String(r.asset_id), r.venue
      ? { venue: venueName(r.venue), pair: `${r.base_asset}/${r.quote_asset}` }
      : { venue: venueName("BINANCE"), pair: `${r.base_asset}/${CATALOG_QUOTE}` }])),
  };
}

async function rejectedAssetIds(db: ShariahDbClient, batchId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ asset_id: string }>(
    "SELECT asset_id FROM shariah_research_batch_assets WHERE batch_id = $1 AND state = 'rejected'", [batchId]);
  return new Set(rows.map((r) => String(r.asset_id)));
}

/**
 * A content revision, not a credential: the ready files (in this exact order)
 * with the hash of each returned document, and which assets were rejected. A
 * reviewer's approval or rejection is accepted only against the revision they
 * were shown.
 */
function draftRevision(batchId: string, files: readonly FileRow[], rejected: ReadonlySet<string>): string {
  return sha256(JSON.stringify([batchId, TS_SHARIAH_V1,
    files.map((f) => [f.file_id, sha256(f.result_text!)]),
    [...rejected].sort((a, b) => Number(a) - Number(b))]));
}

/** Returned, not yet approved, and with at least one asset not rejected. */
async function readyDrafts(db: ShariahDbClient, batchId: string): Promise<FileRow[]> {
  return (await db.query<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM shariah_research_batch_files f
      WHERE f.batch_id = $1 AND f.result_text IS NOT NULL AND f.approved_at IS NULL
        AND EXISTS (SELECT 1 FROM shariah_research_batch_assets a
                     WHERE a.batch_id = f.batch_id AND a.file_no = f.file_no AND a.state <> 'rejected')
      ORDER BY f.file_no`, [batchId])).rows;
}

export async function getBatchDraft(db: ShariahDbClient, batchId: string, viewer: BatchViewer) {
  const batch = await loadVisibleBatch(db, batchId, viewer);
  const rows = batch.status === "open" ? await readyDrafts(db, batch.batch_id) : [];
  const rejected = await rejectedAssetIds(db, batch.batch_id);
  const { members, listingOf } = await batchListings(db, batch.batch_id);
  const subjectOf = new Map([...members].flatMap(([key, ids]) => ids.map((id) => [id, key] as const)));
  const docs = rows.map((f) => ({ f, d: draftDocument(f.result_text!, fieldsOf(batch), members) }));
  const elsewhere = await rejectionsElsewhere(db, docs.flatMap(({ d }) => d.parsed.results.map((r) => r.assetId)), batch.batch_id,
    batch.created_by_user);
  return {
    batchId: batch.batch_id,
    policyVersion: batch.policy_version,
    revision: draftRevision(batch.batch_id, rows, rejected),
    researchFields: fieldOptionsOf(batch),
    files: docs.map(({ f, d: { parsed, extras } }) => {
      return {
        fileNo: Number(f.file_no),
        fileId: f.file_id,
        researchCompletedAt: parsed.researchCompletedAt,
        // Rejected classifications are decided; only the ones still waiting are shown for approval.
        results: parsed.results.map((r, i) => ({ r, fields: extras[i] ?? null }))
          .filter(({ r }) => !rejected.has(r.assetId))
          .map(({ r, fields }) => ({
            assetId: r.assetId, baseAsset: r.baseAsset, classification: r.classification,
            // R20-07: the exact listing, and the research subject whose one result it carries.
            listing: listingOf.get(r.assetId) ?? null,
            subjectAssetId: subjectOf.get(r.assetId) ?? r.assetId,
            reason: r.reason, answers: r.answers, prohibitedCategories: r.prohibitedCategories,
            evidenceCount: r.evidence.length, evidence: r.evidence,
            unresolvedUncertainties: r.unresolvedUncertainties,
            requiresAcknowledgement: requiresUncertaintyAcknowledgement(r),
            additionalFields: fields,
            // Shown to the approver: earlier rejections of this asset in other
            // batches (a NEWER one already refuses the file; see changedSinceExport).
            rejectedElsewhere: (elsewhere.get(r.assetId) ?? []).map((x) => ({
              ...x,
              // The server's own rule (changedSinceExport): at or after the export blocks approval.
              blocks: Date.parse(x.decidedAt) >= Date.parse(iso(batch.created_at)),
            })),
          })),
      };
    }),
  };
}

/** Closes the batch once no file is still waiting (every file approved or wholly rejected). */
async function closeIfDecided(db: ShariahDbClient, batchId: string): Promise<"open" | "closed"> {
  const remaining = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM shariah_research_batch_files f
      WHERE f.batch_id = $1 AND f.approved_at IS NULL
        AND EXISTS (SELECT 1 FROM shariah_research_batch_assets a
                     WHERE a.batch_id = f.batch_id AND a.file_no = f.file_no AND a.state <> 'rejected')`, [batchId]);
  if (Number(remaining.rows[0]?.n ?? 1) === 0) {
    await db.query("UPDATE shariah_research_batches SET status = 'closed' WHERE batch_id = $1", [batchId]);
    return "closed";
  }
  return "open";
}

async function recordDecision(db: ShariahDbClient, d: {
  batchId: string; fileNo: number; assetId: string; baseAsset: string; decision: "approved" | "rejected";
  classification: Classification; decidedBy: string; decidedByUser: string; revision: string;
  resultSha256: string; publicationId: string | null; note: string | null;
}): Promise<void> {
  await db.query(
    `INSERT INTO shariah_research_decisions
       (batch_id, file_no, asset_id, base_asset, decision, classification, decided_by, decided_by_user,
        draft_revision, result_sha256, publication_id, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [d.batchId, d.fileNo, d.assetId, d.baseAsset, d.decision, d.classification, d.decidedBy, d.decidedByUser,
      d.revision, d.resultSha256, d.publicationId, d.note]);
}

// ── approval: the existing publication path, file by file ──────────────────

export interface ApprovedFileOutcome {
  fileNo: number;
  fileId: string;
  ok: boolean;
  summary?: ReviewImportSummary;
  error?: string;
  issues?: ReviewImportIssue[];
}

/** Approval serializes against uploads, other approvals and batch closure.
 * Savepoints retain per-file outcomes while the batch lock stays held through commit.
 * Rejected assets are left out of the published document; everything else in
 * an approved file is published exactly as reviewed.
 */
export async function approveBatch(db: ShariahDbClient, input: {
  batchId: string; viewer: BatchViewer; publishedBy: string; revision: string;
  fileNos?: readonly number[]; acknowledgedAssetIds: readonly string[]; now?: Date;
}): Promise<{ batchId: string; outcomes: ApprovedFileOutcome[]; status: "open" | "closed" }> {
  return inBatchTransaction(db, async () => {
    const batch = await loadVisibleBatch(db, input.batchId, input.viewer, true);
    if (batch.status !== "open") throw new ResearchBatchError(`Batch ${batch.batch_id} is closed.`, 409);
    const rows = await readyDrafts(db, batch.batch_id);
    const rejected = await rejectedAssetIds(db, batch.batch_id);
    if (draftRevision(batch.batch_id, rows, rejected) !== input.revision) {
      throw new ResearchBatchError("The results changed after review. Review the current drafts before approving.", 409);
    }
    const chosen = input.fileNos ? rows.filter((f) => input.fileNos!.includes(Number(f.file_no))) : rows;
    if (input.fileNos && chosen.length !== input.fileNos.length) {
      throw new ResearchBatchError("A selected file is not in the reviewed draft.", 409);
    }
    if (chosen.length === 0) throw new ResearchBatchError("There is no returned file ready to approve.", 400);

    const { members } = await batchListings(db, batch.batch_id);
    const docs = chosen.map((f) => {
      const d = draftDocument(f.result_text!, fieldsOf(batch), members);
      const keep = d.parsed.results.map((r) => !rejected.has(r.assetId));
      const rawResults = d.v1.results as unknown[];
      return {
        file: f,
        results: d.parsed.results.filter((_, i) => keep[i]),
        document: { ...d.v1, results: rawResults.filter((_, i) => keep[i]) },
      };
    });
    const needing = new Set(docs.flatMap((d) => d.results.filter(requiresUncertaintyAcknowledgement).map((r) => r.assetId)));
    const surplus = input.acknowledgedAssetIds.filter((id) => !needing.has(id));
    if (surplus.length > 0) {
      throw new ResearchBatchError(
        `Acknowledged asset(s) ${surplus.join(", ")} do not need an acknowledgement in the files being approved.`, 400);
    }
    const acknowledged = new Set(input.acknowledgedAssetIds);

    await lockImportMappings(db, docs.flatMap((d) => d.results.map((r) => r.assetId)));
    // Under the mapping locks a rejection also takes, so none can slip in between.
    const rejections = await rejectionsElsewhere(db, docs.flatMap((d) => d.results.map((r) => r.assetId)), batch.batch_id,
      input.viewer.userId);
    const outcomes: ApprovedFileOutcome[] = [];
    for (const { file, results, document } of docs) {
      const fileNo = Number(file.file_no);
      const fileId = fileIdOf(batch.batch_id, fileNo);
      const acks = results.filter(requiresUncertaintyAcknowledgement).map((r) => r.assetId)
        .filter((id) => acknowledged.has(id));
      const at = (input.now ?? new Date()).toISOString();
      await db.query("SAVEPOINT approve_file");
      try {
        // R20-07: a V2 file's subjects may map more listings than one import
        // carries; it is published in parts, all inside this file's savepoint.
        const parts: ReviewImportSummary[] = [];
        const raw = document.results as unknown[];
        for (let at = 0; at < raw.length; at += MAX_REVIEW_BATCH_SIZE) {
          const part = raw.slice(at, at + MAX_REVIEW_BATCH_SIZE);
          const partIds = new Set(results.slice(at, at + MAX_REVIEW_BATCH_SIZE).map((r) => r.assetId));
          parts.push(await importShariahReviewResultsWithin(db, {
            document: { ...document, results: part },
            publishedBy: input.publishedBy,
            ownerUserId: input.viewer.userId,
            acknowledgedAssetIds: acks.filter((id) => partIds.has(id)),
            checkReviewedRegistry: (registry) => {
              // Re-checked under the mapping locks: a relisting, another
              // publication or another batch's rejection may have happened
              // after the draft was uploaded.
              const changed = changedSinceExport(results, registry, batch.created_at, rejections);
              if (changed.length > 0) throw new ShariahPublicationError(changed.map((i) => i.message).join(" "));
            },
          }));
        }
        const summary = mergeSummaries(parts);
        await db.query(
          `UPDATE shariah_research_batch_files SET approved_at = $3, approved_by = $4
            WHERE batch_id = $1 AND file_no = $2`,
          [batch.batch_id, fileNo, at, input.publishedBy]);
        await db.query(
          "UPDATE shariah_research_batch_assets SET state = 'approved' WHERE batch_id = $1 AND file_no = $2 AND state <> 'rejected'",
          [batch.batch_id, fileNo]);
        for (const o of summary.outcomes) {
          await recordDecision(db, {
            batchId: batch.batch_id, fileNo, assetId: o.assetId, baseAsset: o.baseAsset, decision: "approved",
            classification: o.classification, decidedBy: input.publishedBy, decidedByUser: input.viewer.userId,
            revision: input.revision, resultSha256: file.result_sha256!, publicationId: o.publicationId, note: null,
          });
        }
        await db.query("RELEASE SAVEPOINT approve_file");
        outcomes.push({ fileNo, fileId, ok: true, summary });
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT approve_file");
        await db.query("RELEASE SAVEPOINT approve_file");
        if (error instanceof ShariahReviewImportError) {
          outcomes.push({ fileNo, fileId, ok: false, error: error.message, issues: error.issues });
        } else if (error instanceof ShariahPublicationError) {
          outcomes.push({ fileNo, fileId, ok: false, error: error.message });
        } else {
          throw error;
        }
      }
    }
    return { batchId: batch.batch_id, outcomes, status: await closeIfDecided(db, batch.batch_id) };
  });
}

function mergeSummaries(parts: readonly ReviewImportSummary[]): ReviewImportSummary {
  if (parts.length === 1) return parts[0]!;
  const counts = { ELIGIBLE: 0, EXCLUDED: 0, REVIEW: 0 };
  for (const p of parts) for (const k of Object.keys(counts) as Array<keyof typeof counts>) counts[k] += p.counts[k];
  return {
    ...parts[0]!,
    importedCount: parts.reduce((n, p) => n + p.importedCount, 0),
    counts,
    outcomes: parts.flatMap((p) => p.outcomes),
  };
}

// ── rejection: decline to publish a returned classification ────────────────

export const MAX_REJECTION_NOTE = 1000;

/**
 * Records that an administrator declined to publish the returned
 * classification for these assets. Nothing is published and no status
 * changes: the asset keeps whatever decision it had (or stays not researched,
 * which is REVIEW — BUY refused while Shariah Mode is on). The asset is no
 * longer "out" for research, so it can be exported again in a new batch.
 * Bound to the reviewed draft revision exactly like approval.
 */
export async function rejectBatchResults(db: ShariahDbClient, input: {
  batchId: string; viewer: BatchViewer; decidedBy: string; revision: string;
  assetIds: readonly string[]; note: string;
}): Promise<{ batchId: string; rejected: Array<{ assetId: string; baseAsset: string; fileId: string }>; status: "open" | "closed" }> {
  const note = input.note.trim();
  if (note.length === 0) {
    throw new ResearchBatchError("Say why you are rejecting these classifications. The note is kept in the decision history.", 400);
  }
  if (note.length > MAX_REJECTION_NOTE) {
    throw new ResearchBatchError(`Keep the note to ${MAX_REJECTION_NOTE} characters or fewer.`, 400);
  }
  const ids = [...new Set(input.assetIds)];
  if (ids.length === 0) throw new ResearchBatchError("Choose at least one classification to reject.", 400);
  return inBatchTransaction(db, async () => {
    const batch = await loadVisibleBatch(db, input.batchId, input.viewer, true);
    if (batch.status !== "open") throw new ResearchBatchError(`Batch ${batch.batch_id} is closed.`, 409);
    const rows = await readyDrafts(db, batch.batch_id);
    const rejected = await rejectedAssetIds(db, batch.batch_id);
    if (draftRevision(batch.batch_id, rows, rejected) !== input.revision) {
      throw new ResearchBatchError("The results changed after review. Review the current drafts before rejecting.", 409);
    }
    const waiting = new Map<string, { file: FileRow; result: ParsedReviewResults["results"][number] }>();
    const { members } = await batchListings(db, batch.batch_id);
    for (const f of rows) {
      for (const r of draftDocument(f.result_text!, fieldsOf(batch), members).parsed.results) {
        if (!rejected.has(r.assetId)) waiting.set(r.assetId, { file: f, result: r });
      }
    }
    const unknown = ids.filter((id) => !waiting.has(id));
    if (unknown.length > 0) {
      throw new ResearchBatchError(
        `Asset(s) ${unknown.join(", ")} are not waiting for approval in the reviewed results, so nothing was rejected.`, 409);
    }
    // The same per-asset locks as approval and publication, so a rejection and
    // another batch's approval of the same asset are ordered, never interleaved.
    await lockImportMappings(db, ids);
    const out: Array<{ assetId: string; baseAsset: string; fileId: string }> = [];
    for (const id of ids) {
      const { file, result } = waiting.get(id)!;
      await db.query(
        "UPDATE shariah_research_batch_assets SET state = 'rejected' WHERE batch_id = $1 AND asset_id = $2",
        [batch.batch_id, id]);
      await recordDecision(db, {
        batchId: batch.batch_id, fileNo: Number(file.file_no), assetId: id, baseAsset: result.baseAsset,
        decision: "rejected", classification: result.classification, decidedBy: input.decidedBy,
        decidedByUser: input.viewer.userId, revision: input.revision, resultSha256: file.result_sha256!,
        publicationId: null, note,
      });
      out.push({ assetId: id, baseAsset: result.baseAsset, fileId: file.file_id });
    }
    return { batchId: batch.batch_id, rejected: out, status: await closeIfDecided(db, batch.batch_id) };
  });
}

// ── the decision history ───────────────────────────────────────────────────

export interface ResearchDecision {
  decisionId: string;
  batchId: string;
  fileId: string;
  assetId: string;
  baseAsset: string;
  decision: "approved" | "rejected";
  classification: Classification;
  decidedBy: string;
  decidedAt: string;
  revision: string;
  resultSha256: string;
  publicationId: string | null;
  note: string | null;
  /**
   * OWNER17 SH-01 B1 (slice A residual): the EXACT listing decided — venue,
   * pair and quote — so a Coinbase SOL-USD decision never reads as "SOL".
   */
  listing: { venue: string; pair: string; quoteAsset: string };
}

/**
 * Every approval and rejection made through research batches, newest first
 * (append-only table). Publications made another way (the legacy single-file
 * import, a typed decision) are in `shariah_publications` only, and the page
 * says so. Each account sees only the decisions on its own batches, with its
 * own recorded identity (OWNER17:ACCT-B: no other account's rows are read).
 */
export async function listDecisions(db: ShariahDbClient, viewer: BatchViewer, options: { batchId?: string | null } = {}):
  Promise<ResearchDecision[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  // OWNER17 SH-01 B1: this account's own batches only, for every role.
  params.push(viewer.userId); where.push(`b.created_by_user = $${params.length}`);
  if (options.batchId) {
    if (!BATCH_ID_PATTERN.test(options.batchId)) return [];
    params.push(options.batchId); where.push(`d.batch_id = $${params.length}`);
  }
  const { rows } = await db.query<{
    decision_id: string; batch_id: string; file_no: number; asset_id: string; base_asset: string;
    decision: "approved" | "rejected"; classification: Classification; decided_by: string; decided_at: unknown;
    draft_revision: string; result_sha256: string; publication_id: string | null; note: string | null;
    listing_venue: string | null; listing_quote: string | null;
  }>(
    `SELECT d.*, l.venue AS listing_venue, l.quote_asset AS listing_quote
       FROM shariah_research_decisions d JOIN shariah_research_batches b ON b.batch_id = d.batch_id
       LEFT JOIN shariah_asset_listing_mappings l ON l.asset_id = d.asset_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY d.decided_at DESC, d.decision_id DESC LIMIT 500`, params);
  return rows.map((r) => ({
    decisionId: String(r.decision_id),
    batchId: r.batch_id,
    fileId: fileIdOf(r.batch_id, Number(r.file_no)),
    assetId: String(r.asset_id),
    baseAsset: r.base_asset,
    decision: r.decision,
    classification: r.classification,
    decidedBy: r.decided_by,
    decidedAt: iso(r.decided_at),
    revision: r.draft_revision,
    resultSha256: r.result_sha256,
    publicationId: r.publication_id === null ? null : String(r.publication_id),
    note: r.note,
    listing: r.listing_venue
      ? { venue: venueName(r.listing_venue), pair: `${r.base_asset}/${r.listing_quote}`, quoteAsset: r.listing_quote! }
      : { venue: venueName("BINANCE"), pair: `${r.base_asset}/${CATALOG_QUOTE}`, quoteAsset: CATALOG_QUOTE },
  }));
}

/** Stop waiting for a batch: its unreturned assets become selectable as "Not yet exported" again. */
export async function closeBatch(db: ShariahDbClient, batchId: string, viewer: BatchViewer): Promise<void> {
  await loadVisibleBatch(db, batchId, viewer);
  await db.query("UPDATE shariah_research_batches SET status = 'closed' WHERE batch_id = $1", [batchId]);
}

// ── the selection list ─────────────────────────────────────────────────────

/**
 * Every (open-batch) assignment the viewer may see, by registry asset id —
 * never by ticker (OWNER17 SH-01): a Coinbase SOL-USD batch is not the
 * Binance SOL asset being out.
 */
export async function openAssignments(db: ShariahDbClient, viewer: BatchViewer):
  Promise<Map<string, { batchId: string; fileNo: number; state: string }>> {
  // OWNER17 SH-01 B1: this account's own open batches only, for every role.
  const { rows } = await db.query<{ base_asset: string; batch_id: string; file_no: number; state: string }>(
    `SELECT ba.asset_id::text AS base_asset, ba.batch_id, ba.file_no, ba.state
       FROM shariah_research_batch_assets ba JOIN shariah_research_batches b ON b.batch_id = ba.batch_id
      WHERE b.status = 'open' AND ba.state NOT IN ('approved', 'rejected') AND b.created_by_user = $1
      ORDER BY b.created_at DESC`, [viewer.userId]);
  const out = new Map<string, { batchId: string; fileNo: number; state: string }>();
  for (const r of rows) if (!out.has(r.base_asset)) out.set(r.base_asset, { batchId: r.batch_id, fileNo: Number(r.file_no), state: r.state });
  return out;
}

/**
 * Pairs that must stay "supported" for the registry sync because they were
 * selected for research or have a published decision (by any path: batch,
 * legacy import or typed). Without this, the next sync would mark such an
 * asset unavailable merely because it is not on a chart — the gate would then
 * refuse its BUY as if it were delisted — and a later re-appearance would
 * force its published decision to STALE, undoing approved work.
 *
 * This never keeps a delisted pair available: the sync still admits only
 * pairs Binance currently lists as TRADING (`qualifyingBaseAssets`).
 */
export async function researchSelectedSymbols(db: ShariahDbClient): Promise<string[]> {
  const { rows } = await db.query<{ symbol: string }>(
    `SELECT m.base_asset || '${CATALOG_QUOTE}' AS symbol
       FROM shariah_asset_binance_mappings m
      WHERE EXISTS (SELECT 1 FROM shariah_research_batch_assets ba WHERE ba.asset_id = m.asset_id)
         OR EXISTS (SELECT 1 FROM shariah_publications p WHERE p.asset_id = m.asset_id)`);
  return rows.map((r) => r.symbol);
}
