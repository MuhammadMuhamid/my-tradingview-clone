"use client";
/**
 * OWNER17:RES-02 — one recipe run's results, the account's own.
 *
 * A run for any account but the installation owner writes only its own
 * results (backend `research/recipeResults.ts`); they are kept on the
 * Platform once the run ends and shown here, to that account only, with no
 * ranking against anyone. A run that wrote into the owner's leaderboards says
 * so and links there. While a run is going, what it has written so far is
 * shown as provisional. Nothing is estimated.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Notice } from "@/components/ui";
import { ApiError, researchApi, type ResearchRecipeMetrics, type ResearchRecipeResults, type ResearchRecipeRunResults } from "@/lib/api";
import { describeAction } from "@/lib/errorCopy";
import { displayTicker } from "@/lib/instrument";
import { fmtDate, fmtNum, fmtPct } from "@/lib/format";
import { drawdownText } from "@/lib/backtestFigures";

const FINISHED = new Set(["completed", "stopped", "failed"]);
const pct = (n: number | null) => (n === null ? "—" : fmtPct(n));
/** R25: a drawdown is a loss, stated as the rest of the app states it ("-6.24%", never "+6.24%"). */
const dd = (n: number | null) => (n === null ? "—" : drawdownText(Math.abs(n), (v) => fmtNum(v)));
const num = (n: number | null, d = 2) => (n === null ? "—" : fmtNum(n, d));
const inputsText = (inputs: Record<string, unknown>) =>
  Object.entries(inputs).slice(0, 12).map(([k, v]) => `${k} ${String(v)}`).join(", ") || "—";

/** A fold's training count as the engine wrote it: "420 evaluations" (with "N valid" when some failed). */
function trainedOn(t: { evaluations: number | null; valid: number | null } | null): string {
  if (!t || t.evaluations === null) return "—";
  const n = `${t.evaluations.toLocaleString("en-US")} evaluations`;
  return t.valid !== null && t.valid !== t.evaluations ? `${n} (${t.valid.toLocaleString("en-US")} valid)` : n;
}

/** R25: the fee the engine applied per market, as its fold results record it (never the recipe's default). */
function foldFees(folds: NonNullable<ResearchRecipeResults["folds"]>): string | null {
  const bySymbol = new Map<string, string>();
  for (const f of folds) {
    if (f.fee?.appliedPct == null || bySymbol.has(f.symbol)) continue;
    const basis = f.fee.basis ? ` (${f.fee.basis.replaceAll("_", " ")})` : "";
    bySymbol.set(f.symbol, `${displayTicker(f.symbol)} ${fmtNum(f.fee.appliedPct, 2)}%${basis}`);
  }
  return bySymbol.size > 0 ? `Fee applied per side: ${[...bySymbol.values()].join(", ")}` : null;
}

function MetricCells({ m }: { m: ResearchRecipeMetrics | null }) {
  return (
    <>
      <td className="px-2 py-1 text-right">{m ? pct(m.netPct) : "—"}</td>
      <td className="px-2 py-1 text-right">{m ? dd(m.ddPct) : "—"}</td>
      <td className="px-2 py-1 text-right">{m ? num(m.trades, 0) : "—"}</td>
    </>
  );
}

