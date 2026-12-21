"use client";
/**
 * Research → Optimize: "Find better settings".
 *
 * Pick a strategy, a market, a timeframe and dates; choose up to four of the
 * strategy's own settings and the values to try for each; the page shows the
 * exact number of settings that will be tested (the server's count, from
 * `POST /api/optimizer/runs/preview`) before anything runs. Each tested
 * setting is an ordinary backtest on the native engine; the run reports real
 * progress, can be cancelled (finished settings are kept), and ranks its own
 * results on the in-sample part of the period only.
 *
 * Below it, collapsed, are the Research service's fixed recipes (the GA trees:
 * search, walk-forward, holdout and replay presets) for whoever needs them —
 * reached through the Platform's server, not a loopback link — with the
 * service's own Low / Balanced / Maximum computer use (OWNER17 CMP-01).
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Button, Card, CardHeader, Field, Notice, Select, StatusBadge, TextInput } from "@/components/ui";
import {
  ApiError, api, researchApi,
  type PineInputDef, type PineScript,
  type OptimizationDetail, type OptimizationInputs, type OptimizationMetric, type OptimizationPreview, type SearchLimits,
  type OptimizationRequest, type OptimizationValue, type OptimizationVaried,
  type ResearchRecipe, type ResearchRecipeRun, type ResearchRecipeStrategy,
  type ResearchComputerUse, type ResearchHelpers, type ResearchRecipeKind, type ResearchRecipeStart, type ResearchResources,
} from "@/lib/api";
import { SearchActivityPanel } from "@/components/research/SearchActivityPanel";
import { RecipeRunResults } from "@/components/research/RecipeRunResults";
import { describeAction } from "@/lib/errorCopy";
import { ENGINE_ORDER_SIZE, defaultParamsFor, groupsFor, type Field as SchemaField } from "@/lib/paramSchema";
import { displayTicker } from "@/lib/instrument";
import { fmtAgo, fmtDate, fmtUtcStamp } from "@/lib/format";
import { INTERVAL_VALUES, type Interval, type Strategy, type SymbolInfo } from "@/lib/types";
import { MarketDataNotice } from "@/components/research/MarketDataNotice";
import { MarketPicker, useResearchMarketsRead } from "@/components/research/MarketPicker";
import { chargedFee, marketLabel, marketNote, marketRefusal } from "@/lib/researchMarkets";
import { canonicalDisplayParts } from "@/lib/instrument";
import { pineApplyHref, pineDefaultValues, pineFields, pineRunSettings } from "@/lib/pineSearch";
import { isInterval } from "@/lib/types";
import { MarketList, useSearchLimits } from "@/components/research/MarketList";
import { SearchBatchResults } from "@/components/research/BatchResults";
import {
  SEARCH_BATCH_KEY, mixedCurrencyNote, parseSavedSearchBatch, refusalText, restoredSearchRows, searchBatchToSave,
  searchEnded, stopsBatch, type SearchBatchRow,
} from "@/lib/marketBatch";
import { forget, recallJson, rememberJson } from "@/lib/browserStorage";

const DEFAULT_BUDGET = 50;
const DEFAULT_MIN_TRADES = 10;
const HOLDOUT_FRACTION = 0.2;
const POLL_MS = 2500;
/** Consecutive failed reads before a follower stops (the batch loop uses the same count). */
const FOLLOW_MISSES = 5;

/** OWNER17:CMP-04: this account's limits, as the server enforces them, in one sentence. */
export function searchLimitsSentence(l: SearchLimits): string {
  const n = (x: number) => x.toLocaleString("en-US");
  return `Your account's limits: ${n(l.combinations)} settings per search; ${n(l.barsPerSetting)} chart bars and `
    + `${n(l.candlesPerSetting)} candles per setting; ${n(l.totalBars)} chart bars and ${n(l.totalCandles)} candles per search.`;
}

/** "Rank by", in the words the form and the results use. In-sample only, every one. */
export const METRIC_LABEL: Record<OptimizationMetric, string> = {
  score: "Overall score (net result − worst drop)",
  netPct: "Net result",
  profitFactor: "Profit factor",
};
const METRIC_COLUMN: Record<OptimizationMetric, string> = { score: "Overall score", netPct: "Net result", profitFactor: "Profit factor" };

/** Settings a beginner most often tunes first, per strategy; else the first two numbers in the schema. */
const PREFERRED: Record<string, string[]> = {
  ma_rr_v9: ["rrRatio", "rrSwingLb"],
  srtrend_v10: ["rrRatio"],
  mtf_lean: ["rrRatio"],
};

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
}

/** The values offered by default: half, the default, one and a half — on the field's own step and bounds. */
export function defaultValues(f: SchemaField): OptimizationValue[] {
  if (f.type === "bool") return [true, false];
  if (f.type === "select" || f.type === "timeframe") {
    const opts = f.options ?? [];
    const i = opts.indexOf(String(f.default));
    return [...new Set([String(f.default), ...(i >= 0 && opts[i + 1] ? [opts[i + 1]!] : [])])];
  }
  const d = Number(f.default);
  const step = f.step ?? (f.type === "int" ? 1 : 0.1);
  const snap = (v: number) => {
    let x = Math.round(v / step) * step;
    if (f.min !== undefined) x = Math.max(f.min, x);
    if (f.max !== undefined) x = Math.min(f.max, x);
    return f.type === "int" ? Math.round(x) : Number(x.toFixed(6));
  };
  return [...new Set([snap(d * 0.5), snap(d), snap(d * 1.5)])];
}

/** Parse a comma-separated value list for one field; null with a sentence when it cannot be read. */
export function parseValues(f: SchemaField, text: string): { values: OptimizationValue[] } | { error: string } {
  const parts = text.split(",").map((p) => p.trim()).filter((p) => p !== "");
  if (parts.length === 0) return { error: `Give at least one value for ${f.label}.` };
  if (f.type === "bool") {
    const out: boolean[] = [];
    for (const p of parts) {
      if (!/^(true|false|on|off|yes|no)$/i.test(p)) return { error: `${f.label} takes on or off.` };
      out.push(/^(true|on|yes)$/i.test(p));
    }
    return { values: out };
  }
  if (f.type === "select" || f.type === "timeframe") {
    const bad = parts.find((p) => f.options && !f.options.includes(p));
    return bad ? { error: `${f.label} has no option "${bad}". Options: ${f.options!.join(", ")}.` } : { values: parts };
  }
  const nums = parts.map(Number);
  const bad = parts.find((_, i) => !Number.isFinite(nums[i]!));
  if (bad !== undefined) return { error: `${f.label} takes numbers; "${bad}" is not one.` };
  if (f.type === "int" && nums.some((n) => !Number.isInteger(n))) return { error: `${f.label} takes whole numbers.` };
  // A Pine number input with options takes only those (review L3).
  const outside = f.options && f.options.length > 0 ? nums.find((n) => !f.options!.map(Number).includes(n)) : undefined;
  if (outside !== undefined) return { error: `${f.label} has no option ${outside}. Options: ${f.options!.join(", ")}.` };
  return { values: nums };
}

