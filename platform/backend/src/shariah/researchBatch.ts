/**
 * Research batches: a stable record of what was exported for research, the
 * returned files kept as server-side drafts, and the administrator's explicit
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
  REVIEW_PACK_FORMAT, REVIEW_RESULTS_FORMAT, buildReviewPack, needsReview,
  type ReviewPackPriorEvidence, type ReviewPackPriorPublication, type ReviewPackSource,
} from "./reviewPack";
import {
  ShariahReviewImportError, importShariahReviewResultsWithin, loadImportRegistry, lockImportMappings, parseReviewResults,
  requiresUncertaintyAcknowledgement, validateAgainstRegistry,
  type ImportRegistryAsset, type ParsedReviewResults, type ReviewImportIssue, type ReviewImportSummary,
} from "./reviewImport";
import { ShariahPublicationError } from "./publication";
import { allocateFiles, splitBySizes, type AllocationRequest } from "./allocation";
import { CATALOG_QUOTE, CATALOG_VENUE, RESEARCH_VENUE } from "./catalog";
import { upsertMapping, type ShariahDbClient } from "./sync";
import { buildZip } from "./zip";
import type { Classification, Lifecycle, PolicyVersion } from "./policy";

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

/** Who is asking. Batches and their drafts are visible to their creator and to administrators only. */
export interface BatchViewer {
  userId: string;
  isAdmin: boolean;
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
  "Answer only from sources you cite. When something cannot be established from a source, say it is unknown and use REVIEW — do not guess.",
];

export interface BatchFileAsset extends ReviewPackSource {
  priorPublication: ReviewPackPriorPublication | null;
  priorEvidence: ReviewPackPriorEvidence[];
}

