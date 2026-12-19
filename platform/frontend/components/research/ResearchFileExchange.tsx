"use client";

/**
 * OWNER17:SHARE-01: share research with another account, and use research
 * another account shared — the same model as the Shariah decision exchange
 * (components/shariah/DecisionExchange.tsx).
 *
 * Export writes a file of THIS account's own scripts, configs, finished
 * backtests and searches (the server leaves out anything that names an
 * account, a device or a credential). Import only PREVIEWS: every item is
 * sorted and explained, and nothing becomes this account's until it chooses
 * — per item, or "Adopt all" after a confirmation that states the counts. An
 * item that differs from this account's own is never taken by "Adopt all": it
 * can only be added as a renamed copy, by its own choice. Imported results are
 * the source's figures, shown as such, and nothing is run on import.
 */
import { useEffect, useRef, useState } from "react";
import { Button, Card, CardHeader, Checkbox, Notice, Select, TextInput } from "@/components/ui";
import { fmtUtcStamp } from "@/lib/format";
import { friendlyIds, idsTitle, runSymbolLabel, runSymbolTitle } from "@/lib/backtestFigures";
import Link from "next/link";
import { api } from "@/lib/api";
import { downloadJsonFile } from "@/lib/shariah";
import {
  EXPORTABLE_GROUP_LABEL, MAX_RESEARCH_FILE_DISK_BYTES, RESEARCH_CATEGORY_LABEL, readResearchFileText, RESEARCH_KIND_LABEL, researchFilesApi, summaryFigure,
  type Exportable, type ExportableGroup, type ImportedResult, type ResearchCategory, type ResearchPreview, type ResearchPreviewItem,
} from "@/lib/researchFiles";

const GROUPS: ExportableGroup[] = ["pineScripts", "configs", "backtests", "searches", "stress", "recipes", "imported"];
const CATEGORY_ORDER: ResearchCategory[] = ["new", "conflict", "identical", "incompatible", "invalid"];
const countLabel = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const isResult = (i: ResearchPreviewItem): boolean =>
  i.kind === "backtest_result" || i.kind === "search_result" || i.kind === "stress_result" || i.kind === "recipe_result";

/** The plain facts a result was computed under, from the source's summary. Text only. */
function Assumptions({ summary }: { summary: Record<string, unknown> }) {
  const s = summary as Record<string, any>;
  const engine = s.engine ?? {};
  return (
    <p className="text-ink-faint">
      <span title={typeof s.market?.symbol === "string" ? runSymbolTitle(s.market.symbol) : undefined}>
        {typeof s.market?.symbol === "string" ? runSymbolLabel(s.market.symbol) : "market not stated"}
      </span> · {s.timeframe ?? "?"} · {s.startTime ? fmtUtcStamp(s.startTime) : "?"} to{" "}
      {s.endTime ? fmtUtcStamp(s.endTime) : "?"} · capital {summaryFigure(summary, ["assumptions", "initialCapital"])} · fee{" "}
      {summaryFigure(summary, ["assumptions", "commissionPct"], "%")} · slippage {summaryFigure(summary, ["assumptions", "slippageTicks"])} ticks ·{" "}
      {engine.type === "pine" ? `Pine script ${engine.pine?.name ?? ""}`.trim() : engine.strategyName ?? engine.strategyKey ?? "strategy"}
      {engine.engineFingerprint ? ` · engine ${String(engine.engineFingerprint).slice(0, 16)}` : ""}
    </p>
  );
}

