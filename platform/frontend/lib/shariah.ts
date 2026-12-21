import type { MarketIdentity, ScreenerRow } from "@/lib/scanner/types";
import { platformSpotSymbol } from "@/lib/spotScene";

/**
 * Client for the private Shariah review/publication API.
 *
 * Everything here is a thin pass-through. No classification logic lives in the
 * browser: the operator's decision travels to the backend intact, and the
 * backend's publication authority is the only thing that accepts or refuses
 * it. The page must never be able to make an asset ELIGIBLE by itself.
 */
export type ShariahClassification = "ELIGIBLE" | "EXCLUDED" | "REVIEW";
export type ShariahLifecycle = "SCREENED" | "UNSCREENED" | "STALE";

export interface ShariahAssetState {
  assetId: string;
  baseAsset: string;
  projectName: string | null;
  binanceAvailable: boolean;
  classification: ShariahClassification;
  lifecycle: ShariahLifecycle;
  effectiveStatus: ShariahClassification;
  policyVersion: string;
  reason: string | null;
  prohibitedCategories: string[];
  reviewedAt: string | null;
  publishedAt: string | null;
  /** Days since the research behind this decision was carried out, or null. */
  decisionAgeDays?: number | null;
  /** Settled, and older than the advisory policy. Never demoted by it. */
  dueForReReview?: boolean;
  /** This account's current publication, when it has decided this asset itself. */
  currentPublicationId?: string | null;
  /**
   * OWNER17 SH-01 B1: the installation-wide decision from before each account
   * owned its decisions. A REFERENCE only — never this account's status, never
   * read by enforcement — that the account may adopt deliberately.
   */
  legacyReference?: ShariahLegacyReference | null;
  /**
   * R21 review MEDIUM-1: this listing's decision reused research from another
   * venue that has since changed, so its effective status is REVIEW until the
   * newer finding is re-adopted (the server decides; this only explains).
   */
  reuseOutdated?: boolean;
  /**
   * R26 M-4: this account's strict compliance holds the decision (expired,
   * unknown age, conflicting), so its effective status is REVIEW for new
   * exposure while `classification` still says what was published.
   */
  strictHold?: "expired" | "unknown_age" | "conflicting" | null;
  strictHoldReason?: string | null;
}

export interface ShariahLegacyReference {
  classification: ShariahClassification;
  lifecycle: ShariahLifecycle;
  publicationId: string;
  publishedAt: string | null;
  /** STALE legacy decisions are not adoptable (the listing changed since). */
  adoptable: boolean;
}

/** What one adoption request did, asset by asset. */
export interface ShariahLegacyAdoption {
  adopted: { assetId: string; publicationId: string; adoptedFromPublicationId: string; classification: ShariahClassification }[];
  skipped: { assetId: string; reason: string }[];
}

/** An asset whose legacy decision this account could adopt (it has none of its own). */
export const canAdoptLegacy = (asset: Pick<ShariahAssetState, "legacyReference" | "currentPublicationId">): boolean =>
  asset.legacyReference?.adoptable === true && !asset.currentPublicationId;

export interface ShariahUniverse {
  policyVersion: string;
  prohibitedCategories: string[];
  /** The advisory re-review interval. Null means time-based surfacing is off. */
  reviewPolicy: ShariahReviewPolicy;
  counts: {
    total: number; active: number; eligible: number; review: number; excluded: number;
    /**
     * Settled decisions older than the review policy.
     *
     * Advisory, always: an aged decision still stands, is still enforced, and is
     * never demoted by its age. It simply reaches the front of the review queue.
     * Nothing in the exposure gate reads this.
     */
    dueForReReview: number;
    /** Legacy decisions this account has not decided itself and could adopt. */
    legacyAdoptable?: number;
    /** R26 M-4: settled decisions strict compliance currently holds as REVIEW for new exposure. */
    strictHeld?: number;
  };
  /** R26 M-4: this account's strict compliance (absent from an older server). */
  compliancePolicy?: ShariahCompliancePolicy;
  assets: ShariahAssetState[];
}

export interface ShariahReviewPolicy {
  reviewMaxAgeDays: number | null;
}

/** R26 M-4: opt-in hard expiry; with it on, expired / undated / conflicting decisions are REVIEW for new BUYs. */
export interface ShariahCompliancePolicy {
  strict: boolean;
  hardExpiryDays: number | null;
}

/** R26 M-4: the server asks first when a setting would hold ELIGIBLE decisions. */
export class ShariahLapseConfirmation extends Error {
  constructor(message: string, readonly wouldLapse: number) { super(message); this.name = "ShariahLapseConfirmation"; }
}

/** R26 M-3: one manual LIMIT BUY still resting at the exchange, with the gate's current answer. */
export interface ShariahRestingBuy {
  id: string;
  symbol: string;
  status: string;
  limitPrice: number | null;
  requestedBaseQty: number | null;
  requestedQuoteQty: number | null;
  filledBaseQty: number;
  createdAt: string;
  /** A BUY of this symbol would be refused now (Shariah Mode on and not ELIGIBLE). */
  affected: boolean;
  reason: string | null;
}

export interface ShariahRestingBuyCancel {
  orderId: string;
  symbol: string | null;
  outcome: "canceled" | "already_terminal" | "unknown" | "failed" | "not_a_buy" | "not_found";
}

/** One entry in the append-only record of Shariah Mode changes. */
export interface ShariahModeChange {
  id: string;
  fromMode: ShariahMode;
  toMode: ShariahMode;
  changedBy: string;
  /** Whether the execution Bot's floor actually moved with the change. */
  botFloorPushed: boolean;
  policyVersion: string;
  changedAt: string;
  /** `legacy`: an installation-wide change from before each account owned its Mode. */
  scope?: "account" | "legacy";
}

export interface ShariahEvidence {
  id: string;
  assetId: string;
  url: string | null;
  title: string | null;
  publisher: string | null;
  retrievedAt: string | null;
  excerpt: string | null;
  createdAt: string;
}

export interface ShariahPublication {
  publicationId: string;
  assetId: string;
  policyVersion: string;
  classification: ShariahClassification;
  lifecycle: "SCREENED";
  reason: string;
  prohibitedCategories: string[];
  baseAssetAtPublication: string | null;
  reviewedAt: string;
  publishedAt: string;
  publishedBy: string;
  evidenceIds: string[];
  /**
   * How the decision reached the product. `null` on decisions published before
   * the backend recorded it — unknown, not "manual". Optional so an older
   * backend that omits the field reads the same way.
   */
  source?: ShariahPublicationSource | null;
  /** `legacy`: the installation-wide history from before accounts owned decisions (reference only). */
  scope?: "account" | "legacy";
  /** For an adoption: the legacy decision it adopted (the original source). */
  adoptedFromPublicationId?: string | null;
  /** OWNER17 SH-01 B2: for a decision adopted from another account's file, its source as the file stated it. */
  importedFrom?: { sourceLabel?: string; classification?: string } | null;
  /** R21 item 4: for a cross-venue reuse, the identity mapping (version, entry, both sources) that verified it. */
  identityMapping?: ShariahIdentityMappingProvenance | null;
}

export type ShariahPublicationSource = "manual" | "review_import" | "legacy_adoption" | "account_import" | "cross_venue_adoption";

export interface ShariahIdentityEvidence { document: string; publisher: string; url: string; date: string; statement: string }

export interface ShariahIdentityMappingProvenance {
  version: string; entryId: string; entryName: string;
  from: { venueId: string; baseAsset: string; evidence: ShariahIdentityEvidence };
  to: { venueId: string; baseAsset: string; evidence: ShariahIdentityEvidence };
}

/** R21 item 4 (R20-Q4): research reuse across venues, for underlying assets the curated mapping verifies. */
export type CrossVenueTargetStatus = "adoptable" | "outdated" | "adopted" | "source" | "decided" | "stale" | "conflict" | "no_research";

export interface CrossVenueTarget {
  instrumentId: string; assetId: string | null; venueId: string; venue: string; baseAsset: string; pair: string;
  status: CrossVenueTargetStatus;
  current: { classification: ShariahClassification; publicationId: string; source: string | null } | null;
  offerPublicationId: string | null;
  reason: string;
}

export interface CrossVenueEntry {
  id: string; name: string; definition: string;
  listings: { venueId: string; venue: string; baseAsset: string; evidence: ShariahIdentityEvidence }[];
  sources: { assetId: string; publicationId: string; venueId: string; venue: string; baseAsset: string; pair: string;
    classification: ShariahClassification; reviewedAt: string | null; publishedAt: string | null }[];
  conflict: boolean;
  targets: CrossVenueTarget[];
}

export interface CrossVenueOverview { mappingVersion: string; reviewedAt: string; entries: CrossVenueEntry[]; notGrouped: string[] }

export interface CrossVenueAdoptResult {
  adopted: { instrumentId: string; assetId: string; publicationId: string; adoptedFromPublicationId: string; classification: ShariahClassification }[];
  refused: { instrumentId: string; reason: string }[];
}

/** A listing whose reuse the account can choose now. */
export const canReuseCrossVenue = (t: Pick<CrossVenueTarget, "status" | "offerPublicationId">): boolean =>
  (t.status === "adoptable" || t.status === "outdated") && t.offerPublicationId !== null;

