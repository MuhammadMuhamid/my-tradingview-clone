/**
 * `TS_SHARIAH_REVIEW_PACK_V1` — the bounded, self-contained JSON batch an
 * operator downloads, researches manually (ChatGPT with web research, using
 * their own subscription), and returns as `TS_SHARIAH_REVIEW_RESULTS_V1`.
 *
 * Why this exists rather than an automated screener: Trading Scene deliberately
 * calls NO model API, NO paid search API, and runs NO crawler. The whole
 * "research" step happens outside this system, in a tool the operator already
 * pays for, and comes back as data. Nothing in this module fetches anything.
 *
 * Two properties are load-bearing:
 *
 * 1. THE PACK CARRIES NO PRIVATE STATE. Every field below comes from the
 *    Shariah registry (assets, Binance mapping, lifecycle, published decisions,
 *    cited evidence) and from `policy.ts`. There is deliberately no session,
 *    credential, user identity, balance, position, order or unrelated database
 *    state anywhere in the document — it is written to leave the machine.
 * 2. A `STALE` ENTRY ASKS FOR A FULL FRESH SCREENING, never a reconfirmation.
 *    `requiresFullFreshScreening` and `staleSince` are stated per asset, and
 *    the import side (reviewImport.ts) enforces them: evidence for a STALE
 *    asset must have been retrieved AFTER it went stale, so the previous
 *    decision cannot be copied forward. The prior publication is included as
 *    context for the researcher, never as an answer to reuse.
 */
import {
  PROHIBITED_CATEGORIES, CLASSIFICATIONS, TS_SHARIAH_V1,
  TS_SHARIAH_V1_INTERPRETATION_RULES,
  type Classification, type Lifecycle, type PolicyVersion,
} from "./policy";

export const REVIEW_PACK_FORMAT = "TS_SHARIAH_REVIEW_PACK_V1" as const;
export const REVIEW_RESULTS_FORMAT = "TS_SHARIAH_REVIEW_RESULTS_V1" as const;

/** The batch size the operator UX is built around. */
export const DEFAULT_REVIEW_BATCH_SIZE = 20;
export const MAX_REVIEW_BATCH_SIZE = 100;

/**
 * The research prompt's question list. This is the SAME four-question
 * TS_SHARIAH_V1 methodology (policy.ts `TS_SHARIAH_V1_QUESTIONS`) written out
 * as the six concrete things a researcher must answer to produce those four
 * answers — Q1/Q2 expand question 1-2, Q3/Q4 expand question 3, Q5/Q6 expand
 * question 4. It adds no rule, no threshold and no new category: extending the
 * methodology is a new policy version, not an edit here.
 */
export const TS_SHARIAH_V1_RESEARCH_QUESTIONS = [
  "What project/asset is this?",
  "What does the token do?",
  "What rights or economic exposure does it represent?",
  "What are the project's core/material activities?",
  "Is there factual evidence of any TS_SHARIAH_V1 prohibited category?",
  "Is the evidence sufficient and unambiguous?",
] as const;

/** The fixed premises, restated for a researcher who has never seen this system. */
export const TS_SHARIAH_V1_PREMISES = [
  "Venue is Binance Spot.",
  "Spot cryptocurrency trading is accepted as permissible; do not re-litigate it.",
  "USDT is accepted as permissible as the quote asset and is never screened.",
  "The unique underlying BASE ASSET is screened once, not each XYZUSDT pair.",
] as const;

