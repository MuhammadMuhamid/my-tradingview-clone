/**
 * OWNER17 SH-01 slice B2 — `TS_SHARIAH_DECISIONS_EXPORT_V1`: an account
 * exports its completed Shariah decisions, and another account imports,
 * previews and deliberately adopts them (mission §6 "Each account owns…",
 * §8.3 "Share knowledge, not private resources").
 *
 * The same principles as the review-pack import (`reviewImport.ts`):
 *
 * 1. THE FILE IS DATA, NEVER A RULING. A file that says ELIGIBLE (or
 *    "approved") is a claim from someone else. Nothing here executes,
 *    fetches or evaluates anything it contains, and nothing is adopted by a
 *    preview. An adoption is the RECEIVING account's own publication, written
 *    by the one publication authority (`publication.ts`) with its completeness
 *    gate, owned by that account, and only on that account's explicit request.
 * 2. IDENTITY IS THE EXACT LISTING. An item names a canonical instrument id
 *    (venue, base, quote), never this installation's registry ids, and it is
 *    matched to that exact listing only — no ticker similarity, no other venue,
 *    no other quote. A listing this registry does not hold cannot be adopted.
 *    A listing whose quote `TS_SHARIAH_V1` does not cover, or that its venue
 *    no longer lists, is adopted only as REVIEW (research evidence), never as
 *    something that can clear a BUY.
 * 3. PROVENANCE IS RECORDED, NOT TRUSTED. Each item carries who decided (a
 *    non-identifying label the exporter chose — never an email, account id
 *    or another account's row id), how, when, and its first source when it was
 *    itself adopted. Each item's SHA-256 digest detects a file changed after
 *    export; it is not a signature and proves nothing about the decision.
 *    The original source and the receiving account's adoption are stored
 *    separately (migration 075).
 *
 * An export never contains another account's data: it reads only the
 * exporting account's own current records, their publications and the
 * evidence those publications cite (which publication.ts already restricts to
 * the account's own or legacy rows).
 */
import { createHash, randomUUID } from "node:crypto";
import type { ShariahDbClient } from "./sync";
import {
  TS_SHARIAH_V1, isClassification, isProhibitedCategory, policyCoversQuote,
  type Classification, type PolicyVersion,
} from "./policy";
import { ShariahPublicationError, publishShariahDecisionWithin } from "./publication";
import { lockImportMappings } from "./reviewImport";
import { decisionAgeDays } from "./freshness";

export const DECISIONS_EXPORT_FORMAT = "TS_SHARIAH_DECISIONS_EXPORT_V1" as const;
/*
 * Review F4 — the limits of one file, each refused in words (400):
 *   at most 1000 decisions, at most 20 evidence entries per decision, and at
 *   most 5000 evidence entries in the whole file. An export that would exceed
 *   them is refused too ("export in smaller selections"), so this product
 *   never writes a file it would not read back.
 */
export const MAX_EXCHANGE_ITEMS = 1000;
export const MAX_EVIDENCE_PER_ITEM = 20;
export const MAX_EVIDENCE_PER_FILE = 5000;
/** Review F3: the deepest a valid file nests (document → items → item → provenance → originalSource → value). */
const MAX_DEPTH = 6;
/** Every value in the file, counted before anything walks it recursively. */
const MAX_NODES = 400_000;
/** The route body limit for preview and adopt. */
export const MAX_EXCHANGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 4000;
/** A review-pack decision's reason carries its six answers, so it is longer than one field. */
const MAX_REASON = 32_000;
const MAX_LABEL = 60;
export const DEFAULT_SOURCE_LABEL = "A Trading Scene account";
const LEGACY_SOURCE_LABEL = "Legacy installation decision";

const NOTICE = "Shariah decisions shared by another account, with their evidence and provenance. "
  + "This file approves nothing: each recipient previews it and decides for their own account.";

export type ExchangeOrigin = "manual" | "review_import" | "legacy_adoption" | "account_import" | "unknown";
const ORIGINS: readonly ExchangeOrigin[] = ["manual", "review_import", "legacy_adoption", "account_import", "unknown"];

export interface ExchangeListing { canonicalId: string; venue: string; base: string; quote: string }
export interface ExchangeEvidence {
  url: string | null; title: string | null; publisher: string | null; retrievedAt: string | null; note: string | null;
}
/** The first known source of a decision that was itself adopted. */
export interface ExchangeFirstSource { label: string; exportId: string | null; origin: ExchangeOrigin; publishedAt: string | null }
export interface ExchangeProvenance { decidedBy: string; origin: ExchangeOrigin; originalSource: ExchangeFirstSource | null }

export interface ExchangeItem {
  listing: ExchangeListing;
  projectName: string | null;
  policyVersion: string;
  classification: Classification;
  reason: string;
  prohibitedCategories: string[];
  reviewedAt: string;
  publishedAt: string;
  evidence: ExchangeEvidence[];
  provenance: ExchangeProvenance;
  digest: string;
}

export interface ExchangeDocument {
  format: typeof DECISIONS_EXPORT_FORMAT;
  exportId: string;
  exportedAt: string;
  policyVersion: PolicyVersion;
  source: { label: string };
  itemCount: number;
  notice: string;
  items: ExchangeItem[];
}

/** A request or file this boundary refuses as a whole. Always a 400, never a 500. */
export class ShariahExchangeError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ShariahExchangeError";
  }
}

// ── canonical digest ─────────────────────────────────────────────────────────

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** SHA-256 of the item without its `digest`, keys sorted. Detects an edited item; it is not a signature. */
export function exchangeItemDigest(item: Record<string, unknown>): string {
  const { digest: _ignored, ...rest } = item;
  return createHash("sha256").update(JSON.stringify(canonical(rest))).digest("hex");
}

export const listingCanonicalId = (venue: string, base: string, quote: string): string =>
  `instrument:v1:${venue}:spot:${base}:${quote}:${quote}:spot`;

const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();

