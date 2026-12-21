"use client";
import { useEffect, useId, useRef, useState } from "react";
import { Card, CardHeader, Button, Field, TextInput, Select, Notice } from "@/components/ui";
import { ParamForm } from "@/components/ParamForm";
import { ApiError, api, isBuiltinScript, type PineScript } from "@/lib/api";
import { describeAction, said, type FailureCopy } from "@/lib/errorCopy";
import { ENGINE_ORDER_SIZE, defaultParamsFor } from "@/lib/paramSchema";
import {
  DEFAULT_VALIDATION_FRACTION, RUN_LIMITS, VALIDATION_FRACTIONS, orderSizeHint, runFormProblem, runSymbolLabel, strategyFor,
} from "@/lib/backtestFigures";
import { INTERVAL_VALUES, type Backtest, type Interval, type Strategy, type StrategyParams, type SymbolInfo } from "@/lib/types";
import { researchAssumptions } from "@/lib/workstation";
import { MarketDataNotice } from "@/components/research/MarketDataNotice";
import { MarketPicker, useResearchMarketsRead } from "@/components/research/MarketPicker";
import { MarketList, useSearchLimits } from "@/components/research/MarketList";
import { amountCurrency, chargedFee, marketNote, marketRefusal } from "@/lib/researchMarkets";
import { mixedCurrencyNote, refusalText, stopsBatch, type BacktestBatchRow } from "@/lib/marketBatch";

const INTERVALS = INTERVAL_VALUES;

/**
 * The engine's default when a request states none — `backend/src/api/routes/backtests.ts`.
 * The commission has no form default (RESBT-01 review F4): unless the reader
 * types one, the server charges the chosen venue's own default fee.
 */
const DEFAULT_SLIPPAGE_TICKS = 2;

/**
 * R23 D4: one labelled group of the form. A fieldset with its legend, so the
 * groups read the same to a screen reader as they look; the fields inside are
 * unchanged (labels, defaults and semantics).
 */
function Group({ title, children, className = "" }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <fieldset className={`min-w-0 ${className}`}>
      {/* R25 (pages review F1): the groups stay fieldsets for a screen reader; visually the fields are one row, no micro-label. */}
      <legend className="sr-only">{title}</legend>
      {children}
    </fieldset>
  );
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
}