/**
 * The history chip's words. The operator's name is on both kinds of decision,
 * so without this the history could not say which came out of a research pack.
 */
export function publicationSourceLabel(source: ShariahPublicationSource | null | undefined): string {
  if (source === "review_import") return "Imported from review pack";
  if (source === "legacy_adoption") return "Adopted from the legacy installation decision";
  if (source === "account_import") return "Adopted from a shared decisions file";
  if (source === "cross_venue_adoption") return "Reused from your research on the same verified asset";
  if (source === "manual") return "Entered by hand";
  return "Source not recorded";
}

/**
 * A decision's cited evidence, counted, with the ids marked as ids.
 *
 * C-10: the history printed the ids bare — "Evidence: 3" — so one entry whose
 * id is 3 read as three pieces of evidence, on the record of what a decision
 * rested on.
 */
export function evidenceCitedLabel(ids: readonly string[]): string {
  if (ids.length === 0) return "No evidence cited";
  return `${ids.length} evidence (${ids.map((id) => `#${id}`).join(", ")})`;
}

export interface ShariahAssetDetail {
  asset: ShariahAssetState;
  evidence: ShariahEvidence[];
  publications: ShariahPublication[];
  /** R21 item 4: the original research's evidence a reused decision cites (another listing's; read-only). */
  citedEvidence?: ShariahEvidence[];
}

export interface ShariahSnapshotMeta {
  snapshotId: string;
  policyVersion: string;
  contentHash: string;
  entryCount: number;
  createdAt: string;
  createdBy: string | null;
}

/** A frozen snapshot with its membership — the Research-facing read contract. */
export interface ShariahSnapshot extends ShariahSnapshotMeta {
  entries: Array<{
    assetId: string;
    baseAsset: string;
    effectiveStatus: ShariahClassification;
    classification: ShariahClassification;
    lifecycle: ShariahLifecycle;
    binanceAvailable: boolean;
    policyVersion: string;
    publicationId: string | null;
  }>;
}

// ── The universe list's filters ─────────────────────────────────────────────

export type ShariahUniverseFilter = "needs-review" | "stale" | "due" | "all";

export const UNIVERSE_FILTERS: ReadonlyArray<{ value: ShariahUniverseFilter; label: string }> = [
  { value: "needs-review", label: "Needs review" },
  { value: "stale", label: "Stale" },
  { value: "due", label: "Due for re-review" },
  { value: "all", label: "All assets" },
];

/**
 * Which assets each filter shows.
 *
 * "Needs review" is the BACKEND's definition (`needsReview` in
 * `shariah/reviewPack.ts`, and the universe's `counts.review`): an active asset
 * whose effective status is REVIEW — never screened, STALE, or deliberately
 * published as REVIEW. It used to be "not yet screened" only, so an asset a
 * reviewer had published as REVIEW vanished from the list while still being
 * counted under Review beside it, and the two numbers on one card disagreed.
 *
 * "Due for re-review" matches `counts.dueForReReview`: active and settled, but
 * researched longer ago than the advisory policy. Age demotes nothing; this
 * only finds them.
 */
export function filterUniverse(
  assets: readonly ShariahAssetState[],
  filter: ShariahUniverseFilter
): ShariahAssetState[] {
  switch (filter) {
    case "needs-review": return assets.filter((a) => a.binanceAvailable && a.effectiveStatus === "REVIEW");
    case "stale": return assets.filter((a) => a.lifecycle === "STALE");
    case "due": return assets.filter((a) => a.binanceAvailable && a.dueForReReview === true);
    case "all": return [...assets];
  }
}

/** What an empty list means under each filter, so "none" is never misread as "unread". */
export const UNIVERSE_FILTER_EMPTY: Record<ShariahUniverseFilter, string> = {
  "needs-review": "Nothing needs review — every active asset carries a settled classification.",
  stale: "No asset is STALE.",
  due: "No settled decision is due for re-review under the current policy.",
  all: "The registry holds no assets yet.",
};

/**
 * A refused or failed Shariah request, with the HTTP status it came back with.
 *
 * The message alone could not tell "your session has ended" (401) from "this
 * account may not do this" (403) from the server judging the request (400):
 * all three were read out of prose, and a 401 whose body says "not
 * authenticated" matched none of the patterns, so the page said nothing
 * useful. `detail` is the server's sentence, the shape `ownRefusal` reads.
 */
export class ShariahRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ShariahRequestError";
  }
  get detail(): string { return this.message; }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init.body !== null;
  const res = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) msg = body.error;
    } catch { /* keep status text */ }
    throw new ShariahRequestError(msg, res.status);
  }
  return res.json() as Promise<T>;
}

// ── Batch review workflow (SH-3) ────────────────────────────────────────────

export type ShariahMode = "off" | "enforce";

export interface ShariahReviewPackAsset {
  assetId: string;
  baseAsset: string;
  projectName: string | null;
  lifecycle: ShariahLifecycle;
  effectiveStatus: ShariahClassification;
  reviewReason: string;
  requiresFullFreshScreening: boolean;
  staleSince: string | null;
}

export interface ShariahReviewPack {
  format: string;
  policyVersion: string;
  generatedAt: string;
  batchSize: number;
  assetCount: number;
  needsReviewTotal: number;
  assets: ShariahReviewPackAsset[];
}

export interface ShariahImportIssue {
  index: number | null;
  assetId: string | null;
  baseAsset: string | null;
  message: string;
  /** The field to act on, when the problem is one field (e.g. `unresolvedUncertainties`). */
  field?: string;
}

/** The six researched answers, keyed as the results contract keys them. */
export const SHARIAH_ANSWER_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["project", "Project"],
  ["tokenFunction", "Token function"],
  ["rightsExposure", "Rights / economic exposure"],
  ["coreActivities", "Core / material activities"],
  ["prohibitedEvidence", "Prohibited-category evidence"],
  ["evidenceSufficiency", "Evidence sufficiency"],
];

export interface ShariahImportPreviewResult {
  assetId: string;
  baseAsset: string;
  classification: ShariahClassification;
  /** The researcher's own grounds. Shown, never interpreted. */
  reason: string;
  answers: Record<string, string>;
  prohibitedCategories: string[];
  evidenceCount: number;
  evidence: Array<{ url: string; title: string; publisher: string; retrievedAt: string; note: string }>;
  unresolvedUncertainties: string[];
  /**
   * ELIGIBLE while listing unresolved uncertainties. The backend refuses the
   * import unless the operator acknowledges this asset by id; the browser only
   * collects that acknowledgement, it does not decide that one is needed.
   */
  requiresAcknowledgement: boolean;
}

export interface ShariahImportPreview {
  reviewReceipt: string;
  policyVersion: string;
  researchCompletedAt: string;
  /** The pack the file says it answers, when it echoes one. */
  packGeneratedAt?: string | null;
  assetCount: number;
  counts: Record<ShariahClassification, number>;
  /** Asset ids the import request must acknowledge, in file order. */
  acknowledgementRequired?: string[];
  results: ShariahImportPreviewResult[];
}

/** The last pack downloaded in this page session — what an import is checked against. */
export interface ShariahLastPack {
  generatedAt: string;
  assetIds: readonly string[];
}

/**
 * Whether a results file answers the pack the operator last downloaded.
 *
 * Advisory, and deliberately browser-side: the backend validates every result
 * against the live registry whatever pack it came from, so this cannot make
 * anything publishable that would not be. What it catches is the human
 * mistake — pasting last week's file, or one researched from a colleague's
 * pack — that the registry check cannot see because the assets are all real.
 *
 * Held in page memory only (the Shariah surface keeps no browser storage), so
 * after a reload there is nothing to compare against and it says so.
 */
export function comparePreviewToPack(
  preview: Pick<ShariahImportPreview, "packGeneratedAt" | "results">,
  lastPack: ShariahLastPack | null
): { known: boolean; notInPack: string[]; differentPack: boolean } {
  if (!lastPack) return { known: false, notInPack: [], differentPack: false };
  const inPack = new Set(lastPack.assetIds);
  const notInPack = preview.results.filter((r) => !inPack.has(r.assetId)).map((r) => r.assetId);
  const echoed = preview.packGeneratedAt ?? null;
  const differentPack = echoed !== null && Date.parse(echoed) !== Date.parse(lastPack.generatedAt);
  return { known: true, notInPack, differentPack };
}

/** How the next pack is chosen: the queue (optionally sized / widened), or by hand. */
export type ShariahReviewPackRequest =
  | { size?: number; includeSettled?: boolean }
  | { assetIds: readonly string[] };

/** The most assets one pack (and one import) can carry — `MAX_REVIEW_BATCH_SIZE`. */
export const MAX_REVIEW_PACK_ASSETS = 100;

/**
 * The review-pack URL for a request. An explicit selection sends ONLY
 * `assetIds`: the backend refuses `size` beside it, because a size smaller than
 * the selection would silently drop assets chosen by name.
 */
export function reviewPackPath(request: ShariahReviewPackRequest = {}): string {
  const params = new URLSearchParams();
  if ("assetIds" in request) {
    params.set("assetIds", request.assetIds.join(","));
  } else {
    if (request.size) params.set("size", String(request.size));
    if (request.includeSettled) params.set("includeSettled", "true");
  }
  const query = params.toString();
  return `/api/shariah/review-pack${query ? `?${query}` : ""}`;
}

