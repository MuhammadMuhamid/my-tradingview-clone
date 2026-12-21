"use client";

/*
 * The Shariah research workflow, as one journey on /shariah:
 *
 *   ① Choose market and assets   ② Set up and export research files
 *   ③ Import and check results    ④ Review: approve or reject   ⑤ Decision history
 *
 * It decides nothing. The list is the backend's catalog; the split preview uses
 * the backend's rule and the backend applies it again; every returned file is
 * validated server-side and kept as a draft; approval (by the account whose
 * research it is) hands each draft to the existing publication path. Nothing
 * is published until that account approves it here (OWNER17:ACCT-B).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Button, Card, CardHeader, Checkbox, Disclosure, Empty, Notice, Segmented, Select, TextInput, TickerChip, STACK } from "@/components/ui";
import { PreviewRow } from "@/components/shariah/PreviewRow";
import { FindMarketButton } from "@/components/tv/FindMarketButton";
import type { SymbolSearchResult } from "@/lib/api";
import { displayTicker, displayVenue } from "@/lib/instrument";
import { fmtUtcStamp } from "@/lib/format";
import { recall, remember } from "@/lib/browserStorage";
import {
  BINANCE_RESEARCH_VENUE_ID, MAX_ASSETS_PER_FILE, RESEARCH_VENUE_STORAGE_KEY, SHARIAH_QUICK_FILTERS, ShariahBatchError,
  catalogKeyOf, countLabel, defaultResearchVenue, matchesQuickFilter, subjectCount,
  MAX_RESULT_FILE_BYTES, previewSplit, readChosenResultFiles, researchStatusLabel, shariahResearchApi, splitLabel,
  type ShariahApproveResult, type ShariahBatchDetail, type ShariahBatchDraft, type ShariahBatchFileState,
  type ShariahBatchSummary, type ShariahCatalog, type ShariahCatalogRefresh, type ShariahImportedFile,
  type ShariahMode, type ShariahQuickFilter, type ShariahRejectResult, type ShariahResearchDecision,
  type ShariahResearchVenue,
} from "@/lib/shariah";

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What a failed request means to the reader; the server's own sentence is kept. */
function readable(e: unknown): string {
  if (e instanceof ShariahBatchError) {
    if (e.status === 401) return "Your session has ended — sign in again.";
    if (e.status === 403) return "This account cannot do this here.";
    // A refresh failure names its market and says the list was not changed: keep that sentence.
    if (e.status >= 500 && !/Binance|list was not changed/.test(e.message)) return `The service did not answer. Try again shortly. (${e.message})`;
    return e.message;
  }
  return `The service did not answer. Try again shortly. (${message(e)})`;
}

const FILE_STATE: Record<ShariahBatchFileState, { label: string; tone: string }> = {
  ready: { label: "Ready", tone: "text-up" },
  needs_attention: { label: "Needs attention", tone: "text-warn" },
  not_returned: { label: "Not returned yet", tone: "text-ink-faint" },
  approved: { label: "Approved", tone: "text-ink-muted" },
  rejected: { label: "Rejected — nothing published", tone: "text-ink-muted" },
};

/** R23 D5: what each research status means, for the status cell's tooltip and accessible description. */
function researchStatusDefinition(code: string): string {
  switch (code) {
    case "not in registry": return "No decision exists for this listing yet. It counts as Needs review: under Shariah Mode ON it cannot be bought.";
    case "UNSCREENED": return "Policy state UNSCREENED: no decision has been published for this listing. It counts as Needs review: under Shariah Mode ON it cannot be bought.";
    case "STALE": return "Policy state STALE: the listing was relisted, so its earlier decision no longer applies. It counts as Needs review until a fresh decision is published.";
    case "ELIGIBLE": return "Published as ELIGIBLE for your account under the screening policy.";
    case "EXCLUDED": return "Published as EXCLUDED for your account under the screening policy.";
    default: return "Policy state REVIEW: needs review. Under Shariah Mode ON it cannot be bought.";
  }
}

const SUPPORTED_VENUE: ShariahResearchVenue = { id: BINANCE_RESEARCH_VENUE_ID, label: "Binance — Spot, USDT pairs", supported: true, reason: null };

/** The plain market name a list is loaded from ("Binance", "Coinbase — Spot"). */
const sourceName = (venue: ShariahResearchVenue): string => (venue.id === BINANCE_RESEARCH_VENUE_ID ? "Binance" : venue.label);

/** Markets grouped by kind of instrument, in the server's order. */
function venueGroups(venues: readonly ShariahResearchVenue[]): Array<[string, ShariahResearchVenue[]]> {
  const groups = new Map<string, ShariahResearchVenue[]>();
  for (const v of venues) {
    const key = v.classLabel ?? "Markets";
    groups.set(key, [...(groups.get(key) ?? []), v]);
  }
  return [...groups.entries()];
}

const shortRevision = (r: string): string => r.slice(0, 12);

/** Review F4: rows rendered at once; a long venue list (Kraken: ~1340 pairs) grows by "Show more". */
const ROW_PAGE = 200;

function refreshSummary(r: ShariahCatalogRefresh, from: string): string {
  const parts = [`Loaded ${countLabel(r.catalog.listed, "listed asset", "listed assets")} from ${from}`];
  if (r.catalog.added.length > 0) parts.push(`${r.catalog.added.length} new`);
  if (r.catalog.noLongerListed.length > 0) parts.push(`${r.catalog.noLongerListed.length} no longer listed`);
  return `${parts.join(", ")}. Nothing was classified; statuses are unchanged.`;
}