export function BacktestForm({
  symbols, strategies, onQueued, onQueuedBatch, preset = null,
}: {
  symbols: SymbolInfo[];
  /** Every strategy the engine can actually run, from its own registry. */
  strategies: Strategy[];
  onQueued: (id: string) => void;
  /**
   * BATCH-01: the same run queued on several markets, one ordinary backtest
   * each; a market that was refused carries the refusal instead of a run.
   * Without it the form offers one market only.
   */
  onQueuedBatch?: (rows: BacktestBatchRow[], summary: string) => void;
  /**
   * A finished (or failed) run whose settings fill the form — "Edit and
   * re-run" on a result page. The caller remounts the form when it changes.
   */
  preset?: Backtest | null;
}) {
  /*
   * The strategy was hard-coded to `ma_rr_v9`, and that strategy's shipped
   * defaults take no trade in any market over any window: `signals.ts` builds
   * `frameworkLongOk = priActive && priFired && fltPass`, and `priActive` only
   * becomes true when a signal family is both enabled and marked primary — all
   * six default to neither. So this page's primary action returned an
   * unexplained "0 trades" out of the box, every time, while two other
   * registered strategies trade with their defaults and could not be reached
   * from here at all.
   */
  const [strategyKey, setStrategyKey] = useState(
    (preset && strategyFor(preset, strategies)?.key) ?? "ma_rr_v9");
  const [symbol, setSymbol] = useState(preset?.symbol ?? symbols[0]?.symbol ?? "SOLUSDT");
  const [timeframe, setTimeframe] = useState<Interval>(preset?.timeframe ?? "5m");
  const [start, setStart] = useState(preset ? preset.startTime.slice(0, 10) : isoDaysAgo(30));
  const [end, setEnd] = useState(preset ? preset.endTime.slice(0, 10) : isoDaysAgo(0));
  const [capital, setCapital] = useState(preset?.initialCapital ?? 1000);
  const [commissionPct, setCommissionPct] = useState(preset?.commissionPct ?? Number.NaN);
  /** A preset's commission, or one the reader typed, is sent; otherwise the venue's default applies. */
  const [feeEdited, setFeeEdited] = useState(Boolean(preset));
  const [slippageTicks, setSlippageTicks] = useState(preset?.slippageTicks ?? DEFAULT_SLIPPAGE_TICKS);
  /*
   * How much of the range is the validation window. The API has accepted
   * `holdoutFraction` all along and nothing on this page could set it, so
   * every quick run was silently cut at the engine's 20 %.
   */
  const [validation, setValidation] = useState(preset?.holdoutFraction ?? DEFAULT_VALIDATION_FRACTION);
  // A preset carries the run's own parameter snapshot, keys the form does not
  // render included; they ride through to the request untouched.
  const [params, setParams] = useState<StrategyParams>(
    preset ? { ...preset.params } : defaultParamsFor((preset && strategyFor(preset, strategies)?.key) ?? "ma_rr_v9"));
  const [sizingMode, setSizingMode] = useState<"cash" | "equity">(
    Number((preset?.params ?? defaultParamsFor("ma_rr_v9")).qty_pct_equity ?? 0) > 0 ? "equity" : "cash");
  const [busy, setBusy] = useState(false);
  /** R24 F: the capital and execution fields are open from the start only on a re-run preset. */
  const [execOpen, setExecOpen] = useState(preset !== null);
  /*
   * R24 E: the Pine strategies (built-in and the account's own) are listed
   * here too, under their own heading. A stored Pine run is made by Optimize
   * (a settings search over the saved script) or on the chart's tester, so
   * choosing one says where it runs instead of queuing a request this form
   * cannot make.
   */
  const [pineStrategies, setPineStrategies] = useState<PineScript[]>([]);
  const [pinePick, setPinePick] = useState<PineScript | null>(null);
  useEffect(() => {
    let live = true;
    api.listPineScripts().then((all) => { if (live) setPineStrategies(all.filter((x) => x.kind === "strategy")); })
      .catch(() => { /* the engine's strategies still run; Pine ones are listed when the library answers */ });
    return () => { live = false; };
  }, []);
  const [err, setErr] = useState<FailureCopy | null>(null);
  /*
   * RESBT-01: the markets this server can read, and its default. On a server
   * Binance refuses (HTTP 451) the form starts on a reachable venue instead,
   * unless a preset or the reader has already chosen. Changing the market
   * returns the commission to that venue's default (review F4: sent only when
   * the reader typed one, so the server applies the venue's own fee even when
   * this list never answers), and the field says what will be charged.
   */
  const { markets, failed: marketsFailed } = useResearchMarketsRead();
  /** OWNER17:CMP-04: this account's own batch limit (the default until the server says). */
  const batchLimit = useSearchLimits()?.batchMarkets;
  const [marketChosen, setMarketChosen] = useState(Boolean(preset));
  /*
   * Until the server has said which market it can read, the form still holds
   * its built-in default (a Binance pair). Run waits for that answer, or for
   * the question to fail: a quick click queued SOLUSDT on a server Binance
   * refuses, and the run ended "Binance 451" (J-RESEARCH, lkg-12 candidate).
   */
  const marketPending = !marketChosen && markets === null && !marketsFailed;
  const chooseMarket = (next: string) => {
    setMarketChosen(true);
    setSymbol(next);
    setFeeEdited(false);
  };
  useEffect(() => {
    if (marketChosen || !markets?.defaultMarket) return;
    setSymbol(markets.defaultMarket.symbol);
    // Once: a later answer must not move a market the reader is looking at.
    setMarketChosen(true);
  }, [markets, marketChosen]);
  /** BATCH-01: one market, or the same settings on each market of a list. */
  const [several, setSeveral] = useState(false);
  const [batch, setBatch] = useState<string[]>([]);
  /** Review L1: a form that has gone queues no more markets. */
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const refusal = several ? null : marketRefusal(symbol);
  const charged = chargedFee(symbol, feeEdited, commissionPct, markets);
  const feeNoteId = useId();

  const submit = async () => {
    /*
     * The server refuses these too; saying so here costs no round trip and
     * reads the parameter schema's own min/max, which the number inputs
     * carried as attributes and nothing ever checked.
     */
    if (sizingMode === "equity" && !(Number(params.qty_pct_equity) > 0)) {
      setErr(said("Enter an equity percentage greater than 0 and at most 100.")); return;
    }
    if (refusal) { setErr(said(refusal)); return; }
    const problem = runFormProblem({ capital, commissionPct: feeEdited ? commissionPct : 0, slippageTicks, start, end, params, strategyKey }, Date.now());
    if (problem) { setErr(said(problem)); return; }
    if (several && batch.length === 0) { setErr(said("Add at least one market to the list.")); return; }
    const request = (market: string) => ({
      strategyKey,
      symbol: market,
      timeframe,
      startTime: new Date(start).toISOString(),
      endTime: new Date(end).toISOString(),
      params,
      initialCapital: capital,
      ...(feeEdited ? { commissionPct } : {}),
      slippageTicks,
      holdoutFraction: validation,
    });
    setBusy(true);
    setErr(null);
    if (several && onQueuedBatch) {
      /*
       * One ordinary backtest per market, in list order. Each is checked by
       * the server on its own; a refusal is that market's row, and the rest
       * are still queued. No other venue is ever tried in its place.
       */
      const rows: BacktestBatchRow[] = [];
      let stopped: string | null = null;
      for (const market of batch) {
        if (!mounted.current) return;
        if (stopped) { rows.push({ symbol: market, run: null, refusal: `Not queued: ${stopped}` }); continue; }
        const refused = marketRefusal(market);
        if (refused) { rows.push({ symbol: market, run: null, refusal: refused }); continue; }
        try {
          rows.push({ symbol: market, run: await api.createBacktest(request(market)), refusal: null });
        } catch (e) {
          const why = refusalText(e, "queue the backtest");
          rows.push({ symbol: market, run: null, refusal: why });
          // Review L2: the server is full (429), so every later market would be refused too.
          if (stopsBatch(e)) stopped = why;
        }
      }
      if (!mounted.current) return;
      setBusy(false);
      const name = strategies.find((s) => s.key === strategyKey)?.name ?? strategyKey;
      onQueuedBatch(rows, `${name} · ${timeframe} · ${start} → ${end}`);
      return;
    }
    try {
      const bt = await api.createBacktest(request(symbol));
      onQueued(bt.id);
    } catch (e) {
      // A 400 here is this API describing the request in its own words —
      // "Initial capital must be a number greater than 0." — which is the
      // sentence the reader needs. Anything else is a cause for the tooltip.
      setErr(e instanceof ApiError && e.status === 400
        ? { headline: `The backtest could not be queued. ${e.detail}`, detail: e.detail }
        : describeAction(e, "queue the backtest"));
    } finally {
      setBusy(false);
    }
  };

  const num = (raw: string): number => (raw.trim() === "" ? Number.NaN : Number(raw));
  const hint = orderSizeHint(params, capital, strategyKey);
  // Review L2: amounts are in the market's quote currency (OANDA USD/JPY: yen).
  const currency = amountCurrency(several ? batch[0] ?? "" : symbol);
  const currencySuffix = several && mixedCurrencyNote(batch) ? " (each market's currency)" : currency ? ` (${currency})` : "";
  const sizingDefault = ENGINE_ORDER_SIZE[strategyKey];
  const equityPct = Number(params.qty_pct_equity ?? sizingDefault?.qty_pct_equity ?? 0);
  const cashSize = Number(params.qty_cash ?? sizingDefault?.qty_cash ?? 1000);
  const byEquity = sizingMode === "equity";
  /** R24 F: what the capital and execution fields hold now, in one line (the disclosure's summary). */
  const execSummary = `${Number.isFinite(capital) ? capital.toLocaleString() : "—"}${currency && !several ? ` ${currency}` : ""} starting balance · `
    + `${byEquity ? `${Number.isFinite(equityPct) ? equityPct : "—"}% of equity per entry` : `${Number.isFinite(cashSize) ? cashSize.toLocaleString() : "—"} cash per entry`} · `
    + `${several && !feeEdited ? "each venue's own fee" : charged.pct !== null && Number.isFinite(charged.pct) ? `${charged.pct}% per fill${feeEdited ? "" : " (venue default)"}` : "the venue's default fee"} · `
    + `${Number.isFinite(slippageTicks) ? slippageTicks : "—"} ticks slippage`;

  return (
    <Card>
      {/*
        R25 (pages review F1): one compact form. The one-or-several choice sits in the header; the six
        fields that define a test are one row; capital, parameters and engine are one line of
        disclosures; Run sits with the one-line plan it will send. No micro-labels, no boxes in the box.
      */}
      <CardHeader title={preset ? "New backtest — from an earlier run's settings" : "New backtest"}
        right={onQueuedBatch && (
          <Select aria-label="Markets" className="max-w-full sm:w-auto" value={several ? "several" : "one"} onChange={(e) => {
            const on = e.target.value === "several";
            setSeveral(on);
            setErr(null);
            if (on && batch.length === 0 && symbol !== "") setBatch([symbol]);
          }}>
            <option value="one">One market</option>
            <option value="several">Several markets — the same settings on each</option>
          </Select>
        )} />
      <div className="space-y-3 p-4">
        {onQueuedBatch && several && (
          <div className="space-y-2">
            {several && (<>
              <MarketList value={batch} onChange={setBatch} symbols={symbols} markets={markets} disabled={busy}
                cap={batchLimit} />
              <p data-batch-note className="text-xs text-ink-muted">
                Each market is its own backtest with its own data checks and result page. A market that cannot be run is
                listed with the reason; no other venue is used in its place. Results are shown side by side, never added up or averaged.
              </p>
              {mixedCurrencyNote(batch) && <Notice tone="warn"><span data-batch-currency>{mixedCurrencyNote(batch)}</span></Notice>}
            </>)}
          </div>
        )}
        {/*
          R23 D4: the same fields, defaults and requests, in four groups that
          read in the order a test is thought about: what and where, when and
          how it is checked, with how much and at what cost. The strategy's
          own parameters stay one disclosure away below.
        */}
        <div className="grid gap-x-3 gap-y-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Group title="Strategy and market">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 [&>*:first-child]:col-span-2 sm:[&>*:first-child]:col-span-1">
          <Field label="Strategy">
            {/*
              Re-seed the draft when the strategy changes. Carrying the previous
              strategy's values across looks harmless — the form redraws — but
              the keys the two schemas SHARE keep the old strategy's numbers,
              which is how `mtf_lean` ran with `ma_rr_v9`'s risk/reward.
              `app/chart/page.tsx` already switches this way.
            */}
            <Select
              value={pinePick ? `pine:${pinePick.id}` : strategyKey}
              onChange={(e) => {
                const next = e.target.value;
                if (next.startsWith("pine:")) { setPinePick(pineStrategies.find((x) => x.id === next.slice(5)) ?? null); return; }
                setPinePick(null);
                setStrategyKey(next);
                setParams(defaultParamsFor(next));
                setSizingMode(Number(defaultParamsFor(next).qty_pct_equity ?? ENGINE_ORDER_SIZE[next]?.qty_pct_equity ?? 0) > 0 ? "equity" : "cash");
              }}
            >
              {strategies.length === 0
                ? <option value={strategyKey}>Loading…</option>
                : <optgroup label="Strategy engine">
                    {strategies.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
                  </optgroup>}
              {pineStrategies.length > 0 && (
                <optgroup label="Pine strategies (run in Optimize or the chart's tester)">
                  {[...pineStrategies].sort((a, b) => Number(isBuiltinScript(b)) - Number(isBuiltinScript(a)) || a.name.localeCompare(b.name))
                    .map((x) => <option key={x.id} value={`pine:${x.id}`}>{x.name}</option>)}
                </optgroup>
              )}
            </Select>
          </Field>
          {!several && <Field label="Symbol" help={refusal ?? (markets?.defaultMarket?.symbol === symbol ? markets.defaultMarket.reason : marketNote(symbol) ?? undefined)}>
            {/* Ticker and venue, as the chart's symbol pill names it — never the canonical id. */}
            <MarketPicker value={symbol} onChange={chooseMarket} symbols={symbols} markets={markets} />
          </Field>}
          <Field label="Timeframe">
            <Select value={timeframe} onChange={(e) => setTimeframe(e.target.value as Interval)}>
              {INTERVALS.map((i) => <option key={i} value={i}>{i}</option>)}
            </Select>
          </Field>
        </div>
        </Group>
        <Group title="Dates and validation">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Field label="Start date">
            <TextInput type="date" value={start} max={isoDaysAgo(1)} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="End date">
            <TextInput type="date" value={end} max={isoDaysAgo(0)} onChange={(e) => setEnd(e.target.value)} />
          </Field>
          <Field label="Validation window">
            <Select value={String(validation)} onChange={(e) => setValidation(Number(e.target.value))}
              data-help="Also called the holdout: the last part of your dates, scored on its own as well. It is a fair check only if you did not tune the settings on it.">
              {!VALIDATION_FRACTIONS.some((f) => f === validation) && (
                <option value={String(validation)}>Last {Math.round(validation * 100)}%</option>
              )}
              {VALIDATION_FRACTIONS.map((f) => (
                <option key={f} value={String(f)}>Last {Math.round(f * 100)}%</option>
              ))}
            </Select>
          </Field>
        </div>
        </Group>
        </div>
        {/* RES-01: Binance answers 451 from some regions; say so before the run, not after. */}
        {!several && <MarketDataNotice symbol={symbol} markets={markets} />}
        <div className="flex flex-col gap-y-1 border-t border-border pt-2">
        {/*
          R24 F: the capital and execution assumptions as a summary line that
          says what will be charged, with the fields one click away ("Change")
          — not a defaults sentence above the form repeating them, then the
          fields, then the planned run. Open from the start on a re-run preset.
        */}
        <details className="group" open={execOpen}
          onToggle={(e) => setExecOpen((e.currentTarget as HTMLDetailsElement).open)}>
          <summary className="flex min-h-10 cursor-pointer select-none flex-wrap items-center gap-x-2 text-[13px] text-ink-muted hover:text-ink sm:min-h-8">
            <span className="font-medium text-ink-muted">Capital and execution</span>
            <span data-backtest-defaults className="text-ink">
              {execSummary}
            </span>
            {/* accent-is-meaning: a disclosure styled as a link, not a selection */}
            <span className="text-accent group-open:hidden">Change</span>
            <span className="hidden text-accent group-open:inline">Done</span>
          </summary>
          <div className="pb-2 pt-1">
        <Group title="Capital and execution">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Field label={`Initial capital${currencySuffix}`}>
            <TextInput type="number" min={1} step="any" value={Number.isFinite(capital) ? capital : ""}
              data-help="The simulated account balance the run starts with."
              onChange={(e) => setCapital(num(e.target.value))} />
          </Field>
          <Field label="Position size">
            <Select value={byEquity ? "equity" : "cash"}
              data-help="Fixed cash requests the same amount each entry; percentage sizing changes with equity and compounds." onChange={(e) => { setSizingMode(e.target.value as "cash" | "equity"); setParams({ ...params,
              qty_cash: Number.isFinite(cashSize) && cashSize > 0 ? cashSize : sizingDefault?.qty_cash ?? 1000,
              qty_pct_equity: e.target.value === "equity" ? 25 : 0,
            }); }}>
              <option value="cash">Fixed cash per entry</option>
              <option value="equity">Percentage of current equity</option>
            </Select>
          </Field>
          <Field label={byEquity ? "Equity per entry (%)" : `Cash per entry${currencySuffix}`}>
            <TextInput type="number" min={0.01} max={byEquity ? 100 : 1e12} step={0.01}
              data-help={byEquity ? "Uses the current account equity, including prior gains and losses." : "Fees also need available cash. After losses, entries may become unaffordable and be skipped."}
              value={Number.isFinite(byEquity ? equityPct : cashSize) ? (byEquity ? equityPct : cashSize) : ""}
              onChange={(e) => setParams({ ...params, [byEquity ? "qty_pct_equity" : "qty_cash"]: num(e.target.value) })} />
          </Field>
          {/* The note sits beside the label, not in it: it is the field's description, not its name. */}
          <div className="flex flex-col gap-1">
          <Field label="Commission % per fill">
            <TextInput type="number" min={0} max={RUN_LIMITS.maxCommissionPct} step={0.01} placeholder="venue default"
              aria-describedby={feeNoteId} data-fee-charged={charged.pct ?? ""}
              value={several && !feeEdited ? "" : charged.pct !== null && Number.isFinite(charged.pct) ? charged.pct : ""}
              onChange={(e) => {
                // Cleared: back to the venue's default.
                setFeeEdited(e.target.value.trim() !== ""); setCommissionPct(num(e.target.value));
              }} />
          </Field>
          <span id={feeNoteId} className="text-xs text-ink-faint">
            {several ? (feeEdited ? "This fee is charged on every market in the list." : "Each market is charged its own venue's default fee.") : charged.note}
          </span>
          </div>
          <Field label="Slippage (ticks)">
            <TextInput type="number" min={0} max={RUN_LIMITS.maxSlippageTicks} step={1}
              value={Number.isFinite(slippageTicks) ? slippageTicks : ""}
              data-help="Each fill is assumed this many price ticks worse than the signal price, to allow for a moving market."
              onChange={(e) => setSlippageTicks(num(e.target.value))} />
          </Field>
        </div>
        </Group>
          </div>
        </details>
        {timeframe === "1s" && <Notice>One-second history can be a large job. Start with a short date range; available history depends on the provider and instrument.</Notice>}

        {/*
          The full parameter tree is the strategy's, not the everyday test's.
          A quick historical test runs with the strategy's defaults; the tree
          is there for the person who wants to change one thing before running,
          and the Backtester application is where parameter spaces, optimizers
          and walk-forward research live.
        */}
        <details className="group">
          <summary className="flex min-h-10 cursor-pointer select-none items-center text-[13px] text-ink-muted hover:text-ink sm:min-h-8">
            <span className="font-medium">Strategy parameters</span>&nbsp;
            <span className="text-ink-faint">{preset ? "— the earlier run's values" : "— defaults apply unless changed"}</span>
          </summary>
          <div className="pb-2 pt-1">
            <ParamForm strategyKey={strategyKey} value={params} onChange={setParams} />
          </div>
        </details>

        {/*
          R24 F: the engine and data assumptions are the same for every run on a
          market, so they are one disclosure (summary line visible), not a
          second box repeating what the planned-run line below already says.
        */}
        <details aria-label="Research assumptions" className="group" data-run-assumptions-detail>
          <summary className="flex min-h-10 cursor-pointer select-none flex-wrap items-center gap-x-1 text-[13px] text-ink-muted hover:text-ink sm:min-h-8">
            <span className="font-medium">Engine and data</span>{" "}<span className="text-ink-faint">·</span>{" "}
            {(several ? researchAssumptions(batch[0] ?? symbol) : researchAssumptions(symbol)).slice(0, 2).join(" · ")}
          </summary>
          <div className="space-y-1 pb-2 text-[12.5px] leading-5 text-ink">
            {several ? [...new Set(batch.map((s) => researchAssumptions(s).join(" · ")))].map((line) => (
              <p key={line}>{line}</p>
            )) : <p>{researchAssumptions(symbol).join(" · ")}</p>}
            <p className="text-ink-faint">Unsupported session, adjustment, funding, roll or execution semantics fail before a run is queued.
              Provider data is fetched through the instrument contract when supported; a new range may take a moment.</p>
          </div>
        </details>
        </div>

        {pinePick && (
          <Notice>
            <span data-pine-pick>
              {pinePick.name} is a Pine strategy. Its stored runs are made in Optimize — a settings search over the saved
              script, with the same validation split, fees and data checks — and the chart&apos;s Strategy Tester runs it on
              the chart&apos;s market.{" "}
              {/* accent-is-meaning: a link to another tab, not a selection */}
              <a className="text-accent underline-offset-2 hover:underline"
                href={`/research?${new URLSearchParams({ tab: "optimize", pine: pinePick.id, ...(symbol ? { symbol } : {}), timeframe }).toString()}`}>
                Open it in Optimize
              </a>
            </span>
          </Notice>
        )}

        {/* C-09: affordable once, perhaps not after a loss — said before running. */}
        {hint && !pinePick && (
          <p data-order-size-hint className="text-[12.5px] leading-snug text-warn">
            {hint}
          </p>
        )}

        {/* REV-UX-01: the cause is the tooltip; the sentence is the reader's. */}
        {err && <div role="alert" title={err.detail || undefined} className="rounded-md border border-down/30 bg-down/10 px-3 py-2 text-sm text-down">
          {err.headline}
        </div>}

        {/*
          R23 D4: the run about to be queued, in one line, read from the same
          state the request is built from — so what is said is what is sent.
        */}
        <div className="flex flex-col gap-3 border-t border-border pt-3 sm:flex-row sm:items-center">
        <div className="order-2 flex shrink-0 items-center gap-3 sm:order-1">
          <Button variant="primary" onClick={submit} disabled={busy || pinePick !== null || (!several && marketPending)}>
            {busy ? "Queuing…" : !several && marketPending ? "Finding a market this server can read…" : several ? `Run backtest on ${batch.length} market${batch.length === 1 ? "" : "s"}` : "Run backtest"}
          </Button>
        </div>
        {/* The run about to be sent, read from the same state as the request: one quiet line beside Run, not a box. */}
        <p data-planned-run hidden={pinePick !== null} className="order-1 min-w-0 text-[12.5px] leading-snug text-ink-faint sm:order-2">
          <span className="font-medium text-ink-muted">Planned run:</span>{" "}
          {strategies.find((x) => x.key === strategyKey)?.name ?? strategyKey}
          {" · "}{several ? `${batch.length} market${batch.length === 1 ? "" : "s"}` : symbol ? runSymbolLabel(symbol) : "no market chosen"}
          {" · "}{timeframe} · {start} → {end} (UTC) · validation last {Math.round(validation * 100)}%
          {" · "}capital {Number.isFinite(capital) ? capital.toLocaleString() : "—"}{currency && !several ? ` ${currency}` : ""}
          {" · "}{byEquity ? `${Number.isFinite(equityPct) ? equityPct : "—"}% of equity per entry` : `${Number.isFinite(cashSize) ? cashSize.toLocaleString() : "—"} per entry`}
          {" · "}{several && !feeEdited ? "each venue's fee" : charged.pct !== null && Number.isFinite(charged.pct) ? `${charged.pct}% per fill` : "venue fee"}
          {" · "}{Number.isFinite(slippageTicks) ? slippageTicks : "—"} ticks slippage
        </p>
        </div>
      </div>
    </Card>
  );
}