const show = (v: OptimizationValue) => (typeof v === "boolean" ? (v ? "on" : "off") : String(v));
const pct = (v: number | null, digits = 1) => (v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(digits)} %`);

function fieldsOf(strategyKey: string): SchemaField[] {
  return (groupsFor(strategyKey) ?? []).flatMap((g) => g.fields);
}

function initialVaried(strategyKey: string): Record<string, string> {
  const fields = fieldsOf(strategyKey);
  const preferred = (PREFERRED[strategyKey] ?? []).filter((k) => fields.some((f) => f.key === k));
  const keys = preferred.length > 0 ? preferred
    : fields.filter((f) => f.type === "int" || f.type === "float").slice(0, 2).map((f) => f.key);
  return Object.fromEntries(keys.map((k) => {
    const f = fields.find((x) => x.key === k)!;
    return [k, defaultValues(f).map(show).join(", ")];
  }));
}

export function OptimizeTab({ strategies, symbols, initialRunId = null, onStarted }: {
  strategies: Strategy[];
  symbols: SymbolInfo[];
  initialRunId?: string | null;
  /** A search was created: the page's list of searches is now out of date. */
  onStarted?: (runId: string) => void;
}) {
  const [strategyKey, setStrategyKey] = useState("ma_rr_v9");
  /*
   * No market until the server says which it can read (lead-found race): a
   * Binance placeholder here could be searched before /markets answered, on a
   * server Binance refuses. "" until then, or until the reader chooses.
   */
  const [symbol, setSymbol] = useState("");
  const [timeframe, setTimeframe] = useState<Interval>("15m");
  const [start, setStart] = useState(isoDaysAgo(90));
  const [end, setEnd] = useState(isoDaysAgo(0));
  const [varied, setVaried] = useState<Record<string, string>>(() => initialVaried("ma_rr_v9"));
  const [budget, setBudget] = useState(DEFAULT_BUDGET);
  const [minTrades, setMinTrades] = useState(DEFAULT_MIN_TRADES);
  const [metric, setMetric] = useState<OptimizationMetric>("score");
  /** Text, so empty can mean "no limit". */
  const [ddLimit, setDdLimit] = useState("");
  const [capital, setCapital] = useState(1000);
  const [commissionPct, setCommissionPct] = useState(Number.NaN);
  /**
   * Review F4: a commission is sent only when the reader typed one (or a
   * recipe set it for its own market). Otherwise the server charges the
   * venue's default, which the preview then states.
   */
  const [feeEdited, setFeeEdited] = useState(false);
  const [slippageTicks, setSlippageTicks] = useState(2);
  /*
   * PINEOPT-01: a search over one of the account's Pine strategies. Its
   * capital, fee and slippage are the script's strategy() declaration unless
   * the reader changes them here, so only edited values are sent.
   */
  const [pineScripts, setPineScripts] = useState<PineScript[]>([]);
  const [pineId, setPineId] = useState<string | null>(null);
  const [pineInputs, setPineInputs] = useState<PineInputDef[] | null>(null);
  const [pineErr, setPineErr] = useState<string | null>(null);
  /** Whether the chosen Pine script's strategy() declares its own commission (else each venue's default applies). */
  const [pineDeclaresFee, setPineDeclaresFee] = useState(false);
  const [capitalEdited, setCapitalEdited] = useState(false);
  const [slippageEdited, setSlippageEdited] = useState(false);
  const [changing, setChanging] = useState(false);
  const [previewResult, setPreviewResult] = useState<{ request: OptimizationRequest; result: OptimizationPreview } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(initialRunId);
  const [detail, setDetail] = useState<OptimizationDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** The sentence after a recipe filled the form: what it set, and what it did not. */
  const [filledFrom, setFilledFrom] = useState<string | null>(null);
  /*
   * RESBT-01: markets this server can read, and its default — a reachable
   * venue when Binance refuses this server (HTTP 451). A market change sets
   * the fee to that venue's published taker rate, and the form says whose.
   */
  const { markets, failed: marketsFailed } = useResearchMarketsRead();
  /*
   * OWNER17:CMP-04 / ACCT-A: the limits set on this server (the same for every
   * account). Until the server answers no number is stated; the server checks
   * every request against them either way.
   */
  const limits = useSearchLimits();
  /*
   * BATCH-01: the same search on several markets. An account runs one search
   * at a time (the server's rule, migration 065), so they start one after
   * another; the preview counts the settings on the list's first market.
   */
  const [several, setSeveral] = useState(false);
  const [batch, setBatch] = useState<string[]>([]);
  const [batchRows, setBatchRows] = useState<SearchBatchRow[] | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  /** The reader pressed Stop. */
  const stopBatch = useRef(false);
  /*
   * Leaving the tab starts no further market and stops following the one
   * running; a search already started finishes on the server (Searches lists it).
   */
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const batchRunId = useRef<string | null>(null);
  /*
   * RESFIN-01: the last batch table comes back after a reload (or after this
   * tab is remounted). Only the grouping is stored; each search is read again
   * by id below, so what the rows show is the server's.
   */
  const keepBatchRows = (rows: SearchBatchRow[]) => {
    setBatchRows(rows);
    rememberJson(SEARCH_BATCH_KEY, searchBatchToSave(rows));
  };
  useEffect(() => {
    const saved = parseSavedSearchBatch(recallJson<unknown>(SEARCH_BATCH_KEY, null));
    if (saved) setBatchRows((now) => now ?? restoredSearchRows(saved));
  }, []);
  /* A restored search still running is followed here until it ends; a batch this page is running follows its own. */
  const [followTick, setFollowTick] = useState(0);
  const followed = batchRows?.filter((r) => r.state === "running" && r.runId !== null && r.detail === null) ?? [];
  const followKey = batchRunning ? "" : (batchRows ?? []).filter((r) => r.state === "running" && r.runId)
    .map((r) => `${r.runId}:${r.detail ? `${r.detail.progress.done}/${r.detail.run.status}` : "new"}`).join(",");
  useEffect(() => {
    if (followKey === "") return;
    let live = true;
    const t = setTimeout(() => {
      void (async () => {
        const current = batchRows ?? [];
        const next = await Promise.all(current.map(async (r): Promise<SearchBatchRow> => {
          if (r.state !== "running" || !r.runId) return r;
          try {
            const d = await researchApi.getOptimization(r.runId);
            return { ...r, detail: d, state: searchEnded(d) ? "ended" : "running" };
          } catch (e) {
            return e instanceof ApiError && e.status === 404
              ? { ...r, state: "unread", note: "This search no longer exists." }
              : r;
          }
        }));
        if (live && mounted.current) { keepBatchRows(next); setFollowTick((n) => n + 1); }
      })();
    }, followed.length > 0 ? 0 : POLL_MS);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followKey, followTick]);
  const previewMarket = several ? batch.find((s) => marketRefusal(s) === null) ?? null : null;
  useEffect(() => {
    if (previewMarket && previewMarket !== symbol) { setSymbol(previewMarket); setMarketChosen(true); }
  }, [previewMarket, symbol]);
  const checkingMarkets = markets === null && !marketsFailed;
  const [marketChosen, setMarketChosen] = useState(false);
  const chooseMarket = (next: string) => {
    setMarketChosen(true);
    setSymbol(next);
    setFeeEdited(false);
  };
  useEffect(() => {
    if (marketChosen || !markets) return;
    if (markets.defaultMarket) {
      setSymbol(markets.defaultMarket.symbol);
      setMarketChosen(true);
    } else if (markets.binance.state === "reachable") {
      // Binance answers this server: its usual pair, as before.
      setSymbol(symbols.find((s) => s.symbol === "SOLUSDT")?.symbol ?? symbols[0]?.symbol ?? "SOLUSDT");
    }
  }, [markets, marketChosen, symbols]);
  useEffect(() => {
    api.listPineScripts().then((all) => setPineScripts(all.filter((x) => x.kind === "strategy"))).catch(() => {});
    // "Optimize this script" from the Pine editor: ?pine=<id>&symbol=…&timeframe=…
    const q = new URLSearchParams(window.location.search);
    const id = q.get("pine");
    if (!id || initialRunId) return;
    const sym = q.get("symbol");
    if (sym) { setSymbol(sym); setMarketChosen(true); }
    const tf = q.get("timeframe");
    if (isInterval(tf) && tf !== "1s") setTimeframe(tf as Interval);
    void choosePine(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refusal = marketRefusal(symbol);
  /*
   * Review MED-2: on several markets the preview is the first runnable one's,
   * but the currency, the venue fee and the price source are each market's own.
   */
  const mixedNote = several ? mixedCurrencyNote(batch) : null;
  const quote = mixedNote ? "(each market's own currency)" : canonicalDisplayParts(symbol)?.quote ?? "USDT";
  const charged = chargedFee(symbol, feeEdited, commissionPct, markets);
  const feeNoteId = useId();

  const fields = useMemo(() => (pineId ? pineFields(pineInputs ?? []) : fieldsOf(strategyKey)), [pineId, pineInputs, strategyKey]);
  const pineName = pineScripts.find((x) => x.id === pineId)?.name ?? "your Pine strategy";
  const strategyName = pineId ? pineName : strategies.find((s) => s.key === strategyKey)?.name ?? strategyKey;

  const parsed = useMemo(() => {
    const out: OptimizationVaried[] = [];
    for (const [key, text] of Object.entries(varied)) {
      const f = fields.find((x) => x.key === key);
      if (!f) continue;
      const r = parseValues(f, text);
      if ("error" in r) return { error: r.error };
      out.push({ key, values: r.values });
    }
    if (out.length === 0) return { error: "Choose at least one setting to vary." };
    return { varied: out };
  }, [varied, fields]);

  const body = useMemo<OptimizationRequest | null>(() => {
    if ("error" in parsed) return null;
    if (symbol === "") return null;
    if (feeEdited && !(Number.isFinite(commissionPct) && commissionPct >= 0)) return null;
    const from = Date.parse(start);
    const to = Date.parse(`${end}T23:59:59Z`);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return null;
    if (pineId) {
      return {
        pineScriptId: pineId, symbol, timeframe,
        startTime: new Date(from).toISOString(), endTime: new Date(to).toISOString(),
        baseParams: {}, varied: parsed.varied!, budget,
        objective: { metric, minTrades, ddWeight: 1, maxDrawdownPct: ddLimit.trim() === "" ? null : Number(ddLimit) },
        holdoutFraction: HOLDOUT_FRACTION,
        ...(capitalEdited ? { initialCapital: capital } : {}), ...(feeEdited ? { commissionPct } : {}),
        ...(slippageEdited ? { slippageTicks } : {}),
      };
    }
    const sizing = ENGINE_ORDER_SIZE[strategyKey] ?? { qty_cash: 1000, qty_pct_equity: 0 };
    return {
      strategyKey, symbol, timeframe,
      startTime: new Date(from).toISOString(), endTime: new Date(to).toISOString(),
      baseParams: { ...defaultParamsFor(strategyKey), qty_cash: sizing.qty_cash, qty_pct_equity: 0 },
      varied: parsed.varied!, budget,
      objective: { metric, minTrades, ddWeight: 1, maxDrawdownPct: ddLimit.trim() === "" ? null : Number(ddLimit) },
      initialCapital: capital, ...(feeEdited ? { commissionPct } : {}), slippageTicks, holdoutFraction: HOLDOUT_FRACTION,
    };
  }, [parsed, strategyKey, pineId, symbol, timeframe, start, end, budget, minTrades, metric, ddLimit, capital, capitalEdited,
    feeEdited, commissionPct, slippageTicks, slippageEdited]);
  const preview = previewResult?.request === body ? previewResult.result : null;
  // The preview's figure is the server's — the fee the search will charge.
  const feeUsed = preview?.commissionPct ?? charged.pct;
  const pineFee = preview?.pine?.effective ?? null;
  // A Pine search is charged the fee typed here, else the one its strategy() declares, else each
  // market's own venue default (pineSearch.effectivePineSettings); the preview speaks for the
  // first market only, so with several markets a venue default is never stated as one figure.
  const scriptFee = pineId !== null && pineDeclaresFee && !feeEdited;
  const feeWords = pineFee && pineFee.commissionType !== "percent"
    ? `${pineFee.commissionValue} ${pineFee.commissionType.replace(/_/g, " ")}${several ? " on every market" : ""}, as the script declares`
    : several && !feeEdited && !scriptFee ? "each market's own venue default"
    : feeUsed !== null && feeUsed !== undefined && Number.isFinite(feeUsed)
      ? `${feeUsed} % per order${several ? " on every market" : ""}${scriptFee ? ", as the script declares" : ""}`
      : "at the venue's default rate, set by the server";

  // The exact count, from the server, before anything runs.
  useEffect(() => {
    setPreviewError(null);
    if (!body) {
      setPreviewError("error" in parsed ? parsed.error!
        : symbol === "" ? (checkingMarkets ? "Checking which markets this server can read…" : "Choose a market.")
        : feeEdited && !(Number.isFinite(commissionPct) && commissionPct >= 0) ? "Enter a fee of 0 or more, or clear the field for the venue's default."
          : "Choose a start date before the end date.");
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      researchApi.previewOptimization(body)
        .then((result) => { if (live) setPreviewResult({ request: body, result }); })
        .catch((e) => { if (live) setPreviewError(e instanceof ApiError ? e.detail : describeAction(e, "count the settings").headline); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [body, parsed, checkingMarkets]);

  /*
   * OWNER17:CMP-07: the open search is named in the address (`?run=`), so a
   * reload, a closed-and-reopened browser or a copied link opens the same
   * search, read from the server with its own market and settings.
   */
  useEffect(() => {
    if (!runId) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("run") === runId) return;
    url.searchParams.set("tab", "optimize");
    url.searchParams.set("run", runId);
    window.history.replaceState(window.history.state, "", url.toString());
  }, [runId]);

  // Follow the run that is open, while it runs.
  useEffect(() => {
    if (!runId) return;
    let live = true;
    let timer: number | undefined;
    // E-16: one 502 or timeout (a backend restart) used to stop following for good.
    // Retry with a bounded backoff; give up after FOLLOW_MISSES in a row, as the batch loop does.
    let misses = 0;
    const load = async () => {
      try {
        const d = await researchApi.getOptimization(runId);
        if (!live) return;
        misses = 0;
        setDetail(d); setErr(null);
        if (d.run.status === "running" || d.progress.running + d.progress.waiting > 0) {
          timer = window.setTimeout(() => void load(), POLL_MS);
        }
      } catch (e) {
        if (!live) return;
        /*
         * A refusal is an answer, not an outage: a search that does not exist or is
         * another account's (404/403) is said at once and never retried. Only a
         * transient failure (5xx, timeout, network, 408/429) is retried (E-16).
         */
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
          setErr(describeAction(e, "read the search").headline);
          return;
        }
        misses += 1;
        if (misses >= FOLLOW_MISSES) {
          setErr(`${describeAction(e, "read the search").headline} It may still be running; reload the page to follow it again.`);
          return;
        }
        timer = window.setTimeout(() => void load(), POLL_MS * Math.min(2 ** (misses - 1), 4));
      }
    };
    void load();
    return () => { live = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [runId]);

  const chooseStrategy = (key: string) => {
    if (key.startsWith("pine:")) { void choosePine(key.slice(5)); return; }
    setPineId(null); setPineInputs(null); setPineErr(null); setPineDeclaresFee(false);
    setStrategyKey(key);
    setVaried(initialVaried(key));
  };

  /** A Pine strategy: its inputs come from compiling its saved source; two numbers are proposed to vary. */
  async function choosePine(id: string) {
    setPineId(id); setPineInputs(null); setPineErr(null); setVaried({}); setPineDeclaresFee(false);
    try {
      const script = await api.getPineScript(id);
      const compiled = await api.compilePine(script.source);
      if (compiled.meta.kind !== "strategy") {
        setPineErr("This script has no trading rules (strategy()) — add entries/exits first.");
        return;
      }
      setPineInputs(compiled.meta.inputs);
      setPineDeclaresFee(compiled.meta.strategy?.commissionType !== undefined
        || compiled.meta.strategy?.commissionValue !== undefined);
      const numeric = pineFields(compiled.meta.inputs).filter((f) => f.type === "int" || f.type === "float").slice(0, 2);
      setVaried(Object.fromEntries(numeric.map((f) => [f.key, pineDefaultValues(f).map(show).join(", ")])));
    } catch (e) {
      setPineErr(describeAction(e, "read the script").headline);
    }
  }

  const run = async (request: OptimizationRequest) => {
    setBusy(true); setErr(null);
    try {
      const created = await researchApi.createOptimization(request);
      setDetail(null);
      setRunId(created.run.id);
      onStarted?.(created.run.id);
    } catch (e) {
      setErr(e instanceof ApiError && [400, 409, 429].includes(e.status) ? e.detail : describeAction(e, "start the search").headline);
    } finally { setBusy(false); }
  };

  const replay = (inputs: OptimizationInputs) => {
    const { config, dataset } = inputs;
    if (config.strategyKey === "pine") {
      // The script as it is saved NOW, with the recorded inputs and the properties the reader set then.
      const pine = config.pine ?? {};
      if (!pine.scriptId) { setErr("This search's script was deleted, so it cannot be run again."); return; }
      void run({
        pineScriptId: pine.scriptId, symbol: dataset.symbol, timeframe: dataset.timeframe,
        startTime: new Date(dataset.startMs).toISOString(), endTime: new Date(dataset.endMs).toISOString(),
        baseParams: config.baseParams, varied: config.varied, budget: config.budget, objective: config.objective,
        holdoutFraction: dataset.holdoutFraction, ...(pine.settings ?? {}),
      });
      return;
    }
    void run({
      strategyKey: config.strategyKey, symbol: dataset.symbol, timeframe: dataset.timeframe,
      startTime: new Date(dataset.startMs).toISOString(), endTime: new Date(dataset.endMs).toISOString(),
      baseParams: config.baseParams, varied: config.varied, budget: config.budget, objective: config.objective,
      initialCapital: config.initialCapital, commissionPct: config.commissionPct, slippageTicks: config.slippageTicks,
      holdoutFraction: dataset.holdoutFraction,
    });
  };

  /**
   * A recipe as a preset: its market, timeframe, dates and costs fill this
   * form; the settings to try stay the reader's. Nothing starts until they
   * press Test, after the count is shown like any other search.
   */
  const applyRecipe = (r: ResearchRecipe, picked: readonly string[]) => {
    const listed = (s: string) => symbols.length === 0 || symbols.some((x) => x.symbol === s);
    const sym = [...picked, ...r.symbols].find(listed) ?? null;
    if (sym) { setSymbol(sym); setMarketChosen(true); }
    const tf = (INTERVAL_VALUES as readonly string[]).includes(r.timeframe) ? (r.timeframe as Interval) : null;
    if (tf) setTimeframe(tf);
    const day = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
    const from = day(r.dates.start);
    if (from) setStart(from);
    setEnd(day(r.dates.end) ?? isoDaysAgo(0));
    if (r.costs.initialCapital != null) setCapital(r.costs.initialCapital);
    // A recipe's fee is for its own (Binance) market: applied only with that market (review F4).
    if (sym && r.costs.commissionPct != null) { setCommissionPct(r.costs.commissionPct); setFeeEdited(true); }
    if (r.costs.slippageTicks != null) setSlippageTicks(r.costs.slippageTicks);
    setFilledFrom(`Filled from the recipe "${r.label}": ${sym ? displayTicker(sym) : "market unchanged"}`
      + `${tf ? ` ${tf}` : ""}, its dates and its costs. The settings to try are still yours, and the `
      + "split into a first part (ranked on) and a later part (the check) is this form's own, shown below.");
  };

  const runBatch = async (base: OptimizationRequest, list: readonly string[]) => {
    stopBatch.current = false;
    setErr(null);
    let rows: SearchBatchRow[] = list.map((s) => ({ symbol: s, state: "waiting", runId: null, detail: null, note: null }));
    const put = (i: number, patch: Partial<SearchBatchRow>) => {
      rows = rows.map((r, j) => (j === i ? { ...r, ...patch } : r));
      keepBatchRows(rows);
    };
    const leaveRest = (from: number, note: string) => {
      for (let j = from; j < rows.length; j += 1) put(j, { state: "not_started", note });
    };
    keepBatchRows(rows);
    setBatchRunning(true);
    try {
      for (let i = 0; i < list.length; i += 1) {
        const market = list[i]!;
        if (!mounted.current) return;
        if (stopBatch.current) { leaveRest(i, "Not started: the batch was stopped."); break; }
        const refused = marketRefusal(market);
        if (refused) { put(i, { state: "refused", note: refused }); continue; }
        let id: string;
        try {
          id = (await researchApi.createOptimization({ ...base, symbol: market })).run.id;
        } catch (e) {
          const why = refusalText(e, "start the search");
          // Already running elsewhere, or the server is full: every later market would be refused too.
          if (stopsBatch(e)) { put(i, { state: "not_started", note: why }); leaveRest(i + 1, `Not started: ${why}`); break; }
          put(i, { state: "refused", note: why });
          continue;
        }
        batchRunId.current = id;
        put(i, { state: "running", runId: id });
        onStarted?.(id);
        // Stop was pressed while this search was being created: it is cancelled
        // now, or it would hold the account's one search for its whole length.
        if (stopBatch.current) await cancelBatchSearch(id);
        // Follow it until it ends: the next search can start only then.
        let misses = 0;
        for (;;) {
          if (!mounted.current) return;
          try {
            const d = await researchApi.getOptimization(id);
            misses = 0;
            const ended = searchEnded(d);
            put(i, { detail: d, state: ended ? "ended" : "running" });
            if (ended) break;
          } catch (e) {
            misses += 1;
            if (misses >= FOLLOW_MISSES) {
              put(i, { state: "unread", note: `${describeAction(e, "read the search").headline} It may still be running; open it under Searches.` });
              leaveRest(i + 1, "Not started: this page lost track of the search before it.");
              return;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
      }
    } finally {
      batchRunId.current = null;
      setBatchRunning(false);
    }
  };

  /** Start no further market, and cancel the one running now (its finished settings are kept). */
  const stopTheBatch = () => {
    stopBatch.current = true;
    const id = batchRunId.current;
    if (id) void cancelBatchSearch(id);
  };
  /** A search that ended on its own as Stop was pressed answers 409: the batch has stopped all the same. */
  const cancelBatchSearch = async (id: string) => {
    try { await researchApi.cancelOptimization(id); } catch (e) {
      if (!(e instanceof ApiError && e.status === 409) && mounted.current) setErr(describeAction(e, "cancel the search").headline);
    }
  };

  const cancel = async () => {
    if (!runId) return;
    try {
      await researchApi.cancelOptimization(runId);
      setDetail(await researchApi.getOptimization(runId));
    } catch (e) { setErr(describeAction(e, "cancel the search").headline); }
  };

  const unused = fields.filter((f) => !(f.key in varied) && f.key !== "qty_cash" && f.key !== "qty_pct_equity");
  const pineEffective = preview?.pine?.effective ?? null;
  const startMs = new Date(start).getTime();
  // The server fixes the end at the last closed bar; show the range it will actually run.
  const endMs = preview?.endTime ? Date.parse(preview.endTime) : new Date(`${end}T23:59:59Z`).getTime();
  /*
   * R20-03: the three parts every setting is scored on — the server's split
   * (engine/holdout.splitWindows), or the same arithmetic for an older server.
   */
  const holdoutStartMs = endMs - Math.floor((endMs - startMs) * HOLDOUT_FRACTION);
  const localSplitMs = startMs + Math.floor((holdoutStartMs - startMs) / 2);
  const segments = preview?.segments ?? {
    inSample: { start: new Date(startMs).toISOString(), end: new Date(localSplitMs).toISOString() },
    outOfSample: { start: new Date(localSplitMs).toISOString(), end: new Date(holdoutStartMs).toISOString() },
    holdout: { start: new Date(holdoutStartMs).toISOString(), end: new Date(endMs).toISOString() },
  };
  const holdoutPct = Math.round((preview?.holdoutFraction ?? HOLDOUT_FRACTION) * 100);

  return (
    <div className="space-y-4">
      <Card>
        {/* R25 (pages review): one market or several is the search's scope — a header choice, as on Backtest. */}
        <CardHeader title="New search" right={
          <Select aria-label="Markets to search" className="w-full sm:w-[220px]" value={several ? "several" : "one"} disabled={batchRunning}
            onChange={(e) => {
              const on = e.target.value === "several";
              setSeveral(on);
              if (on && batch.length === 0 && symbol !== "") setBatch([symbol]);
            }}>
            <option value="one">One market</option>
            <option value="several">Several markets — one search on each</option>
          </Select>
        } />
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <Field label="Strategy">
              <Select aria-label="Strategy to optimize" value={pineId ? `pine:${pineId}` : strategyKey}
                onChange={(e) => chooseStrategy(e.target.value)}>
                {strategies.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
                {pineScripts.length > 0 && (
                  <optgroup label="Your Pine strategies">
                    {pineScripts.map((x) => <option key={x.id} value={`pine:${x.id}`}>{x.name}</option>)}
                  </optgroup>
                )}
                {pineId && !pineScripts.some((x) => x.id === pineId) && <option value={`pine:${pineId}`}>Pine script</option>}
              </Select>
            </Field>
            {!several && <Field label="Market" help={refusal ?? (markets?.defaultMarket?.symbol === symbol ? markets.defaultMarket.reason : marketNote(symbol) ?? undefined)}>
              <MarketPicker ariaLabel="Market to optimize on" value={symbol} onChange={chooseMarket} symbols={symbols} markets={markets} />
            </Field>}
            <Field label="Timeframe">
              <Select aria-label="Timeframe to optimize on" value={timeframe} onChange={(e) => setTimeframe(e.target.value as Interval)}>
                {INTERVAL_VALUES.map((i) => <option key={i} value={i}>{i}</option>)}
              </Select>
            </Field>
            <Field label="From (UTC)">
              <TextInput type="date" aria-label="Search from" value={start} onChange={(e) => setStart(e.target.value)} />
            </Field>
            <Field label="To (UTC)">
              <TextInput type="date" aria-label="Search to" value={end} onChange={(e) => setEnd(e.target.value)} />
            </Field>
          </div>
          {marketsFailed && !marketChosen && (
            <Notice tone="warn"><span data-optimize-markets-failed>
              The list of markets this server can read did not load. Choose one with &ldquo;Search all markets…&rdquo; in the Market list.
            </span></Notice>
          )}
          {!several && <MarketDataNotice providerId={preview?.dataSource?.providerId} symbol={symbol} markets={markets} />}
          {several && <div className="space-y-2">
            {several && (<>
              <MarketList value={batch} onChange={setBatch} symbols={symbols} markets={markets} disabled={batchRunning}
                cap={limits?.batchMarkets} />
              <p data-batch-note className="text-xs text-ink-muted">
                The same settings are searched on each market, one market after another. Each market keeps its own data
                checks; one that cannot be run is listed with the reason, and no other venue is used in its place. To
                backtest one set of settings on each market, give every setting a single value.
              </p>
              {mixedNote && <Notice tone="warn"><span data-batch-currency>{mixedNote}</span></Notice>}
            </>)}
          </div>}
          {filledFrom && <p role="status" data-recipe-filled className="text-sm text-ink-muted">{filledFrom}</p>}

          <div>
            <p className="mb-2 text-sm font-medium text-ink">Settings to try</p>
            {pineErr && <Notice tone="error" role="alert"><span data-pine-error>{pineErr}</span></Notice>}
            {pineId && !pineErr && pineInputs === null && <p role="status" className="text-sm text-ink-faint">Reading the script&rsquo;s inputs…</p>}
            {fields.length === 0 && (pineId === null || pineInputs !== null) && !pineErr && (
              <p className="text-sm text-ink-muted">{pineId
                ? "This script declares no number, on/off or list input, so there is nothing to vary."
                : "This strategy has no settings form yet, so there is nothing to vary."}</p>
            )}
            <div className="space-y-2">
              {Object.entries(varied).map(([key, text]) => {
                const f = fields.find((x) => x.key === key);
                if (!f) return null;
                return (
                  <div key={key} className="flex flex-wrap items-center gap-2">
                    <span className="w-56 text-sm text-ink">{f.label}</span>
                    <TextInput aria-label={`Values to try for ${f.label}`} value={text} className="w-72 max-w-full"
                      onChange={(e) => setVaried((v) => ({ ...v, [key]: e.target.value }))} />
                    <span className="text-xs text-ink-faint">
                      default {show(f.default)}{f.type === "bool" ? " · on, off" : f.options ? ` · ${f.options.join(", ")}` : ""}
                    </span>
                    <Button variant="ghost" label={`Stop varying ${f.label}`}
                      onClick={() => setVaried((v) => Object.fromEntries(Object.entries(v).filter(([k]) => k !== key)))}>
                      Remove
                    </Button>
                  </div>
                );
              })}
            </div>
            {Object.keys(varied).length < (limits?.variedSettings ?? 4) && unused.length > 0 && (
              <div className="mt-2">
                <Select aria-label="Add a setting to vary" value=""
                  onChange={(e) => {
                    const f = fields.find((x) => x.key === e.target.value);
                    // A Pine input's proposal is its own (its options, its step and bounds).
                    if (f) setVaried((v) => ({ ...v, [f.key]: (pineId ? pineDefaultValues : defaultValues)(f).map(show).join(", ") }));
                  }}>
                  <option value="">Add a setting to vary…</option>
                  {unused.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                </Select>
              </div>
            )}
            <p data-search-limit-varied className="mt-1 text-xs text-ink-faint">
              {limits
                ? `Up to ${limits.variedSettings} settings with up to ${limits.valuesPerSetting} values each, separated by commas. `
                : "Values separated by commas. "}
              Every other setting stays at its default.
            </p>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <Field label={limits ? `Most settings to test (1–${limits.combinations.toLocaleString("en-US")})` : "Most settings to test"}>
              <TextInput type="number" aria-label="Most settings to test" min={1} max={limits?.combinations} value={budget}
                data-help="The search stops after this many combinations. Trying more also makes the top result more likely to be luck."
                onChange={(e) => setBudget(Math.round(Number(e.target.value)))} className="w-32" />
            </Field>
            <Field label="Rank by (first part)">
              <Select aria-label="Rank by" value={metric} onChange={(e) => setMetric(e.target.value as OptimizationMetric)}
                data-help="What decides the order of the results. Only the first part of your dates is used (the in-sample part); the later part is kept to check the result.">
                {(Object.keys(METRIC_LABEL) as OptimizationMetric[]).map((k) => <option key={k} value={k}>{METRIC_LABEL[k]}</option>)}
              </Select>
            </Field>
          </div>

          <p data-optimize-defaults className="text-sm text-ink-muted">
            {pineId ? (pineEffective ? <>
              Using the script&rsquo;s strategy() properties unless changed here:{" "}
              {pineEffective.initialCapital.toLocaleString("en-US")} {quote} starting balance ·{" "}
              {pineEffective.qtyType === "fixed" ? `${pineEffective.qtyValue} units per trade`
                : pineEffective.qtyType === "percent_of_equity"
                  ? `${pineEffective.qtyValue.toLocaleString("en-US")} % of equity per trade (each part of the dates is scored as if it started with the starting balance)`
                  : `${pineEffective.qtyValue.toLocaleString("en-US")} ${quote} per trade`} ·
              fees {feeWords}
              {" "}· slippage {pineEffective.slippageTicks} ticks · settings with fewer than {minTrades} trades in the{" "}
            </> : <>Using the script&rsquo;s strategy() properties · settings with fewer than {minTrades} trades in the{" "}</>) : <>
            Using defaults: {capital.toLocaleString("en-US")} {quote} starting balance · fixed{" "}
            {(ENGINE_ORDER_SIZE[strategyKey]?.qty_cash ?? 1000).toLocaleString("en-US")} {quote} per trade ·
            fees {feeWords} · slippage {slippageTicks} ticks · settings with fewer than {minTrades} trades in the{" "}</>}
            first part are not scored{ddLimit.trim() !== "" ? `, nor any whose worst drop there is above ${ddLimit} %` : ""}.{" "}
            {/* accent-is-meaning: a link-styled control that opens the settings, not a selection state */}
            <button type="button" className="text-accent underline-offset-2 hover:underline" aria-expanded={changing}
              onClick={() => setChanging((c) => !c)}>{changing ? "Done" : "Change"}</button>
          </p>
          {changing && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Field label={`Starting balance (${quote})`}>
                <TextInput type="number" value={capital} onChange={(e) => { setCapital(Number(e.target.value)); setCapitalEdited(true); }} />
              </Field>
              <div className="flex flex-col gap-1">
              <Field label="Fees, % per order">
                <TextInput type="number" step={0.01} placeholder="venue default" aria-describedby={feeNoteId}
                  value={several && !feeEdited ? "" : charged.pct !== null && Number.isFinite(charged.pct) ? charged.pct : ""}
                  onChange={(e) => {
                    // Cleared: back to the venue's default.
                    const empty = e.target.value.trim() === "";
                    setFeeEdited(!empty); setCommissionPct(empty ? Number.NaN : Number(e.target.value));
                  }} />
              </Field>
              <span id={feeNoteId} className="text-xs text-ink-faint">
                {several ? (feeEdited ? "This fee is charged on every market in the list."
                  : scriptFee ? "The script's own fee (its strategy() commission) is charged on every market in the list."
                  : "Each market is charged its own venue's default fee.") : charged.note}
              </span>
              </div>
              <Field label="Slippage, ticks">
                <TextInput type="number" value={slippageTicks} onChange={(e) => { setSlippageTicks(Number(e.target.value)); setSlippageEdited(true); }}
                  data-help="Each fill is assumed this many price ticks worse than the signal price, to allow for a moving market." />
              </Field>
              <Field label="Fewest trades to score">
                <TextInput type="number" value={minTrades} onChange={(e) => setMinTrades(Math.round(Number(e.target.value)))}
                  data-help="A setting with fewer trades than this in the first part (in-sample) is listed but not ranked: too few trades say little." />
              </Field>
              <Field label="Worst-drop limit, % (empty = none)">
                <TextInput type="number" aria-label="Worst-drop limit" min={0} max={100} step={0.5} value={ddLimit}
                  placeholder="none" onChange={(e) => setDdLimit(e.target.value)}
                  data-help="A setting whose worst fall from a high point in the first part is bigger than this is not ranked." />
              </Field>
            </div>
          )}

          <div role="status" data-optimize-review className="rounded-md border border-border px-3 py-2 text-sm">
            {previewError ? <span className="text-down">{previewError}</span> : !preview ? (
              <span className="text-ink-faint">Counting the settings…</span>
            ) : (
              <>
                <p className="text-ink">
                  {preview.sampled
                    ? `${preview.gridSize.toLocaleString("en-US")} combinations are possible; ${preview.total} of them, chosen at random (seed ${preview.seed}), will be tested`
                    : `${preview.total} setting${preview.total === 1 ? "" : "s"} will be tested`}{" "}
                  {several
                    ? <>on {strategyName}, on each of {batch.length} market{batch.length === 1 ? "" : "s"}, {timeframe}, {fmtDate(startMs)} → {fmtDate(endMs)} (counted on {marketLabel(symbol)}).</>
                    : <>on {strategyName}, {marketLabel(symbol)} {timeframe}, {fmtDate(startMs)} → {fmtDate(endMs)}.</>}
                </p>
                {several ? (
                  <p data-optimize-data-source className="mt-1 text-ink-muted">
                    Each market&rsquo;s prices come from its own venue, checked when its search starts · fees {feeWords}.
                  </p>
                ) : preview.dataSource && (
                  <p data-optimize-data-source className="mt-1 text-ink-muted">
                    Prices from {preview.dataSource.providerLabel} ({preview.dataSource.providerSymbol}) · fees{" "}
                    {feeWords}.
                  </p>
                )}
                {!preview.sampled && preview.budget > preview.gridSize && (
                  <p data-optimize-budget className="mt-1 text-ink-muted">
                    Your values make {preview.gridSize.toLocaleString("en-US")} combination{preview.gridSize === 1 ? "" : "s"}, so all of them are tested;
                    {" "}&ldquo;Most settings to test&rdquo; ({preview.budget.toLocaleString("en-US")}) is a ceiling, not a target.
                  </p>
                )}
                {/* R20-03: every part of the dates, its role and its planned bounds. Review LOW-1: the
                    run splits the bars it actually covered (first to last simulated bar), so on a session
                    market or partial history the applied bounds can differ slightly; the result shows them. */}
                <p className="mt-1 text-ink-muted">Planned split of your dates (the result shows the split applied to the bars the run covered):</p>
                <ul data-optimize-segments className="mt-1 space-y-0.5 text-ink-muted">
                  <li data-segment="in-sample"><span className="text-ink">Ranked on</span> (first part, in-sample):{" "}
                    {fmtUtcStamp(segments.inSample.start)} → {fmtUtcStamp(segments.inSample.end)}. {preview.objectiveText}</li>
                  <li data-segment="out-of-sample"><span className="text-ink">Checked on</span> (later part, out-of-sample; shown beside each setting, never used to rank):{" "}
                    {fmtUtcStamp(segments.outOfSample.start)} → {fmtUtcStamp(segments.outOfSample.end)}.</li>
                  <li data-segment="holdout"><span className="text-ink">Final holdout</span> (the last {holdoutPct} %, what a Backtest calls its validation window; opened once, for the top-ranked setting, when the search completes):{" "}
                    {fmtUtcStamp(segments.holdout.start)} → {fmtUtcStamp(segments.holdout.end)}.</li>
                </ul>
                {/*
                  R20-03: what the estimate counts. The candles per setting are
                  every timeframe the strategy reads (with warm-up), not just the
                  chart's bars; the total is that × the settings — evaluation
                  work, which the limit counts — not separate downloads.
                */}
                <details data-optimize-cost className="mt-1 text-ink-muted">
                  <summary className="cursor-pointer select-none">
                    Data and work: up to {preview.feedBarsPerRun.toLocaleString("en-US")} candles per setting, {preview.feedBarsTotal.toLocaleString("en-US")} in total over {preview.total.toLocaleString("en-US")} setting{preview.total === 1 ? "" : "s"}
                  </summary>
                  <div className="mt-1 space-y-1 text-xs">
                    <p>
                      Each setting simulates {preview.barsPerRun.toLocaleString("en-US")} {timeframe} chart bars, and reads every timeframe the strategy uses, warm-up before the start included:{" "}
                      {preview.feeds.map((f) => `${f.interval} ${f.bars.toLocaleString("en-US")}`).join(" · ")}
                      {" "}= {preview.feedBarsPerRun.toLocaleString("en-US")} candles.
                    </p>
                    <p>
                      Settings that read the same timeframes share those candles: they are read from the venue once and reused from
                      Trading Scene&rsquo;s candle store, and a computer of yours keeps the columns it was already sent. The total,{" "}
                      {preview.feedBarsTotal.toLocaleString("en-US")}, is the evaluation work (candles simulated over all settings) that the
                      search limit counts, not that many downloads.
                    </p>
                    {(preview.limits ?? limits) && <p data-search-limits>{searchLimitsSentence((preview.limits ?? limits)!)}</p>}
                  </div>
                </details>
              </>
            )}
          </div>

          {err && <Notice tone="error" role="alert">{err}</Notice>}
          <div>
            {several ? (
              <Button variant="primary" onClick={() => { if (body && !checkingMarkets && batch.length > 0) void runBatch(body, batch); }}
                // The preview is the first runnable market's; each market is checked by the server when its search starts.
                disabled={batchRunning || batch.length === 0 || !body || checkingMarkets || detail?.run.status === "running"}>
                {batchRunning ? "Running the markets…" : preview
                  ? `Test ${preview.total} setting${preview.total === 1 ? "" : "s"} on each of ${batch.length} market${batch.length === 1 ? "" : "s"}`
                  : `Test the settings on each of ${batch.length} market${batch.length === 1 ? "" : "s"}`}
              </Button>
            ) : (
            <Button variant="primary" onClick={() => { if (body && !checkingMarkets) void run(body); }}
              disabled={busy || batchRunning || checkingMarkets || !preview || previewError !== null || detail?.run.status === "running"}>
              {busy ? "Starting…" : preview ? `Test ${preview.total} setting${preview.total === 1 ? "" : "s"}` : "Test settings"}
            </Button>
            )}
            {checkingMarkets && <span role="status" data-optimize-checking-markets className="ml-2 text-sm text-ink-faint">
              Checking which markets this server can read…</span>}
          </div>
        </div>
      </Card>

      {batchRows && <SearchBatchResults rows={batchRows} running={batchRunning} onStop={stopTheBatch}
        onOpen={(id) => { setDetail(null); setRunId(id); }} onClear={() => { setBatchRows(null); forget(SEARCH_BATCH_KEY); }} />}

      {detail && <SearchResult detail={detail} busy={busy} onReplay={replay}
        currentPineRevision={detail.run.pine?.scriptId
          ? pineScripts.find((x) => x.id === detail.run.pine!.scriptId)?.revision ?? null : null}
        strategyName={detail.run.pine ? `Pine: ${detail.run.pine.name ?? "script"}`
          : strategies.find((s) => s.id === detail.run.strategyId)?.name ?? "this strategy"} onCancel={() => void cancel()} />}

      {!pineId && <RecipeSection strategyKey={strategyKey} onUse={applyRecipe}
        otherMarket={canonicalDisplayParts(symbol) && canonicalDisplayParts(symbol)!.venue !== "BINANCE" ? symbol : null} />}
    </div>
  );
}

function SearchResult({ detail, strategyName, onCancel, onReplay, busy, currentPineRevision = null }: {
  detail: OptimizationDetail; strategyName: string; onCancel: () => void; onReplay: (inputs: OptimizationInputs) => void;
  busy: boolean;
  /** The Pine script's revision as saved now, when this account's script list has it. */
  currentPineRevision?: string | null;
}) {
  const { run, progress, rows, caution, inputs, dataset, engine, applied, holdout } = detail;
  const metric = run.objective?.metric ?? "score";
  const active = progress.running + progress.waiting > 0;
  const keys = run.varied.map((v) => v.key);
  // PINEOPT-01: a Pine search's rows read by input title ("Slow length 5"), not the variable name.
  const labelOf = (k: string) => run.pine?.labels[k] ?? k;
  const pine = run.pine ?? null;
  const settingsText = (r: { settings: Record<string, OptimizationValue> }, sep: string) =>
    keys.map((k) => `${labelOf(k)} ${show(r.settings[k]!)}`).join(sep);
  return (
    <Card>
      <CardHeader
        title={`${strategyName} · ${marketLabel(run.symbol)} ${run.timeframe} — ${run.total} settings`}
        right={<StatusBadge status={run.status} />}
      />
      <div className="space-y-3 p-4">
        <div role="status" data-optimize-progress className="flex flex-wrap items-center gap-3 text-sm">
          {/*
            JOURNEYS-A: `finished` counts every ended setting, failed and
            cancelled included, so a search where nothing could be tested read
            "Tested 2 of 2 settings · 2 failed" under a full bar. The count and
            the bar are the settings that actually produced a result.
          */}
          <span>
            Tested {progress.done} of {progress.total} settings
            {progress.failed > 0 ? ` · ${progress.failed} failed` : ""}
            {progress.cancelled > 0 ? ` · ${progress.cancelled} cancelled` : ""}
            {progress.interrupted > 0 ? ` · ${progress.interrupted} interrupted` : ""}
          </span>
          <span aria-hidden="true" className="h-1.5 w-40 overflow-hidden rounded bg-border">
            <span className="block h-full bg-accent" style={{ width: `${(100 * progress.done) / Math.max(1, progress.total)}%` }} />
          </span>
          {active && run.status === "running" && (
            <Button variant="ghost" label="Cancel this search" onClick={onCancel}>Cancel</Button>
          )}
          {/* R22-06: how much of the space this search covers — the actual count against the possible and the ceiling. */}
          <span data-optimize-search-size className="text-xs text-ink-faint">
            {/* Planned, as recorded; what actually finished is the count beside it (review LOW: a cancelled search). */}
            {run.status === "done" ? "" : "planned: "}
            {run.sampled
              ? `${run.total.toLocaleString("en-US")} of ${run.gridSize.toLocaleString("en-US")} combinations, chosen at random${run.seed !== null ? ` (seed ${run.seed})` : ""}; limit ${run.budget.toLocaleString("en-US")}`
              : `all ${run.gridSize.toLocaleString("en-US")} combination${run.gridSize === 1 ? "" : "s"}; limit ${run.budget.toLocaleString("en-US")}`}
          </span>
          {!detail.activity && active && progress.finished === 0 && progress.running === 0 && (
            <span className="text-xs text-ink-faint">Waiting for the backtest worker.</span>
          )}
        </div>
        {/* OWNER17:CMP-08: the stage in words, last update, measured rate and the computers working on it. */}
        {detail.activity && <SearchActivityPanel activity={detail.activity} active={active} />}
        {run.status === "cancelled" && <p className="text-sm text-ink-muted">Cancelled. The settings that finished are kept and ranked below; the rest were not tested.</p>}
        {run.error && <p className="text-sm text-down">{run.error}</p>}

        <Notice tone="warn"><span data-optimize-caution>{caution}</span></Notice>
        <p className="text-xs text-ink-faint">{run.objectiveText}</p>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-sm tabular" aria-label="Tested settings, ranked">
            <thead>
              <tr className="text-xs text-ink-muted">
                <th className="px-2 py-1" />
                <th className="px-2 py-1" />
                <th colSpan={4} className="border-b border-border px-2 py-1 text-left font-medium"
                  data-help="In-sample: the first part of your dates. Settings are ranked on it alone.">First part · ranked on</th>
                <th colSpan={2} className="border-b border-l border-border px-2 py-1 text-left font-medium"
                  data-help="Out-of-sample: the later dates the ranking never looked at. A setting that only did well in the first part was probably lucky.">Later part · the check</th>
                <th className="px-2 py-1" />
              </tr>
              <tr className="border-b border-border text-left text-xs text-ink-muted">
                <th className="px-2 py-1 font-medium">Rank</th>
                <th className="px-2 py-1 font-medium">Settings</th>
                <th className="px-2 py-1 text-right font-medium">Net result</th>
                <th className="px-2 py-1 text-right font-medium">Worst drop</th>
                <th className="px-2 py-1 text-right font-medium">Trades</th>
                <th className="px-2 py-1 text-right font-medium">{METRIC_COLUMN[metric]}</th>
                <th className="border-l border-border px-2 py-1 text-right font-medium">Net result</th>
                <th className="px-2 py-1 text-right font-medium">Trades</th>
                <th className="px-2 py-1"><span className="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.backtestId} className="border-b border-border/50">
                  <td className="px-2 py-1 text-ink-faint">{r.rank ?? "—"}</td>
                  <td className="px-2 py-1">{settingsText(r, " · ")}</td>
                  <td className="px-2 py-1 text-right">{pct(r.inSample.netPct)}</td>
                  <td className="px-2 py-1 text-right">{r.inSample.worstDropPct === null ? "—" : `${r.inSample.worstDropPct.toFixed(1)} %`}</td>
                  <td className="px-2 py-1 text-right">
                    {r.inSample.trades ?? "—"}
                    {r.fewTrades && r.score !== null && (
                      <span className="ml-1 rounded bg-warn/20 px-1 text-[10px] text-ink"
                        title="Fewer than 30 trades: much of this result can be luck.">few trades</span>
                    )}
                  </td>
                  <td className="px-2 py-1 text-right">{r.infinite ? "∞" : r.score === null ? <span className="text-xs text-ink-faint">{r.unscored}</span> : r.score.toFixed(metric === "profitFactor" ? 2 : 1)}</td>
                  <td className="border-l border-border px-2 py-1 text-right">{pct(r.outOfSample.netPct)}</td>
                  <td className="px-2 py-1 text-right">{r.outOfSample.trades ?? "—"}</td>
                  <td className="whitespace-nowrap px-2 py-1 text-right">
                    {pine?.scriptId && r.inSample.netPct !== null && isInterval(run.timeframe) && (<>
                      {/* accent-is-meaning: links into the Pine editor with exactly these input values */}
                      <Link className="text-accent underline-offset-2 hover:underline" data-pine-apply
                        href={pineApplyHref({ scriptId: pine.scriptId, symbol: run.symbol, interval: run.timeframe,
                          params: { ...(detail.inputs?.config.baseParams ?? {}), ...r.settings } as Record<string, OptimizationValue> })}
                        aria-label={`Apply ${settingsText(r, ", ")} to the script`}>Apply to script</Link>
                      {" · "}
                      <Link className="text-accent underline-offset-2 hover:underline" data-pine-backtest
                        href={pineApplyHref({ scriptId: pine.scriptId, symbol: run.symbol, interval: run.timeframe, run: true,
                          // The search's dates and the properties it sent, not the chart's (review L6).
                          window: { startTime: run.startTime, endTime: run.endTime },
                          settings: pineRunSettings(pine.settings as Record<string, unknown>),
                          params: { ...(detail.inputs?.config.baseParams ?? {}), ...r.settings } as Record<string, OptimizationValue> })}
                        aria-label={`Backtest ${settingsText(r, ", ")} on the chart`}>Backtest these</Link>
                    </>)}
                    {/* R22-06: a Pine setting's result is a stored run too — its full report, as recorded. */}
                    {pine && r.inSample.netPct !== null && (<>
                      {pine.scriptId && isInterval(run.timeframe) && " · "}
                      {/* accent-is-meaning: a link to this row's stored run in the shared report */}
                      <Link className="text-accent underline-offset-2 hover:underline" data-pine-open href={`/research/${r.backtestId}`}
                        aria-label={`Open the report for ${settingsText(r, ", ")}`}>Open</Link>
                    </>)}
                    {!pine && r.inSample.netPct !== null && (<>
                      {/* accent-is-meaning: links to this row's run and to the prefilled Backtest form */}
                      <Link className="text-accent underline-offset-2 hover:underline" href={`/research/${r.backtestId}`}>Open</Link>
                      {" · "}
                      {/* Apply: the Backtest form, prefilled with exactly these settings, to try them on other dates. */}
                      <Link className="text-accent underline-offset-2 hover:underline" href={`/research?from=${encodeURIComponent(r.backtestId)}`}
                        aria-label={`Backtest settings ${settingsText(r, ", ")}`}>Backtest these</Link>
                    </>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {holdout && <p data-optimize-holdout className="text-sm text-ink"
          data-help="The holdout: the last part of your dates, kept out of the search and scored once, for rank 1 only.">
          Final check for rank 1 · {pct(holdout.netPct)} · {holdout.trades ?? "—"} trades
          {/* R22-06: the selected setting's stored run, in the shared report (its validation window is this holdout). */}
          {/* accent-is-meaning: a link to that run's report, not a selection state */}
          {holdout.backtestId && <>{" · "}<Link className="text-accent underline-offset-2 hover:underline" data-optimize-holdout-open
            href={`/research/${holdout.backtestId}`}
            title="Rank 1's whole-window run; this final check is its validation window">Open its full run</Link></>}
        </p>}
        {dataset?.warning && <Notice tone="warn"><span data-optimize-dataset-warning>{dataset.warning}</span></Notice>}
        {engine?.warning && <Notice tone="warn">{engine.warning}</Notice>}
        {applied?.covered && <p className="text-xs text-ink-faint">
          Covered {fmtDate(applied.covered.startMs)} → {fmtDate(applied.covered.endMs)}
          {applied.split && ` · first part to ${fmtDate(applied.split.inSample.endMs)}`
            + ` · final check from ${fmtDate(applied.split.holdout.startMs)}`}.
        </p>}
        {inputs && (
          <p data-optimize-inputs className="text-xs text-ink-faint">
            Recorded inputs · {marketLabel(inputs.dataset.symbol)} ({inputs.dataset.provider}) {inputs.dataset.timeframe},{" "}
            {fmtDate(inputs.dataset.startMs)} → {fmtDate(inputs.dataset.endMs)}
            {" "}· engine {inputs.engine.version} ({inputs.engine.fingerprint.replace(/^native:/, "").slice(0, 12)})
            {" "}· settings {inputs.configDigest.slice(0, 12)}
            {dataset?.fingerprint ? ` · chart candles ${dataset.fingerprint.slice(0, 12)} (${dataset.recorded} recorded)` : ""}
            {run.seed !== null ? ` · sample seed ${run.seed}` : ""}.
          </p>
        )}
        {inputs && !active && run.status !== "running" && (pine ? (<>
          {/* REVIEW-PINEOPT-01 L1: a Pine re-run reads the script as saved now, not the frozen copy. */}
          {pine.revision && currentPineRevision && currentPineRevision !== pine.revision && (
            <Notice tone="warn"><span data-optimize-pine-edited>
              {pine.name ?? "This script"} was edited after this search, so running it again uses the edited script
              and its numbers can differ from these.
            </span></Notice>
          )}
          <Button disabled={busy} onClick={() => onReplay(inputs)}>Run again on the script as saved now</Button>
        </>) : (
          <Button disabled={busy} onClick={() => onReplay(inputs)}>Run again with recorded inputs</Button>
        ))}
      </div>
    </Card>
  );
}

// ── Advanced research recipes (the Research service's fixed GA trees) ──────

/** R20-03: the recipe section's address; `#research-recipes` opens it (the Backtest tab links here). */
export const RECIPES_ANCHOR = "research-recipes";