/*
 * Where "sign in again" goes, and where it brings the operator back to.
 *
 * The login page already honours `?next=` (validated by `safeNextPath`), and
 * this page already opens the Screening tab for `?view=screening`. Without it
 * a sign-in after an expired session landed on the chart. The pasted results
 * are deliberately NOT kept across it — this surface keeps no browser storage
 * — so the copy that offers this link says so.
 */
export const SHARIAH_SIGN_IN_HREF = `/login?next=${encodeURIComponent("/shariah?view=screening")}`;

function httpStatusOf(cause: unknown): number | null {
  const status = (cause as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

/** The session ended (401), as opposed to any other refusal. */
export function sessionEnded(cause: unknown): boolean {
  return httpStatusOf(cause) === 401;
}

/** The two refusals that are about WHO is asking, in the reader's words; null for any other. */
export function identityRefusal(cause: unknown): string | null {
  const status = httpStatusOf(cause);
  if (status === 401) {
    return "Your session has ended — sign in again (you will return here). "
      + "Text pasted on this page is not kept, so copy it first if you need it.";
  }
  if (status === 403) {
    // OWNER17:ACCT-B: every account changes its own Shariah work; a 403 is an installation-wide action.
    return "This account cannot do this: it is an installation-wide action for whoever runs this server, not one account's own Shariah work.";
  }
  return null;
}

/**
 * Assets that need a reviewer's attention, in the review queue's own order:
 * STALE, then UNSCREENED, then settled decisions due for re-review.
 *
 * "Select due assets" used to pick only the last group, so it stayed disabled
 * while every asset on a freshly synced install was UNSCREENED. UNSCREENED and
 * STALE are taken whether or not the ticker is still listed, because the
 * "Needs attention" count beside the button counts them that way; a due
 * decision only while it is active, as `counts.dueForReReview` does.
 */
export function assetsNeedingAttention(assets: readonly ShariahAssetState[]): ShariahAssetState[] {
  const rank = (a: ShariahAssetState): number =>
    a.lifecycle === "STALE" ? 0 : a.lifecycle === "UNSCREENED" ? 1
      : a.dueForReReview === true && a.binanceAvailable ? 2 : -1;
  return assets.filter((a) => rank(a) >= 0)
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .map(({ a }) => a);
}

/** "BTC, ETH, SOL (3)" — and "… and N more" past ten, so a 100-asset pack is still one line. */
export function namedAssetList(baseAssets: readonly string[], shown = 10): string {
  const head = baseAssets.slice(0, shown).join(", ");
  const more = baseAssets.length > shown ? ` and ${baseAssets.length - shown} more` : "";
  return `${head}${more} (${baseAssets.length})`;
}

/** The import URL, carrying the operator's per-asset acknowledgements beside the document. */
export function importResultsPath(acknowledgedAssetIds: readonly string[] = []): string {
  return acknowledgedAssetIds.length === 0
    ? "/api/shariah/review-results/import"
    : `/api/shariah/review-results/import?acknowledgedAssetIds=${acknowledgedAssetIds.map(encodeURIComponent).join(",")}`;
}

export interface ShariahImportSummary {
  policyVersion: string;
  researchCompletedAt: string;
  importedCount: number;
  counts: Record<ShariahClassification, number>;
  publishedBy: string;
  outcomes: Array<{
    assetId: string; baseAsset: string;
    classification: ShariahClassification; publicationId: string; evidenceIds: string[];
  }>;
}

/**
 * The one status answer every trading surface reads.
 *
 * It is the BACKEND GATE's own decision, not raw registry fields for a
 * component to interpret: `buyAllowed` is what the backend would actually do
 * with a BUY right now, so a screener cell, a chart badge and the order panel
 * cannot disagree with enforcement or with each other. `sellAllowed` is always
 * true and is stated rather than inferred.
 */
export interface ShariahSymbolStatus {
  symbol: string;
  mode: ShariahMode;
  shariah: {
    mode: ShariahMode;
    policyVersion: string | null;
    assetId: string | null;
    baseAsset: string | null;
    effectiveStatus: ShariahClassification;
    publicationId: string | null;
  };
  buyAllowed: boolean;
  buyBlockedReason: string | null;
  sellAllowed: true;
  /**
   * R20-09: set when the instrument's canonical type settled the status (no
   * account decision exists or is needed): conventional derivatives are
   * EXCLUDED; indices, FX/metal contracts and stocks/funds are REVIEW.
   * Absent from an older backend.
   */
  instrumentRule?: ShariahInstrumentRule | null;
  /** R20-08: the account's stock methodology and its evaluation, when it answered for a stock. */
  equity?: EquityGateAnswer | null;
}

export type ShariahInstrumentRule =
  | "conventional_derivative" | "reference_index" | "fx_metal_contract_unresolved" | "equity_fund_unassessed"
  | "equity_methodology";

// ── R20-08: personal stock-screening methodology (AAOIFI SS 21) ────────────

export type EquityMethodologyId = "AAOIFI_SS21_TS1";

export interface EquityMethodologyProfile {
  id: EquityMethodologyId;
  label: string;
  shortLabel: string;
  implementationVersion: string;
  standard: string;
  sourceUrl: string;
  statusUrl: string;
  availability: "available_with_stated_interpretations";
  description: string;
  disclaimer: string;
  conditions: string[];
  interpretations: string[];
  effect: string;
  openQuestions: string[];
}

export interface EquityConditionResult {
  key: string;
  section: string;
  outcome: "PASS" | "FAIL" | "REVIEW";
  inequality: string | null;
  reason: string;
}

export interface EquityEvaluation {
  methodology: EquityMethodologyId;
  implementationVersion: string;
  status: ShariahClassification;
  conditions: EquityConditionResult[];
  summary: string;
  purificationPerShare: string | null;
  evaluatedAt: string;
}

export interface EquityGateAnswer {
  methodology: EquityMethodologyId;
  label: string;
  implementationVersion: string;
  sourceUrl: string;
  factSetId: string | null;
  evaluation: EquityEvaluation;
}

export interface EquityMethodologyState {
  selected: EquityMethodologyId | null;
  profiles: EquityMethodologyProfile[];
  changes: { from: string | null; to: string | null; changedBy: string; changedAt: string }[];
}

export interface EquityFactSet {
  factSetId: string;
  instrumentId: string;
  /** The original imported document (TS_EQUITY_FACTS_V1), exportable as-is. */
  facts: { security: { instrumentId: string; issuerName: string; ticker: string };
    financials: { balanceSheetDate: string; currency: string; statementKind: "audited_annual" | "latest_reported" } } & Record<string, unknown>;
  factsSha256: string;
  sourceLabel: string | null;
  importedBy: string; importedAt: string;
  adoptedBy: string | null; adoptedAt: string | null;
  supersededAt: string | null;
  state: "imported" | "adopted" | "superseded";
  /** The document evaluated under AAOIFI SS 21 (preview; only the adopted one is in force, once selected). */
  preview: EquityEvaluation;
}

// ── Shariah Mode, and whether the executing side agrees ─────────────────────

/**
 * What `/api/shariah/mode` answers, in full.
 *
 * ── The gap this type closes ───────────────────────────────────────────────
 *
 * The backend reports four things about enforcement, and the browser used to
 * be typed for one of them: `{ mode }`. So a console that read "Shariah Mode:
 * ON" was reporting THIS PLATFORM's stored setting and nothing else, while the
 * three fields that say whether the executing Bot is actually enforcing —
 * `botMode`, `inSync`, and `botFloorPushed` on a mutation — were fetched over
 * the wire, discarded by the type, and never rendered.
 *
 * That is not a cosmetic omission. The Bot accepts direct TradingView webhook
 * signals this Platform never sees, and only the Bot's own floor gates those.
 * An operator shown a green "ON" while the Bot's floor was unknown, off, or
 * never armed at all would believe the installation was protected on a path it
 * was not. The backend already refuses to claim otherwise (see
 * `shariah/botEnforcement.ts`); this is the browser catching up.
 *
 * Every field beyond `mode` is optional, because the GET and the PUT answer
 * with different subsets and an error body answers with fewer still.
 */
export interface ShariahModeResponse {
  mode: ShariahMode;
  policyVersion?: string | null;
  /** The Bot's own floor. `null` means unreachable — which is unknown, not off. */
  botMode?: ShariahMode | null;
  /** Whether the two agree. `null` when the Bot's answer is unknown. */
  inSync?: boolean | null;
  /**
   * Reads: whether a Bot control channel (URL + HMAC key) is configured at
   * all. `false` is "no Bot to talk to" — not armed — which a reload must not
   * turn into "unreachable"; absent (older API) is not stated.
   */
  botControlChannel?: boolean | null;
  /**
   * Mutations only: whether a floor was actually pushed to a Bot.
   *
   * `false` means this installation has no Bot control channel configured, so
   * nothing was armed. It is a real deployment and a truthful answer — and it
   * must never be rendered as confirmed enforcement.
   */
  botFloorPushed?: boolean;
  /**
   * OWNER17:ACCT-B review H1: whether the execution Bot's installation floor
   * (signals that carry no account's decision) follows THIS account's Mode.
   * It follows only the account that owns the installation's Bot data; for
   * every other account it is `false`, and the Bot is not read or pushed.
   */
  botFloorApplies?: boolean;
  /**
   * R25 audit M-2: a Mode turned ON while the execution Bot could not be armed.
   * The Mode IS on for every Platform path; the Platform keeps retrying the
   * Bot. `warning` is the sentence to show.
   */
  botSync?: "pending";
  warning?: string;
}

/** The same answer with every field present, so readers never branch on undefined. */
export interface ShariahModeState {
  mode: ShariahMode;
  policyVersion: string | null;
  botMode: ShariahMode | null;
  inSync: boolean | null;
  botFloorPushed: boolean | null;
  botControlChannel: boolean | null;
  botFloorApplies: boolean | null;
}

/**
 * Widen a response into a total state.
 *
 * An absent field becomes `null` — "not stated" — never `false` and never
 * `off`. Inventing agreement is the exact failure this whole path exists to
 * prevent, and a defaulted `false` reads as a claim.
 */
export function normalizeShariahMode(
  response: ShariahModeResponse | null | undefined,
  previous: ShariahModeState | null = null
): ShariahModeState {
  if (!response) return previous ?? { mode: "off", policyVersion: null, botMode: null, inSync: null, botFloorPushed: null,
    botControlChannel: null, botFloorApplies: null };
  const mode: ShariahMode = response.mode === "enforce" ? "enforce" : "off";
  const botMode = response.botMode === "enforce" || response.botMode === "off"
    ? response.botMode : null;
  return {
    mode,
    policyVersion: typeof response.policyVersion === "string" ? response.policyVersion : null,
    botMode,
    inSync: typeof response.inSync === "boolean" ? response.inSync : null,
    botFloorPushed: typeof response.botFloorPushed === "boolean" ? response.botFloorPushed : null,
    botControlChannel: typeof response.botControlChannel === "boolean" ? response.botControlChannel
      : previous?.botControlChannel ?? null,
    botFloorApplies: typeof response.botFloorApplies === "boolean" ? response.botFloorApplies
      : previous?.botFloorApplies ?? null,
  };
}

export type ShariahSyncLevel =
  /** Platform enforcement is off, so no Bot floor is claimed or required. */
  | "off"
  /** Platform enforces and the Bot confirms the same floor. */
  | "confirmed"
  /** Platform enforces; the Bot's floor could not be established. */
  | "unknown"
  /** Platform and Bot disagree. */
  | "drift";

export interface ShariahSyncView {
  level: ShariahSyncLevel;
  /** Short badge text. Never colour alone — the word carries the state. */
  label: string;
  /** The sentence an operator can act on. */
  detail: string;
  /** True ONLY when the Bot's floor is confirmed armed. Nothing else sets it. */
  botEnforcing: boolean;
}

/**
 * What to show the operator about Platform/Bot enforcement agreement.
 *
 * The order of the checks is the safety argument:
 *
 *   1. Not enforcing here → nothing to confirm. Enforcing, but the floor
 *      follows another account (`botFloorApplies: false`) → nothing to confirm.
 *   2. A mutation that reported `botFloorPushed: false`, or a read that says no
 *      control channel is configured → no channel, no floor ("not armed").
 *      This is checked before anything else because it is the one case that
 *      returns 200 with nothing armed, and it must never reach "confirmed".
 *   3. The Bot's answer is missing → unknown. Not off, not confirmed.
 *   4. The two disagree → drift, named on both sides.
 *   5. Only then, and only when both fields positively agree → confirmed.
 */
export function describeShariahSync(state: ShariahModeState | null): ShariahSyncView {
  if (!state) {
    return {
      level: "unknown",
      label: "Bot floor: checking",
      detail: "The execution Bot's enforcement floor has not been read yet.",
      botEnforcing: false,
    };
  }

  /*
   * R25 shariah-fixes review F2: OFF here while the Bot still enforces (an OFF
   * the Bot could not be told about, or one turned off elsewhere). Direct
   * webhook BUYs are still refused by the Bot, so this must not read
   * "not required … trading behaviour is unchanged".
   */
  if (state.mode !== "enforce" && state.botMode === "enforce" && state.inSync === false
      && state.botFloorApplies !== false) {
    return {
      level: "drift",
      label: "Bot floor: still enforcing",
      detail: "Your Shariah Mode is OFF on this Platform, but the execution Bot still enforces its floor, so "
        + "a signal sent straight to a Bot webhook is still refused unless it carries a Platform decision. "
        + "Use Re-send to Bot once the Bot is reachable to make the two agree.",
      botEnforcing: false,
    };
  }

  /*
   * R25 final review part 5: OFF here, a control channel exists, and the Bot
   * did not answer (e.g. an OFF it could not be told about while it was down).
   * Whether it still enforces is unknown. A confirmed OFF push
   * (`botFloorPushed: true`) is the one answer that settles it.
   */
  if (state.mode !== "enforce" && state.botMode === null && state.botControlChannel === true
      && state.botFloorApplies !== false && state.botFloorPushed !== true) {
    return {
      level: "unknown",
      label: "Bot floor: unknown",
      detail: "Your Shariah Mode is OFF on this Platform. The execution Bot could not be reached, so whether "
        + "it still enforces its floor (refusing signals sent straight to a Bot webhook) is unknown, not "
        + "off. Use Re-send to Bot once the Bot is reachable.",
      botEnforcing: false,
    };
  }

  if (state.mode !== "enforce") {
    return {
      level: "off",
      label: "Bot floor: not required",
      detail: "Your account's Shariah Mode is OFF, so your trades are not screened and no Bot "
        + "enforcement floor is claimed for you. Trading behaviour is unchanged.",
      botEnforcing: false,
    };
  }

  /*
   * OWNER17:ACCT-B review H1: the Bot's installation floor follows only the
   * account that owns the installation's Bot data. For any other account it
   * is neither armed nor claimed by this Mode — said in words, never as
   * "not armed" (which would read as a fault) or "enforcing".
   */
  if (state.botFloorApplies === false) {
    return {
      level: "off",
      label: "Bot floor: not used by your account",
      detail: "Your Shariah Mode is ON: every BUY this Platform places for your account is checked "
        + "against your own decisions. The execution Bot's installation floor, for signals sent "
        + "straight to a Bot webhook, follows the account that owns this installation's Bot, not yours.",
      botEnforcing: false,
    };
  }

  if (state.botFloorPushed === false || state.botControlChannel === false) {
    return {
      level: "unknown",
      label: "Bot floor: not armed",
      detail: "This Platform enforces, but no execution Bot control channel is configured, so "
        + "no floor was pushed to a Bot. Every path this Platform originates is gated; a signal "
        + "sent straight to a Bot webhook is not gated by this Platform.",
      botEnforcing: false,
    };
  }

  if (state.botMode === null || state.inSync === null) {
    return {
      level: "unknown",
      label: "Bot floor: unknown",
      detail: "This Platform enforces. The execution Bot could not be reached, so its floor is "
        + "unknown — which is not the same as off, and not a confirmation. Use Re-send to Bot "
        + "once the Bot is reachable.",
      botEnforcing: false,
    };
  }

  if (state.inSync !== true || state.botMode !== state.mode) {
    return {
      level: "drift",
      label: "Bot floor: out of sync",
      detail: `This Platform enforces but the execution Bot reports its floor as `
        + `"${state.botMode}". The two must agree before either can be trusted — use Re-send to Bot `
        + "to converge them.",
      botEnforcing: false,
    };
  }

  return {
    level: "confirmed",
    label: "Bot floor: enforcing",
    detail: "This Platform enforces and the execution Bot confirms the same floor, so a signal "
      + "sent straight to a Bot webhook is gated too.",
    botEnforcing: true,
  };
}

/** An import rejection carries every problem in the file, not just the first. */
export class ShariahImportError extends Error {
  constructor(
    message: string,
    readonly issues: ShariahImportIssue[],
    /** The HTTP status, so a refusal of the FILE is told apart from a failed service. */
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "ShariahImportError";
  }
}

/**
 * The pasted or chosen text could not be read as a results file at all.
 *
 * Its own class because it is the operator's paste that is wrong, not the
 * service and not the universe: it is said under the paste box, as one of the
 * file's problems, and was being shown as "The Shariah universe could not be
 * read" across the top of the page.
 */
export class ResultsFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResultsFileError";
  }
}

