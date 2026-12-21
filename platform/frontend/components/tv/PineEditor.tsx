"use client";
import { equitySeriesLabel, type EquityAdjustment } from "@/lib/equityAdjustment";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import { forget, recallJson, rememberJson } from "@/lib/browserStorage";
import { type Resolution } from "@/lib/resolution";
import { ApiError, api, isBuiltinScript, type PineInputDef, type PineRunResult, type PineScript } from "@/lib/api";
import { PINE_TEMPLATE, TOKEN_COLOR, highlightLine } from "@/lib/pineHighlight";
import { fmtDateTime, fmtNum, fmtPct, signClass } from "@/lib/format";
import { Separator } from "@/components/ui";
import { displayTicker } from "@/lib/instrument";
import {
  drawdownText, pineMarketNotes, profitFactorText, profitFactorTone, tradeFigures, winRateText,
} from "@/lib/backtestFigures";
import { PINE_NOT_ADDRESSABLE, pineRunFault, pineRunRange, pineRunSymbol } from "@/lib/indicators";
import { isInterval } from "@/lib/types";
import { changedInputs, inputValueList, writePineDefaults, type PineRunSettings } from "@/lib/pineSearch";

/** Review M: this tab's unsaved editor work, kept across in-app navigation (session storage). */
const PINE_DRAFT_KEY = "tv.pineDraft";
interface PineDraft {
  scriptId: string | null; builtin: boolean; name: string; source: string;
  savedSource: string | null; baseline: { source: string; name: string };
}

/** What the editor hands the chart when you press "Add to chart". */
export interface PineChartPayload {
  name: string;
  source: string;
  params: Record<string, number | string | boolean>;
}

/**
 * TradingView-style Pine Editor: write a script, compile it, and add it to the
 * chart. Compiled `input.*` declarations become an editable settings column;
 * changing one re-runs the script.
 *
 * The engine executes a documented Pine subset (including bounded MTF; no
 * maps). Unsupported semantics return line-numbered errors, while unsupported
 * visual-only constructs are listed as explicit compatibility warnings.
 */

/**
 * Review L5: a name for this account's copy of a built-in that none of its
 * own scripts uses (names compare case-insensitively, as the server does).
 */