/** The exporter's own words for itself. Never an email: the file is written to leave the account. */
export function parseSourceLabel(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_SOURCE_LABEL;
  const label = String(raw).trim();
  if (label.length === 0) return DEFAULT_SOURCE_LABEL;
  if (label.length > MAX_LABEL) throw new ShariahExchangeError(`The source name can be at most ${MAX_LABEL} characters.`);
  if (label.includes("@") || !/^[\p{L}\p{N} .,'()_-]+$/u.test(label)) {
    throw new ShariahExchangeError("The source name may use letters, numbers, spaces and . , ' ( ) _ - only (no email address).");
  }
  return label;
}

// ── export ───────────────────────────────────────────────────────────────────

interface DecisionRow {
  asset_id: string | number;
  classification: Classification;
  policy_version: string;
  reason: string;
  prohibited_categories: string[] | null;
  reviewed_at: unknown;
  publication_id: string | number;
  source: string | null;
  pub_published_at: unknown;
  import_source: Record<string, unknown> | null;
  project_name: string | null;
  b_base: string | null;
  venue: string | null;
  l_base: string | null;
  quote_asset: string | null;
  legacy_published_at: unknown;
}

const DECISIONS_SQL = `
  SELECT r.asset_id, r.classification, r.policy_version, r.reason, r.prohibited_categories, r.reviewed_at,
         p.publication_id, p.source, p.published_at AS pub_published_at, p.import_source,
         a.project_name, m.base_asset AS b_base, l.venue, l.base_asset AS l_base, l.quote_asset,
         lp.published_at AS legacy_published_at
    FROM shariah_account_records r
    JOIN shariah_publications p ON p.publication_id = r.current_publication_id AND p.owner_user_id = r.user_id
    JOIN shariah_assets a ON a.asset_id = r.asset_id
    LEFT JOIN shariah_asset_binance_mappings m ON m.asset_id = r.asset_id
    LEFT JOIN shariah_asset_listing_mappings l ON l.asset_id = r.asset_id
    LEFT JOIN shariah_publications lp ON lp.publication_id = p.adopted_from_publication_id
   WHERE r.user_id = $1::uuid AND r.lifecycle = 'SCREENED'
     AND ($2::bigint[] IS NULL OR r.asset_id = ANY($2::bigint[]))
   ORDER BY r.asset_id`;

function rowListing(row: DecisionRow): ExchangeListing | null {
  if (row.b_base) return { canonicalId: listingCanonicalId("BINANCE", row.b_base, "USDT"), venue: "BINANCE", base: row.b_base, quote: "USDT" };
  if (row.venue && row.l_base && row.quote_asset) {
    return { canonicalId: listingCanonicalId(row.venue, row.l_base, row.quote_asset), venue: row.venue, base: row.l_base, quote: row.quote_asset };
  }
  return null;
}

const asOrigin = (v: unknown): ExchangeOrigin => (ORIGINS as readonly unknown[]).includes(v) ? v as ExchangeOrigin : "unknown";

function rowProvenance(row: DecisionRow, label: string): ExchangeProvenance {
  const origin = asOrigin(row.source);
  if (origin === "legacy_adoption") {
    return { decidedBy: label, origin, originalSource: {
      label: LEGACY_SOURCE_LABEL, exportId: null, origin: "manual", publishedAt: iso(row.legacy_published_at) } };
  }
  if (origin === "account_import" && row.import_source) {
    const s = row.import_source;
    const first = s.originalSource as ExchangeFirstSource | null | undefined;
    return { decidedBy: label, origin, originalSource: first ?? {
      label: String(s.sourceLabel ?? DEFAULT_SOURCE_LABEL), exportId: typeof s.exportId === "string" ? s.exportId : null,
      origin: asOrigin(s.origin), publishedAt: typeof s.publishedAt === "string" ? s.publishedAt : null } };
  }
  return { decidedBy: label, origin, originalSource: null };
}

/** This account's completed (published, still current) decisions, for choosing what to export. */
export async function listExportableDecisions(db: ShariahDbClient, userId: string): Promise<{
  assetId: string; listing: ExchangeListing; classification: Classification; reviewedAt: string | null;
}[]> {
  const { rows } = await db.query<DecisionRow>(DECISIONS_SQL, [userId, null]);
  return rows.flatMap((row) => {
    const listing = rowListing(row);
    return listing ? [{ assetId: String(row.asset_id), listing, classification: row.classification, reviewedAt: iso(row.reviewed_at) }] : [];
  });
}

/**
 * Builds the export file of THIS account's completed decisions: the ones it
 * names, or all of them. An asset that is not one of this account's completed
 * decisions is refused by id rather than silently left out.
 */
export async function buildDecisionExport(db: ShariahDbClient, input: {
  userId: string; assetIds: readonly string[] | "all"; label?: unknown; now?: Date; exportId?: string;
}): Promise<ExchangeDocument> {
  const label = parseSourceLabel(input.label);
  const ids = input.assetIds === "all" ? null : [...new Set(input.assetIds.map(String))];
  if (ids && (ids.length === 0 || ids.some((id) => !/^[0-9]+$/.test(id)))) {
    throw new ShariahExchangeError("Choose the decisions to export by asset id, or export all.");
  }
  if (ids && ids.length > MAX_EXCHANGE_ITEMS) throw new ShariahExchangeError(`At most ${MAX_EXCHANGE_ITEMS} decisions fit in one file.`);
  const { rows } = await db.query<DecisionRow>(DECISIONS_SQL, [input.userId, ids]);
  if (ids) {
    const found = new Set(rows.map((r) => String(r.asset_id)));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new ShariahExchangeError(`Not one of your completed decisions: ${missing.join(", ")}. Only decisions you have published or adopted can be exported.`);
    }
  }
  const pubIds = rows.map((r) => String(r.publication_id));
  const evidence = new Map<string, ExchangeEvidence[]>();
  if (pubIds.length > 0) {
    // Defensive: only this account's or legacy evidence, as publication.ts already guarantees.
    const cited = await db.query<{ publication_id: string | number; url: string | null; title: string | null;
      publisher: string | null; retrieved_at: unknown; excerpt: string | null }>(
      `SELECT pe.publication_id, e.url, e.title, e.publisher, e.retrieved_at, e.excerpt
         FROM shariah_publication_evidence pe
         JOIN shariah_evidence e ON e.id = pe.evidence_id
        WHERE pe.publication_id = ANY($1::bigint[]) AND (e.created_by_user IS NULL OR e.created_by_user = $2::uuid)
        ORDER BY pe.publication_id, e.id`, [pubIds, input.userId]);
    for (const e of cited.rows) {
      const list = evidence.get(String(e.publication_id)) ?? [];
      list.push({ url: e.url, title: e.title, publisher: e.publisher, retrievedAt: iso(e.retrieved_at), note: e.excerpt });
      evidence.set(String(e.publication_id), list);
    }
  }
  const tooMany = [...evidence.values()].some((l) => l.length > MAX_EVIDENCE_PER_ITEM);
  const total = [...evidence.values()].reduce((n, l) => n + l.length, 0);
  if (rows.length > MAX_EXCHANGE_ITEMS || tooMany || total > MAX_EVIDENCE_PER_FILE) {
    throw new ShariahExchangeError(`A file can carry at most ${MAX_EXCHANGE_ITEMS} decisions, ${MAX_EVIDENCE_PER_ITEM} evidence entries `
      + `per decision and ${MAX_EVIDENCE_PER_FILE} in all. Export in smaller selections`
      + (tooMany ? "; a decision citing more evidence than that cannot be shared in this format yet." : "."));
  }
  const items: ExchangeItem[] = [];
  for (const row of rows) {
    const listing = rowListing(row);
    if (!listing) continue;
    const body = {
      listing,
      projectName: row.project_name,
      policyVersion: row.policy_version,
      classification: row.classification,
      reason: row.reason,
      prohibitedCategories: row.prohibited_categories ?? [],
      reviewedAt: iso(row.reviewed_at)!,
      publishedAt: iso(row.pub_published_at)!,
      evidence: evidence.get(String(row.publication_id)) ?? [],
      provenance: rowProvenance(row, label),
    };
    items.push({ ...body, digest: exchangeItemDigest(body) });
  }
  return {
    format: DECISIONS_EXPORT_FORMAT,
    exportId: input.exportId ?? randomUUID(),
    exportedAt: (input.now ?? new Date()).toISOString(),
    policyVersion: TS_SHARIAH_V1,
    source: { label },
    itemCount: items.length,
    notice: NOTICE,
    items,
  };
}