/** One file of a batch, as the document handed out. Pure. */
export function buildBatchFile(input: {
  batchId: string; fileNo: number; fileCount: number; generatedAt: string;
  needsReviewTotal: number; assets: readonly BatchFileAsset[];
}) {
  const fileId = fileIdOf(input.batchId, input.fileNo);
  const base = buildReviewPack(input.assets, {
    generatedAt: input.generatedAt, batchSize: input.assets.length, needsReviewTotal: input.needsReviewTotal,
  });
  return {
    format: REVIEW_PACK_FORMAT,
    policyVersion: base.policyVersion,
    batchId: input.batchId,
    fileId,
    fileNo: input.fileNo,
    fileCount: input.fileCount,
    venue: { id: RESEARCH_VENUE.id, label: RESEARCH_VENUE.label },
    generatedAt: base.generatedAt,
    batchSize: base.batchSize,
    assetCount: base.assetCount,
    needsReviewTotal: base.needsReviewTotal,
    policy: base.policy,
    instructions: [...base.instructions, ...batchInstructions(input.batchId, fileId, input.fileNo, input.fileCount)],
    resultContract: {
      ...base.resultContract,
      required: [
        `batchId (top level) — copy "${input.batchId}" verbatim`,
        `fileId (top level) — copy "${fileId}" verbatim`,
        ...base.resultContract.required,
      ],
      example: { batchId: input.batchId, fileId, ...(base.resultContract.example as Record<string, unknown>) },
    },
    assets: base.assets,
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
  (assetIds: readonly string[]): Promise<{
    publications: Map<string, ReviewPackPriorPublication>;
    evidence: Map<string, ReviewPackPriorEvidence[]>;
  }>;
}

export interface CreateBatchInput {
  viewer: BatchViewer;
  createdBy: string;
  baseAssets: readonly string[];
  split: AllocationRequest;
  /** Include assets already out in another open batch. Off unless the operator says so. */
  includeAlreadyOut: boolean;
  now?: Date;
  loadContext: ReviewPackContextLoader;
}

export interface CreatedBatch {
  batchId: string;
  assetCount: number;
  fileCount: number;
  files: Array<{ fileNo: number; fileId: string; assetCount: number; sha256: string }>;
  addedToRegistry: string[];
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

/** `db` must be a dedicated connection: this runs one transaction. */
export async function createResearchBatch(db: ShariahDbClient, input: CreateBatchInput): Promise<CreatedBatch> {
  const bases = [...input.baseAssets];
  // The split is checked before anything is written or locked.
  const allocation = allocateFiles(bases.length, input.split);
  if (!allocation.ok) throw new ResearchBatchError(allocation.error, 400);

  await db.query("BEGIN");
  try {
    // Same lock order as the sync and the import (mapping identities, by id).
    await db.query("SELECT m.asset_id FROM shariah_asset_binance_mappings m ORDER BY m.asset_id FOR UPDATE");
    // The export time is read from the database clock AFTER the lock, so every
    // relisting or publication ordered after this export (reactivated_at and
    // published_at are clock_timestamp() under the same row locks) is later
    // than it. Truncated to the millisecond JS compares at; see changedSinceExport.
    const now = input.now ?? (await db.query<{ at: Date }>(
      "SELECT date_trunc('milliseconds', clock_timestamp()) AS at")).rows[0]!.at;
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

    // Already out for research in an open batch, and not yet approved?
    const out = await db.query<{ base_asset: string; batch_id: string }>(
      `SELECT ba.base_asset, ba.batch_id FROM shariah_research_batch_assets ba
         JOIN shariah_research_batches b ON b.batch_id = ba.batch_id
        WHERE b.status = 'open' AND ba.state <> 'approved' AND ba.base_asset = ANY($1::text[])
        ORDER BY ba.base_asset, ba.batch_id`, [bases]);
    if (out.rows.length > 0 && !input.includeAlreadyOut) {
      const batches = [...new Set(out.rows.map((r) => r.batch_id))];
      throw new ResearchBatchError(
        `${out.rows.length} of these ${out.rows.length === 1 ? "is" : "are"} already out for research in ${batches.join(", ")} (not returned yet). Leave them out, or include them anyway.`,
        409, { alreadyOut: out.rows.map((r) => ({ baseAsset: r.base_asset, batchId: r.batch_id })) });
    }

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
         LEFT JOIN shariah_records r ON r.asset_id = m.asset_id
        WHERE m.base_asset = ANY($1::text[])`, [bases]);
    const sources = orderForBatch(states.rows.map(toSource));
    if (sources.length !== bases.length) throw new Error("registry rows do not match the selection");
    const totals = await db.query<StateRow>(
      `SELECT m.asset_id, m.base_asset, NULL AS project_name, m.binance_available,
              r.classification, r.lifecycle, r.policy_version, r.updated_at
         FROM shariah_asset_binance_mappings m LEFT JOIN shariah_records r ON r.asset_id = m.asset_id
        WHERE m.binance_available`);
    const needsReviewTotal = totals.rows.map(toSource).filter(needsReview).length;

    const context = await input.loadContext(sources.map((s) => s.assetId));
    const batchId = await nextBatchId(db, now);
    const generatedAt = now.toISOString();
    const chunks = splitBySizes(sources, allocation.sizes);

    await db.query(
      `INSERT INTO shariah_research_batches
         (batch_id, created_by_user, created_by, created_at, venue, policy_version, asset_count, file_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [batchId, input.viewer.userId, input.createdBy, generatedAt, RESEARCH_VENUE.id, TS_SHARIAH_V1,
        sources.length, chunks.length]);
    const files: CreatedBatch["files"] = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const fileNo = i + 1;
      const assets: BatchFileAsset[] = chunks[i]!.map((s) => ({
        ...s,
        priorPublication: context.publications.get(s.assetId) ?? null,
        priorEvidence: context.evidence.get(s.assetId) ?? [],
      }));
      const text = serializeFile(buildBatchFile({
        batchId, fileNo, fileCount: chunks.length, generatedAt, needsReviewTotal, assets,
      }));
      const hash = sha256(text);
      await db.query(
        `INSERT INTO shariah_research_batch_files (batch_id, file_no, file_id, asset_count, pack_text, pack_sha256)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [batchId, fileNo, fileIdOf(batchId, fileNo), assets.length, text, hash]);
      await db.query(
        `INSERT INTO shariah_research_batch_assets (batch_id, file_no, asset_id, base_asset)
         SELECT $1, $2, a.asset_id, a.base_asset FROM unnest($3::bigint[], $4::text[]) AS a(asset_id, base_asset)`,
        [batchId, fileNo, assets.map((a) => a.assetId), assets.map((a) => a.baseAsset)]);
      files.push({ fileNo, fileId: fileIdOf(batchId, fileNo), assetCount: assets.length, sha256: hash });
    }
    await db.query("COMMIT");
    return { batchId, assetCount: sources.length, fileCount: chunks.length, files, addedToRegistry };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

// ── reading batches ────────────────────────────────────────────────────────

interface BatchRow {
  batch_id: string; created_by_user: string; created_by: string; created_at: unknown;
  venue: string; policy_version: string; asset_count: number; file_count: number; status: "open" | "closed";
}

interface FileRow {
  batch_id: string; file_no: number; file_id: string; asset_count: number; pack_text?: string; pack_sha256: string;
  result_text: string | null; result_sha256: string | null; returned_at: unknown; returned_by: string | null;
  last_issues: BatchIssue[] | null; last_attempt_at: unknown; approved_at: unknown; approved_by: string | null;
}

interface AssetRow { batch_id: string; file_no: number; asset_id: string; base_asset: string; state: string }

export interface BatchIssue { assetId: string | null; baseAsset: string | null; message: string }

export type FileState = "not_returned" | "ready" | "needs_attention" | "approved";

async function loadVisibleBatch(db: ShariahDbClient, batchId: string, viewer: BatchViewer, lock = false): Promise<BatchRow> {
  if (!BATCH_ID_PATTERN.test(batchId)) throw new ResearchBatchError("Batch not found.", 404);
  const { rows } = await db.query<BatchRow>(
    `SELECT * FROM shariah_research_batches WHERE batch_id = $1${lock ? " FOR UPDATE" : ""}`, [batchId]);
  const batch = rows[0];
  // Someone else's batch is reported exactly like a missing one.
  if (!batch || (!viewer.isAdmin && batch.created_by_user !== viewer.userId)) {
    throw new ResearchBatchError("Batch not found.", 404);
  }
  return batch;
}

const FILE_COLUMNS = `batch_id, file_no, file_id, asset_count, pack_sha256, result_text, result_sha256, returned_at,
  returned_by, last_issues, last_attempt_at, approved_at, approved_by`;

function fileState(f: FileRow): FileState {
  if (f.approved_at) return "approved";
  if (f.result_text) return "ready";
  if (f.last_issues && f.last_issues.length > 0) return "needs_attention";
  return "not_returned";
}

const visibleWhere = (viewer: BatchViewer): { sql: string; params: unknown[] } =>
  viewer.isAdmin ? { sql: "", params: [] } : { sql: "WHERE b.created_by_user = $1", params: [viewer.userId] };

export async function listBatches(db: ShariahDbClient, viewer: BatchViewer) {
  const where = visibleWhere(viewer);
  const { rows } = await db.query<BatchRow & { outstanding: string; returned: string; approved: string }>(
    `SELECT b.*,
            count(*) FILTER (WHERE ba.state = 'outstanding') AS outstanding,
            count(*) FILTER (WHERE ba.state = 'returned') AS returned,
            count(*) FILTER (WHERE ba.state = 'approved') AS approved
       FROM shariah_research_batches b
       JOIN shariah_research_batch_assets ba ON ba.batch_id = b.batch_id
       ${where.sql}
      GROUP BY b.batch_id ORDER BY b.created_at DESC, b.batch_id DESC LIMIT 100`, where.params);
  return rows.map((b) => ({
    batchId: b.batch_id,
    createdAt: iso(b.created_at),
    createdBy: viewer.isAdmin ? b.created_by : "You",
    status: b.status,
    assetCount: Number(b.asset_count),
    fileCount: Number(b.file_count),
    counts: { outstanding: Number(b.outstanding), returned: Number(b.returned), approved: Number(b.approved) },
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
    createdBy: viewer.isAdmin ? batch.created_by : "You",
    status: batch.status,
    venue: RESEARCH_VENUE,
    policyVersion: batch.policy_version,
    assetCount: Number(batch.asset_count),
    fileCount: Number(batch.file_count),
    files: files.map((f) => ({
      fileNo: Number(f.file_no),
      fileId: f.file_id,
      fileName: fileNameOf(batch.batch_id, Number(f.file_no)),
      assetCount: Number(f.asset_count),
      sha256: f.pack_sha256,
      state: fileState(f),
      returnedAt: f.returned_at ? iso(f.returned_at) : null,
      approvedAt: f.approved_at ? iso(f.approved_at) : null,
      lastAttemptAt: f.last_attempt_at ? iso(f.last_attempt_at) : null,
      lastIssues: f.last_issues ?? [],
      assets: assets.filter((a) => Number(a.file_no) === Number(f.file_no))
        .map((a) => ({ assetId: String(a.asset_id), baseAsset: a.base_asset, state: a.state })),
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

export function readMeFirst(batchId: string, files: ReadonlyArray<{ name: string; assetCount: number; sha256: string }>): string {
  return [
    `Trading Scene — Shariah research batch ${batchId}`,
    "",
    "WHAT THIS IS",
    `${files.length} research file(s) listing ${files.reduce((a, f) => a + f.assetCount, 0)} Binance Spot USDT base assets to research under screening policy ${TS_SHARIAH_V1}.`,
    "Trading Scene does not issue religious rulings. Nothing in these files is a classification.",
    "",
    "WHAT TO DO",
    "1. Open AI_RESEARCH_INSTRUCTIONS.md and paste it into your research assistant (or give it to a person).",
    "2. Give it ONE research file at a time. It returns ONE JSON results document for that file.",
    "3. Save each answer as a .json file. RETURN_TEMPLATE.json shows the shape.",
    "4. In Trading Scene, open Shariah > Research > 3 Import results and choose all returned files at once (any order).",
    "5. An administrator reviews them under 4 Approve. Nothing changes until then.",
    "",
    "WHAT NOT TO DO",
    "- Do not edit the research files, merge them, or move assets between them.",
    "- Do not add or drop assets in a results document.",
    "- Do not accept an answer that cites no sources. An AI statement is not evidence.",
    "",
    "FILES (sha256)",
    ...files.map((f) => `${f.name}  ${f.assetCount} assets  ${f.sha256}`),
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

export function returnTemplate(batchId: string): string {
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
    }],
  });
}

export async function buildBatchZip(db: ShariahDbClient, batchId: string, viewer: BatchViewer): Promise<{ name: string; zip: Buffer }> {
  const batch = await loadVisibleBatch(db, batchId, viewer);
  const { rows } = await db.query<{ file_no: number; pack_text: string; pack_sha256: string; asset_count: number }>(
    "SELECT file_no, pack_text, pack_sha256, asset_count FROM shariah_research_batch_files WHERE batch_id = $1 ORDER BY file_no",
    [batchId]);
  const files = rows.map((r) => ({
    name: fileNameOf(batchId, Number(r.file_no)), text: r.pack_text, sha256: r.pack_sha256, assetCount: Number(r.asset_count),
  }));
  const zip = buildZip([
    { name: "READ_ME_FIRST.txt", data: readMeFirst(batchId, files) },
    { name: "AI_RESEARCH_INSTRUCTIONS.md", data: aiResearchInstructions(batchId) },
    { name: "RETURN_TEMPLATE.json", data: returnTemplate(batchId) },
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

/** The validator's words, in a reader's terms where we know a clearer sentence. */
function plainIssue(issue: ReviewImportIssue): BatchIssue {
  let message = issue.message;
  if (/^policyVersion must be TS_SHARIAH_V1/.test(message)) {
    message = `This file was answered under a different policy (${message.replace(/^.*got /, "")}). This batch uses ${TS_SHARIAH_V1}.`;
  } else if (/^format must be/.test(message)) {
    message = `This is not a results file (${message}).`;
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
 *    this file would silently replace newer research with older research.
 * `staleSince` is kept as a fallback for reactivations recorded before
 * `reactivated_at` existed.
 */
function changedSinceExport(
  results: ReadonlyArray<{ assetId: string; baseAsset: string }>,
  registry: ReadonlyMap<string, ImportRegistryAsset>,
  exportedAtRaw: unknown,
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
        message: `${r.baseAsset} was relisted on Binance after this file was exported, so it may now be a different project. Export it again in a new batch.` });
    } else if (after(asset.lastPublishedAt)) {
      issues.push({ assetId: r.assetId, baseAsset: r.baseAsset,
        message: `A newer decision for ${r.baseAsset} was published on ${plainTime(asset.lastPublishedAt!)}, after this file was exported. ` +
          "This file's research is older and cannot replace it. Export the asset again in a new batch if it needs another review." });
    }
  }
  return issues;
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

  // The existing closed-schema validator, unchanged.
  let parsed: ParsedReviewResults;
  try {
    parsed = parseReviewResults(envelope.v1);
  } catch (error) {
    if (!(error instanceof ShariahReviewImportError)) throw error;
    return report({ fileNo, fileId: fileNo ? fileIdOf(batch.batch_id, fileNo) : null,
      legacy: !envelope.hasEnvelope, issues: await recordAttempt(db, batch.batch_id, fileNo, error.issues.map(plainIssue), input.now) });
  }

  if (fileNo === null) {
    // V1 compatibility: no batch id, so match the file by its assets.
    const answered = new Set(parsed.results.map((r) => r.assetId));
    const candidate = files.find((f) => {
      const own = assets.filter((a) => Number(a.file_no) === Number(f.file_no)).map((a) => String(a.asset_id));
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
  const expected = new Map(assets.filter((a) => Number(a.file_no) === fileNo)
    .map((a) => [String(a.asset_id), a.base_asset]));
  const issues: BatchIssue[] = [];
  for (const r of parsed.results) {
    const exportedAs = expected.get(r.assetId);
    if (exportedAs === undefined) {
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

  // The registry checks the existing import applies (identity, STALE evidence) …
  const registry = await loadImportRegistry(db, parsed.results.map((r) => r.assetId));
  try {
    validateAgainstRegistry(parsed, registry);
  } catch (error) {
    if (!(error instanceof ShariahReviewImportError)) throw error;
    issues.push(...error.issues.map(plainIssue));
  }
  // … plus what changed since this export: relisted, or a newer decision
  // published. An approved file's own publications are newer than the export
  // by definition; it is answered below ("Already approved").
  if (!file.approved_at) issues.push(...changedSinceExport(parsed.results, registry, batch.created_at));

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
    notice: [notice, replaced ? "This replaced the earlier upload of this file." : null].filter(Boolean).join(" ") || null });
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

function draftDocument(resultText: string): ParsedReviewResults {
  return parseReviewResults(splitEnvelope(JSON.parse(resultText) as Record<string, unknown>).v1);
}

/** A content revision, not a credential. Include files in this exact order. */
function draftRevision(batchId: string, files: readonly FileRow[]): string {
  return sha256(JSON.stringify([batchId, TS_SHARIAH_V1,
    files.map((f) => [f.file_id, sha256(f.result_text!)])]));
}

async function readyDrafts(db: ShariahDbClient, batchId: string): Promise<FileRow[]> {
  return (await db.query<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM shariah_research_batch_files
      WHERE batch_id = $1 AND result_text IS NOT NULL AND approved_at IS NULL ORDER BY file_no`, [batchId])).rows;
}

export async function getBatchDraft(db: ShariahDbClient, batchId: string, viewer: BatchViewer) {
  const batch = await loadVisibleBatch(db, batchId, viewer);
  const rows = batch.status === "open" ? await readyDrafts(db, batch.batch_id) : [];
  return {
    batchId: batch.batch_id,
    policyVersion: batch.policy_version,
    revision: draftRevision(batch.batch_id, rows),
    files: rows.map((f) => {
      const parsed = draftDocument(f.result_text!);
      return {
        fileNo: Number(f.file_no),
        fileId: f.file_id,
        researchCompletedAt: parsed.researchCompletedAt,
        results: parsed.results.map((r) => ({
          assetId: r.assetId, baseAsset: r.baseAsset, classification: r.classification,
          reason: r.reason, answers: r.answers, prohibitedCategories: r.prohibitedCategories,
          evidenceCount: r.evidence.length, evidence: r.evidence,
          unresolvedUncertainties: r.unresolvedUncertainties,
          requiresAcknowledgement: requiresUncertaintyAcknowledgement(r),
        })),
      };
    }),
  };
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
 */
export async function approveBatch(db: ShariahDbClient, input: {
  batchId: string; viewer: BatchViewer; publishedBy: string; revision: string;
  fileNos?: readonly number[]; acknowledgedAssetIds: readonly string[]; now?: Date;
}): Promise<{ batchId: string; outcomes: ApprovedFileOutcome[]; status: "open" | "closed" }> {
  return inBatchTransaction(db, async () => {
    const batch = await loadVisibleBatch(db, input.batchId, input.viewer, true);
    if (batch.status !== "open") throw new ResearchBatchError(`Batch ${batch.batch_id} is closed.`, 409);
    const rows = await readyDrafts(db, batch.batch_id);
    if (draftRevision(batch.batch_id, rows) !== input.revision) {
      throw new ResearchBatchError("The results changed after review. Review the current drafts before approving.", 409);
    }
    const chosen = input.fileNos ? rows.filter((f) => input.fileNos!.includes(Number(f.file_no))) : rows;
    if (input.fileNos && chosen.length !== input.fileNos.length) {
      throw new ResearchBatchError("A selected file is not in the reviewed draft.", 409);
    }
    if (chosen.length === 0) throw new ResearchBatchError("There is no returned file ready to approve.", 400);

    const docs = chosen.map((f) => ({ file: f, parsed: draftDocument(f.result_text!) }));
    const needing = new Set(docs.flatMap((d) => d.parsed.results.filter(requiresUncertaintyAcknowledgement).map((r) => r.assetId)));
    const surplus = input.acknowledgedAssetIds.filter((id) => !needing.has(id));
    if (surplus.length > 0) {
      throw new ResearchBatchError(
        `Acknowledged asset(s) ${surplus.join(", ")} do not need an acknowledgement in the files being approved.`, 400);
    }
    const acknowledged = new Set(input.acknowledgedAssetIds);

    await lockImportMappings(db, docs.flatMap((d) => d.parsed.results.map((r) => r.assetId)));
    const outcomes: ApprovedFileOutcome[] = [];
    for (const { file, parsed } of docs) {
      const fileNo = Number(file.file_no);
      const fileId = fileIdOf(batch.batch_id, fileNo);
      const acks = parsed.results.filter(requiresUncertaintyAcknowledgement).map((r) => r.assetId)
        .filter((id) => acknowledged.has(id));
      const at = (input.now ?? new Date()).toISOString();
      await db.query("SAVEPOINT approve_file");
      try {
        const summary = await importShariahReviewResultsWithin(db, {
          document: splitEnvelope(JSON.parse(file.result_text!) as Record<string, unknown>).v1,
          publishedBy: input.publishedBy,
          acknowledgedAssetIds: acks,
          checkReviewedRegistry: (registry) => {
            // Re-checked under the mapping locks: a relisting or another
            // publication may have happened after the draft was uploaded.
            const changed = changedSinceExport(parsed.results, registry, batch.created_at);
            if (changed.length > 0) throw new ShariahPublicationError(changed.map((i) => i.message).join(" "));
          },
        });
        await db.query(
          `UPDATE shariah_research_batch_files SET approved_at = $3, approved_by = $4
            WHERE batch_id = $1 AND file_no = $2`,
          [batch.batch_id, fileNo, at, input.publishedBy]);
        await db.query(
          "UPDATE shariah_research_batch_assets SET state = 'approved' WHERE batch_id = $1 AND file_no = $2",
          [batch.batch_id, fileNo]);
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
    const remaining = await db.query<{ n: string }>(
      "SELECT count(*) AS n FROM shariah_research_batch_files WHERE batch_id = $1 AND approved_at IS NULL", [batch.batch_id]);
    let status: "open" | "closed" = "open";
    if (Number(remaining.rows[0]?.n ?? 1) === 0) {
      await db.query("UPDATE shariah_research_batches SET status = 'closed' WHERE batch_id = $1", [batch.batch_id]);
      status = "closed";
    }
    return { batchId: batch.batch_id, outcomes, status };
  });
}

/** Stop waiting for a batch: its unreturned assets become selectable as "Not yet exported" again. */
export async function closeBatch(db: ShariahDbClient, batchId: string, viewer: BatchViewer): Promise<void> {
  await loadVisibleBatch(db, batchId, viewer);
  await db.query("UPDATE shariah_research_batches SET status = 'closed' WHERE batch_id = $1", [batchId]);
}

// ── the selection list ─────────────────────────────────────────────────────

/** Every (open-batch) assignment the viewer may see, by base asset. */
export async function openAssignments(db: ShariahDbClient, viewer: BatchViewer):
  Promise<Map<string, { batchId: string; fileNo: number; state: string }>> {
  const where = viewer.isAdmin ? "" : "AND b.created_by_user = $1";
  const { rows } = await db.query<{ base_asset: string; batch_id: string; file_no: number; state: string }>(
    `SELECT ba.base_asset, ba.batch_id, ba.file_no, ba.state
       FROM shariah_research_batch_assets ba JOIN shariah_research_batches b ON b.batch_id = ba.batch_id
      WHERE b.status = 'open' AND ba.state <> 'approved' ${where}
      ORDER BY b.created_at DESC`, viewer.isAdmin ? [] : [viewer.userId]);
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
