"use client";

/**
 * OWNER17 SH-01 slice B2: share completed Shariah decisions with another
 * account, and adopt decisions another account shared. Every account exports
 * and previews; adopting is the administrator's for now (review F1).
 *
 * Export writes a file of this account's completed decisions (with their
 * evidence and where they came from). Import only PREVIEWS: every item is
 * sorted and explained, and nothing becomes this account's until it chooses —
 * per item, or "Adopt all" after a confirmation that states the counts. A
 * decision that differs from this account's own is never taken by "Adopt all":
 * it needs its own choice. The server decides every category again at
 * adoption; this page only shows what it said.
 */
import { useEffect, useRef, useState } from "react";
import {
  EXCHANGE_CATEGORY_LABEL, STANDARD_ADOPT_REFUSAL, countLabel, downloadJsonFile, shariahApi,
  type ShariahExchangeCategory, type ShariahExchangePreview, type ShariahExchangePreviewItem,
  type ShariahExportableDecision,
} from "@/lib/shariah";
import { Button, Card, CardHeader, Select, TextInput } from "@/components/ui";
import { fmtUtcStamp } from "@/lib/format";

/** The server's limit for one file (routes/shariah.ts `MAX_EXCHANGE_BYTES`). */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const CATEGORY_ORDER: ShariahExchangeCategory[] = ["addition", "stale", "incompatible", "conflict", "duplicate", "invalid"];

const listingName = (i: ShariahExchangePreviewItem): string =>
  i.listing ? `${i.listing.venue} ${i.listing.base}/${i.listing.quote}` : `Item ${i.index + 1}`;

const ORIGIN_LABEL: Record<string, string> = {
  manual: "entered by hand", review_import: "imported from a review pack",
  legacy_adoption: "adopted from the legacy installation decision", account_import: "adopted from another shared file",
  unknown: "not recorded",
};

/** Only an http(s) link becomes an anchor; anything else is shown as text (the server already refuses it). */
function EvidenceLink({ url }: { url: string | null }) {
  if (!url) return null;
  // accent-is-meaning: a source citation is a navigable link (as on the Shariah page's evidence list).
  return /^https?:\/\//i.test(url)
    ? <> · <a className="break-all text-accent underline" href={url} target="_blank" rel="noopener noreferrer nofollow">{url}</a></>
    : <> · <span className="break-all">{url} (not opened: not an http(s) link)</span></>;
}

/**
 * Review F2: the source's grounds — reason, policy, categories, every
 * evidence entry and the provenance — so the recipient reads WHY before
 * adopting. Plain text throughout.
 */
function SourceGrounds({ item, exportId }: { item: ShariahExchangePreviewItem; exportId: string }) {
  if (!item.reason && item.evidence.length === 0) return null;
  const p = item.provenance;
  return (
    <details className="mt-1" data-exchange-grounds>
      <summary className="cursor-pointer text-ink">The source&apos;s grounds</summary>
      <div className="mt-1 space-y-1">
        {item.reason && <p className="whitespace-pre-wrap text-ink">{item.reason}</p>}
        <p>Policy {item.policyVersion ?? "not stated"}
          {item.prohibitedCategories.length > 0 && <> · prohibited categories: {item.prohibitedCategories.join(", ")}</>}</p>
        <ul aria-label={`Evidence for ${listingName(item)}`} className="space-y-0.5">
          {item.evidence.map((e, n) => (
            <li key={n}>
              {e.title ?? "Untitled"} · {e.publisher ?? "publisher not recorded"} · retrieved {e.retrievedAt ? fmtUtcStamp(e.retrievedAt) : "date not recorded"}
              <EvidenceLink url={e.url} />
              {e.note && <span className="block text-ink-faint">{e.note}</span>}
            </li>
          ))}
          {item.evidence.length === 0 && <li>No evidence cited.</li>}
        </ul>
        {p && (
          <p>
            Decided by &ldquo;{p.decidedBy}&rdquo; ({ORIGIN_LABEL[p.origin] ?? p.origin})
            {item.publishedAt && <>, published {fmtUtcStamp(item.publishedAt)}</>}
            {item.reviewedAt && <>, researched {fmtUtcStamp(item.reviewedAt)}</>}.
            {p.originalSource && <> First source: &ldquo;{p.originalSource.label}&rdquo;
              {p.originalSource.exportId && <> (export {p.originalSource.exportId})</>}
              {p.originalSource.publishedAt && <>, published {fmtUtcStamp(p.originalSource.publishedAt)}</>}.</>}
            {" "}File export {exportId}.
          </p>
        )}
      </div>
    </details>
  );
}