// ── import: parse ────────────────────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOC_KEYS = new Set(["format", "exportId", "exportedAt", "policyVersion", "source", "itemCount", "notice", "items"]);
const ITEM_KEYS = new Set(["listing", "projectName", "policyVersion", "classification", "reason", "prohibitedCategories",
  "reviewedAt", "publishedAt", "evidence", "provenance", "digest"]);
const LISTING_KEYS = new Set(["canonicalId", "venue", "base", "quote"]);
const EVIDENCE_KEYS = new Set(["url", "title", "publisher", "retrievedAt", "note"]);
const PROVENANCE_KEYS = new Set(["decidedBy", "origin", "originalSource"]);
const FIRST_SOURCE_KEYS = new Set(["label", "exportId", "origin", "publishedAt"]);
const VENUE = /^[A-Z][A-Z0-9_]{1,23}$/;
const SYMBOL = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

export interface ParsedExchangeDocument {
  exportId: string;
  exportedAt: string;
  sourceLabel: string;
  items: ParsedExchangeItem[];
}

export interface ParsedExchangeItem {
  index: number;
  /** The digest the file states (or recomputed when it states none), so the UI can name the item. */
  digest: string;
  /** Problems that make the item invalid. Empty: structurally sound. */
  problems: string[];
  listing: ExchangeListing | null;
  item: Omit<ExchangeItem, "digest"> | null;
}

function unknown(raw: Record<string, unknown>, allowed: ReadonlySet<string>, label: string, problems: string[]): void {
  // Review F3: echoed names are bounded — the file is untrusted text.
  const extra = Object.keys(raw).filter((k) => !allowed.has(k));
  for (const key of extra.slice(0, 5)) problems.push(`${label} has an unrecognised field ${JSON.stringify(key.slice(0, 40))}`);
  if (extra.length > 5) problems.push(`${label} has ${extra.length - 5} more unrecognised fields`);
}

/**
 * Review F3: walks the document ITERATIVELY once, before anything recursive
 * (the digest, String(), JSON.stringify) touches it, so a deeply nested value
 * is a plain 400 instead of a stack overflow.
 */
function assertBoundedShape(raw: unknown): void {
  const stack: [unknown, number][] = [[raw, 1]];
  let nodes = 0;
  while (stack.length > 0) {
    const [value, depth] = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_NODES) throw new ShariahExchangeError("This file holds more values than a Shariah decisions file can; it was not made by Trading Scene's export.");
    if (value === null || typeof value !== "object") continue;
    if (depth > MAX_DEPTH) throw new ShariahExchangeError("This file is nested deeper than a Shariah decisions file can be; it was not made by Trading Scene's export.");
    for (const child of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) stack.push([child, depth + 1]);
  }
}

/** C0 controls other than tab/newline/CR, and DEL. U+0000 in particular is refused by PostgreSQL text and jsonb. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Recheck R1: true when any string (value or key) in `raw` holds a control
 * character. Iterative; runs after `assertBoundedShape`, so the walk is bounded.
 */
function holdsControlCharacter(raw: unknown): boolean {
  const stack: unknown[] = [raw];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") { if (CONTROL.test(value)) return true; continue; }
    if (value === null || typeof value !== "object") continue;
    if (!Array.isArray(value) && Object.keys(value).some((k) => CONTROL.test(k))) return true;
    for (const child of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) stack.push(child);
  }
  return false;
}

