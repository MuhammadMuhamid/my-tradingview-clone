/**
 * Research fields: what the operator asks the researcher to find, per asset.
 *
 * Two kinds, deliberately kept apart:
 *
 * - REQUIRED fields are the policy's own: the six TS_SHARIAH_V1 answers, the
 *   classification, the reason, the evidence and the open questions. They are
 *   always asked for and cannot be switched off — dropping one would weaken the
 *   screening, and the existing results validator refuses a result without them.
 * - OPTIONAL fields are extra facts the operator may want collected (official
 *   website, issuer, how the project earns money, …). They are context for the
 *   reviewing administrator. They are NOT part of the classification, are never
 *   published into the immutable history, and are never read by the gate, the
 *   Bot floor or snapshots. They live only in the batch's returned file.
 *
 * A returned result carries the optional answers under `additionalFields`,
 * which is taken off before the unchanged V1 validator runs (the same way the
 * batch envelope is), so the V1 closed schema stays exactly as it was.
 */

export interface ResearchFieldOption {
  key: string;
  label: string;
  /** The question the researcher answers, written for the research file. */
  question: string;
}

/** Always asked; listed so the page can say so. Mirrors the V1 result contract. */
export const REQUIRED_RESEARCH_FIELDS: readonly string[] = [
  "What the project or asset is",
  "What the token does",
  "What rights or economic exposure it gives",
  "The project's core activities",
  "Evidence of any prohibited category",
  "Whether the evidence is sufficient",
  "Classification (Eligible, Excluded or Needs review) and the reason",
  "Sources: link, title, publisher and date read",
  "Anything that could not be settled",
];

/**
 * R20-07: what a `TS_SHARIAH_REVIEW_PACK_V2` file always asks (the same six
 * answer keys, each naming the decision facts it must cover — reviewPack.ts
 * `TS_SHARIAH_V1_RESEARCH_QUESTIONS_R2`).
 */
export const REQUIRED_RESEARCH_FIELDS_V2: readonly string[] = [
  "What the asset is: project, instrument type, and whether it is genuine spot ownership or a synthetic, leveraged or derivative exposure",
  "What the token actually does",
  "What rights or economic exposure it gives, and how raised funds are used",
  "The project's core activities and how it earns money",
  "Evidence of any prohibited category, including lending, borrowing, interest, yield or staking mechanics",
  "Whether the evidence is sufficient, and what remains uncertain",
  "Classification (Eligible, Excluded or Needs review) and the reason",
  "Sources: link, title, publisher and date read",
];

/**
 * Optional fields whose facts the V2 required answers already ask for. They
 * stay valid keys (a V1 batch that asked for them is read back unchanged, and
 * an older client may still send them) but the page no longer offers them as
 * "optional": decision-relevant facts are never optional.
 */
export const DECISION_FACT_FIELD_KEYS: ReadonlySet<string> = new Set(["instrumentType", "revenueModel", "yieldFeatures"]);

export const OPTIONAL_RESEARCH_FIELDS: readonly ResearchFieldOption[] = [
  { key: "instrumentType", label: "What kind of instrument it is",
    question: "What kind of instrument is this token: a native coin, a utility or governance token, a stablecoin, a wrapped or bridged asset, a tokenised security, a derivative, or something else?" },
  { key: "officialWebsite", label: "Official website",
    question: "The project's official website (a URL), or null if none could be confirmed." },
  { key: "whitepaper", label: "Whitepaper or technical documentation",
    question: "A link to the project's whitepaper or official technical documentation, or null." },
  { key: "issuer", label: "Issuer or organisation behind it",
    question: "Which company, foundation or group issues or controls the token, and where it is registered if known." },
  { key: "revenueModel", label: "How the project earns money",
    question: "How the project or its protocol earns money (fees, interest, lending, trading, other)." },
  { key: "yieldFeatures", label: "Lending, staking or yield features",
    question: "Does holding or using the token involve lending, borrowing, staking rewards or any other fixed or variable return? Describe it." },
  { key: "governance", label: "Who controls decisions",
    question: "Who controls changes to the project: a company, a foundation, token-holder voting, or no one?" },
  { key: "supply", label: "Supply and how new tokens are created",
    question: "Total and circulating supply, and how new tokens are created or destroyed." },
];

