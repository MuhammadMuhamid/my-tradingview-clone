/**
 * `TS_SHARIAH_REVIEW_RESULTS_V1` — the strict import boundary for a research
 * file produced OUTSIDE this system (the operator's own ChatGPT session, from
 * a `TS_SHARIAH_REVIEW_PACK_V1` pack) and handed back as JSON.
 *
 * The file is data from an untrusted-by-construction source: a language model
 * that may hallucinate an asset, invent a category, restate an old decision, or
 * emit a field nobody asked for. Three rules follow, and all three are enforced
 * here rather than trusted:
 *
 * 1. STRICT, CLOSED SCHEMA. Every object rejects keys it does not define. There
 *    is deliberately no `evidenceIds`, no `publicationId`, no `reconfirm` and no
 *    `lifecycle` field, so the file has NO vocabulary for reusing prior evidence
 *    or re-asserting a prior decision — an unrecognised key is an error, not a
 *    silently ignored extra. Nothing in the document names a database row to
 *    mutate; the only identity it can carry is `assetId`, which must already
 *    exist in the registry and must agree with `baseAsset`.
 * 2. STALE MEANS RE-SCREENED, NOT RECONFIRMED. A STALE asset's prior decision
 *    was withdrawn at `staleSince`. Every result for a STALE asset must cite at
 *    least one evidence entry RETRIEVED AT OR AFTER that instant, whatever the
 *    classification. Pasting back last year's research therefore fails, and
 *    there is no other route to SCREENED.
 * 3. THE DECISION IS NOT WRITTEN HERE. Validation produces an ordinary
 *    `PublishShariahDecisionInput` per result, and publication.ts — the single
 *    publication authority — applies its own completeness gate and appends its
 *    own immutable history. This module has no INSERT of its own except the
 *    evidence rows the results themselves supply.
 *
 * And one rule about the APPROVAL rather than the file: an ELIGIBLE result
 * that lists unresolved uncertainties publishes only if the operator's import
 * request acknowledges that asset by id (`assertUncertaintiesAcknowledged`).
 * The batch approval is one click; this keeps it from being one click over a
 * conflict nobody saw.
 *
 * Content is stored and displayed as TEXT. Nothing here evaluates, fetches or
 * executes anything the document contains.
 */
import {
  PROHIBITED_CATEGORIES, TS_SHARIAH_V1,
  isClassification, isProhibitedCategory,
  type Classification, type PolicyVersion,
} from "./policy";
import { REVIEW_RESULTS_FORMAT, MAX_REVIEW_BATCH_SIZE } from "./reviewPack";
import {
  publishShariahDecisionWithin, type PublishedShariahDecision,
} from "./publication";
import type { ShariahDbClient } from "./sync";

/** Evidence notes one account may hold in total (POST /evidence, decision-file adopt, review import). */
export const MAX_EVIDENCE_PER_ACCOUNT = 5000;

/** How many more evidence notes this account may store, read on the caller's (transaction) connection. */
export async function evidenceRoomWithin(db: ShariahDbClient, userId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM shariah_evidence WHERE created_by_user = $1::uuid", [userId]);
  return Math.max(0, MAX_EVIDENCE_PER_ACCOUNT - (rows[0]?.n ?? 0));
}

export function evidenceCapMessage(adding: number): string {
  return `This would add ${adding} evidence notes, more than your account has room for: one account can keep at most `
    + `${MAX_EVIDENCE_PER_ACCOUNT}. These notes and their decisions were not stored.`;
}

/** A rejected import. Carries every problem found, so one round trip fixes the file. */
export class ShariahReviewImportError extends Error {
  readonly issues: ReviewImportIssue[];
  constructor(issues: ReviewImportIssue[]) {
    super(issues.length === 1
      ? issues[0]!.message
      : `${issues.length} problems in the imported review results`);
    this.name = "ShariahReviewImportError";
    this.issues = issues;
  }
}

export interface ReviewImportIssue {
  /** Index in `results`, or null for a document-level problem. */
  index: number | null;
  assetId: string | null;
  baseAsset: string | null;
  message: string;
  /**
   * The field the problem is about, when it is one the operator has to act on
   * rather than the file as a whole (an unacknowledged
   * `unresolvedUncertainties`, a bad `acknowledgedAssetIds`). Optional: most
   * issues already name their field in the message, and this is not a schema
   * path.
   */
  field?: string;
}