function optText(v: unknown, field: string, problems: string[], max = MAX_TEXT): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") { problems.push(`${field} must be text`); return null; }
  const t = v.trim();
  if (t.length > max) problems.push(`${field} is longer than ${max} characters`);
  return t.length === 0 ? null : t;
}

function stamp(v: unknown, field: string, problems: string[], required: boolean): string | null {
  if (v === null || v === undefined || v === "") {
    if (required) problems.push(`${field} is missing`);
    return null;
  }
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) { problems.push(`${field} is not a date`); return null; }
  if (ms > Date.now() + 60_000) problems.push(`${field} is in the future`);
  return new Date(ms).toISOString();
}

function parseUrl(v: unknown, field: string, problems: string[]): string | null {
  const t = optText(v, field, problems);
  if (t === null) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "http:" && u.protocol !== "https:") problems.push(`${field} must be an http(s) link`);
  } catch { problems.push(`${field} is not a link`); }
  return t;
}

function parseListing(raw: unknown, problems: string[]): ExchangeListing | null {
  if (!isRecord(raw)) { problems.push("listing is missing"); return null; }
  unknown(raw, LISTING_KEYS, "listing", problems);
  const venue = typeof raw.venue === "string" ? raw.venue.trim().toUpperCase() : "";
  const base = typeof raw.base === "string" ? raw.base.trim().toUpperCase() : "";
  const quote = typeof raw.quote === "string" ? raw.quote.trim().toUpperCase() : "";
  const canonicalId = typeof raw.canonicalId === "string" ? raw.canonicalId.trim() : "";
  if (!VENUE.test(venue) || !SYMBOL.test(base) || !SYMBOL.test(quote)) {
    problems.push("listing must name its venue, base and quote");
    return null;
  }
  if (canonicalId !== listingCanonicalId(venue, base, quote)) {
    problems.push(`listing id ${JSON.stringify(canonicalId)} does not match ${venue} ${base}/${quote}`);
  }
  return { canonicalId: listingCanonicalId(venue, base, quote), venue, base, quote };
}

function parseFirstSource(raw: unknown, problems: string[]): ExchangeFirstSource | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) { problems.push("provenance.originalSource must be an object or null"); return null; }
  unknown(raw, FIRST_SOURCE_KEYS, "provenance.originalSource", problems);
  const label = optText(raw.label, "provenance.originalSource.label", problems, MAX_LABEL);
  if (!label) problems.push("provenance.originalSource.label is missing");
  const exportId = raw.exportId === null || raw.exportId === undefined ? null : String(raw.exportId);
  if (exportId !== null && !UUID.test(exportId)) problems.push("provenance.originalSource.exportId is not an export id");
  if (!(ORIGINS as readonly unknown[]).includes(raw.origin)) problems.push("provenance.originalSource.origin is not a known origin");
  return { label: label ?? "", exportId, origin: asOrigin(raw.origin),
    publishedAt: stamp(raw.publishedAt, "provenance.originalSource.publishedAt", problems, false) };
}

function parseItem(raw: unknown, index: number): ParsedExchangeItem {
  const problems: string[] = [];
  if (!isRecord(raw)) return { index, digest: "", problems: ["the item is not an object"], listing: null, item: null };
  unknown(raw, ITEM_KEYS, "the item", problems);
  if (holdsControlCharacter(raw)) problems.push("it contains a control character (such as NUL) that cannot be stored");
  const listing = parseListing(raw.listing, problems);
  const statedDigest = typeof raw.digest === "string" && /^[0-9a-f]{64}$/.test(raw.digest) ? raw.digest : null;
  const digest = exchangeItemDigest(raw);
  if (statedDigest === null) problems.push("the item has no digest");
  else if (statedDigest !== digest) problems.push("the item was changed after it was exported (its digest does not match)");

  const policyVersion = typeof raw.policyVersion === "string" ? raw.policyVersion : "";
  if (policyVersion !== TS_SHARIAH_V1) {
    problems.push(`it was decided under policy ${typeof raw.policyVersion === "string" ? JSON.stringify(raw.policyVersion.slice(0, 40)) : "(none)"}, `
      + `which this installation does not apply (${TS_SHARIAH_V1})`);
  }
  const classification = typeof raw.classification === "string" && isClassification(raw.classification)
    ? raw.classification as Classification : null;
  if (!classification) problems.push("classification must be ELIGIBLE, EXCLUDED or REVIEW");
  const reason = optText(raw.reason, "reason", problems, MAX_REASON);
  if (!reason) problems.push("reason is missing");
  const categories = Array.isArray(raw.prohibitedCategories) ? raw.prohibitedCategories : null;
  if (!categories) problems.push("prohibitedCategories must be a list");
  const cats = [...new Set((categories ?? []).map(String))];
  const strange = cats.filter((c) => !isProhibitedCategory(c));
  for (const c of strange.slice(0, 5)) problems.push(`unknown prohibited category ${JSON.stringify(c.slice(0, 40))}`);
  if (strange.length > 5) problems.push(`${strange.length - 5} more unknown prohibited categories`);
  const reviewedAt = stamp(raw.reviewedAt, "reviewedAt", problems, true);
  const publishedAt = stamp(raw.publishedAt, "publishedAt", problems, true);
  const projectName = optText(raw.projectName, "projectName", problems, 200);

  const evidence: ExchangeEvidence[] = [];
  if (!Array.isArray(raw.evidence)) problems.push("evidence must be a list");
  else raw.evidence.forEach((e, i) => {
    const label = `evidence ${i + 1}`;
    if (!isRecord(e)) { problems.push(`${label} is not an object`); return; }
    unknown(e, EVIDENCE_KEYS, label, problems);
    const entry = { url: parseUrl(e.url, `${label} link`, problems), title: optText(e.title, `${label} title`, problems),
      publisher: optText(e.publisher, `${label} publisher`, problems),
      retrievedAt: stamp(e.retrievedAt, `${label} date`, problems, false), note: optText(e.note, `${label} note`, problems) };
    if (!entry.url && !entry.note) problems.push(`${label} has neither a link nor a note`);
    evidence.push(entry);
  });
  if (classification === "ELIGIBLE" && evidence.length === 0) problems.push("ELIGIBLE without evidence");
  if (classification === "ELIGIBLE" && cats.length > 0) problems.push("ELIGIBLE cannot carry prohibited categories");
  if (classification === "EXCLUDED" && (cats.length === 0 || evidence.length === 0)) {
    problems.push("EXCLUDED needs a prohibited category and evidence");
  }

  let provenance: ExchangeProvenance | null = null;
  if (!isRecord(raw.provenance)) problems.push("provenance is missing");
  else {
    const p = raw.provenance;
    unknown(p, PROVENANCE_KEYS, "provenance", problems);
    const decidedBy = optText(p.decidedBy, "provenance.decidedBy", problems, MAX_LABEL);
    if (!decidedBy) problems.push("provenance.decidedBy is missing");
    if (!(ORIGINS as readonly unknown[]).includes(p.origin)) problems.push("provenance.origin is not a known origin");
    provenance = { decidedBy: decidedBy ?? "", origin: asOrigin(p.origin), originalSource: parseFirstSource(p.originalSource, problems) };
  }

  const item = classification && reason && reviewedAt && publishedAt && listing && provenance
    ? { listing, projectName, policyVersion, classification, reason, prohibitedCategories: cats, reviewedAt, publishedAt, evidence, provenance }
    : null;
  return { index, digest: statedDigest ?? digest, problems, listing, item };
}