async function reqWithIssues<T>(path: string, body: unknown, reviewReceipt?: string): Promise<T> {
  const res = await fetch(path, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "content-type": "application/json", ...(reviewReceipt ? { "x-shariah-review-receipt": reviewReceipt } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let issues: ShariahImportIssue[] = [];
    try {
      const parsed = (await res.json()) as { error?: string; issues?: ShariahImportIssue[] };
      if (parsed.error) message = parsed.error;
      if (Array.isArray(parsed.issues)) issues = parsed.issues;
    } catch { /* keep status text */ }
    throw new ShariahImportError(message, issues, res.status);
  }
  return res.json() as Promise<T>;
}

export interface PublishRequest {
  classification: ShariahClassification;
  reason: string;
  prohibitedCategories: string[];
  evidenceIds: string[];
  reviewedAt: string;
}

/** `POST /api/shariah/universe/sync` — `backend/src/shariah/sync.ts` returns base-asset LISTS. */
export interface ShariahUniverseSyncResult {
  policyVersion: string;
  qualifying: number;
  created: string[];
  reactivated: string[];
  deactivated: string[];
}

/** "1 citation", "2 citations" — a count that reads as English, not "1 citations". */
export function countLabel(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/*
 * A sync can move hundreds of assets; the notice names the first few and
 * counts the rest rather than printing the whole registry into one line.
 */
const SYNC_NAMES_SHOWN = 10;

function syncPart(assets: readonly string[], label: string): string {
  if (assets.length === 0) return `0 ${label}`;
  const shown = assets.slice(0, SYNC_NAMES_SHOWN).join(", ");
  const more = assets.length > SYNC_NAMES_SHOWN ? `, +${assets.length - SYNC_NAMES_SHOWN} more` : "";
  return `${assets.length} ${label} (${shown}${more})`;
}

/**
 * The notice after a universe sync.
 *
 * The client typed `created`/`reactivated`/`deactivated` as numbers while the
 * backend sends base-asset arrays, so the page interpolated the arrays and
 * printed "BTC,ETH,SOL newly discovered, relisted, no longer tracked" — an
 * empty list rendered as nothing at all, and a count as a list of names.
 */
export function formatUniverseSync(r: ShariahUniverseSyncResult): string {
  return `Universe synced against ${countLabel(r.qualifying,
    "qualifying Binance Spot USDT base asset", "qualifying Binance Spot USDT base assets")}: `
    + `${syncPart(r.created, "newly discovered")}, ${syncPart(r.reactivated, "relisted")}, `
    + `${syncPart(r.deactivated, "no longer tracked")}. `
    + "Newly discovered assets are UNSCREENED, which counts as REVIEW — nothing "
    + "here has been classified, and nothing new can be bought until you publish a decision.";
}

// ── OWNER17 SH-01 B2: sharing decisions between accounts ─────────────────────

export interface ShariahExchangeListing { canonicalId: string; venue: string; base: string; quote: string }

/** One of this account's completed decisions, as offered for export. */
export interface ShariahExportableDecision {
  assetId: string; listing: ShariahExchangeListing; classification: ShariahClassification; reviewedAt: string | null;
}

export type ShariahExchangeCategory = "addition" | "duplicate" | "conflict" | "stale" | "incompatible" | "invalid";

export interface ShariahExchangePreviewItem {
  index: number;
  digest: string;
  category: ShariahExchangeCategory;
  reasons: string[];
  listing: ShariahExchangeListing | null;
  projectName: string | null;
  classification: ShariahClassification | null;
  adoptAs: ShariahClassification | null;
  inBulk: boolean;
  reviewedAt: string | null;
  publishedAt: string | null;
  evidenceCount: number;
  /** Review F2: the source's grounds. */
  reason: string | null;
  policyVersion: string | null;
  prohibitedCategories: string[];
  evidence: { url: string | null; title: string | null; publisher: string | null; retrievedAt: string | null; note: string | null }[];
  provenance: {
    decidedBy: string; origin: string;
    originalSource: { label: string; exportId: string | null; origin: string; publishedAt: string | null } | null;
  } | null;
  mine: { classification: ShariahClassification; reviewedAt: string | null } | null;
  assetId: string | null;
}

export interface ShariahExchangePreview {
  format: string;
  exportId: string;
  exportedAt: string;
  sourceLabel: string;
  itemCount: number;
  counts: Record<ShariahExchangeCategory, number>;
  items: ShariahExchangePreviewItem[];
}

export interface ShariahExchangeAdoptResult {
  exportId: string;
  adopted: { index: number; digest: string; assetId: string; classification: ShariahClassification; publicationId: string }[];
  skipped: { index: number; digest: string; category: ShariahExchangeCategory; reason: string }[];
}

/** The preview table's word for each category: plain, and the same in the counts line. */
export const EXCHANGE_CATEGORY_LABEL: Record<ShariahExchangeCategory, string> = {
  addition: "New for you",
  duplicate: "Same as yours",
  conflict: "Differs from yours",
  stale: "Out of date",
  incompatible: "Listing not covered",
  invalid: "Not valid",
};

/** The export file, as the server wrote it, saved byte-for-byte (its digests depend on it). */
export function exportDecisionsPath(selection: { all: true } | { assetIds: readonly string[] }, label: string): string {
  const q = new URLSearchParams();
  if ("all" in selection) q.set("all", "true"); else q.set("assetIds", selection.assetIds.join(","));
  if (label.trim()) q.set("label", label.trim());
  return `/api/shariah/exchange/export?${q.toString()}`;
}

export const shariahApi = {
  universe: () => req<ShariahUniverse>("/api/shariah/universe"),

  /*
   * Discover which Binance Spot USDT base assets this install tracks.
   *
   * `POST /api/shariah/universe/sync` describes itself as "the registry's only
   * production entry point" and had NO caller — no button, no client method,
   * no script. So a fresh install had an empty registry, every symbol resolved
   * to REVIEW, and turning Shariah Mode on was a total BUY stop with no action
   * inside the product that could lift it. The whole feature was unreachable
   * without curl.
   *
   * Discovery is not classification: the route creates every newly seen asset
   * UNSCREENED, which reads as REVIEW, and has no path that writes ELIGIBLE or
   * EXCLUDED. Running it can never widen what may be bought.
   */
  syncUniverse: () => req<ShariahUniverseSyncResult>("/api/shariah/universe/sync", { method: "POST" }),
  asset: (assetId: string) => req<ShariahAssetDetail>(`/api/shariah/assets/${assetId}`),
  addEvidence: (assetId: string, body: Omit<ShariahEvidence, "id" | "assetId" | "createdAt">) =>
    req<ShariahEvidence>(`/api/shariah/assets/${assetId}/evidence`, {
      method: "POST", body: JSON.stringify(body),
    }),
  publish: (assetId: string, body: PublishRequest) =>
    req<ShariahPublication>(`/api/shariah/assets/${assetId}/publications`, {
      method: "POST", body: JSON.stringify(body),
    }),
  snapshots: () => req<{ snapshots: ShariahSnapshotMeta[] }>("/api/shariah/snapshots"),
  /** One frozen snapshot with its full membership — what Research consumes. */
  snapshot: (snapshotId: string) =>
    req<ShariahSnapshot>(`/api/shariah/snapshots/${encodeURIComponent(snapshotId)}`),
  createSnapshot: () => req<ShariahSnapshotMeta>("/api/shariah/snapshots", { method: "POST" }),
  /** OWNER17 SH-01 B1: adopt legacy decisions as this account's own — chosen ones, or every adoptable one. */
  adoptLegacy: (body: { assetIds: string[] } | { all: true }) =>
    req<ShariahLegacyAdoption>("/api/shariah/legacy/adopt", { method: "POST", body: JSON.stringify(body) }),

  /** R20-08: this account's stock methodology, its equity facts, import and explicit adoption. */
  equityMethodology: () => req<EquityMethodologyState>("/api/shariah/equity-methodology"),
  setEquityMethodology: (methodology: EquityMethodologyId | null) =>
    req<{ selected: EquityMethodologyId | null; previous: EquityMethodologyId | null }>("/api/shariah/equity-methodology", {
      method: "PUT", body: JSON.stringify({ methodology, confirm: true }),
    }),
  equityFacts: () => req<{ selected: EquityMethodologyId | null; factSets: EquityFactSet[] }>("/api/shariah/equity-facts"),
  importEquityFacts: (facts: unknown, sourceLabel?: string) =>
    req<{ factSet: EquityFactSet }>("/api/shariah/equity-facts/import", {
      method: "POST", body: JSON.stringify({ facts, ...(sourceLabel ? { sourceLabel } : {}) }),
    }),
  adoptEquityFacts: (factSetId: string) =>
    req<{ factSet: EquityFactSet }>(`/api/shariah/equity-facts/${encodeURIComponent(factSetId)}/adopt`, { method: "POST" }),

  /** R21 item 4: this account's cross-venue reuse picture, and an explicit per-listing adoption. */
  crossVenue: () => req<CrossVenueOverview>("/api/shariah/cross-venue"),
  adoptCrossVenue: (items: readonly { instrumentId: string; fromPublicationId: string }[]) =>
    req<CrossVenueAdoptResult>("/api/shariah/cross-venue/adopt", { method: "POST", body: JSON.stringify({ items }) }),

  /** OWNER17 SH-01 B2: this account's completed decisions, the export, a file's preview, and a deliberate adoption. */
  exportableDecisions: () => req<{ decisions: ShariahExportableDecision[] }>("/api/shariah/exchange/decisions"),
  exportDecisions: (selection: { all: true } | { assetIds: readonly string[] }, label: string) =>
    req<unknown & { exportedAt: string; itemCount: number }>(exportDecisionsPath(selection, label)),
  previewExchange: (document: unknown) =>
    req<ShariahExchangePreview>("/api/shariah/exchange/preview", { method: "POST", body: JSON.stringify(document) }),
  adoptExchange: (document: unknown, select: "all" | readonly string[], replace: readonly string[]) =>
    req<ShariahExchangeAdoptResult>("/api/shariah/exchange/adopt", {
      method: "POST", body: JSON.stringify({ document, select, replace }),
    }),

  /** The next batch to research (20 by default, server-side), or exactly the assets chosen. */
  reviewPack: (request: ShariahReviewPackRequest = {}) =>
    req<ShariahReviewPack>(reviewPackPath(request)),
  previewResults: (document: unknown) =>
    reqWithIssues<ShariahImportPreview>("/api/shariah/review-results/preview", document),
  importResults: (document: unknown, reviewReceipt: string, acknowledgedAssetIds: readonly string[] = []) =>
    reqWithIssues<ShariahImportSummary>(importResultsPath(acknowledgedAssetIds), document, reviewReceipt),

  mode: () => req<ShariahModeResponse>("/api/shariah/mode"),
  /* Append-only: who changed the mode, when, and whether the Bot floor moved. */
  modeHistory: () => req<{ changes: ShariahModeChange[] }>("/api/shariah/mode/history"),
  reviewPolicy: () => req<ShariahReviewPolicy>("/api/shariah/review-policy"),
  setReviewPolicy: (reviewMaxAgeDays: number | null) =>
    req<ShariahReviewPolicy>("/api/shariah/review-policy", {
      method: "PUT", body: JSON.stringify({ reviewMaxAgeDays }),
    }),
  setMode: (mode: ShariahMode) =>
    req<ShariahModeResponse>("/api/shariah/mode", { method: "PUT", body: JSON.stringify({ mode }) }),

  /** R26 M-4. Throws `ShariahLapseConfirmation` when the server asks for `confirm` first. */
  setCompliancePolicy: async (policy: ShariahCompliancePolicy, confirm = false): Promise<ShariahCompliancePolicy> => {
    const res = await fetch("/api/shariah/compliance-policy", { method: "PUT", credentials: "same-origin",
      cache: "no-store", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...policy, ...(confirm ? { confirm: true } : {}) }) });
    const body = await res.json().catch(() => ({})) as { error?: string; code?: string; wouldLapse?: number };
    if (res.status === 409 && body.code === "confirm_lapse") {
      throw new ShariahLapseConfirmation(body.error ?? "Confirm first.", body.wouldLapse ?? 0);
    }
    if (!res.ok) throw new ShariahRequestError(body.error ?? `${res.status} ${res.statusText}`, res.status);
    return body as unknown as ShariahCompliancePolicy;
  },

  /** R26 M-3: this account's resting LIMIT BUYs, each with the gate's answer now. */
  restingBuys: () => req<{ enabled: boolean; orders: ShariahRestingBuy[]; affectedCount: number }>("/api/shariah/resting-buys"),
  /** R26 M-3: cancel exactly these, after the owner confirmed. SELLs are never touched. */
  cancelRestingBuys: (orderIds: readonly string[], requestId: string) =>
    req<{ results: ShariahRestingBuyCancel[] }>("/api/shariah/resting-buys/cancel", {
      method: "POST", body: JSON.stringify({ orderIds, confirm: true, requestId }) }),

  status: (symbol: string) =>
    req<ShariahSymbolStatus>(`/api/shariah/status?symbol=${encodeURIComponent(symbol)}`),
  /**
   * OWNER17 SH-01C: the same gate answer for many exact identities at once (a
   * Screener page), in requests of at most SHARIAH_STATUS_BATCH. Each answer
   * echoes the identity it was asked for.
   */
  statuses: async (symbols: readonly string[]): Promise<ShariahSymbolStatus[]> => {
    const answers: ShariahSymbolStatus[] = [];
    for (let i = 0; i < symbols.length; i += SHARIAH_STATUS_BATCH) {
      const chunk = symbols.slice(i, i + SHARIAH_STATUS_BATCH);
      const page = await req<{ statuses: ShariahSymbolStatus[] }>(
        `/api/shariah/status?symbols=${encodeURIComponent(chunk.join(","))}`);
      answers.push(...page.statuses);
    }
    return answers;
  },
};