function Headline({ kind, summary }: { kind: string; summary: Record<string, unknown> }) {
  // SHARE-02: a Stress analysis (hindsight windows) and a recipe run (its own kept results).
  if (kind === "stress" || kind === "stress_result") {
    const windows = Array.isArray((summary as { windows?: unknown }).windows) ? (summary as { windows: unknown[] }).windows.length : 0;
    const benchmark = (summary as { benchmark?: { symbol?: unknown } }).benchmark?.symbol;
    return <>Stress: {windows} window{windows === 1 ? "" : "s"} when {typeof benchmark === "string" ? runSymbolLabel(benchmark) : "the benchmark"} was under stress (chosen with hindsight, not out-of-sample)</>;
  }
  if (kind === "recipe" || kind === "recipe_result") {
    const recipe = (summary as { recipe?: { kind?: unknown; treeId?: unknown } }).recipe ?? {};
    return <>Recipe {String(recipe.kind ?? "run")} · {String(recipe.treeId ?? "")}
      {(summary as { results?: { search?: unknown[] } }).results?.search?.length
        ? <> · best score {summaryFigure(summary, ["results", "search", "0", "score"])}</> : null}</>;
  }
  if (kind === "search" || kind === "search_result") {
    return <>Best in-sample {summaryFigure(summary, ["best", "0", "inSample", "netPct"], "%")} · final window{" "}
      {summaryFigure(summary, ["holdout", "netPct"], "%")} · {summaryFigure(summary, ["tested"])} settings tested</>;
  }
  return <>Net {summaryFigure(summary, ["metrics", "netProfitPct"], "%")} · {summaryFigure(summary, ["metrics", "totalTrades"])} trades ·
    worst drop {summaryFigure(summary, ["metrics", "maxDrawdownPct"], "%")}</>;
}

/** Recorded with every imported figure, everywhere it is shown. */
const NOT_REPRODUCED = "Source-generated, not reproduced here";