/** Whole-file checks (refused with 400), then each item on its own (an invalid item is reported, not fatal). */
export function parseDecisionExport(raw: unknown): ParsedExchangeDocument {
  if (!isRecord(raw)) throw new ShariahExchangeError("This is not a Shariah decisions file.");
  assertBoundedShape(raw);
  if (holdsControlCharacter({ ...raw, items: null })) {
    throw new ShariahExchangeError("The file's header contains a control character (such as NUL); it was not made by Trading Scene's export.");
  }
  if (raw.format !== DECISIONS_EXPORT_FORMAT) {
    throw new ShariahExchangeError(`This is not a Shariah decisions file (expected format ${DECISIONS_EXPORT_FORMAT}).`);
  }
  const extra = Object.keys(raw).filter((k) => !DOC_KEYS.has(k));
  if (extra.length > 0) {
    throw new ShariahExchangeError(`The file has unrecognised fields: ${extra.slice(0, 5).map((k) => k.slice(0, 40)).join(", ")}.`);
  }
  if (raw.policyVersion !== TS_SHARIAH_V1) {
    const named = typeof raw.policyVersion === "string" ? JSON.stringify(raw.policyVersion.slice(0, 40)) : "an unnamed policy";
    throw new ShariahExchangeError(`The file was made under policy ${named}; this installation applies ${TS_SHARIAH_V1}.`);
  }
  if (typeof raw.exportId !== "string" || !UUID.test(raw.exportId)) throw new ShariahExchangeError("The file has no valid export id.");
  const exportedAt = typeof raw.exportedAt === "string" && Number.isFinite(Date.parse(raw.exportedAt)) ? new Date(raw.exportedAt).toISOString() : null;
  if (!exportedAt) throw new ShariahExchangeError("The file has no valid export date.");
  if (!isRecord(raw.source) || (raw.source.label !== undefined && typeof raw.source.label !== "string")) {
    throw new ShariahExchangeError("The file does not say where it came from (source).");
  }
  let sourceLabel: string;
  try { sourceLabel = parseSourceLabel(raw.source.label); } catch { throw new ShariahExchangeError("The file's source name is not valid."); }
  if (!Array.isArray(raw.items)) throw new ShariahExchangeError("The file has no list of decisions.");
  if (raw.items.length === 0) throw new ShariahExchangeError("The file has no decisions in it.");
  if (raw.items.length > MAX_EXCHANGE_ITEMS) {
    throw new ShariahExchangeError(`The file has ${raw.items.length} decisions, more than the ${MAX_EXCHANGE_ITEMS} one import can take. `
      + "Ask for it in smaller selections.");
  }
  let evidenceTotal = 0;
  raw.items.forEach((item, i) => {
    const n = isRecord(item) && Array.isArray(item.evidence) ? item.evidence.length : 0;
    if (n > MAX_EVIDENCE_PER_ITEM) {
      throw new ShariahExchangeError(`Decision ${i + 1} cites ${n} evidence entries, more than the ${MAX_EVIDENCE_PER_ITEM} one decision may carry.`);
    }
    evidenceTotal += n;
  });
  if (evidenceTotal > MAX_EVIDENCE_PER_FILE) {
    throw new ShariahExchangeError(`The file cites ${evidenceTotal} evidence entries, more than the ${MAX_EVIDENCE_PER_FILE} one import can take. `
      + "Ask for it in smaller selections.");
  }
  const items = raw.items.map(parseItem);
  const seen = new Set<string>();
  for (const it of items) {
    if (!it.listing) continue;
    if (seen.has(it.listing.canonicalId)) it.problems.push("this listing appears more than once in the file");
    seen.add(it.listing.canonicalId);
  }
  return { exportId: raw.exportId.toLowerCase(), exportedAt, sourceLabel, items };
}

// ── import: classify against THIS account ────────────────────────────────────

export type ExchangeCategory = "addition" | "duplicate" | "conflict" | "stale" | "incompatible" | "invalid";
export const EXCHANGE_CATEGORIES: readonly ExchangeCategory[] = ["addition", "duplicate", "conflict", "stale", "incompatible", "invalid"];