export function RecipeRunResults({ runId }: { runId: string }) {
  const [data, setData] = useState<ResearchRecipeRunResults | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      researchApi.recipeResults(runId).then((r) => {
        if (!live) return;
        setData(r); setErr(null);
        // Follow a running run of the account's own results until it ends and is kept.
        if (r.scope === "run" && !(r.state && FINISHED.has(r.state) && r.results && !r.results.provisional)) timer = setTimeout(read, 10_000);
      }).catch((e) => { if (live) setErr(e instanceof ApiError ? e.detail : describeAction(e, "read this recipe run's results").headline); });
    };
    read();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [runId]);

  if (err) return <Notice tone="error" role="alert">{err}</Notice>;
  if (!data) return <p role="status" className="text-xs text-ink-faint">Reading this run&rsquo;s results…</p>;
  if (data.scope === "tree") {
    return (
      <p data-recipe-results-tree className="text-xs text-ink-muted">
        This run wrote into this installation&rsquo;s recipe leaderboards.{" "}
        <Link className="text-accent underline-offset-2 hover:underline" href="/research?tab=results">Open the leaderboards →</Link>
      </p>
    );
  }
  const r = data.results;
  if (!r) {
    return (
      <p data-recipe-results-waiting role="status" className="text-xs text-ink-muted">
        {data.state === "running" || data.state === "stop_requested"
          ? "Running on your computer: its results are kept here when it ends there."
          : "Nothing written yet: the run has not started."}
      </p>
    );
  }
  const empty = (r.search?.length ?? 0) + (r.folds?.length ?? 0) + (r.retests?.length ?? 0) === 0;
  return (
    <div data-recipe-results className="space-y-2 text-xs">
      <p className="text-ink-muted">
        {r.provisional ? "So far — the run is still going; these are provisional. " : `Kept ${fmtDate(r.readAt)}. `}
        These results are yours only: no other account sees them, and they are not ranked against anyone.
        {data.fromRun ? " They re-test settings found by your own search run." : ""}
      </p>
      {r.computedOn && (
        <p data-recipe-results-computed-on className="text-ink-muted">
          Computed on your computer &ldquo;{r.computedOn.deviceName}&rdquo; by its own Research service, from the prices saved on or read
          by that computer; this site kept the results and did not re-run them.
        </p>
      )}
      {(r.partial || data.state === "stopped") && (
        <p data-recipe-results-partial className="text-warn">
          {/* Results kept before R25 carry no note: the run's state still says it was stopped. */}
          {r.partial ?? "Stopped before its end: these are partial results, from the work done before the stop."}
        </p>
      )}
      {r.incomplete && <p data-recipe-results-incomplete className="text-warn">{r.incomplete}</p>}
      {empty && <p data-recipe-results-empty>The run wrote no results{r.provisional ? " yet" : ""}.</p>}
      {r.search && r.search.length > 0 && (
        <div className="overflow-x-auto">
        <table data-recipe-results-search className="w-full min-w-[760px] text-left">
          <caption className="pb-1 text-left text-ink-muted">
            Best setting per symbol. In-sample: chosen and scored on the same dates. Out-of-sample: the same setting on the later
            dates it was not chosen on. Full: the whole window. &ldquo;—&rdquo;: the engine wrote no such figure.
          </caption>
          <thead>
            <tr className="text-ink-faint">
              <th className="px-2 py-1" rowSpan={2}>Symbol</th><th className="px-2 py-1 text-right" rowSpan={2}>Score</th>
              <th className="px-2 py-1 text-center" colSpan={3}>In-sample</th>
              <th className="px-2 py-1 text-center" colSpan={3}>Out-of-sample</th>
              <th className="px-2 py-1 text-center" colSpan={2}>Full</th>
              <th className="px-2 py-1" rowSpan={2}>Inputs</th>
            </tr>
            <tr className="text-ink-faint">
              <th className="px-2 py-1 text-right">Net</th><th className="px-2 py-1 text-right">Max DD</th><th className="px-2 py-1 text-right">Trades</th>
              <th className="px-2 py-1 text-right">Net</th><th className="px-2 py-1 text-right">Max DD</th><th className="px-2 py-1 text-right">Trades</th>
              <th className="px-2 py-1 text-right">Net</th><th className="px-2 py-1 text-right">Max DD</th>
            </tr>
          </thead>
          <tbody>
            {r.search.map((b) => (
              <tr key={b.symbol} className="border-t border-border">
                <td className="px-2 py-1">{displayTicker(b.symbol)}</td>
                <td className="px-2 py-1 text-right">{num(b.score)}</td>
                <MetricCells m={b.metrics} />
                <MetricCells m={b.outOfSample ?? null} />
                <td className="px-2 py-1 text-right">{b.full ? pct(b.full.netPct) : "—"}</td>
                <td className="px-2 py-1 text-right">{b.full ? dd(b.full.ddPct) : "—"}</td>
                <td className="px-2 py-1 text-ink-muted">{inputsText(b.inputs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {r.folds && r.folds.length > 0 && (
        <div className="overflow-x-auto">
        <table data-recipe-results-folds className="w-full min-w-[680px] text-left">
          <caption className="pb-1 text-left text-ink-muted">
            Walk-forward: trained on earlier data, tested on the data after it (out-of-sample)
            {foldFees(r.folds) && <span data-recipe-results-fees>. {foldFees(r.folds)}</span>}
          </caption>
          <thead><tr className="text-ink-faint">
            <th className="px-2 py-1">Fold</th><th className="px-2 py-1">Symbol</th>
            <th className="px-2 py-1 text-right" title="Settings evaluated on the training window (valid of evaluated)">Trained on</th>
            <th className="px-2 py-1">Rule</th>
            <th className="px-2 py-1 text-right">Train net</th><th className="px-2 py-1 text-right">Test net</th>
            <th className="px-2 py-1 text-right">Test DD</th><th className="px-2 py-1 text-right">Test trades</th>
          </tr></thead>
          <tbody>
            {r.folds.flatMap((f) => (f.skipped || f.rules.length === 0
              ? [<tr key={`${f.fold}-${f.symbol}`} className="border-t border-border">
                <td className="px-2 py-1">{f.fold}</td><td className="px-2 py-1">{displayTicker(f.symbol)}</td>
                <td className="px-2 py-1 text-right">{trainedOn(f.train)}</td>
                <td className="px-2 py-1 text-ink-muted" colSpan={5}>Skipped: {(f.skipped ?? "no result").replaceAll("_", " ")}</td>
              </tr>]
              : f.rules.map((rule) => (
                <tr key={`${f.fold}-${f.symbol}-${rule.rule}`} className="border-t border-border">
                  <td className="px-2 py-1">{f.fold}</td><td className="px-2 py-1">{displayTicker(f.symbol)}</td>
                  <td className="px-2 py-1 text-right">{trainedOn(f.train)}</td>
                  <td className="px-2 py-1">{rule.rule}</td>
                  <td className="px-2 py-1 text-right">{pct(rule.train.netPct)}</td>
                  <MetricCells m={rule.test} />
                </tr>
              ))))}
          </tbody>
        </table>
        </div>
      )}
      {r.retests && r.retests.length > 0 && (
        <div className="overflow-x-auto">
        <table data-recipe-results-retests className="w-full min-w-[560px] text-left">
          <caption className="pb-1 text-left text-ink-muted">Saved settings re-tested on dates they were not chosen on (first ten by in-sample rank)</caption>
          <thead><tr className="text-ink-faint">
            <th className="px-2 py-1">Symbol</th><th className="px-2 py-1 text-right">Rank</th><th className="px-2 py-1 text-right">In-sample net</th>
            <th className="px-2 py-1 text-right">Re-test net</th><th className="px-2 py-1 text-right">Re-test DD</th><th className="px-2 py-1 text-right">Re-test trades</th>
          </tr></thead>
          <tbody>
            {r.retests.flatMap((s) => (s.skipped || s.rows.length === 0
              ? [<tr key={s.symbol} className="border-t border-border">
                <td className="px-2 py-1">{displayTicker(s.symbol)}</td>
                <td className="px-2 py-1 text-ink-muted" colSpan={5}>{s.skipped ? `Skipped: ${s.skipped.replaceAll("_", " ")}` : "No setting re-tested"}</td>
              </tr>]
              : s.rows.map((row, i) => (
                <tr key={`${s.symbol}-${row.rank}`} className="border-t border-border">
                  <td className="px-2 py-1">{i === 0 ? `${displayTicker(s.symbol)} (${s.retested.toLocaleString("en-US")}${s.truncated ? "+" : ""} re-tested)` : ""}</td>
                  <td className="px-2 py-1 text-right">{row.rank}</td>
                  <td className="px-2 py-1 text-right">{pct(row.inSample.netPct)}</td>
                  <MetricCells m={row.retest} />
                </tr>
              ))))}
          </tbody>
        </table>
        </div>
      )}
    </div>
  );
}