/** The six answers, matching `TS_SHARIAH_V1_RESEARCH_QUESTIONS` one-for-one. */
export const ANSWER_KEYS = [
  "project", "tokenFunction", "rightsExposure",
  "coreActivities", "prohibitedEvidence", "evidenceSufficiency",
] as const;
export type AnswerKey = (typeof ANSWER_KEYS)[number];

const RESULT_KEYS = new Set([
  "assetId", "baseAsset", "policyVersion", "classification", "answers",
  "reason", "prohibitedCategories", "evidence", "unresolvedUncertainties",
]);
const EVIDENCE_KEYS = new Set(["url", "title", "publisher", "retrievedAt", "note"]);
const DOCUMENT_KEYS = new Set(["format", "policyVersion", "researchCompletedAt", "packGeneratedAt", "results"]);

/** Bounded so a pasted multi-megabyte file cannot become a long transaction. */
const MAX_TEXT = 4000;
const MAX_EVIDENCE_PER_RESULT = 20;
const MAX_UNCERTAINTIES = 20;

export interface ImportedEvidence {
  url: string;
  title: string;
  publisher: string;
  retrievedAt: string;
  note: string;
}

export interface ImportedResult {
  assetId: string;
  baseAsset: string;
  policyVersion: PolicyVersion;
  classification: Classification;
  answers: Record<AnswerKey, string>;
  reason: string;
  prohibitedCategories: string[];
  evidence: ImportedEvidence[];
  unresolvedUncertainties: string[];
}

export interface ParsedReviewResults {
  policyVersion: PolicyVersion;
  researchCompletedAt: string;
  /**
   * The `generatedAt` of the pack the researcher says they worked from, when
   * the file echoes it. Reported, never trusted: it lets the console warn that
   * a file answers a different pack than the one just downloaded, and it gates
   * nothing — the registry checks below are the authority.
   */
  packGeneratedAt: string | null;
  results: ImportedResult[];
}

/** Registry facts a result is checked against. Read from the database, never from the file. */
export interface ImportRegistryAsset {
  assetId: string;
  baseAsset: string;
  lifecycle: "SCREENED" | "UNSCREENED" | "STALE";
  binanceAvailable: boolean;
  /** For a STALE asset, when the prior decision was withdrawn. Evidence must be at/after it. */
  staleSince: string | null;
  /** When the Binance listing last reappeared after being unavailable (any lifecycle). */
  reactivatedAt: string | null;
  /** The newest publication for the asset, from the immutable history. */
  lastPublishedAt: string | null;
  /**
   * OWNER17 SH-01: the registry venue of a non-Binance spot listing identity
   * (COINBASE, KRAKEN, …); absent for a Binance Spot USDT asset.
   */
  listingVenue?: string;
}

// ── primitive readers ───────────────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function unknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(value).filter((k) => !allowed.has(k));
}

function text(value: unknown, field: string, issues: string[]): string {
  if (typeof value !== "string") {
    issues.push(`${field} must be a string`);
    return "";
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) issues.push(`${field} must not be empty`);
  if (trimmed.length > MAX_TEXT) issues.push(`${field} exceeds ${MAX_TEXT} characters`);
  return trimmed;
}

/**
 * Only absolute http/https URLs are accepted as evidence.
 *
 * This is a storage guard, not a fetch guard: nothing in Trading Scene ever
 * requests these URLs. It exists so a `javascript:`, `data:` or `file:` string
 * can never be recorded as a citation and later rendered as a link.
 */
function evidenceUrl(value: unknown, field: string, issues: string[]): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length === 0) {
    issues.push(`${field} must be a URL`);
    return "";
  }
  if (raw.length > MAX_TEXT) {
    issues.push(`${field} exceeds ${MAX_TEXT} characters`);
    return raw.slice(0, MAX_TEXT);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    issues.push(`${field} is not a valid absolute URL: ${JSON.stringify(raw)}`);
    return raw;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    issues.push(`${field} must be http(s), got ${JSON.stringify(parsed.protocol)}`);
  }
  if (!parsed.hostname) issues.push(`${field} has no host`);
  return raw;
}