export interface ExchangePreviewItem {
  index: number;
  digest: string;
  category: ExchangeCategory;
  reasons: string[];
  listing: ExchangeListing | null;
  projectName: string | null;
  /** What the file claims. A claim, not a ruling. */
  classification: Classification | null;
  /** What adopting it would record for this account; null when it cannot be adopted. */
  adoptAs: Classification | null;
  /** Adopted by "Adopt all"? Conflicts never are: they need their own choice. */
  inBulk: boolean;
  reviewedAt: string | null;
  publishedAt: string | null;
  evidenceCount: number;
  /** Review F2: the source's grounds, so the recipient reads WHY before adopting. Text only; links are http(s). */
  reason: string | null;
  policyVersion: string | null;
  prohibitedCategories: string[];
  evidence: ExchangeEvidence[];
  provenance: ExchangeProvenance | null;
  /** This account's current decision for the same listing. */
  mine: { classification: Classification; reviewedAt: string | null } | null;
  /** This installation's registry id for the listing, when it holds it. */
  assetId: string | null;
}

export interface ExchangePreview {
  format: typeof DECISIONS_EXPORT_FORMAT;
  exportId: string;
  exportedAt: string;
  sourceLabel: string;
  itemCount: number;
  counts: Record<ExchangeCategory, number>;
  items: ExchangePreviewItem[];
}

interface RegistryListing { assetId: string; available: boolean; reactivatedAt: string | null }

async function resolveListings(db: ShariahDbClient, listings: readonly ExchangeListing[]): Promise<Map<string, RegistryListing>> {
  const out = new Map<string, RegistryListing>();
  const bases = [...new Set(listings.filter((l) => l.venue === "BINANCE" && l.quote === "USDT").map((l) => l.base))];
  const ids = [...new Set(listings.filter((l) => l.venue !== "BINANCE").map((l) => l.canonicalId))];
  if (bases.length > 0) {
    const { rows } = await db.query<{ asset_id: string | number; base_asset: string; binance_available: boolean; reactivated_at: unknown }>(
      "SELECT asset_id, base_asset, binance_available, reactivated_at FROM shariah_asset_binance_mappings WHERE base_asset = ANY($1::text[])", [bases]);
    for (const r of rows) out.set(listingCanonicalId("BINANCE", r.base_asset, "USDT"),
      { assetId: String(r.asset_id), available: r.binance_available, reactivatedAt: iso(r.reactivated_at) });
  }
  if (ids.length > 0) {
    const { rows } = await db.query<{ asset_id: string | number; instrument_id: string; available: boolean; reactivated_at: unknown }>(
      "SELECT asset_id, instrument_id, available, reactivated_at FROM shariah_asset_listing_mappings WHERE instrument_id = ANY($1::text[])", [ids]);
    for (const r of rows) out.set(r.instrument_id, { assetId: String(r.asset_id), available: r.available, reactivatedAt: iso(r.reactivated_at) });
  }
  return out;
}

interface MineRow {
  asset_id: string | number; classification: Classification; lifecycle: string; prohibited_categories: string[] | null;
  reviewed_at: unknown; import_export_id: string | null; import_item_digest: string | null;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const sb = [...b].sort();
  return a.length === b.length && [...a].sort().every((v, i) => v === sb[i]);
};

/**
 * Sorts each item into exactly one category for THIS account, with plain
 * reasons. Reads only the registry, this account's own records and the
 * installation's re-review horizon. Writes nothing.
 */