// ── R20-07: the research-batch pack, revision 2 ──────────────────────────────
//
// `TS_SHARIAH_REVIEW_PACK_V2` is the file a research batch exports from R20-07
// on. The screening policy is unchanged — still TS_SHARIAH_V1, its prohibited
// categories, interpretation rules and classifications, verbatim — and so is
// the results contract (`TS_SHARIAH_REVIEW_RESULTS_V1`, one result per entry
// in `assets`, the same six answer keys). What changes is only how the file
// describes its own scope, which V1 got wrong for any venue but Binance:
//
// - the premises name the batch's ACTUAL venue instead of "Binance Spot";
// - the USDT premise is scoped to what it is (TS_SHARIAH_V1 accepts USDT as a
//   quote asset; the quote of a listing is not researched under owner decision
//   SH-QUOTE) and is no longer readable as a ruling on every quote asset;
// - each entry in `assets` is one research SUBJECT (researchSubjects.ts) with
//   the exact listings it maps, so one asset is researched once, not once per
//   quote;
// - the six questions spell out the decision-relevant facts the four policy
//   questions already need (instrument structure, use of proceeds, revenue
//   model, lending/yield/staking mechanics). The answer keys do not change.
//
// A V1 file already exported keeps its stored bytes and is imported under its
// own (per-listing) meaning; nothing here reinterprets it.

export const REVIEW_PACK_FORMAT_V2 = "TS_SHARIAH_REVIEW_PACK_V2" as const;

/**
 * The same six answers (keys `project` … `evidenceSufficiency`), each naming
 * the decision-relevant facts it must cover. Asking for facts adds no rule,
 * category or threshold: TS_SHARIAH_V1's questions 1-4 already turn on what
 * the token is, what it represents and whether its own activity or structure
 * involves a prohibited category.
 */
export const TS_SHARIAH_V1_RESEARCH_QUESTIONS_R2 = [
  "What exactly is this asset? Name the project and the instrument type (native coin, utility or governance token, " +
    "stablecoin, wrapped or bridged token, liquid-staking token, tokenised security, leveraged or other derivative token), " +
    "and say whether holding it is genuine spot ownership or a synthetic, leveraged or derivative exposure.",
  "What does the token actually do — its real use and purpose?",
  "What rights, ownership or economic exposure does holding it give, and how are funds the project raised used?",
  "What are the project's core/material activities, and how does it materially earn revenue?",
  "Is there factual evidence of any TS_SHARIAH_V1 prohibited category in the project's own activities, financing or " +
    "exposure — including lending, borrowing, interest, yield or staking mechanics that are part of owning or using the " +
    "token? Investigate such mechanics; a label alone decides nothing.",
  "Is the evidence sufficient and unambiguous? Say what remains uncertain.",
] as const;

/** The premises of a V2 file, naming its actual venue. */
export function packPremisesV2(venueLabel: string): string[] {
  return [
    `Venue: ${venueLabel}. Every listing in this file is a spot listing on that venue.`,
    "Spot cryptocurrency trading is accepted as permissible in principle under TS_SHARIAH_V1; do not re-litigate it. " +
      "That premise is about owning the asset itself: it does not settle a token whose economics are synthetic, " +
      "leveraged or derivative — describe such a structure in the answers.",
    "The quote asset of a listing (USD, EUR, USDT, USDC, BTC, …) is not researched in this file: under the recorded " +
      "owner decision SH-QUOTE (2026-12-18) the quote currency does not restrict a TS_SHARIAH_V1 decision. " +
      "TS_SHARIAH_V1 accepts USDT as a quote asset; that premise is about USDT as a quote only, and neither it nor this " +
      "file is a ruling on any other quote asset. A stablecoin listed as a BASE asset is researched like any other asset.",
    "Each entry in `assets` is one research subject: one underlying asset on this venue, researched once. Its `listings` " +
      "are the exact pairs of that same venue asset, which differ only in quote currency.",
  ];
}

/** Prior published decision, as context. Never an answer to copy forward. */
export interface ReviewPackPriorPublication {
  publicationId: string;
  classification: Classification;
  policyVersion: PolicyVersion;
  reason: string;
  prohibitedCategories: readonly string[];
  reviewedAt: string;
  publishedAt: string;
}