/** The server's per-request limit for `shariahApi.statuses` (MAX_STATUS_SYMBOLS). */
export const SHARIAH_STATUS_BATCH = 100;

/**
 * Saves a review pack as a file the operator hands to an external reviewer (ChatGPT or a person).
 *
 * A Blob + object URL rather than a data: URL because a 20-asset pack with
 * prior context comfortably exceeds what some browsers accept in a navigable
 * data: URL. Returns false when there is no DOM (SSR), so callers can render
 * without branching on it.
 */
export function downloadReviewPack(pack: ShariahReviewPack): boolean {
  return downloadJsonFile(`shariah-review-pack-${pack.generatedAt.replace(/[:.]/g, "-")}.json`, pack);
}

/**
 * Saves a frozen universe snapshot as JSON, for Research.
 *
 * The read contract existed (`GET /api/shariah/snapshots/:id`) and nothing in
 * the product reached it, so getting the one artefact Research runs are meant
 * to cite meant curl. The file is the backend's answer byte-for-byte —
 * content hash included — so a run that records the snapshot id and hash can
 * be checked against it.
 */
export function downloadSnapshot(snapshot: ShariahSnapshot): boolean {
  return downloadJsonFile(
    `shariah-snapshot-${snapshot.snapshotId}-${snapshot.contentHash.slice(0, 12)}.json`, snapshot);
}