export async function classifyDecisionImport(db: ShariahDbClient, parsed: ParsedExchangeDocument, userId: string,
  now = Date.now()): Promise<ExchangePreview> {
  const registry = await resolveListings(db, parsed.items.flatMap((i) => i.listing && i.problems.length === 0 ? [i.listing] : []));
  const assetIds = [...new Set([...registry.values()].map((r) => r.assetId))];
  const mine = new Map<string, MineRow>();
  if (assetIds.length > 0) {
    const { rows } = await db.query<MineRow>(
      `SELECT r.asset_id, r.classification, r.lifecycle, r.prohibited_categories, r.reviewed_at,
              p.import_export_id::text AS import_export_id, p.import_item_digest
         FROM shariah_account_records r
         LEFT JOIN shariah_publications p ON p.publication_id = r.current_publication_id
        WHERE r.user_id = $1::uuid AND r.asset_id = ANY($2::bigint[]) AND r.current_publication_id IS NOT NULL`,
      [userId, assetIds]);
    for (const r of rows) mine.set(String(r.asset_id), r);
  }
  const policy = await db.query<{ review_max_age_days: number | null }>(
    "SELECT review_max_age_days FROM shariah_review_policy WHERE id = true");
  const maxAge = policy.rows[0]?.review_max_age_days ?? null;

  const counts = Object.fromEntries(EXCHANGE_CATEGORIES.map((c) => [c, 0])) as Record<ExchangeCategory, number>;
  const items = parsed.items.map((p): ExchangePreviewItem => {
    const base: ExchangePreviewItem = {
      index: p.index, digest: p.digest, category: "invalid", reasons: [], listing: p.listing,
      projectName: p.item?.projectName ?? null, classification: p.item?.classification ?? null, adoptAs: null, inBulk: false,
      reviewedAt: p.item?.reviewedAt ?? null, publishedAt: p.item?.publishedAt ?? null,
      evidenceCount: p.item?.evidence.length ?? 0, reason: p.item?.reason ?? null, policyVersion: p.item?.policyVersion ?? null,
      prohibitedCategories: p.item?.prohibitedCategories ?? [], evidence: p.item?.evidence ?? [],
      provenance: p.item?.provenance ?? null, mine: null, assetId: null,
    };
    const done = (category: ExchangeCategory, reasons: string[], adoptAs: Classification | null): ExchangePreviewItem => {
      counts[category] += 1;
      return { ...base, category, reasons, adoptAs, inBulk: adoptAs !== null && category !== "conflict" };
    };
    if (p.problems.length > 0 || !p.item) return done("invalid", p.problems.length > 0 ? p.problems : ["the item is incomplete"], null);
    const item = p.item;
    const listing = item.listing;
    const found = registry.get(listing.canonicalId);
    const coverage = policyCoversQuote(listing.quote) ? null
      : `${TS_SHARIAH_V1} does not cover ${listing.quote}-quoted pairs, so it can be kept only as REVIEW (research evidence), never for buying.`;
    if (!found) {
      return done("incompatible", [`This installation does not list ${listing.venue} ${listing.base}/${listing.quote}, so there is nothing to attach it to.`,
        ...(coverage ? [coverage] : [])], null);
    }
    base.assetId = found.assetId;
    // Why this item may be recorded only as REVIEW, if it may.
    const reviewOnly: string[] = [];
    const staleNotes: string[] = [];
    if (coverage) reviewOnly.push(coverage);
    if (!found.available) reviewOnly.push(`${listing.venue} no longer lists ${listing.base}/${listing.quote}; it can be kept only as REVIEW.`);
    const reactivated = found.reactivatedAt ? Date.parse(found.reactivatedAt) : NaN;
    const relisted = Number.isFinite(reactivated) && reactivated > Date.parse(item.reviewedAt);
    if (relisted) {
      staleNotes.push(`${listing.base} was relisted after this research was done (it may be another project), so it can be kept only as REVIEW until researched again.`);
    }
    const age = decisionAgeDays({ lifecycle: "SCREENED", reviewedAt: item.reviewedAt, publishedAt: item.publishedAt }, now);
    if (maxAge !== null && age !== null && age >= maxAge) {
      staleNotes.push(`Researched ${age} days ago, past the ${maxAge}-day re-review horizon. Adopting it keeps it due for re-review.`);
    }
    const adoptAs: Classification = reviewOnly.length > 0 || relisted ? "REVIEW" : item.classification;
    const own = mine.get(found.assetId);
    if (own && own.lifecycle === "SCREENED") {
      base.mine = { classification: own.classification, reviewedAt: iso(own.reviewed_at) };
      if (own.import_export_id === parsed.exportId && own.import_item_digest === p.digest) {
        return done("duplicate", ["Already adopted from this file."], null);
      }
      if (own.classification === adoptAs && sameSet(own.prohibited_categories ?? [], item.prohibitedCategories)) {
        return done("duplicate", [`Your decision is already ${own.classification}.`], null);
      }
      return done("conflict", [`Your decision is ${own.classification}; this file says ${item.classification}. Choose to keep yours or replace it.`,
        ...reviewOnly, ...staleNotes], adoptAs);
    }
    const prior = own ? ["Your earlier decision is out of date (the listing changed since)."] : [];
    if (reviewOnly.length > 0) return done("incompatible", [...reviewOnly, ...staleNotes, ...prior], "REVIEW");
    if (staleNotes.length > 0) return done("stale", [...staleNotes, ...prior], adoptAs);
    return done("addition", [`New for you: ${item.classification}.`, ...prior], adoptAs);
  });
  return { format: DECISIONS_EXPORT_FORMAT, exportId: parsed.exportId, exportedAt: parsed.exportedAt,
    sourceLabel: parsed.sourceLabel, itemCount: items.length, counts, items };
}

/** Preview only: validates and classifies. Writes nothing; adopts nothing. */
export async function previewDecisionImport(db: ShariahDbClient, raw: unknown, userId: string): Promise<ExchangePreview> {
  return classifyDecisionImport(db, parseDecisionExport(raw), userId);
}

// ── adoption ─────────────────────────────────────────────────────────────────

export interface ExchangeAdoptRequest {
  /** Every item "Adopt all" covers, or the digests of the items chosen one by one. */
  select: "all" | readonly string[];
  /** Conflicts the account chose to replace with the imported decision, by digest. Every other conflict keeps its own. */
  replace: readonly string[];
}

export interface ExchangeAdoptResult {
  exportId: string;
  adopted: { index: number; digest: string; assetId: string; classification: Classification; publicationId: string; category: ExchangeCategory }[];
  skipped: { index: number; digest: string; category: ExchangeCategory; reason: string }[];
}

export function parseAdoptRequest(raw: unknown): { document: unknown; request: ExchangeAdoptRequest } {
  if (!isRecord(raw)) throw new ShariahExchangeError("Send the file and what to adopt.");
  const digests = (v: unknown, field: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_EXCHANGE_ITEMS || !v.every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))) {
      throw new ShariahExchangeError(`${field} must list items by their digest.`);
    }
    return [...new Set(v as string[])];
  };
  const select = raw.select === "all" ? "all" as const : digests(raw.select, "select");
  const replace = digests(raw.replace, "replace");
  if (select !== "all" && select.length === 0 && replace.length === 0) {
    throw new ShariahExchangeError("Choose what to adopt: Adopt all, or select items.");
  }
  return { document: raw.document, request: { select, replace } };
}

/** Review F1: the plain refusal a standard account gets from adopt (and the page shows instead of the adopt controls). */
export const STANDARD_ADOPT_REFUSAL =
  "Adopting decisions into a standard account opens together with publishing for standard accounts.";

/** Review F4: items adopted per transaction, so one adopt never holds every listing's lock at once. */
export const ADOPT_CHUNK = 25;

/**
 * Adopts the chosen items as THIS account's decisions. `db` must be a
 * dedicated connection; this function owns its transactions: the file is
 * worked in chunks of `ADOPT_CHUNK` items, each its own transaction holding
 * only that chunk's listing locks (review F4). If a chunk fails it is rolled
 * back and the error names how many were already adopted; adopting the same
 * file again continues with the rest (already-adopted items are duplicates).
 *
 * Within a chunk the file is re-validated and re-classified after the listing
 * locks, so a preview is never what is adopted. Conflicts are adopted only
 * when named in `replace`; duplicates, invalid items and listings this
 * registry does not hold never are. Re-adopting the same file adopts nothing.
 */