/** Prior evidence, as pointers only — no excerpt bodies, this is a reference list. */
export interface ReviewPackPriorEvidence {
  evidenceId: string;
  url: string | null;
  title: string | null;
  publisher: string | null;
  retrievedAt: string | null;
}

/** Registry facts the pack builder reads. Matches repositories/shariah.ts. */
export interface ReviewPackSource {
  assetId: string;
  baseAsset: string;
  projectName: string | null;
  binanceAvailable: boolean;
  classification: Classification;
  lifecycle: Lifecycle;
  effectiveStatus: Classification;
  policyVersion: PolicyVersion;
  /** When the current registry row last changed; for STALE this is when it went stale. */
  updatedAt: string | null;
  priorPublication?: ReviewPackPriorPublication | null;
  priorEvidence?: readonly ReviewPackPriorEvidence[];
}

export interface ReviewPackAsset {
  assetId: string;
  baseAsset: string;
  projectName: string | null;
  binanceAvailable: boolean;
  lifecycle: Lifecycle;
  classification: Classification;
  effectiveStatus: Classification;
  policyVersion: PolicyVersion;
  /** Plain-language statement of why this asset is in the batch. */
  reviewReason: string;
  /** True for STALE: the previous decision is void and must be re-derived from scratch. */
  requiresFullFreshScreening: boolean;
  /** For STALE, the instant the prior decision was voided. Evidence must be newer. */
  staleSince: string | null;
  priorPublication: ReviewPackPriorPublication | null;
  priorEvidence: ReviewPackPriorEvidence[];
}

export interface ShariahReviewPack {
  format: typeof REVIEW_PACK_FORMAT;
  policyVersion: PolicyVersion;
  generatedAt: string;
  batchSize: number;
  assetCount: number;
  /** How many assets still need work in total, so the operator knows how many batches remain. */
  needsReviewTotal: number;
  policy: {
    version: PolicyVersion;
    premises: readonly string[];
    questions: readonly string[];
    prohibitedCategories: readonly string[];
    interpretationRules: readonly string[];
    classifications: readonly string[];
  };
  instructions: readonly string[];
  resultContract: {
    format: typeof REVIEW_RESULTS_FORMAT;
    policyVersion: PolicyVersion;
    required: readonly string[];
    example: unknown;
  };
  assets: ReviewPackAsset[];
}

/**
 * Ordering: the assets whose current answer is most wrong come first.
 *
 * STALE outranks UNSCREENED because a STALE asset previously carried a
 * published ELIGIBLE/EXCLUDED that Trading Scene has now withdrawn — it is the
 * only bucket where a real answer was lost. UNSCREENED (never looked at) comes
 * next, and a deliberately published REVIEW last: that one already had a human
 * conclude the evidence was insufficient, so it is the least likely to move.
 *
 * Ties break on base symbol then numeric asset id, so the same registry state
 * always produces the same batch — an operator who downloads twice gets the
 * same 20 assets, and a test can assert the batch exactly.
 */
const LIFECYCLE_PRIORITY: Record<Lifecycle, number> = { STALE: 0, UNSCREENED: 1, SCREENED: 2 };

export function reviewPriority(asset: Pick<ReviewPackSource, "lifecycle">): number {
  return LIFECYCLE_PRIORITY[asset.lifecycle] ?? 3;
}

/** Assets whose effective status is not a settled ELIGIBLE/EXCLUDED answer. */
export function needsReview(asset: Pick<ReviewPackSource, "lifecycle" | "effectiveStatus">): boolean {
  return asset.lifecycle !== "SCREENED" || asset.effectiveStatus === "REVIEW";
}

/** Where an aged-but-settled decision sits: after every unsettled asset. */
const DUE_PRIORITY = 2.5;