function timestamp(value: unknown, field: string, issues: string[]): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${field} must be an ISO-8601 timestamp`);
    return "";
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) {
    issues.push(`${field} is not a valid timestamp: ${JSON.stringify(value)}`);
    return "";
  }
  if (ms > Date.now() + 60_000) issues.push(`${field} cannot be in the future`);
  return new Date(ms).toISOString();
}

// ── structural validation (no database) ─────────────────────────────────────

function parseEvidence(raw: unknown, label: string, issues: string[]): ImportedEvidence {
  if (!isRecord(raw)) {
    issues.push(`${label} must be an object`);
    return { url: "", title: "", publisher: "", retrievedAt: "", note: "" };
  }
  for (const key of unknownKeys(raw, EVIDENCE_KEYS)) {
    issues.push(`${label} has an unrecognised field ${JSON.stringify(key)}`);
  }
  return {
    url: evidenceUrl(raw.url, `${label}.url`, issues),
    title: text(raw.title, `${label}.title`, issues),
    publisher: text(raw.publisher, `${label}.publisher`, issues),
    retrievedAt: timestamp(raw.retrievedAt, `${label}.retrievedAt`, issues),
    note: text(raw.note, `${label}.note`, issues),
  };
}

function parseAnswers(raw: unknown, issues: string[]): Record<AnswerKey, string> {
  const answers = {} as Record<AnswerKey, string>;
  if (!isRecord(raw)) {
    issues.push("answers must be an object with one answer per policy question");
    for (const key of ANSWER_KEYS) answers[key] = "";
    return answers;
  }
  for (const key of unknownKeys(raw, new Set<string>(ANSWER_KEYS))) {
    issues.push(`answers has an unrecognised field ${JSON.stringify(key)}`);
  }
  for (const key of ANSWER_KEYS) {
    answers[key] = text(raw[key], `answers.${key}`, issues);
  }
  return answers;
}

function parseResult(raw: unknown, issues: string[]): ImportedResult {
  const blank: ImportedResult = {
    assetId: "", baseAsset: "", policyVersion: TS_SHARIAH_V1, classification: "REVIEW",
    answers: parseAnswers(undefined, []), reason: "", prohibitedCategories: [],
    evidence: [], unresolvedUncertainties: [],
  };
  if (!isRecord(raw)) {
    issues.push("each entry in results must be an object");
    return blank;
  }
  for (const key of unknownKeys(raw, RESULT_KEYS)) {
    issues.push(`unrecognised field ${JSON.stringify(key)} — this contract has no such field, ` +
      "and no field of any name can reuse prior evidence or re-assert a prior decision");
  }

  const assetId = typeof raw.assetId === "string" || typeof raw.assetId === "number"
    ? String(raw.assetId).trim() : "";
  if (!/^[0-9]+$/.test(assetId)) {
    issues.push(`assetId must be the numeric id copied from the review pack, got ${JSON.stringify(raw.assetId)}`);
  }

  const baseAsset = typeof raw.baseAsset === "string" ? raw.baseAsset.trim().toUpperCase() : "";
  if (baseAsset.length === 0) issues.push("baseAsset must be the base symbol copied from the review pack");

  if (raw.policyVersion !== TS_SHARIAH_V1) {
    issues.push(`policyVersion must be ${TS_SHARIAH_V1}, got ${JSON.stringify(raw.policyVersion)}`);
  }

  const classificationRaw = typeof raw.classification === "string" ? raw.classification.trim() : "";
  if (!isClassification(classificationRaw)) {
    issues.push(`classification must be ELIGIBLE, EXCLUDED or REVIEW, got ${JSON.stringify(raw.classification)}`);
  }
  const classification = (isClassification(classificationRaw) ? classificationRaw : "REVIEW") as Classification;

  const answers = parseAnswers(raw.answers, issues);
  const reason = text(raw.reason, "reason", issues);

  const categories: string[] = [];
  if (raw.prohibitedCategories !== undefined) {
    if (!Array.isArray(raw.prohibitedCategories)) {
      issues.push("prohibitedCategories must be an array");
    } else {
      for (const category of raw.prohibitedCategories) {
        const value = typeof category === "string" ? category.trim() : "";
        if (!isProhibitedCategory(value)) {
          issues.push(`prohibitedCategories contains ${JSON.stringify(category)}, which is not a ` +
            `TS_SHARIAH_V1 category. The fixed list is: ${PROHIBITED_CATEGORIES.join(", ")}`);
          continue;
        }
        if (!categories.includes(value)) categories.push(value);
      }
    }
  }

  const evidence: ImportedEvidence[] = [];
  if (raw.evidence !== undefined) {
    if (!Array.isArray(raw.evidence)) {
      issues.push("evidence must be an array");
    } else if (raw.evidence.length > MAX_EVIDENCE_PER_RESULT) {
      issues.push(`evidence has ${raw.evidence.length} entries, more than the ${MAX_EVIDENCE_PER_RESULT} allowed`);
    } else {
      raw.evidence.forEach((entry, i) => evidence.push(parseEvidence(entry, `evidence[${i}]`, issues)));
    }
  }

  const uncertainties: string[] = [];
  if (raw.unresolvedUncertainties !== undefined) {
    if (!Array.isArray(raw.unresolvedUncertainties)) {
      issues.push("unresolvedUncertainties must be an array of strings");
    } else if (raw.unresolvedUncertainties.length > MAX_UNCERTAINTIES) {
      issues.push(`unresolvedUncertainties has more than the ${MAX_UNCERTAINTIES} allowed entries`);
    } else {
      raw.unresolvedUncertainties.forEach((entry, i) =>
        uncertainties.push(text(entry, `unresolvedUncertainties[${i}]`, issues)));
    }
  }

  // The publication authority applies these too; stating them here means the
  // operator sees every problem in the file at once instead of one per attempt.
  if (classification === "EXCLUDED") {
    if (categories.length === 0) issues.push("EXCLUDED requires at least one prohibited category");
    if (evidence.length === 0) issues.push("EXCLUDED requires at least one evidence entry");
  }
  if (classification === "ELIGIBLE") {
    if (evidence.length === 0) {
      issues.push("ELIGIBLE requires at least one evidence entry — absence of evidence is not proof of eligibility");
    }
    if (categories.length > 0) issues.push("ELIGIBLE cannot carry prohibited categories");
  }

  return { assetId, baseAsset, policyVersion: TS_SHARIAH_V1, classification, answers,
    reason, prohibitedCategories: categories, evidence, unresolvedUncertainties: uncertainties };
}

/**
 * Structural validation of the whole document, with no database access.
 * Throws `ShariahReviewImportError` carrying every problem found.
 */
export function parseReviewResults(raw: unknown): ParsedReviewResults {
  const issues: ReviewImportIssue[] = [];
  const doc = (v: string): void => { issues.push({ index: null, assetId: null, baseAsset: null, message: v }); };

  if (!isRecord(raw)) {
    throw new ShariahReviewImportError([{ index: null, assetId: null, baseAsset: null,
      message: "the imported file must be a single JSON object" }]);
  }
  for (const key of unknownKeys(raw, DOCUMENT_KEYS)) {
    doc(`unrecognised top-level field ${JSON.stringify(key)}`);
  }
  if (raw.format !== REVIEW_RESULTS_FORMAT) {
    doc(`format must be ${REVIEW_RESULTS_FORMAT}, got ${JSON.stringify(raw.format)}`);
  }
  if (raw.policyVersion !== TS_SHARIAH_V1) {
    doc(`policyVersion must be ${TS_SHARIAH_V1}, got ${JSON.stringify(raw.policyVersion)}`);
  }

  const documentIssues: string[] = [];
  const researchCompletedAt = timestamp(raw.researchCompletedAt, "researchCompletedAt", documentIssues);
  // Optional, and validated like every other timestamp when present: an echo
  // that is not a real instant would make the "different pack" warning lie.
  const packGeneratedAt = raw.packGeneratedAt === undefined
    ? null : timestamp(raw.packGeneratedAt, "packGeneratedAt", documentIssues) || null;
  for (const message of documentIssues) doc(message);

  const results: ImportedResult[] = [];
  if (!Array.isArray(raw.results)) {
    doc("results must be an array");
  } else if (raw.results.length === 0) {
    doc("results is empty — there is nothing to import");
  } else if (raw.results.length > MAX_REVIEW_BATCH_SIZE) {
    doc(`results has ${raw.results.length} entries, more than the ${MAX_REVIEW_BATCH_SIZE} allowed in one import`);
  } else {
    const seen = new Map<string, number>();
    raw.results.forEach((entry, index) => {
      const perResult: string[] = [];
      const parsed = parseResult(entry, perResult);
      const first = seen.get(parsed.assetId);
      if (parsed.assetId && first !== undefined) {
        perResult.push(`duplicate result for assetId ${parsed.assetId} (also at results[${first}]) — ` +
          "one import carries at most one decision per asset");
      } else if (parsed.assetId) {
        seen.set(parsed.assetId, index);
      }
      for (const message of perResult) {
        issues.push({ index, assetId: parsed.assetId || null, baseAsset: parsed.baseAsset || null, message });
      }
      results.push(parsed);
    });
  }

  if (issues.length > 0) throw new ShariahReviewImportError(issues);
  return { policyVersion: TS_SHARIAH_V1, researchCompletedAt, packGeneratedAt, results };
}

// ── ELIGIBLE with unresolved uncertainties ──────────────────────────────────

/**
 * Whether a result needs the operator's explicit, per-asset acknowledgement.
 *
 * TS_SHARIAH_V1's interpretation rules say "Mixed, significant, or unclear
 * materiality resolves to REVIEW" (policy.ts). A researcher who answers
 * ELIGIBLE while listing things they could not settle has, on the face of the
 * file, left that question open. Not every listed uncertainty is about
 * materiality — "the team is pseudonymous" may be beside the point — so this
 * module cannot turn the answer into REVIEW by itself: that would be the
 * system classifying. What it refuses is for the conflict to go through
 * UNSEEN inside a batch approval. Publishing it needs a human to have looked
 * at that one asset's uncertainties and said so, asset by asset.
 */
export function requiresUncertaintyAcknowledgement(
  result: Pick<ImportedResult, "classification" | "unresolvedUncertainties">
): boolean {
  return result.classification === "ELIGIBLE" && result.unresolvedUncertainties.length > 0;
}

/**
 * Reads the operator's acknowledgement list from the import REQUEST.
 *
 * It travels beside the researched document, never inside it: the document is
 * written by a language model, and a model that could acknowledge its own
 * uncertainties would make the acknowledgement mean nothing. The results
 * contract has no such field, and an unrecognised top-level key is already an
 * error, so a file that tried is refused by `parseReviewResults`.
 *
 * Accepts a comma-separated string (one query parameter) or an array (a
 * repeated parameter). Strict like the rest of this boundary: a malformed id,
 * a duplicate or an oversized list is an error, not something to tidy up.
 */
export function parseAcknowledgedAssetIds(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === "") return [];
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((v: unknown) =>
    typeof v === "string" ? v.split(",") : [v]);
  const issues: ReviewImportIssue[] = [];
  const push = (message: string): void => {
    issues.push({ index: null, assetId: null, baseAsset: null, message, field: "acknowledgedAssetIds" });
  };
  const ids: string[] = [];
  for (const part of parts) {
    const id = typeof part === "string" ? part.trim() : "";
    if (!/^[0-9]+$/.test(id)) {
      push(`acknowledgedAssetIds must be numeric asset ids, got ${JSON.stringify(part)}`);
      continue;
    }
    if (ids.includes(id)) {
      push(`acknowledgedAssetIds lists ${id} more than once`);
      continue;
    }
    ids.push(id);
  }
  if (ids.length > MAX_REVIEW_BATCH_SIZE) {
    push(`acknowledgedAssetIds has ${ids.length} entries, more than the ${MAX_REVIEW_BATCH_SIZE} ` +
      "one import can carry");
  }
  if (issues.length > 0) throw new ShariahReviewImportError(issues);
  return ids;
}

/**
 * Every ELIGIBLE-with-uncertainties result must be acknowledged, and only
 * those may be.
 *
 * The second half matters as much as the first. An acknowledgement naming an
 * asset that needs none — or one not in the file at all — is a blanket "yes"
 * that would silently cover the next file, so it is refused rather than
 * ignored: the operator's list must describe exactly the rows they looked at.
 */
export function assertUncertaintiesAcknowledged(
  parsed: Pick<ParsedReviewResults, "results">,
  acknowledgedAssetIds: readonly string[]
): void {
  const acknowledged = new Set(acknowledgedAssetIds);
  const issues: ReviewImportIssue[] = [];
  const needing = new Set<string>();
  parsed.results.forEach((result, index) => {
    if (!requiresUncertaintyAcknowledgement(result)) return;
    needing.add(result.assetId);
    if (acknowledged.has(result.assetId)) return;
    const n = result.unresolvedUncertainties.length;
    issues.push({
      index, assetId: result.assetId, baseAsset: result.baseAsset, field: "unresolvedUncertainties",
      message: `${result.baseAsset} (assetId ${result.assetId}) is ELIGIBLE with ${n} unresolved ` +
        `uncertaint${n === 1 ? "y" : "ies"}. TS_SHARIAH_V1 resolves mixed, significant or unclear ` +
        "materiality to REVIEW, so publishing it as ELIGIBLE needs your explicit acknowledgement of " +
        "this asset's unresolvedUncertainties.",
    });
  });
  for (const id of acknowledged) {
    if (needing.has(id)) continue;
    issues.push({
      index: null, assetId: id, baseAsset: null, field: "acknowledgedAssetIds",
      message: `acknowledgedAssetIds lists ${id}, which is not an ELIGIBLE result with unresolved ` +
        "uncertainties in this file — an acknowledgement must name exactly the rows that need one",
    });
  }
  if (issues.length > 0) throw new ShariahReviewImportError(issues);
}

/**
 * Checks each parsed result against the live registry: the asset must exist,
 * the base symbol must still be the one the researcher was given, and a STALE
 * asset must be backed by evidence retrieved after it went stale.
 */
export function validateAgainstRegistry(
  parsed: ParsedReviewResults,
  registry: ReadonlyMap<string, ImportRegistryAsset>
): void {
  const issues: ReviewImportIssue[] = [];
  parsed.results.forEach((result, index) => {
    const push = (message: string): void => {
      issues.push({ index, assetId: result.assetId, baseAsset: result.baseAsset, message });
    };
    const asset = registry.get(result.assetId);
    if (!asset) {
      push(`unknown assetId ${result.assetId} — it is not in the Shariah registry`);
      return;
    }
    if (asset.baseAsset.toUpperCase() !== result.baseAsset) {
      push(`baseAsset mismatch: assetId ${result.assetId} is ${asset.baseAsset} in the registry, ` +
        `the file says ${result.baseAsset}`);
    }
    if (asset.lifecycle === "STALE") {
      // The precise failure mode this blocks: pasting back the pre-staleness
      // research (or the prior decision restated) instead of re-screening.
      const staleSince = asset.staleSince ? Date.parse(asset.staleSince) : NaN;
      const fresh = result.evidence.filter((e) => {
        const retrieved = Date.parse(e.retrievedAt);
        return Number.isFinite(retrieved) && (!Number.isFinite(staleSince) || retrieved >= staleSince);
      });
      if (fresh.length === 0) {
        push(`${asset.baseAsset} is STALE and requires a FULL fresh screening: at least one evidence ` +
          `entry must have been retrieved at or after ${asset.staleSince ?? "the staleness event"}. ` +
          "The previous classification cannot be reconfirmed or copied forward.");
      }
    }
  });
  if (issues.length > 0) throw new ShariahReviewImportError(issues);
}

// ── publication ─────────────────────────────────────────────────────────────

export interface ReviewImportOutcome {
  assetId: string;
  baseAsset: string;
  classification: Classification;
  publicationId: string;
  evidenceIds: string[];
}

export interface ReviewImportSummary {
  policyVersion: PolicyVersion;
  researchCompletedAt: string;
  importedCount: number;
  counts: Record<Classification, number>;
  publishedBy: string;
  outcomes: ReviewImportOutcome[];
}

// OWNER17 SH-01 B1: lifecycle and "last published" are THIS account's ($2):
// another account's newer decision neither refuses nor stales this one's import.
const REGISTRY_SQL = `
  SELECT m.asset_id, m.base_asset, m.binance_available, m.reactivated_at,
         COALESCE(r.lifecycle, 'UNSCREENED') AS lifecycle, r.updated_at,
         (SELECT max(p.published_at) FROM shariah_publications p
           WHERE p.asset_id = m.asset_id AND p.owner_user_id = $2::uuid) AS last_published_at,
         NULL::text AS listing_venue
    FROM shariah_asset_binance_mappings m
    LEFT JOIN shariah_account_records r ON r.asset_id = m.asset_id AND r.user_id = $2::uuid
   WHERE m.asset_id = ANY($1::bigint[])
  UNION ALL
  -- OWNER17 SH-01: an exact non-Binance spot listing is its own asset (migration 073).
  SELECT l.asset_id, l.base_asset, false AS binance_available, l.reactivated_at,
         COALESCE(r.lifecycle, 'UNSCREENED') AS lifecycle, r.updated_at,
         (SELECT max(p.published_at) FROM shariah_publications p
           WHERE p.asset_id = l.asset_id AND p.owner_user_id = $2::uuid) AS last_published_at,
         l.venue AS listing_venue
    FROM shariah_asset_listing_mappings l
    LEFT JOIN shariah_account_records r ON r.asset_id = l.asset_id AND r.user_id = $2::uuid
   WHERE l.asset_id = ANY($1::bigint[])