export function ResearchWorkflow({ canManage, canRefreshSharedList = false, mode, onRegistryChanged }: {
  /** A known signed-in account, working on its own research. Otherwise a read-only list and no write controls. */
  canManage: boolean;
  /** Refreshing the shared listings catalogue is installation-wide (the installation operator's). */
  canRefreshSharedList?: boolean;
  mode: ShariahMode | null;
  onRegistryChanged: () => Promise<void>;
}) {
  const [catalog, setCatalog] = useState<ShariahCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshResult, setRefreshResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [filter, setFilter] = useState<ShariahQuickFilter>("all");
  const [search, setSearch] = useState("");
  /** What the name search found, said beside the list (POLISH-01); null when nothing was looked up. */
  const [findNote, setFindNote] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  /** Null until the market list arrives and the opening market is chosen (R20-07: `defaultResearchVenue`). */
  const [venueId, setVenueId] = useState<string | null>(null);
  /** Said when the page opened on another market than the first one listed, and why. */
  const [venueNote, setVenueNote] = useState<string | null>(null);
  const [fields, setFields] = useState<ReadonlySet<string>>(() => new Set());
  const [rowLimit, setRowLimit] = useState(ROW_PAGE);

  const [splitBy, setSplitBy] = useState<"files" | "max">("files");
  const [fileCount, setFileCount] = useState("4");
  const [maxPerFile, setMaxPerFile] = useState("25");
  const [includeAlreadyOut, setIncludeAlreadyOut] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const [batches, setBatches] = useState<ShariahBatchSummary[]>([]);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const [batch, setBatch] = useState<ShariahBatchDetail | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadReports, setUploadReports] = useState<Array<ShariahImportedFile & { problem?: string | null }>>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const [draft, setDraft] = useState<ShariahBatchDraft | null>(null);
  const [acknowledgements, setAcknowledgements] = useState<{ revision: string; ids: ReadonlySet<string> } | null>(null);
  const [confirmedRevision, setConfirmedRevision] = useState<string | null>(null);
  const confirming = !!draft && draft.batchId === activeBatchId && confirmedRevision === draft.revision;
  const [approving, setApproving] = useState(false);
  const [approveResult, setApproveResult] = useState<ShariahApproveResult | null>(null);
  const [approveError, setApproveError] = useState<string | null>(null);

  const [rejectMarks, setRejectMarks] = useState<{ revision: string; ids: ReadonlySet<string> } | null>(null);
  const [rejectNote, setRejectNote] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [rejectResult, setRejectResult] = useState<ShariahRejectResult | null>(null);
  const [rejectError, setRejectError] = useState<string | null>(null);

  const [decisions, setDecisions] = useState<ShariahResearchDecision[] | null>(null);
  const [historyAll, setHistoryAll] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // OWNER17 SH-01: the list is one market's; switching market loads that market's list.
  const loadCatalog = useCallback(async (forVenue: string = BINANCE_RESEARCH_VENUE_ID) => {
    try {
      setCatalog(await shariahResearchApi.catalog(forVenue));
      setCatalogError(null);
    } catch (e) {
      setCatalogError(readable(e));
    }
  }, []);

  const loadBatches = useCallback(async (prefer?: string) => {
    try {
      const { batches: list } = await shariahResearchApi.batches();
      setBatches(list);
      setActiveBatchId((current) => prefer ?? current ?? list.find((b) => b.status === "open")?.batchId ?? null);
    } catch (e) {
      setBatchError(readable(e));
    }
  }, []);

  const loadBatch = useCallback(async (batchId: string) => {
    try {
      const detail = await shariahResearchApi.batch(batchId);
      setBatch(detail);
      setBatchError(null);
      const hasReady = detail.files.some((f) => f.state === "ready");
      setDraft(canManage && hasReady ? await shariahResearchApi.draft(batchId) : null);
    } catch (e) {
      setBatchError(readable(e));
    }
  }, [canManage]);

  const loadDecisions = useCallback(async () => {
    if (!historyAll && !activeBatchId) { setDecisions([]); return; }
    try {
      setDecisions((await shariahResearchApi.decisions(historyAll ? null : activeBatchId)).decisions);
      setHistoryError(null);
    } catch (e) {
      setHistoryError(readable(e));
    }
  }, [activeBatchId, historyAll]);

  useEffect(() => { void loadCatalog(); void loadBatches(); }, [loadCatalog, loadBatches]);
  useEffect(() => {
    setUploadReports([]); setAcknowledgements(null); setConfirmedRevision(null); setApproveResult(null); setApproveError(null);
    setRejectMarks(null); setRejectNote(""); setRejectResult(null); setRejectError(null);
    if (activeBatchId) void loadBatch(activeBatchId); else { setBatch(null); setDraft(null); }
  }, [activeBatchId, loadBatch]);
  useEffect(() => { void loadDecisions(); }, [loadDecisions]);

  // ── ① choose ────────────────────────────────────────────────────────────

  const venues = catalog?.venues ?? [SUPPORTED_VENUE];
  const venue = venues.find((v) => v.id === venueId) ?? venues[0] ?? SUPPORTED_VENUE;
  /*
   * R20-07: open on a market that actually holds a list here — once, when the
   * list of markets first arrives. The reader's own earlier choice (remembered
   * for their account) always wins; a choice made on this page is never
   * replaced afterwards, whatever a later refresh reports.
   */
  useEffect(() => {
    if (venueId !== null || !catalog) return;
    const first = catalog.venues.find((v) => v.supported);
    const opening = defaultResearchVenue(catalog.venues, recall(RESEARCH_VENUE_STORAGE_KEY)) ?? first ?? SUPPORTED_VENUE;
    setVenueId(opening.id);
    if (first && opening.id !== first.id && recall(RESEARCH_VENUE_STORAGE_KEY) !== opening.id) {
      // R23 D5: the fallback is said only when it applied — the first market has no list here — and the
      // market actually shown is named first, so the selected listing is never in doubt.
      setVenueNote(`Opened on ${opening.label} because ${first.label} has no list on this server yet. Choose any market above.`);
    }
  }, [catalog, venueId]);
  const chooseVenue = (id: string) => {
    setVenueId(id); remember(RESEARCH_VENUE_STORAGE_KEY, id); setVenueNote(null);
  };
  // Rows belong to the market they were read for; an older server names no market (Binance).
  const catalogVenueId = catalog?.venue?.id ?? BINANCE_RESEARCH_VENUE_ID;
  const catalogIsShown = catalog !== null && catalogVenueId === venue.id;
  const assets = useMemo(() => (catalogIsShown ? catalog?.assets ?? [] : []), [catalog, catalogIsShown]);
  const listingMarket = venue.id !== BINANCE_RESEARCH_VENUE_ID;
  useEffect(() => {
    if (venue.supported && catalog !== null && catalogVenueId !== venue.id) void loadCatalog(venue.id);
  }, [venue.id, venue.supported, catalog, catalogVenueId, loadCatalog]);
  const counts = useMemo(() => Object.fromEntries(SHARIAH_QUICK_FILTERS.map((f) =>
    [f.value, assets.filter((a) => matchesQuickFilter(a, f.value)).length])) as Record<ShariahQuickFilter, number>, [assets]);
  const shown = useMemo(() => {
    const q = search.trim().toUpperCase();
    const compact = q.replace(/[^A-Z0-9]/g, "");
    return assets.filter((a) => matchesQuickFilter(a, filter) && (q === "" || a.baseAsset.includes(q)
      || (a.pair !== undefined && a.pair.replace(/[^A-Z0-9]/g, "").includes(compact))));
  }, [assets, filter, search]);
  useEffect(() => { setRowLimit(ROW_PAGE); }, [venueId, filter, search]);
  const rendered = shown.slice(0, rowLimit);
  /** R20-07: distinct research subjects (an asset's pairs on this market count once). */
  const shownSubjects = useMemo(() => subjectCount(shown), [shown]);
  /*
   * POLISH-01: a market found by name (the chart's search: "Solana" finds SOL)
   * is matched to THIS market's list by its exact listing — the canonical id,
   * or Binance's base ticker on its USDT list — and shown. A listing on another
   * market is said, never substituted: a decision is per exact listing.
   */
  const showFound = (symbol: string, row: SymbolSearchResult) => {
    const id = (row.canonicalId ?? "").toUpperCase();
    const found = listingMarket
      ? assets.find((a) => (a.instrumentId ?? "").toUpperCase() === id && id !== "")
      : (row.venueId ?? "BINANCE").toUpperCase() === "BINANCE" && (row.instrumentType ?? "spot") === "spot"
        && row.quoteAsset.toUpperCase() === "USDT" ? assets.find((a) => a.baseAsset === row.baseAsset.toUpperCase()) : undefined;
    if (found) {
      setFilter("all");
      setSearch(found.pair ?? found.baseAsset);
      setFindNote(`Showing ${found.pair ?? found.baseAsset} on ${venue.label}.`);
      return;
    }
    const where = displayVenue(symbol) ?? row.venueId ?? "another market";
    const home = venues.find((v) => v.supported && v.venueId !== undefined && v.venueId === (row.venueId ?? "").toUpperCase());
    setFindNote(`${displayTicker(symbol)} on ${where} is not in the ${venue.label} list.`
      + (home && home.id !== venue.id ? ` Choose ${home.label} above to research that listing.` : ""));
  };
  const toggle = (base: string, on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(base); else next.delete(base);
    return next;
  });
  const allShownSelected = shown.length > 0 && shown.every((a) => selected.has(catalogKeyOf(a)));
  const allRenderedSelected = rendered.length > 0 && rendered.every((a) => selected.has(catalogKeyOf(a)));
  /** R23 D5: selected listings the current selector/search hides — still selected, and still exported. */
  const shownKeys = useMemo(() => new Set(shown.map(catalogKeyOf)), [shown]);
  const selectedHidden = [...selected].filter((k) => !shownKeys.has(k)).length;

  const refresh = async () => {
    setRefreshing(true); setRefreshResult(null);
    try {
      const r = await shariahResearchApi.refreshCatalog(venue.id);
      setRefreshResult({ ok: true, text: refreshSummary(r, sourceName(venue)) });
      await loadCatalog(venue.id);
      await onRegistryChanged();
    } catch (e) {
      setRefreshResult({ ok: false, text: `The list was not refreshed. ${readable(e)}` });
    } finally {
      setRefreshing(false);
    }
  };

  // ── ② export ────────────────────────────────────────────────────────────

  const selectedAssets = assets.filter((a) => selected.has(catalogKeyOf(a)));
  // R20-07: a market's pairs of one asset are ONE research subject; files are split by subject.
  const selectedSubjects = subjectCount(selectedAssets);
  const grouping = selectedSubjects < selectedAssets.length;
  const split = previewSplit(selectedSubjects, splitBy === "files"
    ? { fileCount: Number(fileCount) } : { maxPerFile: Number(maxPerFile) });
  const alreadyOut = selectedAssets.filter((a) => a.openBatch !== null);
  const alreadyOutBatches = [...new Set(alreadyOut.map((a) => a.openBatch!.batchId))];

  const createBatch = async () => {
    if (!split.ok) return;
    setExporting(true); setExportError(null);
    try {
      const created = await shariahResearchApi.createBatch({
        ...(listingMarket ? { venue: venue.id, instrumentIds: [...selected] } : { baseAssets: [...selected] }),
        includeAlreadyOut,
        ...(fields.size > 0 ? { researchFields: [...fields] } : {}),
        ...(splitBy === "files" ? { fileCount: Number(fileCount) } : { maxPerFile: Number(maxPerFile) }),
      });
      setSelected(new Set());
      setIncludeAlreadyOut(false);
      setFields(new Set());
      await Promise.all([loadCatalog(venue.id), loadBatches(created.batchId), onRegistryChanged()]);
      setActiveBatchId(created.batchId);
    } catch (e) {
      setExportError(readable(e));
    } finally {
      setExporting(false);
    }
  };

  const download = async (run: () => Promise<boolean>) => {
    setDownloading(true); setBatchError(null);
    try { await run(); } catch (e) { setBatchError(`The download did not start. ${readable(e)}`); } finally { setDownloading(false); }
  };

  // ── ③ import ────────────────────────────────────────────────────────────

  const importFiles = async (list: FileList | File[] | null) => {
    if (!list || !activeBatchId || list.length === 0) return;
    setUploading(true); setApproveResult(null);
    const chosen = await Promise.all([...list].map(async (f) =>
      ({ name: f.name, text: f.size > MAX_RESULT_FILE_BYTES ? null : await f.text() })));
    const read = readChosenResultFiles(chosen);
    const reports: Array<ShariahImportedFile & { problem?: string | null }> = [];
    for (const file of read) {
      if (file.problem) {
        reports.push({ fileName: file.name, fileNo: null, fileId: null, status: "needs_attention", unchanged: false,
          legacy: false, notice: null, issues: [{ assetId: null, baseAsset: null, message: file.problem }] });
        continue;
      }
      try {
        reports.push(await shariahResearchApi.importFile(activeBatchId, file.name, file.document));
      } catch (e) {
        reports.push({ fileName: file.name, fileNo: null, fileId: null, status: "needs_attention", unchanged: false,
          legacy: false, notice: null, issues: [{ assetId: null, baseAsset: null, message: readable(e) }] });
      }
    }
    setUploadReports(reports);
    await Promise.all([loadBatch(activeBatchId), loadBatches(), loadCatalog(venue.id)]);
    setUploading(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault(); setDragging(false);
    void importFiles(e.dataTransfer?.files ?? null);
  };

  // ── ④ approve ───────────────────────────────────────────────────────────

  const currentDraft = draft?.batchId === activeBatchId ? draft : null;
  const draftResults = currentDraft?.files.flatMap((f) => f.results) ?? [];
  const checkedIds = currentDraft && acknowledgements?.revision === currentDraft.revision ? acknowledgements.ids : new Set<string>();
  const needingAck = draftResults.filter((r) => r.requiresAcknowledgement);
  const unacknowledged = needingAck.filter((r) => !checkedIds.has(r.assetId));
  const tally = { ELIGIBLE: 0, EXCLUDED: 0, REVIEW: 0 };
  for (const r of draftResults) tally[r.classification] += 1;
  /*
   * R20-07: one research subject's single result is shown once, with every
   * listing it would be recorded for; acknowledging it covers those listings,
   * and any one listing can still be rejected on its own.
   */
  const draftSubjects = (() => {
    const out = new Map<string, typeof draftResults>();
    for (const r of draftResults) {
      const key = r.subjectAssetId ?? r.assetId;
      out.set(key, [...(out.get(key) ?? []), r]);
    }
    return [...out.values()];
  })();

  const approve = async () => {
    if (!currentDraft || !activeBatchId || !confirming || uploading || approving || rejecting || unacknowledged.length > 0 || marked.length > 0) return;
    setApproving(true); setApproveError(null);
    try {
      const result = await shariahResearchApi.approve(activeBatchId, currentDraft.revision, needingAck.map((r) => r.assetId).filter((id) => checkedIds.has(id)));
      setApproveResult(result);
      setConfirmedRevision(null);
      setAcknowledgements(null);
      await Promise.all([loadBatch(activeBatchId), loadBatches(), loadCatalog(venue.id), onRegistryChanged(), loadDecisions()]);
    } catch (e) {
      setApproveError(readable(e));
      if (e instanceof ShariahBatchError && e.status === 409) {
        setConfirmedRevision(null); setAcknowledgements(null); setDraft(null);
        await loadBatch(activeBatchId);
      }
    } finally {
      setApproving(false);
    }
  };

  const markedIds = currentDraft && rejectMarks?.revision === currentDraft.revision ? rejectMarks.ids : new Set<string>();
  const marked = draftResults.filter((r) => markedIds.has(r.assetId));
  const toApprove = draftResults.filter((r) => !markedIds.has(r.assetId));

  const reject = async () => {
    if (!currentDraft || !activeBatchId || marked.length === 0 || rejecting || approving || uploading) return;
    if (rejectNote.trim().length === 0) { setRejectError("Say why you are rejecting them. The note is kept in the decision history."); return; }
    setRejecting(true); setRejectError(null); setApproveResult(null);
    try {
      const result = await shariahResearchApi.reject(activeBatchId, currentDraft.revision, marked.map((r) => r.assetId), rejectNote.trim());
      setRejectResult(result);
      setRejectMarks(null); setRejectNote(""); setConfirmedRevision(null); setAcknowledgements(null);
      await Promise.all([loadBatch(activeBatchId), loadBatches(), loadCatalog(venue.id), loadDecisions()]);
    } catch (e) {
      setRejectError(readable(e));
      if (e instanceof ShariahBatchError && e.status === 409) {
        setRejectMarks(null); setConfirmedRevision(null); setAcknowledgements(null); setDraft(null);
        await loadBatch(activeBatchId);
      }
    } finally {
      setRejecting(false);
    }
  };

  const closeBatch = async () => {
    if (!activeBatchId) return;
    try {
      await shariahResearchApi.close(activeBatchId);
      await Promise.all([loadBatch(activeBatchId), loadBatches(), loadCatalog(venue.id)]);
    } catch (e) { setBatchError(readable(e)); }
  };

  const steps = [
    ["1", "Choose market and assets"], ["2", "Set up and export research files"], ["3", "Import and check results"],
    ...(canManage ? [["4", "Review: approve or reject"]] : []), ["5", "Decision history"],
  ] as const;
  /*
   * R23 D5: the step the reader is on, from the real state — a selection being made, ready files
   * waiting for review, files still out, or nothing started. Every step stays open and reachable.
   */
  const fileTally = { not_returned: 0, ready: 0, needs_attention: 0, approved: 0, rejected: 0 } as Record<ShariahBatchFileState, number>;
  for (const f of batch?.files ?? []) fileTally[f.state] += 1;
  const batchOpen = batch?.status === "open";
  const activeStep = selected.size > 0 ? "2"
    : canManage && batchOpen && draftResults.length > 0 ? "4"
    : batchOpen && (fileTally.not_returned > 0 || fileTally.needs_attention > 0) ? "3"
    : "1";
  const optionalFields = catalog?.researchFields?.optional ?? [];
  const requiredFields = catalog?.researchFields?.required ?? [];

  return (
    <div className="flex flex-col gap-3">
      <ol aria-label="Research steps" className="flex flex-wrap gap-x-5 gap-y-0 rounded-md bg-surface-2 px-3 py-1 text-sm max-sm:flex-col">
        {steps.map(([n, label]) => (
          <li key={n} data-step-active={n === activeStep ? "" : undefined}>
            <a href={`#shariah-step-${n}`} aria-current={n === activeStep ? "step" : undefined}
              className={`inline-flex min-h-10 items-center sm:min-h-8 ${n === activeStep ? "font-medium text-ink" : "text-ink-muted hover:text-ink hover:underline"}`}>
              <span className={`mr-1 inline-flex h-5 w-5 items-center justify-center rounded-full border text-xs font-semibold ${
                n === activeStep ? "border-transparent bg-[var(--ts-menu-selected-bg)] text-[var(--ts-menu-selected-ink)]" : "border-border"}`}>{n}</span>
              {label}
            </a>
          </li>
        ))}
      </ol>
      <p className="text-xs leading-5 text-ink-muted">
        Research happens outside Trading Scene (an AI assistant or a person). This page prepares the files, checks
        what comes back, and — only when you approve — records the decisions for your account. Shariah Mode is{" "}
        <span className="font-medium text-ink">{mode === "enforce" ? "ON" : mode === "off" ? "OFF" : "unknown"}</span>.
      </p>

      {/* ── ① Choose assets ─────────────────────────────────────────────── */}
      <section id="shariah-step-1" aria-labelledby="shariah-step-1-title">
        <Card>
          <CardHeader title={<span id="shariah-step-1-title">① Choose market and assets</span>} />
          <div className="flex flex-col gap-2 px-3 py-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label htmlFor="shariah-exchange" className="text-ink-muted">Exchange or market</label>
              {/* UX-02: capped at the card's width — the longest option ("… — not available") made it 522px on a 390px phone. */}
              <span className="min-w-0 max-w-full" data-help="The market whose listings are researched, grouped by kind of instrument. Choosing one that is not available shows why. Choosing a market is not a methodology choice.">
                <Select id="shariah-exchange" aria-label="Exchange or market" className="max-w-full" value={venue.id}
                  onChange={(e) => { chooseVenue(e.target.value); setSelected(new Set()); setRefreshResult(null); setSearch(""); setFindNote(null); }}>
                  {venueGroups(venues).map(([group, list]) => (
                    <optgroup key={group} label={group}>
                      {list.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.supported ? v.label : `${v.label} — not available`}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </Select>
              </span>
              <span className="text-xs text-ink-faint">
                Last refreshed: {catalogIsShown && catalog?.lastRefreshedAt ? fmtUtcStamp(catalog.lastRefreshedAt) : catalogIsShown ? "never" : "…"}
              </span>
              {canRefreshSharedList && venue.supported && (
                <span data-help={listingMarket
                  ? `Reads every trading spot pair from ${venue.label} and stores the list. Other markets are not touched. Nothing is classified and no status changes.`
                  : "Reads every trading Binance Spot USDT pair from Binance and stores the list. Nothing is classified and no status changes."}>
                  <Button onClick={() => void refresh()} disabled={refreshing}>
                    {refreshing ? "Refreshing…" : "Refresh available assets"}
                  </Button>
                </span>
              )}
            </div>
            {venue.supported ? (
              /* R24 F: the identity rule is reference, not a step — one click away. */
              <Disclosure summary="How listings are identified and researched">
              <p className="text-xs text-ink-muted">
                {venue.classLabel ?? "Crypto assets (spot)"}: each decision is recorded for one exact listing (for example
                {listingMarket ? ` SOL/USD on ${venue.label}` : " BTC/USDT on Binance Spot"}), identified by its asset number, never by its ticker alone.
                {listingMarket ? " An asset's pairs on this market (SOL/USD, SOL/EUR, …) are researched once, together, as one research subject; each pair gets its decision only when you approve it, and you can reject any one. A decision never applies to the same coin on another market." : ""} Other
                markets in the list explain why they are not available yet. The screening policy is {catalog?.policyVersion ?? "TS_SHARIAH_V1"}.
              </p>
              </Disclosure>
            ) : (
              <Notice tone="info" role="status">
                <span className="block font-medium text-ink">{venue.label}{venue.classLabel ? ` · ${venue.classLabel}` : ""}</span>
                <span className="block">{venue.reason}</span>
                <span className="mt-1 block">
                  Nothing on this page changes for that market. Choose a market that is not marked &ldquo;not available&rdquo;
                  {venues.some((v) => v.supported && v.id !== BINANCE_RESEARCH_VENUE_ID)
                    ? <> (for example <b>{venues.find((v) => v.supported && v.id !== BINANCE_RESEARCH_VENUE_ID)!.label}</b>)</> : null} to research assets.
                </span>
              </Notice>
            )}
            {venueNote && <p role="status" className="text-xs text-ink-muted" data-shariah-venue-note>{venueNote}</p>}
            {refreshResult && (
              <Notice tone={refreshResult.ok ? "success" : "error"} role={refreshResult.ok ? "status" : "alert"}>
                {refreshResult.text}
              </Notice>
            )}
            {catalogError && <Notice tone="error" role="alert">The asset list could not be read. {catalogError}</Notice>}

            {venue.supported && catalogIsShown && assets.length === 0 && (<>
              <Empty>{canRefreshSharedList
                ? `No assets yet. Select Refresh available assets to load the list from ${sourceName(venue)}.`
                : `No assets yet. The shared list from ${sourceName(venue)} is refreshed by whoever runs this server.`}</Empty>
              {!listingMarket && venues.some((v) => v.supported && v.id !== BINANCE_RESEARCH_VENUE_ID) && (
                <p className="text-xs text-ink-muted">
                  If Binance refuses this server&rsquo;s location, choose another spot market above (for example{" "}
                  {venues.filter((v) => v.supported && v.id !== BINANCE_RESEARCH_VENUE_ID).slice(0, 2).map((v) => v.label).join(" or ")});
                  its list is refreshed on its own.
                </p>
              )}
            </>)}

            {venue.supported && assets.length > 0 && (<>
              <div>
                <Segmented label="Quick selectors" value={filter} onChange={setFilter}
                  options={SHARIAH_QUICK_FILTERS.map((f) => ({ value: f.value, help: f.help, label: <>{f.label} {counts[f.value]}</> }))} />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-56">
                  <TextInput className="w-full" aria-label="Search ticker" placeholder="Search ticker" value={search}
                    onChange={(e) => { setSearch(e.target.value); setFindNote(null); }} />
                </span>
                <FindMarketButton className="h-7 px-2 text-xs" ariaLabel="Find an asset in this list by name"
                  help="Search by ticker or name, for example Solana, or browse A to Z. The exact listing on this market is shown below."
                  onPick={showFound} />
                {findNote && <span role="status" className="text-xs text-ink-muted" data-shariah-find-note>{findNote}</span>}
                {/*
                  R23 D5: four different numbers, each named — listings that match the selector and search,
                  the research subjects they make (an asset's pairs on this market count once), and the rows
                  actually on screen. "Shown" used to mean "matching" while only the first 200 were on screen.
                */}
                <span className="text-xs text-ink-faint" data-shariah-match-count>
                  {shownSubjects < shown.length
                    ? `${countLabel(shown.length, "listing matches", "listings match")} · ${countLabel(shownSubjects, "research subject", "research subjects")}`
                    : countLabel(shown.length, listingMarket ? "listing matches" : "asset matches", listingMarket ? "listings match" : "assets match")}
                  {shown.length > rendered.length ? ` · ${rendered.length} rows on screen` : ""}
                </span>
                {canManage && (
                  <span className="flex flex-wrap gap-1">
                    <Button className="h-7 px-2 text-xs" disabled={shown.length === 0 || allShownSelected}
                      help="Selects every listing that matches the selector and search, including rows not on screen yet."
                      onClick={() => setSelected((prev) => new Set([...prev, ...shown.map(catalogKeyOf)]))}>
                      Select all matching ({shown.length})
                    </Button>
                    {shown.length > rendered.length && (
                      <Button className="h-7 px-2 text-xs" disabled={allRenderedSelected}
                        onClick={() => setSelected((prev) => new Set([...prev, ...rendered.map(catalogKeyOf)]))}>
                        Select the {rendered.length} on screen
                      </Button>
                    )}
                  </span>
                )}
              </div>
              <div role="region" aria-label="Available assets" tabIndex={0}
                className="w-full min-w-0 rounded-md border border-border sm:max-h-[480px] sm:overflow-x-auto sm:overflow-y-auto">
                {/* R25 (pages review F4): on a phone no scroller inside the page's scroller — the rows stack, each a 40px-touch line. */}
                <table className={`ts-page-table w-full min-w-[34rem] text-left ${STACK.table}`}>
                  <thead className={`sticky top-0 bg-surface text-xs text-ink-faint ${STACK.head}`}>
                    <tr>
                      {canManage && <th scope="col" className="w-16 px-2 py-1.5 font-medium">Select</th>}
                      <th scope="col" className="px-2 py-1.5 font-medium">{listingMarket ? "Pair" : "Ticker"}</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">Status</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">Last researched</th>
                      <th scope="col" className="px-2 py-1.5 font-medium">Research files</th>
                    </tr>
                  </thead>
                  <tbody className={STACK.body}>
                    {rendered.map((a) => {
                      const status = researchStatusLabel(a);
                      const key = catalogKeyOf(a);
                      const name = listingMarket && a.pair ? a.pair : a.baseAsset;
                      return (
                        <tr key={key} className={`border-t border-border max-md:px-3 ${STACK.row}`}>
                          {canManage && (
                            <td className={`px-2 py-1 ${STACK.cell}`}>
                              {/* R24c: a flex cell, so the box sits on the row's centre line, not its text baseline. */}
                              <span className="flex items-center">
                                <Checkbox checked={selected.has(key)} onChange={(on) => toggle(key, on)}
                                  label={`Select ${name}`} />
                              </span>
                            </td>
                          )}
                          <td className={`px-2 py-1 font-medium text-ink ${STACK.cell}`}>
                            {/* R24c: TradingView's ticker chip, with the full listing name. */}
                            <TickerChip>{name}</TickerChip>
                            {!a.listed && <span className="ml-2 text-[11px] font-normal text-ink-faint">not listed now</span>}
                            {a.identityChecks && a.identityChecks.length > 0 && (
                              <span className="ml-2 text-[11px] font-normal text-warn" data-help={a.identityChecks.join(" ")}
                                data-shariah-identity-check>check identity</span>
                            )}
                            {a.tracked && <span className="ml-2 text-[11px] font-normal text-ink-faint">tracked</span>}
                          </td>
                          <td className={`px-2 py-1 ${STACK.cell}`}>
                            {/* R23 D5: one status; the policy code is its definition, not a second word glued on. */}
                            <span className="text-ink" data-help={researchStatusDefinition(status.code)}
                              aria-description={researchStatusDefinition(status.code)}>{status.label}</span>
                            {a.dueForReReview && <span className="ml-1 text-[11px] text-warn">due for re-review</span>}
                          </td>
                          <td className={`px-2 py-1 text-xs text-ink-muted ${STACK.cell}`}>{a.lastResearchedAt ? fmtUtcStamp(a.lastResearchedAt) : "—"}</td>
                          <td className={`px-2 py-1 text-xs text-ink-muted ${STACK.cell}`}>
                            {a.openBatch ? `Out in ${a.openBatch.batchId}-F${a.openBatch.fileNo}` : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {shown.length === 0 && <Empty>No asset matches this selector and search.</Empty>}
                {shown.length > rendered.length && (
                  <div className="border-t border-border px-2 py-1.5">
                    <Button className="h-7 px-2 text-xs" onClick={() => setRowLimit((n) => n + ROW_PAGE)}>
                      Show more ({shown.length - rendered.length} more)
                    </Button>
                  </div>
                )}
              </div>
            </>)}
          </div>
          {canManage && selected.size > 0 && (
            <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-border bg-surface px-3 py-2 text-sm"
              role="status" aria-live="polite">
              <span><span className="font-semibold text-ink">{countLabel(selected.size, grouping ? "listing" : "asset", grouping ? "listings" : "assets")}</span> selected
                {grouping ? ` · ${countLabel(selectedSubjects, "research subject", "research subjects")}` : ""}
                {selectedHidden > 0 ? ` · ${selectedHidden} not in this view` : ""}</span>
              <Button className="h-7 px-2 text-xs" onClick={() => setSelected(new Set())}>Clear</Button>
              <a href="#shariah-step-2" className="ml-auto text-xs text-ink underline">Export research files…</a>
            </div>
          )}
        </Card>
      </section>

      {/* ── ② Export research files ─────────────────────────────────────── */}
      <section id="shariah-step-2" aria-labelledby="shariah-step-2-title">
        <Card>
          <CardHeader title={<span id="shariah-step-2-title">② Set up and export research files</span>} />
          <div className="flex flex-col gap-2 px-3 py-3 text-sm">
            {!canManage && (
              <p className="text-xs text-ink-muted">Sign in to export research files for your account.</p>
            )}
            {canManage && (<>
              <p className="text-xs text-ink-muted">
                {countLabel(selected.size, grouping ? "listing" : "asset", grouping ? "listings" : "assets")} selected
                {grouping ? ` — ${countLabel(selectedSubjects, "research subject", "research subjects")}, each researched once for all its pairs` : ""}.
                One file holds at most {MAX_ASSETS_PER_FILE} {listingMarket ? "research subjects" : "assets"}.
                Exporting changes no status; it records which assets went out, so they are not handed out twice by accident.
              </p>
              {/* R23 D5: progressive — the split, the research fields and Create appear once something is selected. */}
              {selected.size === 0 && (
                <p className="text-xs text-ink-faint" data-shariah-step2-waiting>Select listings in step ① first; the file split, research fields and Create research files appear here.</p>
              )}
              {selected.size > 0 && (<>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="shariah-split" checked={splitBy === "files"} onChange={() => setSplitBy("files")} />
                  Number of files
                </label>
                <span className="w-20" data-help="The selection is split into this many files of near-equal size.">
                  <TextInput className="w-full" aria-label="Number of files" inputMode="numeric" value={fileCount}
                    disabled={splitBy !== "files"} onChange={(e) => setFileCount(e.target.value)} />
                </span>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="shariah-split" checked={splitBy === "max"} onChange={() => setSplitBy("max")} />
                  Maximum assets per file
                </label>
                <span className="w-20" data-help="Uses as few files as this maximum allows, then balances them.">
                  <TextInput className="w-full" aria-label="Maximum assets per file" inputMode="numeric" value={maxPerFile}
                    disabled={splitBy !== "max"} onChange={(e) => setMaxPerFile(e.target.value)} />
                </span>
              </div>
              <fieldset className="rounded-md border border-border px-3 py-2" aria-describedby="shariah-fields-help">
                <legend className="px-1 text-xs font-medium text-ink">Research fields</legend>
                <p id="shariah-fields-help" className="text-xs text-ink-muted">
                  Always included (the screening policy needs every one of these, so they cannot be switched off):{" "}
                  {requiredFields.length > 0 ? requiredFields.join("; ") : "the six policy answers, the classification, the reason and the sources"}.
                  {" "}Facts that matter to the decision are always required, with sources, whatever is ticked below.
                </p>
                {optionalFields.length > 0 && (<>
                  <p className="mt-1 text-xs text-ink-muted">
                    Also ask for these (optional). They help you review; they are not part of the classification and are not published.
                    One that cannot be found comes back empty, which on its own never makes a result &ldquo;Needs review&rdquo;.
                  </p>
                  <div role="group" aria-label="Optional research fields" className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-2">
                    {optionalFields.map((f) => (
                      <label key={f.key} className="flex cursor-pointer items-center gap-1.5 text-xs text-ink">
                        <Checkbox checked={fields.has(f.key)} label={f.label}
                          onChange={(on) => setFields((prev) => {
                            const next = new Set(prev);
                            if (on) next.add(f.key); else next.delete(f.key);
                            return next;
                          })} />
                        <span>{f.label}</span>
                      </label>
                    ))}
                  </div>
                </>)}
              </fieldset>
              {selected.size > 0 && (
                <p role="status" className={split.ok ? "text-ink" : "text-warn"}>
                  {split.ok
                    ? `Split: ${countLabel(split.sizes.length, "file", "files")} — ${splitLabel(split.sizes)}${grouping ? " research subjects" : ""}`
                    : grouping ? split.error.replace(/\basset(s?)\b/g, "research subject$1") : split.error}
                </p>
              )}
              {alreadyOut.length > 0 && (
                <Notice tone="warn" role="status">
                  <span className="block">
                    {alreadyOut.length} of these {alreadyOut.length === 1 ? "is" : "are"} already out for research in{" "}
                    {alreadyOutBatches.join(", ")} (not returned yet).
                  </span>
                  <span className="mt-1 flex flex-wrap gap-2">
                    <Button onClick={() => { setSelected((prev) => new Set([...prev].filter((b) => !alreadyOut.some((a) => catalogKeyOf(a) === b)))); setIncludeAlreadyOut(false); }}>
                      Leave them out
                    </Button>
                    <Button pressed={includeAlreadyOut} onClick={() => setIncludeAlreadyOut(true)}>Include anyway</Button>
                  </span>
                </Notice>
              )}
              <span className="self-start" data-help="Creates a numbered batch (SB-date-number) with one file per part of the split. Re-downloading it later gives the same files.">
                <Button variant="primary" onClick={() => void createBatch()}
                  disabled={exporting || !venue.supported || !split.ok || selected.size === 0 || (alreadyOut.length > 0 && !includeAlreadyOut)}>
                  {exporting ? "Creating…" : "Create research files"}
                </Button>
              </span>
              </>)}
              {exportError && <Notice tone="error" role="alert">No files were created. {exportError}</Notice>}
            </>)}

            <div className="mt-2 border-t border-border pt-2">
              <div className="mb-1 text-[13px] font-medium text-ink-muted">Research batches</div>
              {batches.length === 0 && <p className="text-xs text-ink-muted">No batch yet.</p>}
              {batches.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="shariah-batch" className="text-xs text-ink-muted">Working on</label>
                  <Select id="shariah-batch" aria-label="Research batch" value={activeBatchId ?? ""}
                    onChange={(e) => setActiveBatchId(e.target.value || null)}>
                    {batches.map((b) => (
                      <option key={b.batchId} value={b.batchId}>
                        {b.batchId} — {b.subjectCount !== undefined && b.subjectCount < b.assetCount ? `${b.subjectCount} research subjects, ${b.assetCount} listings` : `${b.assetCount} assets`}, {b.counts.outstanding} not returned, {b.counts.returned} returned, {b.counts.approved} approved{b.counts.rejected ? `, ${b.counts.rejected} rejected` : ""}{b.status === "closed" ? " (closed)" : ""}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              {batch && (
                <div className="mt-2 flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{batch.batchId}</span>
                    <span className="text-xs text-ink-faint">{countLabel(batch.fileCount, "file", "files")} · {batch.subjectCount !== undefined && batch.subjectCount < batch.assetCount
                      ? `${batch.subjectCount} research subjects · ${batch.assetCount} listings` : `${batch.assetCount} assets`} · created {fmtUtcStamp(batch.createdAt)} by {batch.createdBy}</span>
                    <span data-help="One ZIP with every file, READ_ME_FIRST.txt, AI_RESEARCH_INSTRUCTIONS.md (a ready-to-paste prompt) and RETURN_TEMPLATE.json.">
                      <Button variant="primary" disabled={downloading} onClick={() => void download(() => shariahResearchApi.downloadZip(batch.batchId))}>
                        Download all (ZIP)
                      </Button>
                    </span>
                  </div>
                  <p className="text-xs text-ink-muted">
                    Extra research fields: {batch.researchFields && batch.researchFields.length > 0
                      ? batch.researchFields.map((f) => f.label).join(", ") : "none (the policy's required answers only)"}.
                  </p>
                  <p className="text-xs text-ink-muted">
                    The ZIP holds every research file plus READ_ME_FIRST.txt, AI_RESEARCH_INSTRUCTIONS.md (paste it into your
                    AI assistant) and RETURN_TEMPLATE.json. Give the assistant one file at a time; it returns one JSON file per file.
                  </p>
                  <ul className="flex flex-wrap gap-1">
                    {batch.files.map((f) => (
                      <li key={f.fileNo}>
                        <Button className="h-7 px-2 text-xs" disabled={downloading}
                          label={`Download ${f.fileName}`}
                          onClick={() => void download(() => shariahResearchApi.downloadFile(batch.batchId, f.fileNo))}>
                          F{f.fileNo} · {f.assetCount}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {batchError && <Notice tone="error" role="alert">{batchError}</Notice>}
            </div>
          </div>
        </Card>
      </section>

      {/* ── ③ Import results ────────────────────────────────────────────── */}
      <section id="shariah-step-3" aria-labelledby="shariah-step-3-title">
        <Card>
          <CardHeader title={<span id="shariah-step-3-title">③ Import and check results</span>} />
          <div className="flex flex-col gap-2 px-3 py-3 text-sm">
            {!batch && <p className="text-xs text-ink-muted">Create or choose a research batch first.</p>}
            {batch && canManage && batch.status === "open" && (
              <div
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                className={`rounded-md border border-dashed px-3 py-3 text-xs ${dragging ? "border-ink bg-state-hover" : "border-border"}`}
              >
                <input ref={fileInput} type="file" multiple accept="application/json,.json"
                  aria-label="Choose returned results files" tabIndex={-1} className="sr-only"
                  onChange={(e) => { void importFiles(e.target.files); e.target.value = ""; }} />
                <span className="mr-2" data-help="Checks each file against the batch and the existing results rules, then keeps the good ones as a draft. Nothing is published here.">
                  <Button disabled={uploading} onClick={() => fileInput.current?.click()}>
                    {uploading ? "Checking files…" : "Choose returned files"}
                  </Button>
                </span>
                or drop them here. Choose every returned .json file at once, in any order; a file that needs attention can
                be uploaded again on its own. Each file holds at most {MAX_ASSETS_PER_FILE} results.
              </div>
            )}
            {batch && (
              <p className="text-xs text-ink-muted">
                Each file is checked before it is kept: it belongs to this batch; it answers exactly its own assets (none
                missing, added or answered twice) under the same tickers and policy; every required answer and source is
                there; and nothing changed since it was exported (a relisting, or a newer decision, which an older file
                can never replace). A file that fails is not kept, and each reason is listed. Nothing is published here.
              </p>
            )}
            {batch && !canManage && (
              <p className="text-xs text-ink-muted">Sign in to import results for your account.</p>
            )}
            {batch && batch.status === "closed" && (
              <p className="text-xs text-ink-muted">This batch is closed. Its approved decisions are under Screened assets.</p>
            )}

            {uploadReports.length > 0 && (
              <ul aria-label="Files just checked" className="flex flex-col gap-1 text-xs">
                {uploadReports.map((r, i) => (
                  <li key={`${r.fileName}-${i}`} className="rounded-md border border-border px-2 py-1">
                    <span className="font-medium text-ink">{r.fileName}</span>
                    {r.fileId && <span className="ml-1 text-ink-faint">→ {r.fileId}</span>}
                    <span className={`ml-2 ${r.status === "ready" ? "text-up" : "text-warn"}`}>
                      {r.status === "ready" ? (r.unchanged ? "Ready (already saved)" : "Ready") : "Needs attention"}
                    </span>
                    {r.notice && <span className="block text-ink-muted">{r.notice}</span>}
                    {r.issues.length > 0 && (
                      <ul className="mt-0.5 list-disc pl-4 text-warn">
                        {r.issues.slice(0, 50).map((issue, j) => (
                          <li key={j}>{issue.baseAsset ? `${issue.baseAsset}: ` : ""}{issue.message}</li>
                        ))}
                        {r.issues.length > 50 && <li>… and {r.issues.length - 50} more</li>}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {batch && (
              <p role="status" className="text-sm text-ink" data-shariah-batch-progress>
                <span className="font-medium">{batch.batchId}</span>
                <span className="text-ink-muted">
                  {` · ${fileTally.approved + fileTally.rejected + fileTally.ready} of ${countLabel(batch.files.length, "file", "files")} back`}
                  {fileTally.ready > 0 ? ` · ${fileTally.ready} ready to review` : ""}
                  {fileTally.needs_attention > 0 ? ` · ${fileTally.needs_attention} need${fileTally.needs_attention === 1 ? "s" : ""} attention` : ""}
                  {fileTally.approved > 0 ? ` · ${fileTally.approved} approved` : ""}
                  {fileTally.rejected > 0 ? ` · ${fileTally.rejected} rejected` : ""}
                  {fileTally.not_returned > 0 ? ` · ${fileTally.not_returned} not returned yet` : ""}
                  {batch.status === "closed" ? " · closed" : ""}
                </span>
              </p>
            )}
            {batch && (
              <details className="group" open={fileTally.ready + fileTally.needs_attention > 0 || batch.files.length <= 4}>
                <summary className="cursor-pointer text-xs text-ink-muted hover:text-ink">Per-file details ({batch.files.length})</summary>
              <div role="region" aria-label="Returned research files" tabIndex={0} className="w-full min-w-0 overflow-x-auto">
                <table className="ts-page-table w-full min-w-[25rem] text-left">
                  <thead className="text-ink-faint">
                    <tr><th scope="col" className="py-1 font-medium">File</th><th scope="col" className="py-1 font-medium">Assets</th>
                      <th scope="col" className="py-1 font-medium">Result</th></tr>
                  </thead>
                  <tbody>
                    {batch.files.map((f) => (
                      <tr key={f.fileNo} className="border-t border-border align-top">
                        <td className="py-1 font-medium text-ink">{f.fileId}</td>
                        <td className="py-1 text-ink-muted">{f.assetCount}</td>
                        <td className="py-1">
                          <span className={FILE_STATE[f.state].tone}>{FILE_STATE[f.state].label}</span>
                          {f.returnedAt && f.state !== "not_returned" && <span className="ml-1 text-ink-faint">returned {fmtUtcStamp(f.returnedAt)}</span>}
                          {f.state === "needs_attention" && f.lastIssues.length > 0 && (
                            <ul className="mt-0.5 list-disc pl-4 text-warn">
                              {f.lastIssues.slice(0, 10).map((issue, j) => (
                                <li key={j}>{issue.baseAsset ? `${issue.baseAsset}: ` : ""}{issue.message}</li>
                              ))}
                              {f.lastIssues.length > 10 && <li>… and {f.lastIssues.length - 10} more</li>}
                            </ul>
                          )}
                          {f.state === "needs_attention" && (
                            <span className="block text-ink-muted">
                              {f.lastIssues.length > 0 && f.lastIssues.every((i) => /newer decision|newer review|relisted on Binance/.test(i.message))
                                ? "This file's research is out of date and cannot be fixed by editing it. Export the assets again in a new batch if they need another review."
                                : "Fix the file and upload it again."}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </details>
            )}
            {batch && canManage && batch.status === "open" && (
              <span className="self-start" data-help="Stop waiting for the files not returned yet. Their assets become selectable as 'Not yet exported' again. Approved decisions are kept.">
                <Button className="h-7 px-2 text-xs" onClick={() => void closeBatch()}>Close this batch</Button>
              </span>
            )}
          </div>
        </Card>
      </section>

      {/* ── ④ Review: approve or reject (this account's own batches) ───── */}
      {canManage && (
        <section id="shariah-step-4" aria-labelledby="shariah-step-4-title">
          <Card>
            <CardHeader title={<span id="shariah-step-4-title">④ Review: approve or reject</span>} />
            <div className="flex flex-col gap-2 px-3 py-3 text-sm">
              {(!draft || draftResults.length === 0) && !approveResult && !rejectResult && (
                <p className="text-xs text-ink-muted">Nothing is waiting for review. Ready files from step ③ appear here.</p>
              )}
              {approveResult && (
                <Notice tone={approveResult.outcomes.every((o) => o.ok) ? "success" : "warn"} role="status">
                  {approveResult.outcomes.map((o) => (
                    <span key={o.fileNo} className="block">
                      {o.fileId}: {o.ok
                        ? `approved ${o.summary?.importedCount ?? 0} classifications (${o.summary?.counts.ELIGIBLE ?? 0} Eligible, ${o.summary?.counts.EXCLUDED ?? 0} Excluded, ${o.summary?.counts.REVIEW ?? 0} Needs review).`
                        : `not approved — ${o.error ?? "refused"}`}
                    </span>
                  ))}
                </Notice>
              )}
              {rejectResult && (
                <Notice tone="success" role="status">
                  Rejected {rejectResult.rejected.map((r) => r.baseAsset).join(", ")}. Nothing was published and no status
                  changed; {rejectResult.rejected.length === 1 ? "it is" : "they are"} recorded in the decision history and can be
                  exported again for fresh research.
                </Notice>
              )}
              {currentDraft && draftResults.length > 0 && (<>
                <div className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs">
                  <p className="font-semibold text-ink">
                    {countLabel(draftResults.length, "classification is", "classifications are")} waiting for your decision under
                    screening policy {currentDraft.policyVersion}
                    {draftSubjects.length < draftResults.length ? ` (${countLabel(draftSubjects.length, "research subject", "research subjects")}; each result is recorded for every listing shown under it)` : ""}.
                  </p>
                  <p className="mt-0.5">
                    Approving changes what your account may BUY when your Shariah Mode is on.
                    {" "}{tally.ELIGIBLE} Eligible · {tally.EXCLUDED} Excluded · {tally.REVIEW} Needs review.
                    {" "}{countLabel(needingAck.length, "decision needs", "decisions need")} your acknowledgement. Selling or reducing a position is never blocked.
                  </p>
                  <p className="mt-0.5 text-ink-muted">
                    To reject one, tick &quot;Reject&quot; under it, say why, and select Reject. A rejected classification is not
                    published and changes nothing; it is kept in the decision history. Then approve the rest. Each approved file
                    becomes an immutable publication with its evidence. Read the sources; an AI statement alone is not evidence.
                  </p>
                </div>
                <div role="group" aria-label="Decisions to review" className="max-h-[520px] overflow-y-auto text-[11px] text-ink-muted">
                  {draftSubjects.map((group) => { const r = group[0]!; return (
                    <div key={r.assetId} data-review-asset={r.baseAsset}>
                      <ul><PreviewRow result={r} notInLastPack={false}
                        acknowledged={group.every((g) => checkedIds.has(g.assetId))}
                        onAcknowledge={(on) => {
                          const revision = currentDraft.revision;
                          setAcknowledgements((prev) => {
                            const ids = new Set(prev?.revision === revision ? prev.ids : []);
                            for (const g of group) if (on) ids.add(g.assetId); else ids.delete(g.assetId);
                            return { revision, ids };
                          });
                        }}
                        disabled={approving || rejecting} /></ul>
                      {group.map((g) => g.rejectedElsewhere && g.rejectedElsewhere.length > 0 && (
                        <div key={g.assetId} className="mb-1 ml-2 rounded-md border border-warn/30 bg-warn/10 px-2 py-1 text-[11px] text-ink" role="note">
                          {/* `blocks` is the server's own rule: a rejection at or after this batch's export refuses approval. */}
                          {g.rejectedElsewhere.map((x, i) => x.blocks ? (
                            <span key={i} className="block text-warn">
                              A newer review of {group.length > 1 ? g.listing?.pair ?? g.baseAsset : g.baseAsset} was rejected on {fmtUtcStamp(x.decidedAt)} by {x.decidedBy} in {x.batchId}: &quot;{x.note}&quot;.
                              {" "}It was recorded after this batch was exported, so approving this result will be refused. Export the asset again in a new batch if it needs another review.
                            </span>
                          ) : (
                            <span key={i} className="block">
                              Earlier research for {group.length > 1 ? g.listing?.pair ?? g.baseAsset : g.baseAsset} was rejected on {fmtUtcStamp(x.decidedAt)} by {x.decidedBy} in {x.batchId}: &quot;{x.note}&quot;.
                              <span className="text-ink-muted"> That rejection is older than this batch, so it does not block this result. Check this research addresses it.</span>
                            </span>
                          ))}
                        </div>
                      ))}
                      {r.additionalFields && Object.keys(r.additionalFields).length > 0 && (
                        <dl className="mb-1 ml-2 grid grid-cols-[auto_1fr] gap-x-2 text-[11px]">
                          {(currentDraft.researchFields ?? []).filter((f) => f.key in r.additionalFields!).map((f) => (
                            <div key={f.key} className="contents">
                              <dt className="text-ink-faint">{f.label}</dt>
                              <dd className="break-words text-ink-muted">{r.additionalFields![f.key] ?? "Unknown (not established from a source)"}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {group.length > 1 && (
                        <p className="mb-1 ml-2 text-[11px] text-ink-muted" data-subject-listings>
                          One research subject: this result is recorded for each of these {group.length} listings
                          {r.listing ? ` on ${r.listing.venue}` : ""} when you approve. Tick a listing to reject it alone.
                        </p>
                      )}
                      {group.map((g) => (
                        <label key={g.assetId} className="mb-2 ml-2 flex w-fit cursor-pointer items-center gap-1.5 text-xs text-ink">
                          <Checkbox checked={markedIds.has(g.assetId)}
                            label={group.length > 1 ? `Reject ${g.listing?.pair ?? g.baseAsset}` : `Reject ${g.baseAsset}`}
                            disabled={approving || rejecting}
                            onChange={(on) => {
                              const revision = currentDraft.revision;
                              setConfirmedRevision(null);
                              setRejectMarks((prev) => {
                                const ids = new Set(prev?.revision === revision ? prev.ids : []);
                                if (on) ids.add(g.assetId); else ids.delete(g.assetId);
                                return { revision, ids };
                              });
                            }} />
                          <span>{group.length > 1 ? <>Reject for <b className="font-medium">{g.listing?.pair ?? g.baseAsset}</b></> : "Reject this classification"}</span>
                        </label>
                      ))}
                    </div>
                  ); })}
                </div>
                {marked.length > 0 && (
                  <div role="group" aria-label="Reject classifications" className="flex flex-col gap-1 rounded-md border border-border px-3 py-2 text-xs">
                    <p className="font-medium text-ink">
                      Reject {marked.map((r) => r.listing && draftSubjects.some((g) => g.length > 1 && g.includes(r)) ? r.listing.pair : r.baseAsset).join(", ")}: not published, no status changes.
                    </p>
                    <label htmlFor="shariah-reject-note" className="text-ink-muted">Why (kept in the decision history)</label>
                    <TextInput id="shariah-reject-note" aria-label="Why these are rejected" value={rejectNote} maxLength={1000}
                      onChange={(e) => setRejectNote(e.target.value)} placeholder="e.g. the cited page does not describe this token" />
                    <span className="self-start">
                      <Button variant="danger" disabled={rejecting || approving || uploading || rejectNote.trim().length === 0}
                        onClick={() => void reject()}>
                        {rejecting ? "Rejecting…" : `Reject ${countLabel(marked.length, "classification", "classifications")}`}
                      </Button>
                    </span>
                  </div>
                )}
                {rejectError && <Notice tone="error" role="alert">Nothing was rejected. {rejectError}</Notice>}
                {!confirming && (
                  <span className="self-start">
                    <Button variant="primary" disabled={approving || rejecting || uploading || unacknowledged.length > 0 || marked.length > 0}
                      onClick={() => setConfirmedRevision(currentDraft.revision)}>
                      Review and approve…
                    </Button>
                    {marked.length > 0 && (
                      <span className="ml-2 text-xs text-warn">Reject the ticked {marked.length === 1 ? "one" : "ones"} first, or untick {marked.length === 1 ? "it" : "them"}.</span>
                    )}
                    {marked.length === 0 && unacknowledged.length > 0 && (
                      <span className="ml-2 text-xs text-warn">
                        Acknowledge {[...new Set(unacknowledged.map((r) => r.baseAsset))].join(", ")} first.
                      </span>
                    )}
                  </span>
                )}
                {confirming && marked.length === 0 && (
                  <div role="alertdialog" aria-label="Confirm approval" className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs">
                    <p className="font-semibold text-ink">Approve {countLabel(toApprove.length, "classification", "classifications")} now?</p>
                    <p>They take effect for BUY decisions immediately when Shariah Mode is on, and cannot be edited afterwards — only superseded by a later decision.</p>
                    <span className="mt-2 flex gap-2">
                      <Button variant="primary" disabled={approving || uploading || unacknowledged.length > 0} onClick={() => void approve()}>
                        {approving ? "Approving…" : `Approve ${countLabel(toApprove.length, "classification", "classifications")}`}
                      </Button>
                      <Button onClick={() => setConfirmedRevision(null)} disabled={approving}>Back</Button>
                    </span>
                  </div>
                )}
                {approveError && <Notice tone="error" role="alert">Nothing was approved. {approveError}</Notice>}
              </>)}
            </div>
          </Card>
        </section>
      )}

      {/* ── ⑤ Decision history ──────────────────────────────────────────── */}
      <section id="shariah-step-5" aria-labelledby="shariah-step-5-title">
        <Card>
          <CardHeader title={<span id="shariah-step-5-title">⑤ Decision history (research batches)</span>} />
          <div className="flex flex-col gap-2 px-3 py-3 text-sm">
            <p className="text-xs text-ink-muted">
              Every approval and rejection made on this page through a research batch, newest first: who decided, when
              (UTC), which file and which reviewed version of the results. This list cannot be edited or deleted. It does
              not include decisions published another way (the single-file import or a decision typed in by
              hand); every published decision, however it was made, is in that asset&apos;s Published decision
              history under Screened assets.
            </p>
            <div>
              <Segmented label="History scope" value={historyAll ? "all" : "batch"} onChange={(v) => setHistoryAll(v === "all")}
                options={[{ value: "batch", label: activeBatchId ? `This batch (${activeBatchId})` : "This batch" },
                  { value: "all", label: "All batches" }]} />
            </div>
            {historyError && <Notice tone="error" role="alert">The decision history could not be read. {historyError}</Notice>}
            {decisions && decisions.length === 0 && !historyError && (
              <p className="text-xs text-ink-muted">No decision recorded yet{historyAll ? "" : " for this batch"}.</p>
            )}
            {decisions && decisions.length > 0 && (
              <div role="region" aria-label="Recorded decisions" tabIndex={0} className="w-full min-w-0 overflow-x-auto">
                <table className="ts-page-table w-full min-w-[46rem] text-left">
                  <thead className="text-ink-faint">
                    <tr>
                      <th scope="col" className="py-1 pr-2 font-medium">When (UTC)</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Who</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Decision</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Asset</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Proposed</th>
                      <th scope="col" className="py-1 pr-2 font-medium">File</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Reviewed version</th>
                      <th scope="col" className="py-1 font-medium">Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {decisions.map((d) => (
                      <tr key={d.decisionId} className="border-t border-border align-top" data-decision={d.decision} data-asset={d.baseAsset}>
                        <td className="py-1 pr-2 text-ink-muted">{fmtUtcStamp(d.decidedAt)}</td>
                        <td className="py-1 pr-2 text-ink">{d.decidedBy}</td>
                        <td className={`py-1 pr-2 font-medium ${d.decision === "approved" ? "text-up" : "text-warn"}`}>
                          {d.decision === "approved" ? "Approved" : "Rejected"}
                        </td>
                        <td className="py-1 pr-2 text-ink">
                          {/* The exact listing (venue, pair, quote), never the ticker alone. */}
                          <span className="font-medium">{d.listing?.pair ?? d.baseAsset}</span>
                          {d.listing && <span className="block text-[11px] text-ink-faint">{d.listing.venue}</span>}
                        </td>
                        <td className="py-1 pr-2 text-ink-muted">{d.classification}</td>
                        <td className="py-1 pr-2 text-ink-muted">{d.fileId}</td>
                        <td className="py-1 pr-2 tabular text-[11px] text-ink-faint" title={d.revision}>{shortRevision(d.revision)}</td>
                        <td className="py-1 text-ink-muted">
                          {d.decision === "approved" ? `Published as #${d.publicationId}` : d.note}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Card>
      </section>
    </div>
  );
}