export interface SelectReviewBatchOptions {
  /** Defaults to DEFAULT_REVIEW_BATCH_SIZE (20), clamped to [1, MAX_REVIEW_BATCH_SIZE]. */
  batchSize?: number;
  /** Include already-settled ELIGIBLE/EXCLUDED assets. Off by default — re-screening is not the default job. */
  includeSettled?: boolean;
  /** Include assets Binance no longer lists. Off by default — they are not tradable. */
  includeUnavailable?: boolean;
  /**
   * Settled decisions whose research has aged past the review policy.
   *
   * They join the batch — a decision nobody has revisited in a year is exactly
   * what the pack should be spending its slots on — but AFTER everything that
   * has never been settled at all, and they are never demoted on the way. See
   * `shariah/freshness.ts` for why age surfaces rather than invalidates.
   */
  dueForReReview?: ReadonlySet<string>;
  /**
   * The operator's explicit choice of assets to research.
   *
   * When given, the batch is EXACTLY these assets, whatever their state:
   * choosing a settled or a delisted asset by name is a request to research
   * it, and quietly dropping it would hand the operator a pack that is not the
   * one they asked for. `includeSettled`, `includeUnavailable` and the batch
   * size do not apply. The ordering below still does, so the same selection
   * always produces the same pack. Unknown ids are the caller's to refuse
   * (see `unknownAssetIds`) — this function only ever selects from `assets`.
   */
  assetIds?: readonly string[];
}

/**
 * Parses an explicit `assetIds` selection: a comma-separated string or an
 * array of them (a repeated query parameter).
 *
 * Strict rather than forgiving, like the import boundary: a malformed id, a
 * duplicate, an empty list or more than MAX_REVIEW_BATCH_SIZE ids is an error
 * the operator sees, not something tidied into a different pack.
 */
export function parseAssetIdSelection(
  raw: unknown
): { ok: true; ids: string[] } | { ok: false; error: string } {
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((v: unknown) =>
    typeof v === "string" ? v.split(",") : [v]);
  const ids: string[] = [];
  for (const part of parts) {
    const id = typeof part === "string" ? part.trim() : "";
    if (!/^[0-9]+$/.test(id)) {
      return { ok: false, error: `assetIds must be numeric asset ids, got ${JSON.stringify(part)}` };
    }
    if (ids.includes(id)) return { ok: false, error: `assetIds lists ${id} more than once` };
    ids.push(id);
  }
  if (ids.length === 0) return { ok: false, error: "assetIds is empty — choose at least one asset" };
  if (ids.length > MAX_REVIEW_BATCH_SIZE) {
    return { ok: false, error: `assetIds has ${ids.length} entries, more than the ${MAX_REVIEW_BATCH_SIZE} one pack can carry` };
  }
  return { ok: true, ids };
}

/** The requested ids the registry does not know, in the order they were asked for. */
export function unknownAssetIds(
  assets: readonly Pick<ReviewPackSource, "assetId">[],
  ids: readonly string[]
): string[] {
  const known = new Set(assets.map((a) => String(a.assetId)));
  return ids.filter((id) => !known.has(id));
}

export function normalizeBatchSize(size: number | undefined): number {
  const n = Math.trunc(Number(size));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REVIEW_BATCH_SIZE;
  return Math.min(MAX_REVIEW_BATCH_SIZE, n);
}

/** Deterministic batch selection. Pure — the ordering is testable without a database. */
export function selectReviewBatch<T extends ReviewPackSource>(
  assets: readonly T[],
  options: SelectReviewBatchOptions = {}
): { batch: T[]; needsReviewTotal: number; batchSize: number } {
  const explicit = options.assetIds ? new Set(options.assetIds.map(String)) : null;
  const batchSize = explicit
    ? normalizeBatchSize(explicit.size)
    : normalizeBatchSize(options.batchSize);
  const available = options.includeUnavailable ? assets : assets.filter((a) => a.binanceAvailable);
  const due = options.dueForReReview ?? new Set<string>();
  const wanted = (a: T): boolean => needsReview(a) || due.has(a.assetId);
  const candidates = explicit
    ? assets.filter((a) => explicit.has(String(a.assetId)))
    : options.includeSettled ? [...available] : available.filter(wanted);
  // Counted the same way whatever was selected: it is how much work remains
  // in the registry, not how much is in this pack.
  const needsReviewTotal = available.filter(needsReview).length;
  const priority = (a: T): number =>
    needsReview(a) ? reviewPriority(a) : due.has(a.assetId) ? DUE_PRIORITY : 3;

  candidates.sort((a, b) => {
    const byPriority = priority(a) - priority(b);
    if (byPriority !== 0) return byPriority;
    if (a.baseAsset !== b.baseAsset) return a.baseAsset < b.baseAsset ? -1 : 1;
    return Number(a.assetId) - Number(b.assetId);
  });

  return { batch: candidates.slice(0, batchSize), needsReviewTotal, batchSize };
}