/** The one Blob-download path both files use. False without a DOM (SSR). */
export function downloadJsonFile(filename: string, data: unknown): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return true;
}

/**
 * Parses a pasted or uploaded results file.
 *
 * Deliberately does NOTHING but `JSON.parse`: the browser never validates the
 * contract, never repairs a field and never decides what is publishable. The
 * backend import boundary owns all of that, and a preview that disagreed with
 * it would be worse than no preview at all.
 */
export function parseResultsFile(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new ResultsFileError("Paste or choose a results file first.");
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    // The parser's own finding — where it stopped — is what tells the
    // operator whether they pasted a markdown fence, commentary or half a file.
    const where = e instanceof Error ? e.message.replace(/\.$/, "") : "it could not be parsed";
    throw new ResultsFileError(
      `The pasted text is not a JSON document: ${where}. Paste only the JSON document the reviewer `
      + "returned — no markdown fence, no commentary."
    );
  }
}

/** Legacy Screener rows may use a config symbol such as BTC/USDT. Never
 * interpret one as the Binance registry listing on another or unknown venue. */
export function binanceScreenerPair(symbol: string, market: { exchange: string; spot: boolean; market_type: string } | undefined): string | null {
  if (market?.exchange.toLowerCase() !== "binance" || !market.spot || market.market_type !== "spot") return null;
  const match = /^(?:BINANCE:)?([A-Z0-9]{1,20})[/-]?USDT$/i.exec(symbol);
  return match ? `${match[1]!.toUpperCase()}USDT` : null;
}

/**
 * OWNER17 SH-01C: the exact identity a Screener row's Shariah status is read
 * by — the one the row's chart link already names. On Binance, the compact
 * Spot USDT pair (unchanged); on another venue, the exact canonical spot
 * listing (Coinbase today). A row that cannot be named exactly (Kraken's own
 * codes, an unresolved or mismatched symbol) has none and reads UNKNOWN —
 * never another venue's or a similar ticker's decision.
 */
export function screenerShariahIdentity(
  row: ScreenerRow, snapshot: { exchange: string; market: MarketIdentity },
): string | null {
  // R20-02: an own-list row names its exact instrument itself, on any venue.
  if (row.market?.instrument_id) {
    const exact = platformSpotSymbol(row);
    return exact && exact.startsWith("instrument:v1:") ? exact : null;
  }
  if (snapshot.exchange.toLowerCase() === "binance") {
    return binanceScreenerPair(row.symbol, snapshot.market)
      ? binanceScreenerPair(row.symbol, row.market ?? snapshot.market) : null;
  }
  if (row.market?.exchange !== snapshot.exchange) return null;
  const exact = platformSpotSymbol(row);
  return exact && exact.startsWith("instrument:v1:") ? exact : null;
}

/** The Screener's Shariah column value. */
export type ScreenerShariahStatus = ShariahClassification | "UNKNOWN";

/**
 * The gate's answer as one Screener value: a listing with no registry
 * identity reads UNKNOWN; anything else is its effective status (UNSCREENED
 * and STALE already read REVIEW). The quote currency plays no part (owner
 * decision 2026-12-18).
 */
export function screenerShariahStatus(status: ShariahSymbolStatus | undefined): ScreenerShariahStatus {
  if (!status) return "UNKNOWN";
  // R20-09: a type rule is the gate's own answer (derivative EXCLUDED; index, FX/metal,
  // stock/fund REVIEW) with no registry decision — read it as the ticket does.
  if (status.instrumentRule) return status.shariah.effectiveStatus;
  const { assetId, effectiveStatus } = status.shariah;
  return assetId === null ? "UNKNOWN" : effectiveStatus;
}

/**
 * R20-09: symbol search under Shariah Mode lists the markets the gate would
 * let this account buy first, and keeps every other row (marked, never
 * hidden). A stable partition: the pinned row (the chart's own instrument)
 * keeps its lead, and within each group the search's own order (relevance or
 * A–Z) is unchanged. A row with no answer yet stays with the others.
 */
export function eligibleFirst<T>(
  rows: readonly T[], keyOf: (row: T) => string,
  statuses: ReadonlyMap<string, Pick<ShariahSymbolStatus, "buyAllowed">>, pinned: (row: T) => boolean,
): T[] {
  const rank = (row: T) => pinned(row) ? 0 : statuses.get(keyOf(row))?.buyAllowed ? 1 : 2;
  return rows.map((row, i) => ({ row, i, r: rank(row) }))
    .sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.row);
}

