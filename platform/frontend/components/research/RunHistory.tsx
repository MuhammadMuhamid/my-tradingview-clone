"use client";
/**
 * OWNER17:CMP-07 — every run this account started, of every kind, in one list.
 *
 * Read from `GET /api/runs`, which reads the stores that already hold each run
 * (backtests, settings searches, Stress analyses, Research recipes); nothing
 * is kept in the browser. So the list is the same after a reload, after
 * closing the browser, and on another device signed in to the same account.
 * Each row reopens the page that already shows that kind of run, by the run's
 * own id: the page reads the run's market, timeframe and settings from the
 * server, never from what the chart or form currently shows.
 *
 * No estimate of time or percentage: progress is the server's own count of
 * finished settings or windows, and only where it has one (CMP-08 owns the
 * fuller reporting).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button, Empty, Section, Select, STACK, StatusBadge, TextInput } from "@/components/ui";
import { runFailure } from "@/lib/backtestFigures";
import { api, researchApi, type RunHistoryItem, type RunState } from "@/lib/api";
import { runOutcome, type OutcomeSources } from "@/components/research/runOutcome";
import { describeAction } from "@/lib/errorCopy";
import { fmtAgo, fmtDate, fmtPct, signClass, UTC_DATE_NOTE } from "@/lib/format";
import { marketLabel } from "@/lib/researchMarkets";

const POLL_MS = 5_000;
// R25: a row's Reopen is a 40px target on a phone (review F6).
const linkCls = "inline-flex min-h-10 items-center text-accent underline-offset-2 hover:underline md:min-h-0";

/** The state in words, and the badge colour it borrows. */
export const STATE_WORDS: Record<RunState, { label: string; badge: string }> = {
  waiting: { label: "Waiting", badge: "queued" },
  running: { label: "Running", badge: "running" },
  cancelling: { label: "Stopping", badge: "pending" },
  done: { label: "Finished", badge: "done" },
  failed: { label: "Failed", badge: "error" },
  cancelled: { label: "Cancelled", badge: "canceled" },
  interrupted: { label: "Interrupted", badge: "stopped" },
  stopped: { label: "Stopped", badge: "stopped" },
  unknown: { label: "Unknown", badge: "pending" },
};

const ACTIVE: ReadonlySet<RunState> = new Set(["waiting", "running", "cancelling"]);

/** R23 D4: the history's filters, over the rows already read (nothing is re-queried or deleted). */
type KindFilter = "all" | RunHistoryItem["kind"];
type StateFilter = "all" | "active" | "done" | "failed" | "cancelled";
export function matchesHistoryFilter(r: RunHistoryItem, kind: KindFilter, state: StateFilter, text: string): boolean {
  if (kind !== "all" && r.kind !== kind) return false;
  if (state === "active" && !ACTIVE.has(r.state)) return false;
  if (state === "done" && r.state !== "done") return false;
  if (state === "failed" && !(r.state === "failed" || r.state === "interrupted" || r.state === "stopped")) return false;
  if (state === "cancelled" && r.state !== "cancelled") return false;
  const q = text.trim().toLowerCase();
  if (!q) return true;
  return [kindWords(r), whatRan(r), marketWords(r), r.timeframe ?? "", r.id].join(" ").toLowerCase().includes(q);
}

/**
 * A failed backtest's reason in the reader's words (`runFailure`), never a
 * provider's raw response; the engine's own text stays on hover.
 */
function reasonWords(r: RunHistoryItem): string {
  return r.kind === "backtest" && r.state === "failed" && r.reason ? runFailure(r.reason).headline : r.reason ?? "";
}

export function kindWords(r: RunHistoryItem): string {
  if (r.kind === "backtest") return "Backtest";
  if (r.kind === "stress") return "Stress";
  if (r.kind === "search") return r.script ? "Search (Pine)" : "Search";
  return `Recipe · ${r.recipe?.kind ?? "run"}`;
}

export function whatRan(r: RunHistoryItem): string {
  return r.strategy?.name ?? r.script?.name ?? r.recipe?.name ?? r.recipe?.treeId ?? "—";
}

export function marketWords(r: RunHistoryItem): string {
  if (r.symbol) return marketLabel(r.symbol);
  const list = r.symbols ?? [];
  if (list.length === 0) return "—";
  const shown = list.slice(0, 3).map(marketLabel).join(", ");
  return list.length > 3 ? `${shown} +${list.length - 3}` : shown;
}