function reviewReasonFor(asset: ReviewPackSource): string {
  if (asset.lifecycle === "STALE") {
    return "STALE — this base symbol reappeared on Binance after being delisted, so the previous " +
      "published decision may describe a DIFFERENT project reusing the ticker. The prior decision is " +
      "void. A FULL FRESH SCREENING is required; do not reconfirm or copy the previous classification.";
  }
  if (asset.lifecycle === "UNSCREENED") {
    return "UNSCREENED — this base asset entered the Binance Spot USDT universe and has never been screened.";
  }
  if (asset.effectiveStatus === "REVIEW") {
    return "REVIEW — a previous screening concluded the evidence was insufficient, conflicting or " +
      "materially ambiguous. New or better sources may now settle it.";
  }
  return "Included by explicit request; this asset already carries a settled published classification.";
}

const INSTRUCTIONS: readonly string[] = [
  "Research each asset in `assets` using public web sources. Answer the six questions in `policy.questions` for each one.",
  "Report only facts you can source. Every claim that drives a classification must cite a real, reachable URL you actually read.",
  "Do NOT invent, extend or substitute Shariah methodology. Use ONLY the categories in `policy.prohibitedCategories` and the rules in `policy.interpretationRules`.",
  "Do NOT apply revenue thresholds, and do NOT create special rules for memecoins, DeFi, DEXs, staking, L1/L2, GameFi or AI tokens — no such rules exist in TS_SHARIAH_V1.",
  "Third-party misuse of neutral infrastructure is not by itself grounds for EXCLUDED.",
  "A token issued by a company is not automatically equity in that company; parent-company activity matters only where the token economically represents, finances, materially depends upon, or grants rights tied to it.",
  "EXCLUDED requires at least one prohibited category from the fixed list AND at least one evidence entry establishing it.",
  "ELIGIBLE requires at least one evidence entry. Absence of evidence is never proof of eligibility.",
  "If the case is mixed, material but unclear, or the evidence is thin or conflicting, answer REVIEW and say so in `reason`. REVIEW is a correct answer, not a failure.",
  "Any asset with `requiresFullFreshScreening: true` is STALE: screen it from scratch as if it had never been reviewed. Its `priorPublication` is context only. Evidence you cite for it must be research you performed now — anything retrieved before its `staleSince` is rejected on import.",
  "`priorEvidence` is a reference list of what was cited before. Re-verify anything you intend to rely on and cite it yourself; you cannot reuse prior evidence by id.",
  `Return ONLY one JSON document in the ${REVIEW_RESULTS_FORMAT} shape shown in \`resultContract\`. No prose, no markdown fence, no commentary, no extra fields.`,
  "Return exactly one result per asset in `assets`, using the `assetId` and `baseAsset` values given here verbatim.",
];