`;

interface RegistryRow {
  asset_id: string;
  base_asset: string;
  binance_available: boolean;
  lifecycle: "SCREENED" | "UNSCREENED" | "STALE";
  updated_at: string | Date | null;
  reactivated_at: string | Date | null;
  last_published_at: string | Date | null;
  listing_venue: string | null;
}

const isoOrNull = (v: string | Date | null | undefined): string | null =>
  v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v);

export async function loadImportRegistry(
  db: ShariahDbClient,
  assetIds: readonly string[],
  userId: string,
): Promise<Map<string, ImportRegistryAsset>> {
  const registry = new Map<string, ImportRegistryAsset>();
  const ids = [...new Set(assetIds.filter((id) => /^[0-9]+$/.test(id)))];
  if (ids.length === 0) return registry;
  const { rows } = await db.query<RegistryRow>(REGISTRY_SQL, [ids, userId]);
  for (const row of rows) {
    const updatedAt = isoOrNull(row.updated_at);
    registry.set(String(row.asset_id), {
      assetId: String(row.asset_id),
      baseAsset: row.base_asset,
      lifecycle: row.lifecycle,
      binanceAvailable: row.binance_available,
      staleSince: row.lifecycle === "STALE" ? updatedAt : null,
      reactivatedAt: isoOrNull(row.reactivated_at),
      lastPublishedAt: isoOrNull(row.last_published_at),
      ...(row.listing_venue ? { listingVenue: row.listing_venue } : {}),
    });
  }
  return registry;
}

/** Preview only: validates the file against the registry and reports what WOULD be published. */
export async function previewShariahReviewResults(
  db: ShariahDbClient,
  raw: unknown,
  userId: string,
): Promise<{ parsed: ParsedReviewResults; counts: Record<Classification, number> }> {
  const parsed = parseReviewResults(raw);
  const registry = await loadImportRegistry(db, parsed.results.map((r) => r.assetId), userId);
  validateAgainstRegistry(parsed, registry);
  return { parsed, counts: countByClassification(parsed.results) };
}

export function countByClassification(
  results: readonly ImportedResult[]
): Record<Classification, number> {
  const counts: Record<Classification, number> = { ELIGIBLE: 0, EXCLUDED: 0, REVIEW: 0 };
  for (const result of results) counts[result.classification] += 1;
  return counts;
}

interface ReviewImportOptions {
  document: unknown;
  publishedBy: string;
  /** OWNER17 SH-01 B1: the account the published decisions belong to (the session's). */
  ownerUserId: string;
  /** Explicit per-asset sign-off from the operator, not the uploaded document. */
  acknowledgedAssetIds?: readonly string[];
  /** Runs after the mapping locks, inside the publishing transaction. */
  checkReviewedRegistry?: (registry: Map<string, ImportRegistryAsset>, parsed: ParsedReviewResults) => void | Promise<void>;
}

function assertPublishedBy(value: unknown): string {
  const publishedBy = String(value ?? "").trim();
  if (publishedBy.length === 0) {
    throw new ShariahReviewImportError([{ index: null, assetId: null, baseAsset: null,
      message: "an import requires the approving operator identity" }]);
  }
  return publishedBy;
}

/** Atomic direct import; `db` must be a dedicated connection. */
export async function importShariahReviewResults(
  db: ShariahDbClient, options: ReviewImportOptions,
): Promise<ReviewImportSummary> {
  // Preserve cheap validation before opening the transaction on the direct path.
  assertPublishedBy(options.publishedBy);
  const { parsed } = await previewShariahReviewResults(db, options.document, options.ownerUserId);
  assertUncertaintiesAcknowledged(parsed, options.acknowledgedAssetIds ?? []);
  await db.query("BEGIN");
  try {
    const summary = await importShariahReviewResultsWithin(db, options);
    await db.query("COMMIT");
    return summary;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

/** Sync changes mappings before marking records stale. Lock the same rows,
 * ordered by stable asset ID across every file, before revalidating. */
export async function lockImportMappings(db: ShariahDbClient, assetIds: readonly string[]): Promise<void> {
  await db.query(
    `SELECT m.asset_id FROM shariah_asset_binance_mappings m
      WHERE m.asset_id = ANY($1::bigint[])
      ORDER BY m.asset_id FOR UPDATE`, [assetIds]);
  // OWNER17 SH-01: listing identities after the Binance ones, by id — the order
  // every path that takes both uses (publication, batch export, venue refresh).
  await db.query(
    `SELECT l.asset_id FROM shariah_asset_listing_mappings l
      WHERE l.asset_id = ANY($1::bigint[])
      ORDER BY l.asset_id FOR UPDATE`, [assetIds]);
}

/** Run the publication path inside the caller's transaction (or savepoint). */
export async function importShariahReviewResultsWithin(
  db: ShariahDbClient, options: ReviewImportOptions,
): Promise<ReviewImportSummary> {
  const publishedBy = assertPublishedBy(options.publishedBy);

  const parsed = parseReviewResults(options.document);
  const acknowledged = new Set(options.acknowledgedAssetIds ?? []);
  assertUncertaintiesAcknowledged(parsed, options.acknowledgedAssetIds ?? []);

  const outcomes: ReviewImportOutcome[] = [];
  await lockImportMappings(db, parsed.results.map((r) => r.assetId));
  const currentRegistry = await loadImportRegistry(db, parsed.results.map((r) => r.assetId), options.ownerUserId);
  validateAgainstRegistry(parsed, currentRegistry);
  await options.checkReviewedRegistry?.(currentRegistry, parsed);
  const adding = parsed.results.reduce((n, r) => n + r.evidence.length, 0);
  if (adding > 0 && adding > await evidenceRoomWithin(db, options.ownerUserId)) {
    throw new ShariahReviewImportError([{ index: null, assetId: null, baseAsset: null, message: evidenceCapMessage(adding) }]);
  }
  for (const result of parsed.results) {
    const evidenceIds: string[] = [];
    for (const entry of result.evidence) {
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at, excerpt, created_by_user)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [result.assetId, entry.url, entry.title, entry.publisher, entry.retrievedAt, entry.note, options.ownerUserId]
      );
      evidenceIds.push(String(inserted.rows[0]!.id));
    }

    /*
     * Straight through the single publication authority — the rule, the
     * validation and the immutability are all its, and none of that changes
     * because the decision arrived in a batch.
     *
     * What DOES change is that the record now says so. The operator's name
     * is on a typed decision and an imported one alike, so without `source`
     * the history could not answer "which of these came out of a research
     * pack?" — the one question a pipeline built around external research
     * most needs to ask of itself.
     */
    const published: PublishedShariahDecision = await publishShariahDecisionWithin(db, {
      assetId: result.assetId,
      policyVersion: TS_SHARIAH_V1,
      classification: result.classification,
      reason: composeReason(result, { uncertaintiesAcknowledged: acknowledged.has(result.assetId) }),
      prohibitedCategories: result.prohibitedCategories,
      evidenceIds,
      reviewedAt: parsed.researchCompletedAt,
      publishedBy,
      ownerUserId: options.ownerUserId,
      source: "review_import",
    });
    outcomes.push({
      assetId: result.assetId,
      baseAsset: result.baseAsset,
      classification: result.classification,
      publicationId: published.publicationId,
      evidenceIds,
    });
  }

  return {
    policyVersion: TS_SHARIAH_V1,
    researchCompletedAt: parsed.researchCompletedAt,
    importedCount: outcomes.length,
    counts: countByClassification(parsed.results),
    publishedBy,
    outcomes,
  };
}

/**
 * The published `reason` keeps the researched answers with the decision, so the
 * immutable history records WHY, not just WHAT. Plain text — the answers are
 * stored and rendered as text and are never interpreted.
 */
export function composeReason(
  result: ImportedResult,
  options: { uncertaintiesAcknowledged?: boolean } = {}
): string {
  const parts = [result.reason, "", "TS_SHARIAH_V1 review answers:",
    `- Project: ${result.answers.project}`,
    `- Token function: ${result.answers.tokenFunction}`,
    `- Rights / economic exposure: ${result.answers.rightsExposure}`,
    `- Core / material activities: ${result.answers.coreActivities}`,
    `- Prohibited-category evidence: ${result.answers.prohibitedEvidence}`,
    `- Evidence sufficiency: ${result.answers.evidenceSufficiency}`];
  if (result.unresolvedUncertainties.length > 0) {
    parts.push("", "Unresolved uncertainties:",
      ...result.unresolvedUncertainties.map((u) => `- ${u}`));
    /*
     * The acknowledgement is provenance, so it goes into the immutable history
     * with the decision it qualified. Without this line a later reader would
     * see an ELIGIBLE beside open questions and could not tell a considered
     * call from one nobody looked at.
     */
    if (options.uncertaintiesAcknowledged && requiresUncertaintyAcknowledgement(result)) {
      parts.push("", "The publishing operator explicitly acknowledged these unresolved " +
        "uncertainties before publishing ELIGIBLE.");
    }
  }
  return parts.join("\n");
}