const EFFORTS = [["quick", "Quick"], ["standard", "Standard"], ["thorough", "Thorough"]] as const;
const KIND_LABEL: Record<ResearchRecipeKind, string> = {
  search: "Search", "walk-forward": "Walk-forward", holdout: "Holdout", replay: "Replay",
};
const COMPUTER_USE: readonly (readonly [ResearchComputerUse, string])[] = [
  ["low", "Low"], ["balanced", "Balanced"], ["maximum", "Maximum"],
];
const plural = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

function minutesSince(iso: string | null): number | null {
  return iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000)) : null;
}

/** What the Research service measured for a running recipe; nothing is estimated. */
function measuredProgress(run: ResearchRecipeRun): string {
  const done = run.progress?.completed ?? null;
  const total = run.progress?.total ?? null;
  const parts: string[] = [];
  if (done !== null) parts.push(total !== null && total > 0 ? `${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} done` : `${done.toLocaleString("en-US")} done`);
  const at = [run.current?.symbol ? displayTicker(run.current.symbol) : null, run.current?.fold ? `fold ${run.current.fold}` : null].filter(Boolean);
  if (at.length > 0) parts.push(`now on ${at.join(", ")}`);
  if (run.workers) parts.push(plural(run.workers, "worker"));
  return parts.length > 0 ? `${parts.join("; ")}. ` : "";
}