const RESULT_CONTRACT_REQUIRED: readonly string[] = [
  "assetId — copied verbatim from this pack",
  "baseAsset — copied verbatim from this pack",
  "policyVersion — must be TS_SHARIAH_V1",
  "classification — ELIGIBLE | EXCLUDED | REVIEW",
  "answers — an object with exactly these six keys, one factual answer each, following policy.questions: " +
    "project, tokenFunction, rightsExposure, coreActivities, prohibitedEvidence, evidenceSufficiency",
  "reason — the decision, in your own words, grounded in the evidence",
  "prohibitedCategories — required and non-empty for EXCLUDED, must be empty for ELIGIBLE",
  "evidence — array of { url, title, publisher, retrievedAt, note }; required for ELIGIBLE and EXCLUDED; " +
    "each retrievedAt is an ISO-8601 timestamp that must not be later than now",
  "unresolvedUncertainties — array of strings; anything you could not settle",
  "researchCompletedAt (top level) — ISO-8601 timestamp when the research finished; must not be later than now",
  "packGeneratedAt (top level, optional) — copied verbatim from this pack's generatedAt",
];

const RESULT_EXAMPLE = {
  format: REVIEW_RESULTS_FORMAT,
  policyVersion: TS_SHARIAH_V1,
  researchCompletedAt: "2026-09-02T12:00:00Z",
  packGeneratedAt: "2026-09-02T09:00:00Z",
  results: [
    {
      assetId: "123",
      baseAsset: "EXAMPLE",
      policyVersion: TS_SHARIAH_V1,
      classification: "EXCLUDED",
      answers: {
        project: "What project/asset this is.",
        tokenFunction: "What the token does.",
        rightsExposure: "What rights or economic exposure it represents.",
        coreActivities: "The project's core/material activities.",
        prohibitedEvidence: "The factual evidence of a prohibited category, or that none was found.",
        evidenceSufficiency: "Whether the evidence is sufficient and unambiguous.",
      },
      reason: "The protocol's own core product is a betting market; this is the project's material activity.",
      prohibitedCategories: ["GAMBLING_BETTING_CASINO"],
      evidence: [
        {
          url: "https://example.com/docs/product",
          title: "Product documentation",
          publisher: "Example Foundation",
          retrievedAt: "2026-09-02T11:40:00Z",
          note: "Official docs describe the core product as a wagering market with house odds.",
        },
      ],
      unresolvedUncertainties: [],
    },
  ],
};

/** R20-07: the general instructions of a V2 file (the batch adds its own file-specific lines). */
export const INSTRUCTIONS_V2: readonly string[] = [
  "Research each entry in `assets` — one research subject — ONCE, using public web sources, and answer the six questions in `policy.questions` for it.",
  INSTRUCTIONS[1]!, INSTRUCTIONS[2]!, INSTRUCTIONS[3]!, INSTRUCTIONS[4]!, INSTRUCTIONS[5]!,
  INSTRUCTIONS[6]!, INSTRUCTIONS[7]!, INSTRUCTIONS[8]!,
  "A subject with `requiresFullFreshScreening: true` includes a listing that was relisted after being unavailable, so it may now be a different project: " +
    "screen it from scratch. Its prior publications are context only, and evidence retrieved before its `staleSince` is rejected on import.",
  INSTRUCTIONS[10]!,
  "A subject's `listings` are the exact pairs of ONE asset on this venue. Research the asset once; do not research the quote currency. " +
    "Where a subject has `identity.checks` (it may be a wrapped, bridged, liquid-staking or leveraged form of another asset), research THIS token's " +
    "own structure and do not reuse another asset's answer; if its economics differ materially and are unclear, answer REVIEW.",
  `Return ONLY one JSON document in the ${REVIEW_RESULTS_FORMAT} shape shown in \`resultContract\`. No prose, no markdown fence, no commentary, no extra fields.`,
  "Return exactly one result per entry in `assets` — one per research subject, not one per listing — using its `assetId` and `baseAsset` verbatim.",
];

export const RESULT_CONTRACT_REQUIRED_V2: readonly string[] = [
  "assetId — the research subject's assetId, copied verbatim from this file",
  "baseAsset — copied verbatim from this file",
  ...RESULT_CONTRACT_REQUIRED.slice(2, 9),
  "researchCompletedAt (top level) — ISO-8601 timestamp when you finished this research; must not be later than now",
  "packGeneratedAt (top level, optional) — copied verbatim from this file's generatedAt",
];