export function ResearchFileExchange() {
  const [exportable, setExportable] = useState<Exportable | null>(null);
  const [imported, setImported] = useState<ImportedResult[] | null>(null);
  const [label, setLabel] = useState("");
  const [withOutput, setWithOutput] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [chosen, setChosen] = useState<Record<ExportableGroup, Set<string>>>(() =>
    Object.fromEntries(GROUPS.map((g) => [g, new Set<string>()])) as Record<ExportableGroup, Set<string>>);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [document, setDocument] = useState<unknown>(null);
  const [preview, setPreview] = useState<ResearchPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [copy, setCopy] = useState<Set<string>>(new Set());
  const [confirmingAll, setConfirmingAll] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = () => Promise.all([
    researchFilesApi.exportable().then(setExportable).catch(() => setExportable(null)),
    researchFilesApi.imported().then((r) => setImported(r.results)).catch(() => setImported(null)),
  ]);
  useEffect(() => { void load(); }, []);
  // Reached from the Pine scripts list ("Share with another account…").
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#research-files") anchor.current?.scrollIntoView?.();
  }, []);

  const total = exportable ? GROUPS.reduce((n, g) => n + (exportable[g] ?? []).length, 0) : 0;
  const chosenCount = GROUPS.reduce((n, g) => n + chosen[g].size, 0);
  const toggle = (set: Set<string>, value: string, on: boolean): Set<string> => {
    const next = new Set(set);
    if (on) next.add(value); else next.delete(value);
    return next;
  };
  const fail = (what: string, e: unknown) => setMessage({ tone: "error", text: `${what} ${e instanceof Error ? e.message : ""}`.trim() });

  const exportFile = async (all: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const select = all ? "all" as const : Object.fromEntries(GROUPS.map((g) => [g, [...chosen[g]]]));
      const { doc, notes } = await researchFilesApi.exportFile(select, withOutput, label);
      downloadJsonFile(`research-${doc.exportedAt.replace(/[:.]/g, "-")}.json`, doc);
      setChoosing(false);
      setChosen(Object.fromEntries(GROUPS.map((g) => [g, new Set<string>()])) as Record<ExportableGroup, Set<string>>);
      setMessage({ tone: "success", text: `Exported ${countLabel(doc.itemCount, "item", "items")} to a file. `
        + "It carries no email, account or device, and no setting named like a password or secret."
        + (notes ? ` Note: ${notes}.` : "") });
    } catch (e) {
      fail("Nothing was exported.", e);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setPreview(null); setDocument(null); setSelected(new Set()); setCopy(new Set()); setConfirmingAll(false);
    if (fileInput.current) fileInput.current.value = "";
  };

  const chooseFile = async (files: FileList | null) => {
    const file = files?.[0];
    reset();
    setFileProblem(null);
    setMessage(null);
    if (!file) return;
    const read = file.size > MAX_RESEARCH_FILE_DISK_BYTES
      ? readResearchFileText("", file.size) : readResearchFileText(await file.text(), file.size);
    if ("problem" in read) { setFileProblem(read.problem); return; }
    const parsed = read.document;
    setBusy(true);
    try {
      setPreview(await researchFilesApi.preview(parsed));
      setDocument(parsed);
    } catch (e) {
      setFileProblem(e instanceof Error ? e.message : "The file could not be checked.");
    } finally {
      setBusy(false);
    }
  };

  const items = preview?.items ?? [];
  const bulk = items.filter((i) => i.inBulk);
  const conflicts = items.filter((i) => i.category === "conflict");
  const picked = selected.size + copy.size;

  const adopt = async (select: "all" | string[]) => {
    setConfirmingAll(false);
    setBusy(true);
    try {
      const result = await researchFilesApi.adopt(document, select, [...copy]);
      reset();
      await load();
      setMessage({ tone: "success", text: `Adopted ${countLabel(result.adopted.length, "item", "items")} as your own`
        + (result.skipped.length > 0 ? `; ${result.skipped.length} left as they were.` : ".")
        + " Nothing was run. Scripts and configs are in your lists; results are below." });
    } catch (e) {
      fail("Nothing was adopted.", e);
    } finally {
      setBusy(false);
    }
  };

  /*
   * SHARE-02 "Reproduce here": an imported backtest result's settings, shown
   * first; only the explicit click starts the ordinary own backtest (every
   * limit and check of a backtest typed in), which is then linked beside the
   * imported copy. The imported figures stay the source's.
   */
  const [reproducing, setReproducing] = useState<string | null>(null);
  const reproduce = async (r: ImportedResult) => {
    const request = r.reproduce?.request;
    if (!request) return;
    setBusy(true);
    setMessage(null);
    try {
      const run = await api.createBacktest(request as Parameters<typeof api.createBacktest>[0]);
      await researchFilesApi.linkReproduction(r.id, run.id);
      setReproducing(null);
      setMessage({ tone: "success", text: "Your own backtest of these settings is queued. It is listed below the imported result once it runs." });
      await load();
    } catch (e) {
      fail("Your backtest was not started.", e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (r: ImportedResult) => {
    setBusy(true);
    try {
      await researchFilesApi.deleteImported(r.id);
      setImported((list) => list?.filter((x) => x.id !== r.id) ?? null);
      await load();
    } catch (e) {
      fail("The imported result was not deleted.", e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mt-4">
      <div id="research-files" ref={anchor} />
      <CardHeader title="Share research with another account" />
      <div className="space-y-3 px-4 py-3 text-xs leading-5 text-ink-muted" data-research-files>
        {message && <Notice tone={message.tone} role={message.tone === "error" ? "alert" : "status"} onDismiss={() => setMessage(null)}>{message.text}</Notice>}

        <section aria-label="Export research" className="space-y-2">
          <p>
            Save your Pine scripts, saved configs, finished backtests and searches as a file another account can import —
            with the market, timeframe, dates, fees and engine each result used. The file names the source you choose below,
            never your email or account.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput aria-label="Source name in the file" placeholder="A Trading Scene account" maxLength={60}
              value={label} onChange={(e) => setLabel(e.target.value)} className="w-56" />
            <label className="flex items-center gap-1.5 text-ink">
              <Checkbox checked={withOutput} onChange={setWithOutput} label="Include trades and equity curves" />
              Include trades and equity curves
            </label>
            <Button disabled={busy || total === 0} onClick={() => void exportFile(true)}>Export everything ({total})</Button>
            <Button disabled={busy || total === 0} onClick={() => setChoosing((v) => !v)}>
              {choosing ? "Close the list" : "Choose items…"}
            </Button>
            {exportable && total === 0 && <span className="text-ink-faint">You have nothing to share yet.</span>}
          </div>
          {choosing && exportable && (
            <div className="rounded-md border border-border p-2">
              {GROUPS.filter((g) => (exportable[g] ?? []).length > 0).map((g) => (
                <fieldset key={g} className="mb-2">
                  <legend className="font-medium text-ink">{EXPORTABLE_GROUP_LABEL[g]}</legend>
                  <ul className="max-h-40 space-y-1 overflow-auto" aria-label={`Your ${EXPORTABLE_GROUP_LABEL[g].toLowerCase()}`}>
                    {(exportable[g] ?? []).map((e) => (
                      <li key={e.id} className="flex items-center gap-2 text-ink">
                        <Checkbox checked={chosen[g].has(e.id)} label={`Export ${friendlyIds(e.title)}`}
                          onChange={(on) => setChosen((c) => ({ ...c, [g]: toggle(c[g], e.id, on) }))} />
                        <span title={idsTitle(`${e.title}${e.detail ? ` · ${e.detail}` : ""}`)}>{friendlyIds(e.title)}{e.detail ? <span className="text-ink-faint"> · {friendlyIds(e.detail)}</span> : null}</span>
                      </li>
                    ))}
                  </ul>
                </fieldset>
              ))}
              <Button disabled={busy || chosenCount === 0} onClick={() => void exportFile(false)}>
                Export selected ({chosenCount})
              </Button>
            </div>
          )}
        </section>

        <section aria-label="Import research" className="space-y-2 border-t border-border pt-3">
          <p>
            Import a file another account shared. You see every item first; nothing becomes yours until you adopt it, and
            nothing runs. Imported results are the other account&apos;s figures until you run them yourself.
          </p>
          <input ref={fileInput} type="file" accept="application/json,.json" aria-label="Choose a shared research file"
            disabled={busy} onChange={(e) => void chooseFile(e.target.files)} />
          {fileProblem && <p role="alert" className="text-down">{fileProblem}</p>}
        </section>

        {preview && (
          <section aria-label="Shared research preview" className="space-y-2">
            <p className="text-ink" data-research-counts>
              From &ldquo;{preview.sourceLabel}&rdquo;, exported {fmtUtcStamp(preview.exportedAt)}:{" "}
              {CATEGORY_ORDER.filter((c) => preview.counts[c] > 0)
                .map((c) => `${preview.counts[c]} ${RESEARCH_CATEGORY_LABEL[c].toLowerCase()}`).join(", ")}.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[46rem] text-left text-xs">
                <thead className="text-ink-faint">
                  <tr>
                    <th scope="col" className="py-1 font-medium">Item</th>
                    <th scope="col" className="py-1 font-medium">Kind</th>
                    <th scope="col" className="py-1 font-medium">Result</th>
                    <th scope="col" className="py-1 font-medium">Why</th>
                    <th scope="col" className="py-1 font-medium">Your choice</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={`${i.index}-${i.digest}`} className="border-t border-border align-top" data-research-row={i.category}>
                      <td className="py-1.5 pr-2 text-ink" title={idsTitle(i.title)}>
                        {friendlyIds(i.title)}
                        {i.summary && isResult(i) && (
                          <>
                            <div><Headline kind={i.kind ?? ""} summary={i.summary} /> · <span data-not-reproduced>{NOT_REPRODUCED}</span></div>
                            <Assumptions summary={i.summary} />
                          </>
                        )}
                      </td>
                      <td className="py-1.5 pr-2">{i.kind ? RESEARCH_KIND_LABEL[i.kind] : "—"}</td>
                      <td className="py-1.5 pr-2">{RESEARCH_CATEGORY_LABEL[i.category]}</td>
                      <td className="py-1.5 pr-2">
                        {i.reasons.join(" ")}
                        {i.provenance && (
                          <span className="block text-ink-faint">
                            Shared by &ldquo;{i.provenance.exportedBy}&rdquo;
                            {i.provenance.originalSource && <>; first shared by &ldquo;{i.provenance.originalSource.label}&rdquo;</>}.
                          </span>
                        )}
                      </td>
                      <td className="py-1.5">
                        {i.category === "conflict" ? (
                          <Select aria-label={`Choice for ${friendlyIds(i.title)}`} value={copy.has(i.digest) ? "copy" : "keep"}
                            onChange={(e) => setCopy((s) => toggle(s, i.digest, e.target.value === "copy"))}>
                            <option value="keep">Keep mine</option>
                            <option value="copy">Add as &ldquo;{i.adoptAs}&rdquo;</option>
                          </Select>
                        ) : i.category === "new" ? (
                          <label className="flex items-center gap-1">
                            <Checkbox checked={selected.has(i.digest)} label={`Adopt ${friendlyIds(i.title)}`}
                              onChange={(on) => setSelected((s) => toggle(s, i.digest, on))} />
                            Adopt
                          </label>
                        ) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy || picked === 0} onClick={() => void adopt([...selected])}>Adopt selected ({picked})</Button>
              <Button disabled={busy || bulk.length + copy.size === 0} onClick={() => setConfirmingAll(true)}>
                Adopt all ({bulk.length + copy.size})
              </Button>
              <Button disabled={busy} onClick={reset}>Discard this file</Button>
            </div>
            {confirmingAll && (
              <div className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2" role="alert" data-research-confirm>
                <p className="text-ink">
                  Adopt {countLabel(bulk.length + copy.size, "item", "items")} as your own
                  {copy.size > 0 && <> ({copy.size} as renamed copies, as you chose)</>}?
                  {conflicts.length - copy.size > 0 && <> {countLabel(conflicts.length - copy.size,
                    "item that differs from yours is", "items that differ from yours are")} left out; yours stay as they are.</>}
                  {" "}Items that are the same as yours, cannot be used here or are not valid are left out. Nothing is run,
                  and imported results stay marked as the source&apos;s.
                </p>
                <span className="mt-2 flex flex-wrap gap-2">
                  <Button variant="primary" disabled={busy} onClick={() => void adopt("all")}>Adopt {bulk.length + copy.size}</Button>
                  <Button disabled={busy} onClick={() => setConfirmingAll(false)}>Cancel</Button>
                </span>
              </div>
            )}
          </section>
        )}

        <section aria-label="Imported results" className="space-y-2 border-t border-border pt-3">
          <h3 className="font-medium text-ink">Imported results</h3>
          {imported === null ? <p>Your imported results could not be read.</p>
            : imported.length === 0 ? <p>No imported results. Results you adopt from a file appear here, apart from your own runs.</p>
              : (
                <ul className="space-y-2" aria-label="Your imported results">
                  {imported.map((r) => (
                    <li key={r.id} className="rounded-md border border-border px-3 py-2" data-imported-result>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-ink" title={idsTitle(r.title)}>{friendlyIds(r.title)}</p>
                          <p><Headline kind={r.kind} summary={r.summary} /></p>
                          <p className="text-warn" data-not-reproduced>
                            {NOT_REPRODUCED}: computed by &ldquo;{r.source.label}&rdquo;
                            {r.source.exportedAt && <>, shared {fmtUtcStamp(r.source.exportedAt)}</>}. Run it yourself to reproduce it.
                          </p>
                          <Assumptions summary={r.summary} />
                          {r.reproduction && (
                            <p data-reproduced-here className="text-ink">
                              Independently reproduced here: your own backtest ({r.reproduction.status === "done"
                                ? <>net {summaryFigure({ m: r.reproduction.metrics ?? {} }, ["m", "netProfitPct"], "%")}</> : r.reproduction.status})
                              {" "}
                              {/* accent-is-meaning: a link to the account's own reproduced backtest, not a selection state */}
                              <Link className="text-accent underline-offset-2 hover:underline" href={`/research/${r.reproduction.backtestId}`}>Open it →</Link>
                            </p>
                          )}
                          {r.reproduce?.reason && <p className="text-ink-faint">{r.reproduce.reason}</p>}
                          {reproducing === r.id && r.reproduce?.request && (
                            <div data-reproduce-confirm className="mt-1 space-y-1 rounded-md border border-border px-2 py-1">
                              <p>Run this yourself, here, with the same settings: {String(r.reproduce.request.strategyKey)} on{" "}
                                {runSymbolLabel(String(r.reproduce.request.symbol))}, {String(r.reproduce.request.timeframe)},{" "}
                                {fmtUtcStamp(String(r.reproduce.request.startTime))} to {fmtUtcStamp(String(r.reproduce.request.endTime))}, the
                                capital, fee, slippage and inputs above. It is an ordinary backtest of your own.</p>
                              <span className="flex gap-2">
                                <Button disabled={busy} onClick={() => void reproduce(r)}>Run it here</Button>
                                <Button disabled={busy} onClick={() => setReproducing(null)}>Cancel</Button>
                              </span>
                            </div>
                          )}
                        </div>
                        <span className="flex gap-2">
                          {r.reproduce?.request && reproducing !== r.id && (
                            <Button disabled={busy} onClick={() => setReproducing(r.id)} label={`Reproduce ${friendlyIds(r.title)} here`}>Reproduce here</Button>
                          )}
                          <Button disabled={busy} onClick={() => void remove(r)} label={`Delete ${friendlyIds(r.title)}`}>Delete</Button>
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
        </section>
      </div>
    </Card>
  );
}