/** The optional fields the page offers for a new export: metadata only. */
export const OFFERED_OPTIONAL_RESEARCH_FIELDS: readonly ResearchFieldOption[] =
  OPTIONAL_RESEARCH_FIELDS.filter((f) => !DECISION_FACT_FIELD_KEYS.has(f.key));

const BY_KEY = new Map(OPTIONAL_RESEARCH_FIELDS.map((f) => [f.key, f]));
export const MAX_FIELD_ANSWER = 2000;

export const researchFieldOf = (key: string): ResearchFieldOption | null => BY_KEY.get(key) ?? null;

/** Validates the chosen optional fields; returns them in catalog order. Throws a plain message. */
export function parseResearchFieldSelection(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("researchFields must be a list of field names.");
  const chosen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string" || !BY_KEY.has(v)) {
      throw new Error(`${JSON.stringify(v)} is not one of the research fields this page offers.`);
    }
    chosen.add(v);
  }
  return OPTIONAL_RESEARCH_FIELDS.map((f) => f.key).filter((k) => chosen.has(k));
}

export type AdditionalFields = Record<string, string | null>;

/**
 * Takes `additionalFields` off every result of a returned document. Returns
 * the document the V1 validator expects, the extra answers by result index,
 * and plain problems. Never throws: a malformed results list is left for the
 * V1 validator to describe.
 */
export function stripAdditionalFields(v1: Record<string, unknown>, requested: readonly string[]): {
  v1: Record<string, unknown>;
  extras: Array<AdditionalFields | null>;
  issues: Array<{ index: number; assetId: string | null; baseAsset: string | null; message: string }>;
} {
  const results = v1.results;
  if (!Array.isArray(results)) return { v1, extras: [], issues: [] };
  const allowed = new Set(requested);
  const extras: Array<AdditionalFields | null> = [];
  const issues: Array<{ index: number; assetId: string | null; baseAsset: string | null; message: string }> = [];
  const stripped = results.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || !("additionalFields" in entry)) {
      extras.push(null);
      return entry;
    }
    const { additionalFields, ...rest } = entry as Record<string, unknown>;
    const who = {
      index,
      assetId: typeof rest.assetId === "string" || typeof rest.assetId === "number" ? String(rest.assetId) : null,
      baseAsset: typeof rest.baseAsset === "string" ? rest.baseAsset : null,
    };
    if (allowed.size === 0) {
      issues.push({ ...who, message: "This batch did not ask for extra research fields, but the result has additionalFields. Remove additionalFields." });
      extras.push(null);
      return rest;
    }
    if (typeof additionalFields !== "object" || additionalFields === null || Array.isArray(additionalFields)) {
      issues.push({ ...who, message: "additionalFields must be an object with one answer (text, or null when unknown) per requested field." });
      extras.push(null);
      return rest;
    }
    const out: AdditionalFields = {};
    for (const [key, value] of Object.entries(additionalFields as Record<string, unknown>)) {
      if (!allowed.has(key)) {
        issues.push({ ...who, message: `additionalFields has "${key}", which this batch did not ask for. Asked for: ${requested.join(", ")}.` });
        continue;
      }
      if (value !== null && typeof value !== "string") {
        issues.push({ ...who, message: `The answer for "${key}" must be text, or null when it is unknown.` });
        continue;
      }
      if (typeof value === "string" && value.length > MAX_FIELD_ANSWER) {
        issues.push({ ...who, message: `The answer for "${key}" is longer than ${MAX_FIELD_ANSWER} characters.` });
        continue;
      }
      out[key] = value === null ? null : value.trim() || null;
    }
    extras.push(out);
    return rest;
  });
  return { v1: { ...v1, results: stripped }, extras, issues };
}