/**
 * The V2 example: shape only. Its times are placeholders to replace and its
 * source is a placeholder to replace with a page actually read — never a
 * date or a link that could be copied into a real answer (V1's example
 * carried fixed 2026-09-02 times and an example.com "source").
 */
export function resultExampleV2(generatedAt: string): Record<string, unknown> {
  return {
    format: REVIEW_RESULTS_FORMAT,
    policyVersion: TS_SHARIAH_V1,
    researchCompletedAt: "<ISO-8601 time you finished, e.g. 2026-12-19T15:30:00Z>",
    packGeneratedAt: generatedAt,
    results: [{
      assetId: "<the subject's assetId>",
      baseAsset: "<the subject's baseAsset>",
      policyVersion: TS_SHARIAH_V1,
      classification: "ELIGIBLE | EXCLUDED | REVIEW",
      answers: {
        project: "<answer to policy.questions[0]>",
        tokenFunction: "<answer to policy.questions[1]>",
        rightsExposure: "<answer to policy.questions[2]>",
        coreActivities: "<answer to policy.questions[3]>",
        prohibitedEvidence: "<answer to policy.questions[4]>",
        evidenceSufficiency: "<answer to policy.questions[5]>",
      },
      reason: "<the decision in your own words, grounded in the cited sources>",
      prohibitedCategories: [],
      evidence: [{
        url: "<https:// link to a page you actually read>",
        title: "<page title>",
        publisher: "<who published it>",
        retrievedAt: "<ISO-8601 time you read it>",
        note: "<what this source establishes>",
      }],
      unresolvedUncertainties: [],
    }],
  };
}

export interface BuildReviewPackOptions {
  generatedAt: string;
  batchSize: number;
  needsReviewTotal: number;
}

/**
 * Builds the document. Pure: given the same registry facts and the same
 * `generatedAt`, the bytes are identical.
 */
export function buildReviewPack(
  batch: readonly ReviewPackSource[],
  options: BuildReviewPackOptions
): ShariahReviewPack {
  return {
    format: REVIEW_PACK_FORMAT,
    policyVersion: TS_SHARIAH_V1,
    generatedAt: options.generatedAt,
    batchSize: options.batchSize,
    assetCount: batch.length,
    needsReviewTotal: options.needsReviewTotal,
    policy: {
      version: TS_SHARIAH_V1,
      premises: TS_SHARIAH_V1_PREMISES,
      questions: TS_SHARIAH_V1_RESEARCH_QUESTIONS,
      prohibitedCategories: PROHIBITED_CATEGORIES,
      interpretationRules: TS_SHARIAH_V1_INTERPRETATION_RULES,
      classifications: CLASSIFICATIONS,
    },
    instructions: INSTRUCTIONS,
    resultContract: {
      format: REVIEW_RESULTS_FORMAT,
      policyVersion: TS_SHARIAH_V1,
      required: RESULT_CONTRACT_REQUIRED,
      example: RESULT_EXAMPLE,
    },
    assets: batch.map((asset) => ({
      assetId: String(asset.assetId),
      baseAsset: asset.baseAsset,
      projectName: asset.projectName,
      binanceAvailable: asset.binanceAvailable,
      lifecycle: asset.lifecycle,
      classification: asset.classification,
      effectiveStatus: asset.effectiveStatus,
      policyVersion: asset.policyVersion,
      reviewReason: reviewReasonFor(asset),
      requiresFullFreshScreening: asset.lifecycle === "STALE",
      staleSince: asset.lifecycle === "STALE" ? asset.updatedAt : null,
      priorPublication: asset.priorPublication ?? null,
      priorEvidence: [...(asset.priorEvidence ?? [])],
    })),
  };
}