export async function adoptDecisionImport(db: ShariahDbClient, input: {
  document: unknown; userId: string; adoptedBy: string; request: ExchangeAdoptRequest;
}): Promise<ExchangeAdoptResult> {
  if (typeof input.adoptedBy !== "string" || input.adoptedBy.trim().length === 0) {
    throw new ShariahExchangeError("An adoption requires the adopting account's identity.");
  }
  const parsed = parseDecisionExport(input.document);
  const known = new Set(parsed.items.map((i) => i.digest));
  const asked = [...(input.request.select === "all" ? [] : input.request.select), ...input.request.replace];
  const strangers = asked.filter((d) => !known.has(d));
  if (strangers.length > 0) throw new ShariahExchangeError("Some chosen items are not in this file. Preview the file again.");

  const selected = input.request.select === "all" ? null : new Set(input.request.select);
  const replace = new Set(input.request.replace);
  const result: ExchangeAdoptResult = { exportId: parsed.exportId, adopted: [], skipped: [] };
  for (let start = 0; start < parsed.items.length; start += ADOPT_CHUNK) {
    const chunk: ParsedExchangeDocument = { ...parsed, items: parsed.items.slice(start, start + ADOPT_CHUNK) };
    const kept = { adopted: result.adopted.length, skipped: result.skipped.length };
    await db.query("BEGIN");
    try {
      await adoptChunkWithin(db, chunk, input, selected, replace, result);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      // This chunk's own entries were rolled back with it: count only what is committed.
      result.adopted.length = kept.adopted;
      result.skipped.length = kept.skipped;
      if (result.adopted.length > 0) {
        // Recheck R1: earlier chunks are committed. Whatever stopped this one,
        // say so plainly (never a bare 500 after a partial write).
        const why = error instanceof ShariahExchangeError || error instanceof ShariahPublicationError
          ? error.message : "one of them could not be stored.";
        const stopped = new ShariahExchangeError(`Adopting stopped part-way: ${why} ${countAdopted(result.adopted.length)} `
          + "adopted before this and kept; the rest were not. Preview the file again to see what remains.", 409);
        throw Object.assign(stopped, { cause: error });
      }
      throw error;
    }
  }
  return result;
}

const countAdopted = (n: number): string => `${n} ${n === 1 ? "decision was" : "decisions were"}`;

/**
 * One chunk, inside the caller's transaction: lock this chunk's listings (in
 * asset-id order, the publication lock order), classify again under the
 * locks — so a concurrent adopt of the same file sees this one's commit and
 * finds duplicates — then adopt what was chosen.
 */
async function adoptChunkWithin(db: ShariahDbClient, parsed: ParsedExchangeDocument,
  input: { userId: string; adoptedBy: string },
  selected: ReadonlySet<string> | null, replace: ReadonlySet<string>, result: ExchangeAdoptResult): Promise<void> {
  const pre = await resolveListings(db, parsed.items.flatMap((i) => i.listing && i.problems.length === 0 ? [i.listing] : []));
  const lockIds = [...new Set([...pre.values()].map((r) => r.assetId))].sort((a, b) => Number(a) - Number(b));
  await lockImportMappings(db, lockIds);
  const preview = await classifyDecisionImport(db, parsed, input.userId);
  const byIndex = new Map(parsed.items.map((i) => [i.index, i]));
  for (const p of preview.items) {
    const chosen = p.category === "conflict" ? replace.has(p.digest) : selected === null ? p.inBulk : selected.has(p.digest);
    if (!chosen) {
      if (p.category === "conflict") result.skipped.push({ index: p.index, digest: p.digest, category: p.category, reason: "Your decision was kept." });
      else if (selected === null || selected.has(p.digest) || p.adoptAs === null) {
        result.skipped.push({ index: p.index, digest: p.digest, category: p.category, reason: p.reasons[0] ?? "Not adoptable." });
      }
      continue;
    }
    if (p.adoptAs === null || p.assetId === null) {
      result.skipped.push({ index: p.index, digest: p.digest, category: p.category, reason: p.reasons[0] ?? "Not adoptable." });
      continue;
    }
    const item = byIndex.get(p.index)!.item!;
    const evidenceIds: string[] = [];
    for (const e of item.evidence) {
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO shariah_evidence (asset_id, url, title, publisher, retrieved_at, excerpt, created_by_user)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [p.assetId, e.url, e.title, e.publisher, e.retrievedAt, e.note, input.userId]);
      evidenceIds.push(String(inserted.rows[0]!.id));
    }
    const downgraded = p.adoptAs !== item.classification;
    const reason = downgraded
      ? (`Adopted as REVIEW (research evidence only): ${p.reasons.filter((r) => !r.startsWith("Your decision is")).join(" ")} `
        + `The source said ${item.classification}. Source reason: ${item.reason}`).slice(0, MAX_REASON)
      : item.reason;
    const published = await publishShariahDecisionWithin(db, {
      assetId: p.assetId,
      policyVersion: TS_SHARIAH_V1,
      classification: p.adoptAs,
      reason,
      prohibitedCategories: p.adoptAs === "ELIGIBLE" ? [] : item.prohibitedCategories,
      evidenceIds,
      reviewedAt: item.reviewedAt,
      publishedBy: input.adoptedBy.trim(),
      ownerUserId: input.userId,
      source: "account_import",
      importProvenance: {
        exportId: parsed.exportId,
        itemDigest: p.digest,
        source: {
          sourceLabel: parsed.sourceLabel, exportId: parsed.exportId, exportedAt: parsed.exportedAt,
          decidedBy: item.provenance.decidedBy, origin: item.provenance.origin,
          classification: item.classification, adoptedAs: p.adoptAs, category: p.category,
          reviewedAt: item.reviewedAt, publishedAt: item.publishedAt,
          originalSource: item.provenance.originalSource,
        },
      },
    });
    result.adopted.push({ index: p.index, digest: p.digest, assetId: p.assetId, classification: p.adoptAs,
      publicationId: published.publicationId, category: p.category });
  }
}