/** Recheck R1: the server's sentence when an adopt stopped after earlier decisions were already kept. */
const PART_WAY = /Adopting stopped part-way/;

export function DecisionExchange({ canAdopt, onDone, onChanged, onError }: {
  /** Review F1: adopting is the administrator's for now; a standard account previews only. */
  canAdopt: boolean;
  onDone: (message: string) => Promise<void>;
  /** Re-reads what the page shows after a write that did not finish (recheck R1). */
  onChanged: () => Promise<void>;
  onError: (message: string, error: unknown) => void;
}) {
  const [decisions, setDecisions] = useState<ShariahExportableDecision[] | null>(null);
  const [label, setLabel] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [chosenExport, setChosenExport] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [document, setDocument] = useState<unknown>(null);
  const [preview, setPreview] = useState<ShariahExchangePreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [replace, setReplace] = useState<Set<string>>(new Set());
  const [confirmingAll, setConfirmingAll] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const loadDecisions = () => shariahApi.exportableDecisions()
    .then((r) => setDecisions(r.decisions)).catch(() => setDecisions(null));
  useEffect(() => { void loadDecisions(); }, []);

  const exportFile = async (selection: { all: true } | { assetIds: string[] }) => {
    setBusy(true);
    try {
      const doc = await shariahApi.exportDecisions(selection, label);
      downloadJsonFile(`shariah-decisions-${doc.exportedAt.replace(/[:.]/g, "-")}.json`, doc);
      setChoosing(false);
      setChosenExport(new Set());
      await onDone(`Exported ${countLabel(doc.itemCount, "decision", "decisions")} to a file. It carries no email or account id.`);
    } catch (e) {
      onError("The decisions were not exported.", e);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setPreview(null); setDocument(null); setSelected(new Set()); setReplace(new Set()); setConfirmingAll(false);
    if (fileInput.current) fileInput.current.value = "";
  };

  const chooseFile = async (files: FileList | null) => {
    const file = files?.[0];
    reset();
    setFileProblem(null);
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) { setFileProblem("This file is larger than 4 MB, the most one import can take."); return; }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setFileProblem("This file is not a Shariah decisions file (it is not JSON).");
      return;
    }
    setBusy(true);
    try {
      const p = await shariahApi.previewExchange(parsed);
      setDocument(parsed);
      setPreview(p);
    } catch (e) {
      setFileProblem(e instanceof Error ? e.message : "The file could not be checked.");
    } finally {
      setBusy(false);
    }
  };

  const items = preview?.items ?? [];
  const bulk = items.filter((i) => i.inBulk);
  const conflicts = items.filter((i) => i.category === "conflict");
  const chosenCount = selected.size + replace.size;

  const adopt = async (select: "all" | string[]) => {
    setConfirmingAll(false);
    setBusy(true);
    try {
      const result = await shariahApi.adoptExchange(document, select, [...replace]);
      reset();
      await loadDecisions();
      await onDone(`Adopted ${countLabel(result.adopted.length, "decision", "decisions")} as your own`
        + (result.skipped.length > 0 ? `; ${result.skipped.length} left as they were.` : "."));
    } catch (e) {
      const partWay = e instanceof Error && PART_WAY.test(e.message);
      onError(partWay ? "Adopting did not finish." : "The decisions were not adopted.", e);
      if (partWay) {
        // Some decisions were kept: show them, and make the user preview again before adopting more.
        reset();
        await loadDecisions();
        await onChanged();
      }
    } finally {
      setBusy(false);
    }
  };

  const toggle = (set: Set<string>, value: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(value); else next.delete(value);
    return next;
  };

  const bulkCounts = (["addition", "stale", "incompatible"] as const)
    .map((c) => [c, bulk.filter((i) => i.category === c).length] as const).filter(([, n]) => n > 0);

  return (
    <Card className="mt-4">
      <CardHeader title="Share decisions with another account" />
      <div className="space-y-3 px-4 py-3 text-xs leading-5 text-ink-muted" data-decision-exchange>
        <section aria-label="Export decisions" className="space-y-2">
          <p>
            Export your completed decisions, with their evidence and where they came from, as a file another account can
            import. The file names the source you choose below, never your email or account.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput aria-label="Source name in the file" placeholder="A Trading Scene account" maxLength={60}
              value={label} onChange={(e) => setLabel(e.target.value)} className="w-56" />
            <Button disabled={busy || !decisions || decisions.length === 0} onClick={() => void exportFile({ all: true })}>
              Export all completed ({decisions?.length ?? 0})
            </Button>
            <Button disabled={busy || !decisions || decisions.length === 0} onClick={() => setChoosing((v) => !v)}>
              {choosing ? "Close the list" : "Choose decisions…"}
            </Button>
            {decisions && decisions.length === 0 && <span className="text-ink-faint">You have no completed decisions to export yet.</span>}
          </div>
          {choosing && decisions && (
            <div className="rounded-md border border-border p-2">
              <ul className="max-h-48 space-y-1 overflow-auto" aria-label="Your completed decisions">
                {decisions.map((d) => (
                  <li key={d.assetId}>
                    <label className="flex items-center gap-2 text-ink">
                      <input type="checkbox" checked={chosenExport.has(d.assetId)}
                        onChange={(e) => setChosenExport((s) => toggle(s, d.assetId, e.target.checked))} />
                      {d.listing.venue} {d.listing.base}/{d.listing.quote} · {d.classification}
                    </label>
                  </li>
                ))}
              </ul>
              <Button className="mt-2" disabled={busy || chosenExport.size === 0}
                onClick={() => void exportFile({ assetIds: [...chosenExport] })}>
                Export selected ({chosenExport.size})
              </Button>
            </div>
          )}
        </section>

        <section aria-label="Import decisions" className="space-y-2 border-t border-border pt-3">
          <p>
            Import a file another account shared. You see each decision first; nothing becomes yours until you adopt it.
            A file&apos;s ELIGIBLE is the other account&apos;s decision, not a ruling: adopting makes it your own decision.
          </p>
          {!canAdopt && <p className="text-ink" data-exchange-preview-only>
            You can preview a file here. {STANDARD_ADOPT_REFUSAL}
          </p>}
          <input ref={fileInput} type="file" accept="application/json,.json" aria-label="Choose a shared decisions file"
            disabled={busy} onChange={(e) => void chooseFile(e.target.files)} />
          {fileProblem && <p role="alert" className="text-down">{fileProblem}</p>}
        </section>

        {preview && (
          <section aria-label="Shared decisions preview" className="space-y-2">
            <p className="text-ink" data-exchange-counts>
              From &ldquo;{preview.sourceLabel}&rdquo;, exported {fmtUtcStamp(preview.exportedAt)}:{" "}
              {CATEGORY_ORDER.filter((c) => preview.counts[c] > 0)
                .map((c) => `${preview.counts[c]} ${EXCHANGE_CATEGORY_LABEL[c].toLowerCase()}`).join(", ")}.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[46rem] text-left text-xs">
                <thead className="text-ink-faint">
                  <tr>
                    <th scope="col" className="py-1 font-medium">Listing</th>
                    <th scope="col" className="py-1 font-medium">File says</th>
                    <th scope="col" className="py-1 font-medium">Yours</th>
                    <th scope="col" className="py-1 font-medium">Result</th>
                    <th scope="col" className="py-1 font-medium">Why</th>
                    {canAdopt && <th scope="col" className="py-1 font-medium">Your choice</th>}
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={`${i.index}-${i.digest}`} className="border-t border-border align-top" data-exchange-row={i.category}>
                      <td className="py-1.5 pr-2 text-ink">{listingName(i)}</td>
                      <td className="py-1.5 pr-2">
                        {i.classification ?? "—"}
                        {i.adoptAs && i.adoptAs !== i.classification && <> (kept as {i.adoptAs})</>}
                        {i.reviewedAt && <div className="text-ink-faint">researched {fmtUtcStamp(i.reviewedAt)}</div>}
                      </td>
                      <td className="py-1.5 pr-2">{i.mine?.classification ?? "—"}</td>
                      <td className="py-1.5 pr-2">{EXCHANGE_CATEGORY_LABEL[i.category]}</td>
                      <td className="py-1.5 pr-2">{i.reasons.join(" ")}<SourceGrounds item={i} exportId={preview.exportId} /></td>
                      {canAdopt && <td className="py-1.5">
                        {i.category === "conflict" ? (
                          <Select aria-label={`Choice for ${listingName(i)}`} value={replace.has(i.digest) ? "replace" : "keep"}
                            onChange={(e) => setReplace((s) => toggle(s, i.digest, e.target.value === "replace"))}>
                            <option value="keep">Keep mine</option>
                            <option value="replace">Replace with the file&apos;s</option>
                          </Select>
                        ) : i.adoptAs ? (
                          <label className="flex items-center gap-1">
                            <input type="checkbox" aria-label={`Adopt ${listingName(i)}`} checked={selected.has(i.digest)}
                              onChange={(e) => setSelected((s) => toggle(s, i.digest, e.target.checked))} />
                            Adopt
                          </label>
                        ) : "—"}
                      </td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap gap-2">
              {canAdopt && <>
                <Button disabled={busy || chosenCount === 0} onClick={() => void adopt([...selected])}>
                  Adopt selected ({chosenCount})
                </Button>
                <Button disabled={busy || bulk.length + replace.size === 0} onClick={() => setConfirmingAll(true)}>
                  Adopt all ({bulk.length + replace.size})
                </Button>
              </>}
              <Button disabled={busy} onClick={reset}>Discard this file</Button>
            </div>
            {canAdopt && confirmingAll && (
              <div className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2" role="alert" data-exchange-confirm>
                <p className="text-ink">
                  Adopt {countLabel(bulk.length + replace.size, "decision", "decisions")} as your own
                  {bulkCounts.length > 0 && <> ({bulkCounts.map(([c, n]) => `${n} ${EXCHANGE_CATEGORY_LABEL[c].toLowerCase()}`).join(", ")}
                    {replace.size > 0 && `, ${replace.size} replacing yours as you chose`})</>}?
                  {conflicts.length - replace.size > 0 && <> {countLabel(conflicts.length - replace.size,
                    "decision that differs from yours is", "decisions that differ from yours are")} kept as yours.</>}
                  {" "}Items that are the same as yours or not valid are left out. Each adopted decision takes effect for your
                  BUYs at once when your Shariah Mode is on; the file&apos;s source stays recorded beside it.
                </p>
                <span className="mt-2 flex flex-wrap gap-2">
                  <Button variant="primary" disabled={busy} onClick={() => void adopt("all")}>
                    Adopt {bulk.length + replace.size}
                  </Button>
                  <Button disabled={busy} onClick={() => setConfirmingAll(false)}>Cancel</Button>
                </span>
              </div>
            )}
          </section>
        )}
      </div>
    </Card>
  );
}