export function whereWords(r: RunHistoryItem): string {
  if (r.where === "device") return r.device ? `On your computer "${r.device}"` : "On your computer";
  if (r.where === "both") return "On this server and your computers";
  if (r.where === "server") return "On this server";
  // Review L1: the Research service does not report which computers a recipe ran on yet (CMP-08).
  if (r.kind === "recipe") return "Not reported yet";
  // R25 (pages review F11): a run that ended without being picked up did not run anywhere — not "not started".
  if (r.state === "failed" || r.state === "cancelled" || r.state === "interrupted" || r.state === "stopped") return "Did not run";
  return "Not started";
}

function progressWords(r: RunHistoryItem): string | null {
  const p = r.progress;
  if (!p || p.total === null) return p?.done !== null && p?.done !== undefined ? `${p.done} done` : null;
  const unit = r.kind === "stress" ? "windows" : r.kind === "search" ? "settings" : "units";
  return `${p.finished ?? 0} of ${p.total} ${unit} finished`;
}

/**
 * OWNER17:CMP-08: running and not updated for this long — its worker or computer may have stopped.
 * Backtests, searches and Stress beat every few seconds while they run; a recipe's time is its start
 * (the Research service reports no beat here), so it is never judged quiet.
 */
export const QUIET_AFTER_MS = 2 * 60_000;
export const isQuiet = (r: RunHistoryItem, nowMs: number): boolean =>
  r.kind !== "recipe" && r.state === "running" && r.updatedAt !== null && nowMs - Date.parse(r.updatedAt) > QUIET_AFTER_MS;

/** The page that already shows this kind of run, by its id. */
export function reopenHref(r: RunHistoryItem): string {
  if (r.kind === "backtest") return `/research/${encodeURIComponent(r.id)}`;
  if (r.kind === "stress") return `/stress?run=${encodeURIComponent(r.id)}`;
  if (r.kind === "search") return `/research?tab=optimize&run=${encodeURIComponent(r.id)}`;
  return `/research?tab=optimize&recipeRun=${encodeURIComponent(r.id)}`;
}