export function RecipeSection({ strategyKey, onUse, otherMarket = null }: {
  strategyKey: string;
  /**
   * RESFIN-01: the market chosen in the form above when it is not a Binance
   * pair. A search (or walk-forward) recipe can run on it too: the Research
   * service reads it through the Platform's own market data (RESPY-01) and
   * checks it itself. A holdout or replay re-tests settings found on Binance
   * pairs, so it is not offered there.
   */
  otherMarket?: string | null;
  /** Fill the "Find better settings" form from this recipe (a preset; nothing runs). */
  onUse?: (recipe: ResearchRecipe, picked: readonly string[]) => void;
}) {
  const [state, setState] = useState<
    { strategies: ResearchRecipeStrategy[]; resources: ResearchResources | null; helpers: ResearchHelpers | null; controller: string | null;
      runsOn: string | null } | { unavailable: string } | null
  >(null);
  const [treeId, setTreeId] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [effort, setEffort] = useState<"quick" | "standard" | "thorough">("quick");
  // R25: a walk-forward's training budget: "" = the recipe's own; else a smaller named one.
  const [wfBudget, setWfBudget] = useState<"" | "quick" | "standard" | "thorough">("");
  const [use, setUse] = useState<ResearchComputerUse | "">("");
  const [folds, setFolds] = useState<string[]>([]);
  const [topN, setTopN] = useState("");
  const [runs, setRuns] = useState<ResearchRecipeRun[]>([]);
  /*
   * OWNER17:RES-02 / CMP-08 L6: the recipe run shown here is named in the
   * address (`?recipeRun=`), so Reopen from the run history, a reload or a
   * copied link opens that run's own progress and results.
   */
  const [mine, setMine] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const id = new URL(window.location.href).searchParams.get("recipeRun");
    return id && /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/.test(id) ? id : null;
  });
  const [fromRun, setFromRun] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const asked = useRef(false);
  const [open, setOpen] = useState(() => mine !== null
    || (typeof window !== "undefined" && window.location.hash === `#${RECIPES_ANCHOR}`));
  useEffect(() => {
    if (window.location.hash === `#${RECIPES_ANCHOR}`) document.getElementById(RECIPES_ANCHOR)?.scrollIntoView?.({ block: "start" });
  }, []);
  useEffect(() => {
    if (!mine) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("recipeRun") === mine) return;
    url.searchParams.set("tab", "optimize");
    url.searchParams.set("recipeRun", mine);
    window.history.replaceState(window.history.state, "", url.toString());
  }, [mine]);

  useEffect(() => {
    if (!open || asked.current) return;
    asked.current = true;
    researchApi.recipes()
      .then((r) => setState({ strategies: r.strategies, resources: r.resources ?? null, helpers: r.helpers ?? null, controller: r.controller || null,
        runsOn: r.runsOn ? `${r.runsOn.sentence}${r.runsOn.computers?.length ? ` Offered by: ${r.runsOn.computers.map((c) => c.name).join(", ")}.` : ""}` : null }))
      .catch((e) => setState({ unavailable: e instanceof ApiError && (e.status === 503 || e.status === 409)
        ? e.detail : describeAction(e, "reach the Research service").headline }));
    researchApi.recipeRuns().then((r) => setRuns(r.runs)).catch(() => {});
  }, [open]);

  const loaded = state && "strategies" in state ? state : null;
  const entry = loaded ? loaded.strategies.find((s) => s.key === strategyKey) ?? null : null;
  const recipe: ResearchRecipe | null = entry?.recipes.find((r) => r.treeId === treeId) ?? entry?.recipes[0] ?? null;
  // Older servers listed searches only and sent no kind.
  const kind: ResearchRecipeKind = recipe?.kind ?? "search";
  const takesMarkets = recipe?.takesMarkets ?? kind === "search";
  const extra = otherMarket && takesMarkets && recipe && !recipe.symbols.includes(otherMarket) ? otherMarket : null;
  /**
   * CMP-01b: a holdout or replay reads saved Binance prices only. A symbol
   * the server holds none for is not offered (the server says why); an older
   * server or a failed check leaves every symbol as before.
   */
  const saved = recipe?.history ?? null;
  /*
   * RES-02: a holdout or replay of this account's own results re-tests one of
   * its own finished searches; the symbols offered are that search's.
   */
  const own = recipe?.retestsOwn ?? null;
  const ownRuns = own?.runs ?? [];
  const source = ownRuns.find((r) => r.id === fromRun) ?? ownRuns[0] ?? null;
  const offered = own ? source?.symbols ?? [] : recipe?.symbols ?? [];
  const savedOf = (s: string) => saved?.symbols.find((h) => h.symbol === s) ?? null;
  const unsaved = (s: string) => savedOf(s)?.bars === 0;
  useEffect(() => {
    if (!recipe) return;
    setTreeId(recipe.treeId);
    const list = recipe.retestsOwn ? recipe.retestsOwn.runs[0]?.symbols ?? [] : recipe.symbols;
    const runnable = list.filter((s) => !(recipe.history?.symbols.find((h) => h.symbol === s)?.bars === 0));
    setPicked((p) => (p.length > 0 && p.every((s) => runnable.includes(s)) ? p : runnable.slice(0, 1)));
    setFolds(recipe.folds ?? []);
    setWfBudget("");
    setTopN(recipe.topN ? String(recipe.topN) : "");
    setFromRun(recipe.retestsOwn?.runs[0]?.id ?? "");
  }, [recipe?.treeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = runs.find((r) => r.id === mine) ?? null;
  const live = current !== null && ["created", "launching", "starting", "running", "stop_requested"].includes(current.state);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { researchApi.recipeRuns().then((r) => setRuns(r.runs)).catch(() => {}); }, 10_000);
    return () => clearInterval(t);
  }, [live]);

  const topNValue = Number(topN);
  const topNValid = kind === "search" || kind === "walk-forward"
    || (Number.isInteger(topNValue) && topNValue >= 1 && (!recipe?.topN || topNValue <= recipe.topN));
  // Only what is on screen is sent: a market chosen above never rides along to a Binance-only replay.
  const chosen = recipe ? picked.filter((s) => (offered.includes(s) && !unsaved(s)) || s === extra) : [];
  const ready = chosen.length > 0 && !live && topNValid && (!own || source !== null)
    && (kind !== "walk-forward" || (recipe?.folds ?? []).length === 0 || folds.length > 0);

  const start = async () => {
    if (!recipe) return;
    setErr(null);
    const body: ResearchRecipeStart = { treeId: recipe.treeId, symbols: chosen };
    if (kind === "search") body.effort = effort;
    if (kind === "walk-forward" && wfBudget) body.effort = wfBudget;
    if (kind === "walk-forward" && (recipe.folds ?? []).some((f) => !folds.includes(f))) body.folds = folds;
    if ((kind === "holdout" || kind === "replay") && recipe.topN && topNValue !== recipe.topN) body.topN = topNValue;
    if (use) body.workers = use;
    if (own && source) body.fromRun = source.id;
    try {
      const r = await researchApi.startRecipe(body);
      setMine(r.run.id);
      setRuns((await researchApi.recipeRuns()).runs);
    } catch (e) { setErr(e instanceof ApiError ? e.detail : describeAction(e, "start the recipe").headline); }
  };
  const stop = async () => {
    if (!mine) return;
    try { await researchApi.stopRecipe(mine); setRuns((await researchApi.recipeRuns()).runs); }
    catch (e) { setErr(e instanceof ApiError ? e.detail : describeAction(e, "stop the recipe").headline); }
  };

  // CMP-01b F2: dates the recipe does not report are said to be unreported, never guessed.
  const dateText = (r: ResearchRecipe) => {
    if (!r.dates.start && !r.dates.end) return "set by the recipe; the Research service does not report them";
    const s = r.dates.start ? fmtDate(r.dates.start) : "a start date set by the recipe and not reported";
    const e = r.dates.end === "now" ? "today" : r.dates.end ? fmtDate(r.dates.end) : "an end date set by the recipe and not reported";
    const split = r.dates.split ? `; the part after ${fmtDate(r.dates.split)} is kept for the check (out-of-sample)` : "";
    // A replay's date is the reverse of a search split: from it on is where the saved settings were chosen.
    const chosenFrom = r.dates.selectedFrom
      ? `; only the part before ${fmtDate(r.dates.selectedFrom)} is out-of-sample, from ${fmtDate(r.dates.selectedFrom)} on is the period these settings were chosen on (in-sample)`
      : "";
    return `${s} → ${e}${split}${chosenFrom}`;
  };
  const noneSaved = saved !== null && saved.symbols.length > 0 && saved.symbols.every((h) => h.bars === 0);
  const names = chosen.map((s) => (s === otherMarket ? marketLabel(s) : displayTicker(s))).join(", ") || "no symbol";
  const workersText = (() => {
    const resources = loaded?.resources ?? null;
    if (use && resources) return `${plural(resources.profiles[use], "worker")} on this computer (${use === "low" ? "Low" : use === "balanced" ? "Balanced" : "Maximum"})`;
    return recipe?.defaultWorkers ? `the recipe's own ${plural(recipe.defaultWorkers, "worker")}` : "the recipe's own worker count";
  })();
  // RES-02: where this account's results go — its own, or this installation's leaderboards.
  const ownResults = recipe?.resultsScope === "run";
  const keptAs = ownResults ? " Its results are kept as yours only, never ranked against anyone." : "";
  const review = !recipe ? "" : (kind === "search"
    ? `${recipe.effort[effort]} settings per symbol will be tested on ${names}, ${recipe.timeframe}, on this recipe’s fixed dates (${dateText(recipe)}), with ${workersText}. `
      + (ownResults ? "This is a fresh search of its own." : `Earlier runs of this recipe are included in the ranking${recipe.earlierSettings !== null ? ` (${recipe.earlierSettings.toLocaleString("en-US")} earlier settings)` : ""}.`)
    : kind === "walk-forward"
      ? `Walk-forward on ${names}, ${recipe.timeframe}: ${folds.length} of ${(recipe.folds ?? []).length} folds, each trained on earlier data and checked on the data after it, `
        + `${wfBudget ? `${recipe.effort[wfBudget].toLocaleString("en-US")} settings per symbol per fold (smaller than the recipe’s own${recipe.ownBudget ? ` ${recipe.ownBudget.toLocaleString("en-US")}` : ""})`
          : recipe.ownBudget ? `${recipe.ownBudget.toLocaleString("en-US")} settings per symbol per fold (the recipe’s own budget)` : "the recipe’s own budget"}, with ${workersText}.`
      : `${KIND_LABEL[kind]} on ${names}, ${recipe.timeframe}: re-tests up to ${topNValid ? topNValue.toLocaleString("en-US") : "?"} ${own ? "of the settings your search found" : "saved settings"} per symbol over this recipe’s fixed dates (${dateText(recipe)}), with ${workersText}.`) + keptAs;

  return (
    <Card>
      <details id={RECIPES_ANCHOR} open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary className="cursor-pointer select-none px-4 py-3 text-sm font-medium text-ink">
          Advanced research recipes
          <span className="ml-2 text-xs font-normal text-ink-faint">search, walk-forward, holdout and replay recipes run by the Research service</span>
        </summary>
        <div className="space-y-3 border-t border-border p-4 text-sm">
          {!state ? <p role="status" className="text-ink-faint">Asking the Research service…</p>
            : "unavailable" in state ? (<>
              <p role="status" data-recipes-unavailable className="text-ink-muted">{state.unavailable}</p>
              <p className="text-xs text-ink-faint">
                Recipes start here and run on the Research service. To start it, open a terminal in the Research checkout
                on the computer that runs it and run <code>python3 -m backtester</code>; nothing on this page starts a service or a download.
              </p>
            </>)
            : !entry || entry.recipes.length === 0 ? (
              <p role="status" data-no-recipe className="text-ink-muted">
                {entry?.unavailable ?? "No research recipe exists for this strategy yet."}
              </p>
            ) : recipe && (
              <>
                <p className="text-ink-muted">
                  A recipe tests fixed lists of values over fixed dates; you start it, follow it and read its results here.
                  Changing a recipe&apos;s dates or ranges is done in the Research service itself.
                </p>
                {loaded?.runsOn && <p data-recipes-on-computers className="text-xs text-ink-muted">{loaded.runsOn}</p>}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="Recipe">
                    <Select aria-label="Recipe" value={recipe.treeId} onChange={(e) => setTreeId(e.target.value)}>
                      {entry.recipes.map((r) => (
                        <option key={r.treeId} value={r.treeId}>
                          {KIND_LABEL[r.kind ?? "search"]} · {r.timeframe} — {r.label}{r.origin === "custom" ? " (custom)" : ""}{r.status !== "current" ? ` (${r.status})` : ""}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  {kind === "search" && (
                    <Field label="Effort">
                      <Select aria-label="Effort" value={effort} onChange={(e) => setEffort(e.target.value as typeof effort)}>
                        {EFFORTS.map(([k, label]) => (
                          <option key={k} value={k}>{label} ({recipe.effort[k]} settings per symbol)</option>
                        ))}
                      </Select>
                    </Field>
                  )}
                  {kind === "walk-forward" && typeof recipe.ownBudget === "number" && (
                    <Field label="Training budget">
                      <Select aria-label="Training budget" value={wfBudget} onChange={(e) => setWfBudget(e.target.value as typeof wfBudget)}>
                        <option value="">Recipe&rsquo;s own ({(recipe.ownBudget as number).toLocaleString("en-US")} settings per symbol per fold)</option>
                        {EFFORTS.filter(([k]) => recipe.effort[k] < (recipe.ownBudget as number)).map(([k, label]) => (
                          <option key={k} value={k}>{label} ({recipe.effort[k].toLocaleString("en-US")} per symbol per fold: shorter, less searched)</option>
                        ))}
                      </Select>
                    </Field>
                  )}
                  {own && (
                    <Field label="Your search to re-test">
                      {ownRuns.length > 0 ? (
                        <Select aria-label="Your search to re-test" value={source?.id ?? ""} onChange={(e) => {
                          setFromRun(e.target.value);
                          setPicked((ownRuns.find((r) => r.id === e.target.value)?.symbols ?? []).slice(0, 1));
                        }}>
                          {ownRuns.map((r) => (
                            <option key={r.id} value={r.id}>{r.name ?? r.id} · {fmtDate(r.createdAt)}</option>
                          ))}
                        </Select>
                      ) : (
                        <span data-recipe-no-own-search className="text-xs text-ink-muted">
                          A {KIND_LABEL[kind].toLowerCase()} re-tests settings a search found. Run the {own.sourceTree} search
                          recipe first; once it finishes it is offered here.
                        </span>
                      )}
                    </Field>
                  )}
                  {(kind === "holdout" || kind === "replay") && (
                    <Field label="Saved settings to re-test per symbol" help={recipe.topN ? `1 to ${recipe.topN} (the recipe's own)` : undefined}>
                      <TextInput aria-label="Saved settings to re-test per symbol" type="number" min={1} max={recipe.topN ?? undefined} step={1}
                        value={topN} onChange={(e) => setTopN(e.target.value)} />
                    </Field>
                  )}
                  <Field label="Computer use">
                    {loaded?.resources ? (
                      <Select aria-label="Computer use" value={use} onChange={(e) => setUse(e.target.value as typeof use)}>
                        <option value="">Recipe default{recipe.defaultWorkers ? ` (${plural(recipe.defaultWorkers, "worker")})` : ""}</option>
                        {COMPUTER_USE.map(([k, label]) => (
                          <option key={k} value={k}>{label} ({plural(loaded.resources!.profiles[k], "worker")})</option>
                        ))}
                      </Select>
                    ) : (
                      <span data-computer-use-fixed className="text-xs text-ink-muted">
                        The Research service states no computer limits, so the recipe&rsquo;s own worker count is used.
                      </span>
                    )}
                  </Field>
                </div>
                {kind === "walk-forward" && (recipe.folds ?? []).length > 0 && (
                  <fieldset>
                    <legend className="mb-1 text-xs text-ink-muted">Folds (training on earlier data, checked on the data after it)</legend>
                    <div className="flex flex-wrap gap-3">
                      {(recipe.folds ?? []).map((f) => (
                        <label key={f} className="flex items-center gap-1 text-xs max-sm:min-h-[44px] max-sm:gap-2">
                          <input type="checkbox" checked={folds.includes(f)}
                            onChange={(e) => setFolds((p) => e.target.checked ? [...p, f] : p.filter((x) => x !== f))} />
                          {f}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                )}
                <fieldset>
                  <legend className="mb-1 text-xs text-ink-muted">{own ? "Symbols (the ones your search ran on)" : <>Symbols (this recipe&rsquo;s list)</>}</legend>
                  <div className="flex flex-wrap gap-3">
                    {[...offered, ...(extra ? [extra] : [])].map((s) => (
                      <label key={s} className={`flex items-center gap-1 text-xs max-sm:min-h-[44px] max-sm:gap-2${unsaved(s) ? " text-ink-faint" : ""}`}>
                        <input type="checkbox" checked={picked.includes(s) && !unsaved(s)} disabled={unsaved(s)}
                          onChange={(e) => setPicked((p) => e.target.checked ? [...p, s] : p.filter((x) => x !== s))} />
                        {s === otherMarket ? `${marketLabel(s)} (the market chosen above)` : displayTicker(s)}
                        {unsaved(s) && " (no saved prices here)"}
                      </label>
                    ))}
                  </div>
                  {otherMarket && !takesMarkets && (
                    <p data-recipe-binance-only className="mt-1 text-xs text-ink-muted">
                      A {KIND_LABEL[kind].toLowerCase()} re-tests settings found on Binance pairs, so {marketLabel(otherMarket)} is not offered here.
                    </p>
                  )}
                </fieldset>
                {(kind === "holdout" || kind === "replay") && (
                  <div data-recipe-history className="space-y-1 text-xs text-ink-muted">
                    {saved ? (
                      <>
                        <p>
                          {saved.source}{" "}
                          {chosen.map((s) => {
                            const h = savedOf(s);
                            return h && h.bars > 0
                              ? `${displayTicker(s)}: saved ${fmtDate(h.first)} → ${fmtDate(h.last)} (${plural(h.bars, `${saved.interval} bar`)}).`
                              : null;
                          }).filter(Boolean).join(" ")}
                        </p>
                        {saved.missing && <p data-recipe-history-missing role="note">{saved.missing}</p>}
                      </>
                    ) : (
                      <p>
                        A {KIND_LABEL[kind].toLowerCase()} reads saved Binance prices only and never downloads them; this server could not
                        say which it holds, so a symbol without them is refused when you run it.
                      </p>
                    )}
                  </div>
                )}
                <p data-recipe-review className="rounded-md border border-border px-3 py-2">{review}</p>
                {loaded?.helpers && (
                  <p data-recipe-helpers className="text-xs text-ink-muted">
                    Other computers: {loaded.helpers.paired === 0 ? "none paired" : `${loaded.helpers.paired} paired, ${loaded.helpers.online} online`}.{" "}
                    {loaded.helpers.reason}
                  </p>
                )}
                {err && <Notice tone="error" role="alert">{err}</Notice>}
                <div className="flex flex-wrap items-center gap-3">
                  {/* CMP-01b: nothing saved for any symbol — the sentence above says why; no Run that fails later. */}
                  {!noneSaved && <Button onClick={() => void start()} disabled={!ready}>Run recipe</Button>}
                  {/* Only a search fills the form above and has a leaderboard here. */}
                  {kind === "search" && (
                    <>
                      {onUse && (
                        <Button variant="ghost" label={`Use the recipe ${recipe.label} in the form above`}
                          onClick={() => onUse(recipe, picked)}>Use in the form above</Button>
                      )}
                      {!ownResults && (
                        /* accent-is-meaning: a link to this recipe's leaderboard, not a selection state */
                        <Link className="text-accent underline-offset-2 hover:underline" href={`/research?tab=results&tree=${encodeURIComponent(recipe.treeId)}`}>
                          This recipe&rsquo;s leaderboard →
                        </Link>
                      )}
                    </>
                  )}
                </div>
                {current && (
                  <p role="status" data-recipe-progress className="text-ink">
                    {live
                      ? current.state === "created"
                        ? current.waiting
                          ? `${current.waiting}${current.computer ? ` “${current.computer}” was last seen ${current.computerLastSeenAt ? fmtAgo(current.computerLastSeenAt) : "never"}.` : ""} `
                          : "Waiting — another research run is using this computer; this one starts after it. "
                        : `Running${current.computer ? ` on your computer “${current.computer}”` : ""} — ${measuredProgress(current)}Started ${minutesSince(current.startedAt ?? current.createdAt) ?? 0} min ago. `
                      : `Ended: ${current.state}${current.stopReason ? ` (${current.stopReason})` : ""}. ${current.note ? `${current.note} ` : ""}${current.resultsScope === "run" ? "" : (current.kind ?? kind) === "search" ? "What it wrote is in the leaderboard. " : "What it wrote is kept in the Research service's own records (shown on its technical monitor below). "}`}
                    {live && <Button variant="ghost" label="Stop this recipe run" onClick={() => void stop()}>Stop</Button>}
                  </p>
                )}
              </>
            )}
          {/* RES-02: the account's own recipe runs, each reopened with its own progress and results. */}
          {state && "strategies" in state && runs.length > 0 && (
            <div data-recipe-runs className="space-y-1 border-t border-border pt-3">
              <p className="text-xs text-ink-muted">Your recipe runs</p>
              <ul className="space-y-1 text-xs">
                {runs.slice(0, 8).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2">
                    <span>{r.name ?? r.treeId ?? r.id}</span>
                    <span className="text-ink-faint">{fmtDate(r.createdAt)} · {r.state}</span>
                    {r.id !== mine && (
                      <Button variant="ghost" label={`Show ${r.name ?? r.id}`} onClick={() => setMine(r.id)}>Show</Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {mine && (
            <div data-recipe-run-open className="space-y-2 border-t border-border pt-3">
              {!current && <p className="text-xs text-ink-muted">Recipe run {mine}</p>}
              <RecipeRunResults key={mine} runId={mine} />
            </div>
          )}
          {loaded?.controller && (
            <p data-technical-monitor className="text-xs text-ink-faint">
              Optional diagnostic:{" "}
              {/* accent-is-meaning: a link's colour; nothing is "selected". */}
              <a className="text-accent underline" href={loaded.controller} target="_blank" rel="noreferrer">Research service technical monitor</a>
              {" "}(the same runs and telemetry; it opens only in a browser on the computer that runs the service, and no recipe needs it).
            </p>
          )}
        </div>
      </details>
    </Card>
  );
}