// ── Research workflow (SHARIAH-01): ① choose ② export ③ import ④ approve ──────

export type ShariahInstrumentClass = "crypto_spot" | "crypto_derivative" | "security" | "other";

/** The one supported market, and every other market with the plain reason it cannot be researched yet. */
export interface ShariahResearchVenue {
  id: string;
  label: string;
  supported: boolean;
  reason: string | null;
  /** Crypto spot, crypto derivatives, securities or other instruments. Optional for older servers. */
  instrumentClass?: ShariahInstrumentClass;
  classLabel?: string;
  /** OWNER17 SH-01: the market-data venue (COINBASE, KRAKEN) of a researchable spot market other than Binance. */
  venueId?: string;
  /**
   * R20-07: how many listings this market's stored list holds now (researchable
   * markets only). A stored count, not a reachability claim. Absent on older servers.
   */
  listedCount?: number;
}

/**
 * R20-07: the market the research page opens on.
 *
 * The reader's own earlier explicit choice always wins while that market is
 * still offered — even if its list is empty. Without one, the first
 * researchable market (in the server's order) that actually holds a list on
 * this server; Binance first when it has one. When no market reports a count
 * (an older server) or none has a list, the server's first researchable
 * market, as before. Never a market that cannot be researched.
 */
export function defaultResearchVenue(venues: readonly ShariahResearchVenue[], stored: string | null): ShariahResearchVenue | null {
  const supported = venues.filter((v) => v.supported);
  const chosen = stored ? supported.find((v) => v.id === stored) : undefined;
  if (chosen) return chosen;
  return supported.find((v) => (v.listedCount ?? 0) > 0) ?? supported[0] ?? null;
}

/** Where the reader's explicit market choice is remembered (per account: `ts.` keys follow the signed-in account). */
export const RESEARCH_VENUE_STORAGE_KEY = "ts.shariah.researchVenue";

/** The Binance Spot USDT market: its legacy catalog, selected by base ticker. */
export const BINANCE_RESEARCH_VENUE_ID = "binance-spot-usdt";

/** An optional research field the operator may ask for (the policy's required answers are always asked). */
export interface ShariahResearchFieldOption { key: string; label: string }

/** One row of the selection list: a listed Binance Spot USDT asset, or a registry asset. */
export interface ShariahCatalogAsset {
  /**
   * OWNER17 SH-01: what selecting this row sends — the base ticker on Binance
   * Spot USDT, the exact listing's instrument id on any other market. Absent
   * on older servers (then the base ticker).
   */
  key?: string;
  /** The listing's pair, e.g. SOL/USD; each pair on a venue is its own asset. */
  pair?: string;
  quoteAsset?: string;
  instrumentId?: string;
  baseAsset: string;
  symbol: string;
  /** Binance currently lists it as a trading USDT pair. */
  listed: boolean;
  /** Null until the asset is first selected for research. */
  assetId: string | null;
  lifecycle: ShariahLifecycle | null;
  effectiveStatus: ShariahClassification | null;
  binanceAvailable: boolean | null;
  lastResearchedAt: string | null;
  decisionAgeDays: number | null;
  dueForReReview: boolean;
  /** This installation already follows the pair on the chart. */
  tracked: boolean;
  /** Out for research in an open batch you can see, and not yet approved. */
  openBatch: { batchId: string; fileNo: number; state: string } | null;
  /**
   * R20-07: the research subject this listing belongs to — one per asset of a
   * market; its pairs across quotes share it and are researched together.
   */
  subjectKey?: string;
  /** R20-07: a possible wrapped, liquid-staking or leveraged form of another listed asset: researched on its own. */
  identityChecks?: string[];
}

/** The research subject of a row; an older server groups nothing (each row its own). */
export const subjectKeyOf = (asset: Pick<ShariahCatalogAsset, "subjectKey" | "key" | "baseAsset">): string =>
  asset.subjectKey ?? catalogKeyOf(asset);

/** Distinct research subjects among these rows. */
export const subjectCount = (assets: readonly Pick<ShariahCatalogAsset, "subjectKey" | "key" | "baseAsset">[]): number =>
  new Set(assets.map(subjectKeyOf)).size;

export interface ShariahCatalog {
  policyVersion: string;
  venue: { id: string; label: string };
  venues: ShariahResearchVenue[];
  researchFields?: { required: string[]; optional: ShariahResearchFieldOption[] };
  lastRefreshedAt: string | null;
  assets: ShariahCatalogAsset[];
}

export interface ShariahCatalogRefresh {
  venue?: { id: string; label: string };
  catalog: { listed: number; added: string[]; noLongerListed: string[]; refreshedAt: string; relisted?: string[] };
  registry: ShariahUniverseSyncResult | { skipped: true; reason: string | null };
}

export type ShariahQuickFilter = "all" | "not-researched" | "due" | "not-exported" | "tracked";

export const SHARIAH_QUICK_FILTERS: ReadonlyArray<{ value: ShariahQuickFilter; label: string; help: string }> = [
  { value: "all", label: "All listed", help: "Every listing in this market's list, plus listings already in the registry." },
  { value: "not-researched", label: "Not yet researched", help: "Assets with no published decision yet." },
  { value: "due", label: "Due for re-review", help: "Decisions older than the re-review interval, and assets relisted on Binance that need fresh research. Their current status still stands until a new decision is approved." },
  { value: "not-exported", label: "Not yet exported", help: "Assets that are not already out for research in an open batch." },
  { value: "tracked", label: "Only assets I track", help: "Pairs this installation already follows on the chart." },
];

/** The selection key of a catalog row (see `ShariahCatalogAsset.key`). */
export const catalogKeyOf = (asset: Pick<ShariahCatalogAsset, "key" | "baseAsset">): string => asset.key ?? asset.baseAsset;

export function matchesQuickFilter(asset: ShariahCatalogAsset, filter: ShariahQuickFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "not-researched": return asset.lifecycle === null || asset.lifecycle === "UNSCREENED";
    case "due": return asset.dueForReReview || asset.lifecycle === "STALE";
    case "not-exported": return asset.openBatch === null;
    case "tracked": return asset.tracked;
  }
}

/** Plain-language status first; the code stays as secondary text (Fable §6.6 vocabulary). */
export function researchStatusLabel(asset: Pick<ShariahCatalogAsset, "lifecycle" | "effectiveStatus">):
  { label: string; code: string } {
  if (asset.lifecycle === null) return { label: "Not researched", code: "not in registry" };
  if (asset.lifecycle === "UNSCREENED") return { label: "Not researched", code: "UNSCREENED" };
  if (asset.lifecycle === "STALE") return { label: "Needs fresh research (relisted)", code: "STALE" };
  if (asset.effectiveStatus === "ELIGIBLE") return { label: "Eligible", code: "ELIGIBLE" };
  if (asset.effectiveStatus === "EXCLUDED") return { label: "Excluded", code: "EXCLUDED" };
  return { label: "Needs review", code: "REVIEW" };
}

/** The most assets one research file can hold — the importer's per-file limit. */
export const MAX_ASSETS_PER_FILE = MAX_REVIEW_PACK_ASSETS;

export type ShariahSplitRequest = { fileCount: number } | { maxPerFile: number };

/**
 * The split preview, by the backend's rule (`backend/src/shariah/allocation.ts`).
 * The backend applies the same rule again and is the authority; this only lets
 * the page show the exact split before anything is created.
 */
export function previewSplit(assetCount: number, request: ShariahSplitRequest):
  { ok: true; sizes: number[] } | { ok: false; error: string } {
  const n = assetCount;
  if (!Number.isInteger(n) || n <= 0) return { ok: false, error: "Select at least one asset before exporting research files." };
  let k: number;
  if ("fileCount" in request) {
    const files = request.fileCount;
    if (!Number.isInteger(files) || files < 1) return { ok: false, error: "The number of files must be a whole number of at least 1." };
    if (files > n) return { ok: false, error: `You selected ${n} asset${n === 1 ? "" : "s"}; you cannot make ${files} files.` };
    k = files;
  } else {
    const max = request.maxPerFile;
    if (!Number.isInteger(max) || max < 1) return { ok: false, error: "The maximum assets per file must be a whole number of at least 1." };
    if (max > MAX_ASSETS_PER_FILE) return { ok: false, error: `One file can hold at most ${MAX_ASSETS_PER_FILE} assets; choose ${MAX_ASSETS_PER_FILE} or fewer per file.` };
    k = Math.ceil(n / max);
  }
  const base = Math.floor(n / k);
  const sizes = Array.from({ length: k }, (_, i) => base + (i < n % k ? 1 : 0));
  if (sizes[0]! > MAX_ASSETS_PER_FILE) {
    return { ok: false, error: `One file can hold at most ${MAX_ASSETS_PER_FILE} assets. Use at least ${Math.ceil(n / MAX_ASSETS_PER_FILE)} files for ${n} assets.` };
  }
  return { ok: true, sizes };
}

/** "25 · 25 · 25 · 25" */
export const splitLabel = (sizes: readonly number[]): string => sizes.join(" · ");

export interface ShariahBatchSummary {
  batchId: string;
  createdAt: string;
  createdBy: string;
  status: "open" | "closed";
  assetCount: number;
  /** R20-07: research subjects (one result each); absent on older servers. */
  subjectCount?: number;
  fileCount: number;
  counts: { outstanding: number; returned: number; approved: number; rejected?: number };
  researchFields?: ShariahResearchFieldOption[];
}