export function RunHistory({ onOpenSearch, onOpenRecipe }: {
  /** Open a search in this page's Optimize tab (a link to the same page would not remount it). */
  onOpenSearch?: (id: string) => void;
  /** Recipe runs are followed in Optimize's recipe section, opened on this run (RES-02 / CMP-08 L6). */
  onOpenRecipe?: (id: string) => void;
}) {
  const [runs, setRuns] = useState<RunHistoryItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [kind, setKind] = useState<KindFilter>("all");
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [text, setText] = useState("");
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  /** The newest page, merged over what is shown (older pages already read stay). */
  const readFirst = useCallback(async () => {
    try {
      const page = await researchApi.runHistory();
      if (!live.current) return;
      setRuns((shown) => {
        /*
         * Older pages already read stay below the fresh first page. Review L5:
         * a row created in the same millisecond as the page's last row is kept
         * too (deduplicated by its reference), never dropped from view.
         */
        const fresh = new Set(page.runs.map((r) => `${r.kind}:${r.id}`));
        const lastMs = Date.parse(page.runs[page.runs.length - 1]?.createdAt ?? "");
        const older = (shown ?? []).filter((r) => !fresh.has(`${r.kind}:${r.id}`) && Date.parse(r.createdAt) <= lastMs);
        return [...page.runs, ...older];
      });
      setNext((n) => n ?? page.next);
      setNote(page.recipesNote);
      setFailed(null);
    } catch (e) {
      if (live.current) setFailed(describeAction(e, "read your runs").headline);
    }
  }, []);

  useEffect(() => { void readFirst(); }, [readFirst]);

  /*
   * R25 (pages review): each row's outcome — read from the lists the Research pages already serve.
   * A list that cannot be read leaves its rows' outcome blank ("—"), never a guessed figure.
   */
  const [sources, setSources] = useState<OutcomeSources>({ backtests: new Map(), searches: new Map(), stress: new Map() });
  const readOutcomes = useCallback(async () => {
    const [b, o, st] = await Promise.all([
      api.listBacktestSummaries().catch(() => []),
      researchApi.listOptimizations().then((x) => x.runs).catch(() => []),
      api.listStressRuns().catch(() => []),
    ]);
    if (!live.current) return;
    setSources({
      backtests: new Map(b.map((x) => [x.id, x])),
      searches: new Map(o.map((x) => [x.id, x.best ?? null])),
      stress: new Map(st.map((x) => [x.id, x])),
    });
  }, []);
  useEffect(() => { void readOutcomes(); }, [readOutcomes]);
  const runsKey = (runs ?? []).map((r) => `${r.id}:${r.state}`).join(",");
  useEffect(() => { if (runsKey) void readOutcomes(); }, [runsKey, readOutcomes]);

  // Follow the runs that are still going, from the server's state only.
  const active = (runs ?? []).some((r) => ACTIVE.has(r.state));
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => void readFirst(), POLL_MS);
    return () => window.clearInterval(t);
  }, [active, readFirst]);

  const loadOlder = async () => {
    if (!next) return;
    setMore(true);
    try {
      const page = await researchApi.runHistory(next);
      if (!live.current) return;
      setRuns((shown) => {
        const seen = new Set((shown ?? []).map((r) => `${r.kind}:${r.id}`));
        return [...(shown ?? []), ...page.runs.filter((r) => !seen.has(`${r.kind}:${r.id}`))];
      });
      setNext(page.next);
    } catch (e) {
      if (live.current) setFailed(describeAction(e, "read older runs").headline);
    } finally {
      if (live.current) setMore(false);
    }
  };

  return (
    /* R25: everything the account ran is the Results task's subject — a full-width Section, dense one-line rows. */
    <Section title="Run history" flush description="Saved on the server: the same on every device you sign in on.">
      {note && <p data-recipes-note className="border-b border-border py-2 text-[13px] text-ink-muted">{note}</p>}
      {failed && runs === null ? (
        <div role="alert" className="py-6 text-sm text-down">
          {failed} This is not a statement that you have no runs.
        </div>
      ) : runs === null ? (
        <div role="status" className="py-6 text-sm text-ink-faint">Loading your runs…</div>
      ) : runs.length === 0 ? (
        <Empty title="No runs yet">Backtests, searches and analyses you start appear here, wherever you start them.</Empty>
      ) : (<>
        <div className="flex flex-wrap items-center gap-2 border-b border-border py-2" role="group" aria-label="Filter run history">
          <TextInput aria-label="Filter runs" placeholder="Filter by strategy, market or id" value={text}
            onChange={(e) => setText(e.target.value)} className="w-72 max-w-full" />
          <Select aria-label="Kind" className="max-w-[11rem]" value={kind} onChange={(e) => setKind(e.target.value as KindFilter)}>
            <option value="all">All kinds</option>
            <option value="backtest">Backtests</option>
            <option value="search">Searches</option>
            <option value="stress">Stress</option>
            <option value="recipe">Recipes</option>
          </Select>
          <Select aria-label="Status" className="max-w-[13rem]" value={stateFilter} onChange={(e) => setStateFilter(e.target.value as StateFilter)}>
            <option value="all">All statuses</option>
            <option value="active">Waiting or running</option>
            <option value="done">Finished</option>
            <option value="failed">Failed or interrupted</option>
            <option value="cancelled">Cancelled</option>
          </Select>
          {(kind !== "all" || stateFilter !== "all" || text.trim()) && (
            <span className="text-[12.5px] text-ink-faint" role="status" data-history-filter-count>
              {runs.filter((r) => matchesHistoryFilter(r, kind, stateFilter, text)).length} of the {runs.length} loaded runs match
              {next ? " · older runs are not searched until loaded" : ""}
            </span>
          )}
        </div>
        <div className="relative overflow-x-auto">
          <table className={`ts-page-table w-full md:min-w-[880px] tabular ${STACK.table}`} aria-label="Run history">
            <thead className={STACK.head}>
              <tr className="border-b border-border text-left">
                <th className="px-2 py-2 pl-1">Kind</th>
                <th className="px-2 py-2">Strategy or script</th>
                <th className="px-2 py-2">Market</th>
                <th className="px-2 py-2">TF</th>
                <th className="whitespace-nowrap px-2 py-2" title={UTC_DATE_NOTE}>Dates (UTC)</th>
                <th className="px-2 py-2">Status</th>
                <th className="px-2 py-2 text-right" title="Backtest: net result. Search: the rank-1 setting's net on the first part. Stress: the worst window's net.">Outcome</th>
                {/* R25 (pages-5): below 1400px these two fold into the Status cell's tooltip, so the row fits a laptop with Reopen visible. */}
                <th className="whitespace-nowrap px-2 py-2 max-[1400px]:hidden">Last update</th>
                <th className="whitespace-nowrap px-2 py-2 max-[1400px]:hidden">Where it ran</th>
                <th className="px-2 py-2"><span className="sr-only">Reopen</span></th>
              </tr>
            </thead>
            <tbody className={STACK.body}>
              {runs.length > 0 && !runs.some((r) => matchesHistoryFilter(r, kind, stateFilter, text)) && (
                <tr data-history-no-match><td colSpan={10} className="px-1 py-4 text-sm text-ink-faint">
                  No loaded run matches these filters.{next ? " Older runs may — load them below." : ""}
                </td></tr>
              )}
              {runs.filter((r) => matchesHistoryFilter(r, kind, stateFilter, text)).map((r) => {
                const words = STATE_WORDS[r.state] ?? STATE_WORDS.unknown;
                const progress = progressWords(r);
                const label = `${kindWords(r)} ${whatRan(r)} ${marketWords(r)} ${r.timeframe ?? ""} from ${fmtDate(r.createdAt)}`;
                return (
                  <tr key={`${r.kind}:${r.id}`} data-run-ref={`${r.kind}:${r.id}`} className={`border-b border-border/50 hover:bg-state-hover ${STACK.row}`}>
                    <td className={`whitespace-nowrap px-2 py-2 pl-1 text-ink-muted ${STACK.cell}`}>{kindWords(r)}</td>
                    <td className={`min-w-[140px] max-w-[200px] px-2 py-2 text-ink ${STACK.cell} ${STACK.lead}`}><span className="block truncate" title={whatRan(r)}>{whatRan(r)}</span></td>
                    <td className={`whitespace-nowrap px-2 py-2 font-medium text-ink ${STACK.cell}`} title={[r.symbol, ...(r.symbols ?? [])].filter((s): s is string => !!s && /^instrument:v1:/i.test(s)).join(", ") || undefined}>{marketWords(r)}</td>
                    <td className={`px-2 py-2 text-ink-muted ${STACK.cell}`}>{r.timeframe ?? "—"}</td>
                    <td className={`whitespace-nowrap px-2 py-2 text-ink-muted ${STACK.cell}`}>
                      {r.startTime && r.endTime ? `${fmtDate(r.startTime)} → ${fmtDate(r.endTime)}` : "—"}
                    </td>
                    <td className={`w-[150px] max-w-[160px] px-2 py-2 ${STACK.cell}`}
                      title={[r.updatedAt ? `Last update ${fmtAgo(r.updatedAt)}` : null, `Where it ran: ${whereWords(r)}`].filter(Boolean).join(" · ")}>
                      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <StatusBadge status={words.badge} label={words.label} />
                        {progress && <span className="block max-w-[140px] truncate text-[12px] text-ink-faint" title={progress}>{progress}</span>}
                      </span>
                      {r.reason && (r.state === "failed" || r.state === "interrupted" || r.state === "stopped" || r.state === "waiting") && (
                        <div className="mt-0.5 max-w-[140px] truncate text-[12px] text-ink-muted" title={r.reason}>{reasonWords(r)}</div>
                      )}
                    </td>
                    <td className={`w-[200px] min-w-[150px] px-2 py-2 text-right ${STACK.cell}`} data-run-outcome>
                      {(() => {
                        const o = runOutcome(r, sources);
                        return <>
                          <span className={o.net === null ? "text-ink-faint" : signClass(o.net)}>{o.net === null ? "—" : fmtPct(o.net)}</span>
                          {o.detail && <span className="block whitespace-nowrap text-[12px] leading-snug text-ink-faint">{o.detail}</span>}
                        </>;
                      })()}
                    </td>
                    <td className={`whitespace-nowrap px-2 py-2 text-ink-faint max-[1400px]:hidden ${STACK.cell} ${STACK.hide}`} title={r.updatedAt ?? undefined}>
                      {r.updatedAt ? fmtAgo(r.updatedAt) : "—"}
                      {/* OWNER17:CMP-08: a run that should be moving and has not changed for a while says so. */}
                      {isQuiet(r, Date.now()) && <div data-run-quiet className="text-xs text-warn">no update for a while</div>}
                    </td>
                    <td className={`max-w-[140px] px-2 py-2 text-[12.5px] leading-snug text-ink-muted max-[1400px]:hidden ${STACK.cell} ${STACK.hide}`}>{whereWords(r)}</td>
                    <td className={`px-2 py-2 text-right ${STACK.cell} ${STACK.end}`}>
                      {r.kind === "search" && onOpenSearch ? (
                        /* accent-is-meaning: a link-styled control that reopens this run, not a selection */
                        <button type="button" className={linkCls} aria-label={`Reopen ${label}`} onClick={() => onOpenSearch(r.id)}>Reopen</button>
                      ) : r.kind === "recipe" && onOpenRecipe ? (
                        /* accent-is-meaning: a link-styled control that opens Optimize's recipe runs */
                        <button type="button" className={linkCls} aria-label={`Reopen ${label}`} onClick={() => onOpenRecipe(r.id)}>Reopen</button>
                      ) : (
                        /* accent-is-meaning: a link to this run's own page */
                        <Link className={linkCls} aria-label={`Reopen ${label}`} href={reopenHref(r)}>Reopen</Link>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {failed && <p role="alert" className="py-2 text-[13px] text-down">{failed}</p>}
          {next && (
            <div className="py-2">
              <Button variant="ghost" disabled={more} onClick={() => void loadOlder()}>{more ? "Loading…" : "Show older runs"}</Button>
            </div>
          )}
        </div>
      </>)}
    </Section>
  );
}