export function uniqueCopyName(name: string, scripts: readonly PineScript[]): string {
  const taken = new Set(scripts.filter((x) => !isBuiltinScript(x)).map((x) => x.name.trim().toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? `${name} (copy)` : `${name} (copy ${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function PineEditor({
  symbol, timeframe, startTime, endTime, onApplyToChart, appliedCount, chartAdjustment,
  openScript, openParams, openRun = false, openRunWith, onOpenScriptConsumed, editingApplied = false, onDirtyChange,
  onTestInTester,
}: {
  /** R23 V4: told whenever the source starts or stops differing from what was saved or opened. */
  onDirtyChange?: (dirty: boolean) => void;
  /** R24 F: report this saved strategy in the chart's Strategy Tester (selects it; nothing runs until Run). */
  onTestInTester?: (scriptId: string) => void;
  symbol: string;
  timeframe: Resolution;
  startTime: string;
  endTime: string;
  /**
   * OWNER17 CH-01: the focused stock/ETF pane's series. An indicator runs on
   * it; a strategy reads split-adjusted bars and its result says when the
   * chart draws another series.
   */
  chartAdjustment?: EquityAdjustment;
  onApplyToChart: (payload: PineChartPayload) => void;
  /** how many studies the chart currently holds, for the toolbar hint */
  appliedCount: number;
  /** a script the Indicators panel asked to open here */
  openScript?: PineScript | null;
  /** Existing instance overrides retained while its source is edited. */
  openParams?: Record<string, number | string | boolean>;
  /** Run the opened script once (a search's "Backtest these"); nothing is added to the chart. */
  openRun?: boolean;
  /**
   * That run's dates and strategy properties: the search's, not the chart's range
   * (review L6), so the one run is scored as the search row was.
   */
  openRunWith?: { window?: { startTime: string; endTime: string }; settings?: PineRunSettings } | null;
  onOpenScriptConsumed?: () => void;
  /** Apply replaces an existing chart instance instead of adding another. */
  editingApplied?: boolean;
}) {
  const ask = useAsk();
  const [scripts, setScripts] = useState<PineScript[]>([]);
  const [scriptId, setScriptId] = useState<string | null>(null);
  /** The open script is a shared built-in: Save makes this account's own copy; it cannot be deleted. */
  const [builtin, setBuiltin] = useState(false);
  const [name, setName] = useState("My Strategy");
  const nameRef = useRef(name);
  nameRef.current = name;
  const [source, setSource] = useState(PINE_TEMPLATE);
  /** The source as last saved or opened: a search runs the SAVED script, so edits must be saved first. */
  const [savedSource, setSavedSource] = useState<string | null>(null);
  /** A run asked for by a search link, for this source once it is in the editor. */
  const pendingRun = useRef<{ source: string; with: NonNullable<typeof openRunWith> } | null>(null);
  /** What the last run used instead of the chart's range, said beside its result. */
  const [runOn, setRunOn] = useState<string | null>(null);
  /** The input values came from a settings search's row (until the reader changes them or opens another script). */
  const [fromSearch, setFromSearch] = useState(false);
  const [result, setResult] = useState<PineRunResult | null>(null);
  const [inputs, setInputs] = useState<PineInputDef[]>([]);
  /** The source `inputs` were compiled from: Save writes defaults only at places reported for exactly this source. */
  const [inputsSource, setInputsSource] = useState<string | null>(null);
  /** The source on screen now, for a reply that may belong to an older one. */
  const latestSource = useRef(source);
  latestSource.current = source;
  const [params, setParams] = useState<Record<string, number | string | boolean>>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  /*
   * A RUN that never produced a result is not a compile outcome.
   *
   * The console header reads `errors` — which the debounced compile fills —
   * so a failed run used to leave it saying "no errors" beside a raw backend
   * string parked in `status`. Both halves were untrue at once. A run fault
   * is therefore its own state, worded as product copy, and it is what the
   * header reports while it is set.
   */
  const [runFault, setRunFault] = useState<string | null>(null);
  const [showConsole, setShowConsole] = useState(true);
  /*
   * Why the console may not match the source: the check is busy (retrying) or
   * failed. Without it a refused check left the last diagnostics in place
   * under "no errors", for a source that had since changed.
   */
  const [checkNote, setCheckNote] = useState<string | null>(null);
  /** Only the newest check may update the console; an older reply is dropped. */
  const checkSeq = useRef(0);

  /*
   * R23 V4: unsaved work. The source differs from what was last saved or
   * opened (a new script: from the starter template). Marked beside the name,
   * reported to the dock (which marks its tab), asked about before another
   * script replaces it, and guarded on leaving the page.
   */
  /*
   * Review M: "unsaved" is measured against what was last saved or OPENED
   * (source and name) — a handed-over script with no id, opened and not
   * edited, is not unsaved. Input values are run-time values, not the script.
   */
  const [baseline, setBaseline] = useState<{ source: string; name: string }>({ source: PINE_TEMPLATE, name: "My Strategy" });
  const dirty = source !== baseline.source || name.trim() !== baseline.name.trim();
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent): void => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  /*
   * Review M: leaving /chart inside the app (a link, Back) unmounts the editor
   * without a page unload, so `beforeunload` cannot ask. Unsaved work is kept
   * as a draft in this tab's session storage instead, and offered back — as
   * unsaved — the next time the editor opens. Saving, or returning the source
   * to what was saved, removes it. Nothing is saved to the server or run.
   */
  const draftRestored = useRef(false);
  /** Recheck LOW: a draft found while a script is being handed over on mount, kept until the user chooses. */
  const pendingDraft = useRef<PineDraft | null>(null);
  const applyDraft = (draft: PineDraft): void => {
    setScriptId(draft.scriptId);
    setBuiltin(Boolean(draft.builtin));
    setName(draft.name);
    setSource(draft.source);
    setSavedSource(draft.savedSource);
    setBaseline(draft.baseline);
    setStatus(`Restored your unsaved changes to “${draft.name}”`);
  };
  useEffect(() => {
    if (!draftRestored.current || pendingDraft.current) return;
    if (dirty) rememberJson(PINE_DRAFT_KEY, { scriptId, builtin, name, source, savedSource, baseline } satisfies PineDraft, "session");
    else forget(PINE_DRAFT_KEY, "session");
  }, [dirty, scriptId, builtin, name, source, savedSource, baseline]);
  useEffect(() => {
    const draft = recallJson<PineDraft | null>(PINE_DRAFT_KEY, null, "session");
    draftRestored.current = true;
    if (!draft || typeof draft.source !== "string") return;
    // A hand-over arriving with the editor asks about the draft first (below), instead of dropping it.
    if (openScript) { pendingDraft.current = draft; return; }
    applyDraft(draft);
    // Mount only: the draft belongs to the editor that was open when the user left.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const confirmDiscard = useCallback(async (next: string): Promise<boolean> => {
    if (!dirtyRef.current) return true;
    return ask.confirm({
      title: `Discard unsaved changes to “${nameRef.current}”?`,
      body: `Opening ${next} replaces the script in the editor. Save first to keep your changes.`,
      confirmLabel: "Discard changes", tone: "danger",
    });
  }, [ask]);
  /** Caret position, said in the editor's status line (Ln, Col). */
  const [caret, setCaret] = useState<{ line: number; col: number }>({ line: 1, col: 1 });

  const taRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try { setScripts(await api.listPineScripts()); } catch { /* backend offline */ }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  // The Indicators panel can hand a library script over for editing.
  /*
   * R23 V4 (review M): the hand-over may wait on a discard question, so it
   * reads the latest companion props through a ref and is asked ONCE per
   * handed-over script — a page re-render (a live tick) while the question is
   * open neither re-asks nor drops the answer.
   */
  const handover = useRef({ openParams, openRun, openRunWith, onOpenScriptConsumed, editingApplied });
  handover.current = { openParams, openRun, openRunWith, onOpenScriptConsumed, editingApplied };
  const askingFor = useRef<PineScript | null>(null);
  useEffect(() => {
    if (!openScript || askingFor.current === openScript) return;
    askingFor.current = openScript;
    void (async () => {
      const draft = pendingDraft.current;
      if (draft) {
        const replace = await ask.confirm({
          title: `You have unsaved changes to “${draft.name}”`,
          body: `They were kept when you left the editor. Opening “${openScript.name}” discards them; keep them to go on editing.`,
          confirmLabel: `Open “${openScript.name}”`, cancelLabel: "Keep my changes", tone: "danger",
        });
        pendingDraft.current = null;
        if (!replace) {
          askingFor.current = null;
          applyDraft(draft);
          handover.current.onOpenScriptConsumed?.();
          return;
        }
        forget(PINE_DRAFT_KEY, "session");
      }
      const keep = await confirmDiscard(`“${openScript.name}”`);
      askingFor.current = null;
      const h = handover.current;
      if (!keep) { h.onOpenScriptConsumed?.(); return; }
      setScriptId(openScript.id);
      setBuiltin(isBuiltinScript(openScript));
      setName(openScript.name);
      setSource(openScript.source);
      setSavedSource(openScript.id ? openScript.source : null);
      setBaseline({ source: openScript.source, name: openScript.name });
      setCaret({ line: 1, col: 1 });
      setParams(h.openParams ?? {});
      pendingRun.current = h.openRun ? { source: openScript.source, with: h.openRunWith ?? {} } : null;
      // A fault belongs to the script that produced it. Carrying it across an
      // open leaves "run failed" attributed to a script that was never run, and
      // it outranks the compile summary — so a clean recompile stays masked.
      setRunFault(null);
      setFromSearch(Boolean(h.openParams && Object.keys(h.openParams).length > 0 && !h.editingApplied));
      setStatus(`Opened “${openScript.name}”`);
      h.onOpenScriptConsumed?.();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openScript, confirmDiscard]);

  const errors = useMemo(() => result?.errors ?? [], [result?.errors]);
  const errorLines = useMemo(() => new Set(errors.map((e) => e.line)), [errors]);
  const lines = useMemo(() => source.split("\n"), [source]);

  /*
   * The pane holds a CANONICAL id. A Binance Spot pair is reduced to the
   * ticker the Binance store path takes (sending the id once 400'd every run);
   * any other market goes as its canonical id and runs on the chart's own bars
   * (PINE-MKT). Null only for an id that is neither, refused with a reason.
   */
  const runSymbol = useMemo(() => pineRunSymbol(symbol), [symbol]);
  const runNotice = runSymbol === null ? PINE_NOT_ADDRESSABLE : null;
  // Resolved here rather than inline: a `??` beside a class list is what the
  // contract on accent as a selection state scans for, and it is right to.
  const applyTitle = runNotice ?? "⌘↵";

  // A prior result belongs to its old temporal context. Clear it immediately;
  // the next explicit run uses the new exact replay boundary.
  useEffect(() => { setResult(null); setStatus(null); setRunFault(null); setRunOn(null); }, [symbol, timeframe, startTime, endTime]);

  // Compile (no data fetch) as you type, so the console tracks the source.
  useEffect(() => {
    const seq = ++checkSeq.current;
    const cancel = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const check = (attempt: number): void => {
      api.compilePine(source, cancel.signal)
        .then((r) => {
          if (seq !== checkSeq.current) return;
          setCheckNote(null);
          setInputs(r.meta.inputs);
          setInputsSource(source);
          setResult((prev) => prev
            ? { ...prev, ok: r.errors.length === 0, errors: r.errors, meta: r.meta }
            : { ...r, ok: r.errors.length === 0 });
          // Drop overrides whose input no longer exists.
          setParams((p) => {
            const keys = new Set(r.meta.inputs.map((i) => i.key));
            return Object.fromEntries(Object.entries(p).filter(([k]) => keys.has(k)));
          });
        })
        .catch((e: unknown) => {
          if (cancel.signal.aborted || seq !== checkSeq.current) return;
          const busy = e instanceof ApiError && (e.status === 503 || e.status === 429);
          if (busy && attempt < 5) {
            setCheckNote("Checking is busy — retrying…");
            retry = setTimeout(() => check(attempt + 1), 1_000 * (attempt + 1));
          } else {
            setCheckNote("The script could not be checked right now. The errors below may be out of date.");
          }
        });
    };
    const t = setTimeout(() => check(0), 400);
    return () => { clearTimeout(t); clearTimeout(retry); cancel.abort(); };
  }, [source]);

  const run = useCallback(async (apply: boolean, using?: NonNullable<typeof openRunWith>) => {
    if (runSymbol === null) return;
    setBusy(true);
    setStatus(null);
    setRunFault(null);
    setRunOn(null);
    // B-12: clamped to what one run may load, as the chart's own path is.
    const range = pineRunRange(using?.window ?? { startTime, endTime }, timeframe);
    try {
      const r = await api.runPine({
        source, symbol: runSymbol, timeframe, ...range,
        params,
        ...(chartAdjustment ? { adjustment: chartAdjustment } : {}),
        ...(using?.settings ?? {}),
      });
      if (using?.window) {
        const clipped = range.startTime !== new Date(Date.parse(using.window.startTime)).toISOString();
        setRunOn(`Run on the search's dates, ${fmtDateTime(range.startTime)} → ${fmtDateTime(range.endTime)}, `
          + `with the search's strategy properties${clipped ? ": only the latest part of the search's dates, the most one run loads" : ""}.`);
      }
      setResult(r);
      if (!r.ok) {
        setStatus(`${r.errors.length} error${r.errors.length === 1 ? "" : "s"}`);
        setShowConsole(true);
        return;
      }
      // A run that answers after the source changed holds an older compile: the newer check's inputs stay (review L1).
      if (latestSource.current === source) {
        setInputs(r.meta.inputs);
        setInputsSource(source);
      }
      if (apply) {
        onApplyToChart({ name: r.meta.title || name, source, params });
        setStatus(`${editingApplied ? "Updated on chart" : "Added to chart"} — ${r.plots?.length ?? 0} plot(s)`);
      } else {
        // CH-01: an indicator on a stock says which series it was computed on.
        setStatus(`Compiled OK — ${r.times?.length ?? 0} bars${r.series ? ` (${equitySeriesLabel(r.series.adjustment, r.series.feed)})` : ""}`);
      }
    } catch (e) {
      /*
       * Whatever the transport said, the user is told what happened to THEIR
       * action in product words. A provider or fixture string is never the
       * page copy, and a run that produced nothing is never reported as a
       * clean compile. A refusal the product can name (a strategy off Binance
       * Spot, a market unavailable here) is named (`pineRunFault`).
       */
      // A market refusal the server words for the reader (missing candles, a closed session…):
      // its own sentence, which names what to change (review L4).
      setRunFault(e instanceof ApiError && e.code === "pine_strategy_market" && e.detail
        ? `${e.detail} Nothing was added to the chart.`
        : pineRunFault(e instanceof Error ? e.message : String(e)));
      setShowConsole(true);
    } finally {
      setBusy(false);
    }
  }, [source, runSymbol, timeframe, startTime, endTime, params, chartAdjustment, onApplyToChart, name, editingApplied]);

  // "Backtest these": once the opened source and its values are in place, run it (no chart change).
  useEffect(() => {
    if (pendingRun.current === null || pendingRun.current.source !== source) return;
    const using = pendingRun.current.with;
    pendingRun.current = null;
    void run(false, using);
  }, [run, source]);

  /*
   * PINEOPT-02: what Save does with the values shown. The inputs column shows
   * values that may differ from the script's defaults (a search's "Apply to
   * script", or values typed there). Save used to store the source alone, so the
   * editor kept showing those values while the saved script kept its old
   * defaults. Now Save writes them into the script as its defaults, or is refused
   * in a sentence when a default is not a plain value it can rewrite. An applied
   * chart study's values stay the study's: "Update on chart" keeps them, and the
   * sentence says Save does not.
   */
  const changed = useMemo(() => changedInputs(inputs, params), [inputs, params]);
  const savePlan = useMemo(
    () => (editingApplied || inputsSource !== source ? null : writePineDefaults(source, inputs, params)),
    [editingApplied, inputsSource, source, inputs, params]);
  const saveNote = changed.length === 0 ? null
    : editingApplied
      ? `Save keeps the script's own defaults; Update on chart keeps ${inputValueList(changed, params)} with the chart's study.`
      : savePlan?.kind === "write"
        ? `Save writes ${inputValueList(savePlan.changed, params)} into the script as its defaults.`
        : savePlan?.kind === "refuse" ? savePlan.reason : null;

  const save = async () => {
    const clean = name.trim();
    if (!clean) return;
    let next = source;
    let written: PineInputDef[] = [];
    if (!editingApplied && changed.length > 0) {
      // The places come from the compile of the source on screen; until it answers, nothing is guessed.
      if (savePlan === null) { setStatus("The script is still being checked. Press Save again in a moment."); return; }
      if (savePlan.kind === "refuse") { setStatus(savePlan.reason); return; }
      if (savePlan.kind === "write") { next = savePlan.source; written = savePlan.changed; }
    }
    try {
      // A built-in is read-only for every account: saving it makes this account's own copy.
      const copying = builtin;
      /*
       * Review L5: saving by name replaces this account's own script of that
       * name, so a copy never takes a name the account already uses — it gets
       * the first free "(copy)", "(copy 2)", … instead. The list is read fresh.
       */
      const copyName = copying ? uniqueCopyName(clean, await api.listPineScripts().catch(() => scripts)) : clean;
      const saved = scriptId && !copying
        ? await api.updatePineScript(scriptId, { name: clean, source: next })
        : await api.savePineScript(copyName, next);
      setScriptId(saved.id);
      setName(saved.name);
      setBuiltin(false);
      setSource(next);
      setSavedSource(next);
      setBaseline({ source: next, name: saved.name });
      if (written.length > 0) setFromSearch(false);
      setStatus(copying
        ? `Saved your own copy of “${saved.name}”; the built-in is unchanged`
        : written.length > 0
        ? `Saved “${saved.name}” with ${inputValueList(written, params)} as its defaults`
        : `Saved “${saved.name}”`);
      await refresh();
    } catch (e) {
      setStatus((e as Error).message);
    }
  };

  const open = async (id: string) => {
    const label = id ? `“${scripts.find((x) => x.id === id)?.name ?? "that script"}”` : "a new script";
    if (!await confirmDiscard(label)) return;
    if (!id) {
      setScriptId(null);
      setBuiltin(false);
      setName("My Strategy");
      setSource(PINE_TEMPLATE);
      setSavedSource(null);
      setBaseline({ source: PINE_TEMPLATE, name: "My Strategy" });
      setCaret({ line: 1, col: 1 });
      return;
    }
    try {
      const s = await api.getPineScript(id);
      setScriptId(s.id);
      setBuiltin(isBuiltinScript(s));
      setName(s.name);
      setSource(s.source);
      setSavedSource(s.source);
      setBaseline({ source: s.source, name: s.name });
      setCaret({ line: 1, col: 1 });
      setParams({});
      setFromSearch(false);
      setStatus(`Opened “${s.name}”`);
    } catch (e) {
      setStatus((e as Error).message);
    }
  };

  const remove = async () => {
    if (!scriptId || builtin) return;
    if (!await ask.confirm({
      title: `Delete “${name}”?`,
      body: "The script is removed from your library. Charts already running it keep the copy they have.",
      confirmLabel: "Delete", tone: "danger",
    })) return;
    await api.deletePineScript(scriptId);
    setScriptId(null);
    await refresh();
    setStatus("Deleted");
  };

  // Tab inserts spaces; Pine blocks are indentation-based so this matters.
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    const el = e.currentTarget;
    if (e.key === "Tab") {
      e.preventDefault();
      const { selectionStart: s, selectionEnd: t } = el;
      const next = `${source.slice(0, s)}    ${source.slice(t)}`;
      setSource(next);
      requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = s + 4; });
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void run(true);
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
    }
  };

  const trackCaret = (): void => {
    const el = taRef.current;
    if (!el) return;
    const before = el.value.slice(0, el.selectionStart);
    const line = before.split("\n").length;
    setCaret({ line, col: el.selectionStart - before.lastIndexOf("\n") });
  };

  const syncScroll = (): void => {
    const el = taRef.current;
    if (!el) return;
    if (preRef.current) {
      preRef.current.scrollTop = el.scrollTop;
      preRef.current.scrollLeft = el.scrollLeft;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = el.scrollTop;
  };

  const setParam = (key: string, v: number | string | boolean): void => {
    setFromSearch(false);
    setParams((p) => ({ ...p, [key]: v }));
  };

  const m = result?.metrics;
  // One height for every control on the editor's toolbar. They were a mix of
  // py-1 and py-1.5 across selects, inputs and buttons, so the row's baseline
  // stepped across it.
  // R24 F: a neutral control on the shared tokens (hover is a state, never accent).
  const btn = "flex h-7 shrink-0 items-center rounded-md border border-control-border bg-transparent " +
    "px-2 text-xs text-ink transition-colors hover:bg-state-hover max-sm:h-9 max-sm:px-3";

  return (
    /* R25 (phones): the inputs / results column stacks under the editor instead of squeezing it to a sliver. */
    <div className="flex h-full min-h-0 max-sm:flex-col">
      {/* ── editor column ── */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1.5">
          <select
            value={scriptId ?? ""}
            onChange={(e) => void open(e.target.value)}
            aria-label="Saved Pine script"
            className="h-7 w-[220px] min-w-0 shrink truncate rounded-md border max-sm:h-9 max-sm:w-full max-sm:basis-full border-control-border bg-transparent px-2 text-xs text-ink outline-none focus:border-accent"
          >
            <option value="">+ New script</option>
            {/* R24 F: grouped as the Indicators dialog files them — the account's own first. */}
            {([
              ["My scripts", scripts.filter((s) => !isBuiltinScript(s))],
              ["Built-in strategies (read-only)", scripts.filter((s) => isBuiltinScript(s) && s.kind === "strategy")],
              ["Built-in indicators (read-only)", scripts.filter((s) => isBuiltinScript(s) && s.kind !== "strategy")],
            ] as const).filter(([, group]) => group.length > 0).map(([label, group]) => (
              <optgroup key={label} label={label}>
                {group.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}{isBuiltinScript(s) ? "" : ` (${s.kind})`}</option>
                ))}
              </optgroup>
            ))}
          </select>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Script name"
            className="h-7 w-40 shrink-0 rounded-md border border-control-border bg-transparent px-2 text-xs text-ink outline-none focus:border-accent max-sm:h-9 max-sm:w-32"
            placeholder="Script name"
          />
          {dirty && (
            <span data-pine-unsaved role="status" className="flex shrink-0 items-center gap-1 text-[11px] text-warn"
              title="The source differs from the saved script. Save (⌘S) to keep it.">
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warn" />Unsaved
            </span>
          )}
          <button onClick={() => void save()} className={btn}
            title={builtin ? "Built-in scripts are read-only: Save makes your own copy (⌘S)" : "⌘S"}>
            {builtin ? "Save a copy" : "Save"}
          </button>
          {/* Deleting a saved script is separated from Save, which sits beside it. */}
          <button onClick={() => void remove()} disabled={!scriptId || builtin}
            title={builtin ? "Built-in scripts cannot be deleted" : undefined}
            className={`${btn} hover:border-down/50 hover:bg-down/10 hover:text-down disabled:opacity-30`}>
            Delete
          </button>
          <Separator />
          <button onClick={() => void run(false)} disabled={busy || runSymbol === null}
            title={runNotice ?? undefined} className={`${btn} disabled:opacity-40`}>
            {busy ? "Running…" : "Compile"}
          </button>
          <button
            onClick={() => void run(true)}
            disabled={busy || runSymbol === null}
            title={applyTitle}
            className="flex h-7 shrink-0 items-center rounded-md bg-accent px-2.5 text-xs font-semibold text-white transition-colors hover:bg-accent/90 disabled:opacity-40 max-sm:h-9"
          >
            {editingApplied ? "Update on chart" : "Add to chart"}
          </button>
          {appliedCount > 0 && (
            <span className="text-[11px] text-ink-faint" title="Manage them in the Indicators panel">
              {appliedCount} on chart
            </span>
          )}
          {/* accent-is-meaning: a script KIND, not a selection. */}
          {result?.meta?.kind && (
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
              result.meta.kind === "strategy" ? "bg-accent/15 text-accent" : "bg-surface-2 text-ink-muted"
            }`}>
              {result.meta.kind}
            </span>
          )}
          <span className="ml-auto text-[11px] tabular text-ink-faint max-sm:hidden" data-pine-caret>
            Ln {caret.line}, Col {caret.col} · {displayTicker(symbol)} · {timeframe}
          </span>
        </div>

        {/* code surface */}
        <div className="relative flex min-h-[160px] flex-1 bg-plot font-mono text-[13px] leading-[20px]">
          <div ref={gutterRef}
            aria-hidden="true"
            className="min-w-[3.25rem] select-none overflow-hidden border-r border-border bg-surface px-2 py-2 text-right tabular text-ink-faint">
            {lines.map((_, i) => (
              <div key={i} className={errorLines.has(i + 1) ? "font-semibold text-down" : caret.line === i + 1 ? "text-ink" : undefined}>
                {errorLines.has(i + 1) ? `● ${i + 1}` : i + 1}
              </div>
            ))}
          </div>
          <div className="relative min-w-0 flex-1">
            <pre
              ref={preRef}
              aria-hidden
              className="pointer-events-none absolute inset-0 overflow-auto whitespace-pre px-3 py-2"
            >
              {lines.map((line, i) => (
                <div key={i} className={errorLines.has(i + 1) ? "bg-down/10" : undefined}>
                  {highlightLine(line).map((tk, k) => (
                    <span key={k} style={{ color: TOKEN_COLOR[tk.cls] }}>{tk.text}</span>
                  ))}
                  {line === "" ? "​" : ""}
                </div>
              ))}
            </pre>
            <textarea
              ref={taRef}
              /*
               * This surface owns every key aimed at it, including Cmd+Z.
               *
               * `useShortcuts` reads the attribute; it is not decorative. The
               * textarea would already be covered as a typing tag, but the
               * marker is what the guard's own comment describes, and it is
               * what will still hold if the editor ever becomes a `div`.
               */
              data-owns-keys=""
              value={source}
              onChange={(e) => setSource(e.target.value)}
              onKeyDown={onKeyDown}
              onScroll={syncScroll}
              onSelect={trackCaret}
              aria-label={`Script source, ${name}`}
              spellCheck={false}
              // R24 F: a textarea always matches :focus-visible; the caret and the current-line number are its focus.
              className="absolute inset-0 resize-none overflow-auto whitespace-pre bg-transparent px-3 py-2 text-transparent caret-ink outline-none focus-visible:outline-none"
            />
          </div>
        </div>

        {/* console */}
        <div className="border-t border-border">
          <button
            onClick={() => setShowConsole((v) => !v)}
            aria-expanded={showConsole}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-ink-muted hover:bg-state-hover/60 hover:text-ink"
          >
            <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true"
              className="shrink-0">
              <path d={showConsole ? "M2 3.5l3 3 3-3" : "M3.5 2l3 3-3 3"}
                stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>Console</span>
            {runFault
              ? <span className="rounded bg-down/20 px-1.5 text-down">run failed</span>
              : checkNote
                ? <span className="text-warn" role="status">{checkNote}</span>
                : errors.length > 0
                  ? <span className="rounded bg-down/20 px-1.5 text-down">{errors.length}</span>
                  : result?.meta.warnings?.length
                    ? <span className="rounded bg-warn/20 px-1.5 text-warn">{result.meta.warnings.length} warning(s)</span>
                    : <span className="text-up">no errors</span>}
            {status && <span className="ml-auto text-ink-faint">{status}</span>}
          </button>
          {showConsole && (
            <div className="max-h-[110px] overflow-y-auto px-3 pb-2 font-mono text-[11px]">
              {runFault && <div className="text-down">{runFault}</div>}
              {runNotice && <div className="text-warn">{runNotice}</div>}
              {!runFault && !checkNote && errors.length === 0 && (
                <div className="text-ink-faint">
                  Compiled. A documented Pine v5 subset (bounded multi-timeframe, no maps): checked as you type,
                  run only on Compile or Add to chart. Unsupported constructs are listed here, never faked.
                </div>
              )}
              {(result?.meta.warnings ?? []).map((warning) => (
                <div key={`${warning.line}:${warning.message}`} className="text-warn">
                  line {warning.line} — {warning.message}
                </div>
              ))}
              {errors.map((e, i) => (
                <button
                  key={i}
                  onClick={() => {
                    const el = taRef.current;
                    if (!el) return;
                    const pos = lines.slice(0, e.line - 1).reduce((a, l) => a + l.length + 1, 0) + (e.col - 1);
                    el.focus();
                    el.setSelectionRange(pos, pos);
                  }}
                  className="block w-full text-left text-down hover:underline"
                >
                  line {e.line}:{e.col} — {e.message}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── inputs / results column ── */}
      <div className="w-[280px] shrink-0 overflow-y-auto border-l border-border bg-surface px-3 py-2 max-sm:max-h-[38%] max-sm:w-full max-sm:border-l-0 max-sm:border-t">
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Inputs</div>
        {fromSearch && (
          <p role="status" data-pine-from-search className="mb-2 text-[11px] text-ink-muted">
            Values from a settings search. Add to chart to keep them with the chart.
          </p>
        )}
        {saveNote && <p role="status" data-pine-save-note className="mb-2 text-[11px] text-ink-muted">{saveNote}</p>}
        {runOn && <p data-pine-run-on className="mb-2 text-[11px] text-ink-muted">{runOn}</p>}
        {inputs.length === 0 && <div className="text-xs text-ink-faint">No input() declarations.</div>}
        {inputs.map((inp) => {
          const value = params[inp.key] ?? inp.defval;
          return (
            <label key={inp.key} className="mb-2 block" title={inp.tooltip}>
              <span className="mb-0.5 block truncate text-[11px] text-ink-muted">{inp.title}</span>
              {inp.type === "bool" ? (
                <input
                  type="checkbox"
                  checked={Boolean(value)}
                  onChange={(e) => setParam(inp.key, e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent"
                />
              ) : inp.options ? (
                <select
                  value={String(value)}
                  onChange={(e) => setParam(inp.key, e.target.value)}
                  className="w-full rounded border border-control-border bg-transparent px-2 py-1 text-xs text-ink outline-none focus:border-accent"
                >
                  {inp.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
                </select>
              ) : (
                <input
                  type={inp.type === "int" || inp.type === "float" ? "number" : "text"}
                  value={String(value)}
                  step={inp.step ?? (inp.type === "int" ? 1 : "any")}
                  min={inp.minval}
                  max={inp.maxval}
                  onChange={(e) => setParam(
                    inp.key,
                    inp.type === "int" || inp.type === "float" ? Number(e.target.value) : e.target.value
                  )}
                  className="w-full rounded border border-control-border bg-transparent px-2 py-1 text-xs tabular text-ink outline-none focus:border-accent"
                />
              )}
            </label>
          );
        })}
        {Object.keys(params).length > 0 && (
          <button onClick={() => { setParams({}); setFromSearch(false); }} className={`${btn} mb-3 w-full`}>Reset to defaults</button>
        )}

        {m && (
          <>
            <div className="mb-1 mt-3 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
              Strategy result
            </div>
            <dl className="space-y-1 text-xs">
              {/*
                R20-03A: the same reading rules as the strategy report — one
                population (entries where recorded), no ∞ or win rate for a run
                that took nothing.
              */}
              {(() => {
                const f = tradeFigures(m);
                const tone = profitFactorTone(f);
                return [
                  ["Net profit", fmtPct(m.netProfitPct), signClass(m.netProfitPct)],
                  ["Max drawdown", drawdownText(m.maxDrawdownPct, (n) => fmtNum(n)), "text-ink"],
                  [f.basis === "entries" ? "Trades (entries)" : "Trades", String(f.count), "text-ink"],
                  ["Win rate", winRateText(f), "text-ink"],
                  ["Profit factor", profitFactorText(f),
                    tone === "up" ? "text-up" : tone === "down" ? "text-down" : "text-ink-muted"],
                ];
              })().map(([label, value, cls]) => (
                <div key={label} className="flex justify-between gap-2">
                  <dt className="text-ink-muted">{label}</dt>
                  <dd className={`tabular ${cls}`}>{value}</dd>
                </div>
              ))}
              {/* RESBT-02: warm-up shortened, bars with no trade, closed days — as the native result page says them. */}
              {pineMarketNotes(result?.market, chartAdjustment).map((note) => (
                <div key={note.label} className="flex justify-between gap-2" data-pine-market-note={note.label}>
                  <dt className="text-ink-muted">{note.label}</dt>
                  <dd className={note.plain ? "text-ink" : "text-warn"} title={note.title}>{note.value}</dd>
                </div>
              ))}
            </dl>
          </>
        )}
        {/*
          PINEOPT-01: the search runs the SAVED script on this chart's market
          and timeframe, varying its inputs over ranges the Optimize form
          proposes from the declarations above.
        */}
        {result?.meta?.kind === "strategy" && (
          <div className="mt-3" data-optimize-script>
            {scriptId && savedSource === source ? (
              /* accent-is-meaning: a link that opens Research → Optimize for this script */
              <a className={`${btn} w-full justify-center`}
                href={`/research?${new URLSearchParams({ tab: "optimize", pine: scriptId, symbol: runSymbol ?? symbol,
                  ...(isInterval(timeframe) ? { timeframe } : {}) }).toString()}`}>
                Optimize this script
              </a>
            ) : (
              <button type="button" disabled className={`${btn} w-full justify-center opacity-40`}
                title="A search runs the saved script">Optimize this script</button>
            )}
            {scriptId && savedSource === source && onTestInTester && (
              <button type="button" className={`${btn} mt-1.5 w-full justify-center`} data-test-in-tester=""
                title="Select this saved strategy in the Strategy Tester; it runs when you press Run backtest"
                onClick={() => onTestInTester(scriptId)}>
                Report in Strategy Tester
              </button>
            )}
            {!(scriptId && savedSource === source) && (
              <p className="mt-1 text-[11px] text-ink-faint">Save the script first: a search and the tester run the saved version.</p>
            )}
            {/* accent-is-meaning: a link to the account's run history (OWNER17:CMP-07), where this script's searches are listed */}
            <a className="mt-1 block text-[11px] text-accent underline-offset-2 hover:underline" href="/research?tab=results">
              Your searches and runs
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