export type ShariahBatchFileState = "not_returned" | "ready" | "needs_attention" | "approved" | "rejected";

export interface ShariahBatchIssue { assetId: string | null; baseAsset: string | null; message: string }

export interface ShariahBatchDetail {
  batchId: string;
  createdAt: string;
  createdBy: string;
  status: "open" | "closed";
  policyVersion: string;
  assetCount: number;
  subjectCount?: number;
  fileCount: number;
  researchFields?: ShariahResearchFieldOption[];
  files: Array<{
    fileNo: number; fileId: string; fileName: string; assetCount: number; subjectCount?: number; sha256: string;
    state: ShariahBatchFileState; returnedAt: string | null; approvedAt: string | null;
    lastAttemptAt: string | null; lastIssues: ShariahBatchIssue[];
    assets: Array<{ assetId: string; baseAsset: string; state: string }>;
  }>;
}

export interface ShariahCreatedBatch {
  batchId: string;
  assetCount: number;
  fileCount: number;
  files: Array<{ fileNo: number; fileId: string; assetCount: number; sha256: string }>;
  addedToRegistry: string[];
}

export interface ShariahImportedFile {
  fileName: string | null;
  fileNo: number | null;
  fileId: string | null;
  status: "ready" | "needs_attention";
  unchanged: boolean;
  legacy: boolean;
  notice: string | null;
  issues: ShariahBatchIssue[];
}

export interface ShariahBatchDraft {
  revision: string;
  batchId: string;
  policyVersion: string;
  researchFields?: ShariahResearchFieldOption[];
  files: Array<{ fileNo: number; fileId: string; researchCompletedAt: string;
    results: Array<ShariahImportPreviewResult & {
      additionalFields?: Record<string, string | null> | null;
      /** R20-07: the exact listing this row would record a decision for. */
      listing?: { venue: string; pair: string } | null;
      /** R20-07: the research subject whose one result this listing carries (its own id when ungrouped). */
      subjectAssetId?: string;
      /** Rejections of this asset in OTHER batches, newest first (an older one does not block; a newer one already refused the file). */
      /** `blocks`: recorded at or after this batch's export, so the server refuses approving this result. */
      rejectedElsewhere?: Array<{ batchId: string; decidedAt: string; decidedBy: string; note: string; blocks?: boolean }>;
    }> }>;
}

/** One approval or rejection, from the append-only decision history. */
export interface ShariahResearchDecision {
  decisionId: string;
  batchId: string;
  fileId: string;
  assetId: string;
  baseAsset: string;
  decision: "approved" | "rejected";
  classification: ShariahClassification;
  decidedBy: string;
  decidedAt: string;
  revision: string;
  resultSha256: string;
  publicationId: string | null;
  note: string | null;
  /**
   * OWNER17 SH-01 B1 (review residual a): the exact listing decided. Optional
   * so an older backend that omits it reads as the base ticker alone.
   */
  listing?: { venue: string; pair: string; quoteAsset: string };
}

export interface ShariahRejectResult {
  batchId: string;
  status: "open" | "closed";
  rejected: Array<{ assetId: string; baseAsset: string; fileId: string }>;
}

export interface ShariahApproveResult {
  batchId: string;
  status: "open" | "closed";
  outcomes: Array<{ fileNo: number; fileId: string; ok: boolean; summary?: ShariahImportSummary; error?: string;
    issues?: ShariahImportIssue[] }>;
}

/** A refusal that carries the server's extra fields (e.g. `alreadyOut`). */
export class ShariahBatchError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
    super(message);
    this.name = "ShariahBatchError";
  }
  get detail(): string { return this.message; }
}

async function batchReq<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init.body !== null;
  const res = await fetch(path, {
    ...init, credentials: "same-origin", cache: "no-store",
    headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let body: Record<string, unknown> = {};
    try { body = (await res.json()) as Record<string, unknown>; } catch { /* keep status text */ }
    throw new ShariahBatchError(typeof body.error === "string" ? body.error : `${res.status} ${res.statusText}`, res.status, body);
  }
  return res.json() as Promise<T>;
}

/** Saves a server response as a file, unchanged (the bytes are the batch's own). */
async function downloadFrom(path: string, filename: string): Promise<boolean> {
  const res = await fetch(path, { credentials: "same-origin", cache: "no-store" });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try { const body = (await res.json()) as { error?: string }; if (body.error) message = body.error; } catch { /* keep */ }
    throw new ShariahBatchError(message, res.status, {});
  }
  const blob = await res.blob();
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return true;
}

const batchPath = (batchId: string) => `/api/shariah/research-batches/${encodeURIComponent(batchId)}`;

export const shariahResearchApi = {
  /** One market's selection list; Binance Spot USDT (the default) asks exactly as before. */
  catalog: (venueId: string = BINANCE_RESEARCH_VENUE_ID) => batchReq<ShariahCatalog>(venueId === BINANCE_RESEARCH_VENUE_ID
    ? "/api/shariah/catalog" : `/api/shariah/catalog?venue=${encodeURIComponent(venueId)}`),
  /** Refreshes ONE market's list; another market failing (Binance's location refusal) does not touch it. */
  refreshCatalog: (venueId: string = BINANCE_RESEARCH_VENUE_ID) => batchReq<ShariahCatalogRefresh>("/api/shariah/catalog/refresh",
    venueId === BINANCE_RESEARCH_VENUE_ID ? { method: "POST" } : { method: "POST", body: JSON.stringify({ venue: venueId }) }),
  batches: () => batchReq<{ batches: ShariahBatchSummary[] }>("/api/shariah/research-batches"),
  createBatch: (body: ({ baseAssets: string[] } | { venue: string; instrumentIds: string[] })
    & { includeAlreadyOut: boolean; researchFields?: string[] } & ShariahSplitRequest) =>
    batchReq<ShariahCreatedBatch>("/api/shariah/research-batches", { method: "POST", body: JSON.stringify(body) }),
  batch: (batchId: string) => batchReq<ShariahBatchDetail>(batchPath(batchId)),
  draft: (batchId: string) => batchReq<ShariahBatchDraft>(`${batchPath(batchId)}/draft`),
  importFile: (batchId: string, fileName: string, document: unknown) =>
    batchReq<ShariahImportedFile>(`${batchPath(batchId)}/results`, {
      method: "POST", body: JSON.stringify({ fileName, document }),
    }),
  approve: (batchId: string, revision: string, acknowledgedAssetIds: readonly string[]) =>
    batchReq<ShariahApproveResult>(`${batchPath(batchId)}/approve`, {
      method: "POST", body: JSON.stringify({ revision, acknowledgedAssetIds }),
    }),
  reject: (batchId: string, revision: string, assetIds: readonly string[], note: string) =>
    batchReq<ShariahRejectResult>(`${batchPath(batchId)}/reject`, {
      method: "POST", body: JSON.stringify({ revision, assetIds, note }),
    }),
  decisions: (batchId?: string | null) => batchReq<{ decisions: ShariahResearchDecision[] }>(
    `/api/shariah/research-decisions${batchId ? `?batchId=${encodeURIComponent(batchId)}` : ""}`),
  close: (batchId: string) => batchReq<{ batchId: string; status: string }>(`${batchPath(batchId)}/close`, { method: "POST" }),
  downloadZip: (batchId: string) => downloadFrom(`${batchPath(batchId)}/download`, `${batchId}.zip`),
  downloadFile: (batchId: string, fileNo: number) =>
    downloadFrom(`${batchPath(batchId)}/files/${fileNo}`, `${batchId}-F${fileNo}.json`),
};

/**
 * Reads the chosen files before upload. Nothing here validates the contract —
 * the backend does — it only catches what a browser can see for itself: a
 * file that is not JSON, and two chosen files that claim to be the same one.
 */
/** The server accepts one results file up to 4 MB; larger ones are not read at all. */
export const MAX_RESULT_FILE_BYTES = 4 * 1024 * 1024;

/** `text: null` means the file was too large to read (see MAX_RESULT_FILE_BYTES). */
export function readChosenResultFiles(files: ReadonlyArray<{ name: string; text: string | null }>):
  Array<{ name: string; document: unknown; problem: string | null }> {
  const parsed = files.map((f) => {
    if (f.text === null) {
      return { name: f.name, document: null, problem: "This file is larger than 4 MB, which is more than one results file can be. Check that you chose the right file." };
    }
    try {
      return { name: f.name, document: JSON.parse(f.text.trim()) as unknown, problem: null as string | null };
    } catch {
      return { name: f.name, document: null, problem: "This file is not JSON. Upload the results document exactly as returned — no commentary or markdown fence." };
    }
  });
  const idOf = (d: unknown): string | null =>
    d && typeof d === "object" && typeof (d as { fileId?: unknown }).fileId === "string" ? (d as { fileId: string }).fileId : null;
  const counts = new Map<string, number>();
  for (const p of parsed) { const id = idOf(p.document); if (id) counts.set(id, (counts.get(id) ?? 0) + 1); }
  return parsed.map((p) => {
    const id = idOf(p.document);
    return id && (counts.get(id) ?? 0) > 1 && !p.problem
      ? { ...p, problem: `More than one of the chosen files says it is ${id}. Upload only one version of each file.` }
      : p;
  });
}
