"use client";
/**
 * BATCH-01: the side-by-side table of a several-markets backtest or search.
 *
 * One row per market, in the order they were listed: its own status and its
 * own figures, a link to its ordinary result, or the reason it was refused or
 * not started. There is deliberately no total, average or "portfolio" row:
 * each market ran on its own money and its own data.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, Card, CardHeader, Notice, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { fmtPct } from "@/lib/format";
import { jobEnding, jobStatusLabel } from "@/components/research/jobState";
import {
  drawdownText, profitFactorText, refusedSettingsNotice, runFailure, tradeFigures, winRateText,
} from "@/lib/backtestFigures";
import { bestSetting, mixedCurrencyNote, type BacktestBatchRow, type SearchBatchRow } from "@/lib/marketBatch";
import { marketLabel } from "@/lib/researchMarkets";

const POLL_MS = 2500;
const NOT_SUMMED = "Each market is a separate run on its own starting balance. The figures are not added up or averaged.";

/** Review L5: percentages compare across currencies; the money behind them does not. */
function CurrencyNote({ symbols }: { symbols: readonly string[] }) {
  const note = mixedCurrencyNote(symbols);
  return note ? <div className="px-4 pt-3"><Notice tone="warn"><span data-batch-currency>{note}</span></Notice></div> : null;
}

const pending = (r: BacktestBatchRow) => r.run !== null && (r.run.status === "queued" || r.run.status === "running");

export function BacktestBatchResults({ rows: initial, title, onClear }: {
  rows: BacktestBatchRow[];
  title: string;
  onClear: () => void;
}) {
  const [rows, setRows] = useState(initial);
  useEffect(() => setRows(initial), [initial]);
  // Follow every queued or running market until it ends.
  useEffect(() => {
    if (!rows.some(pending)) return;
    let live = true;
    const t = setTimeout(() => {
      void Promise.all(rows.map(async (r) => {
        if (!pending(r)) return r;
        try { return { ...r, run: await api.getBacktest(r.run!.id) }; } catch { return r; }
      })).then((next) => { if (live) setRows(next); });
    }, POLL_MS);
    return () => { live = false; clearTimeout(t); };
  }, [rows]);

  const queued = rows.filter((r) => r.run !== null).length;
  return (
    <Card>
      <CardHeader title={title} right={
        <span className="flex items-center gap-2 text-xs text-ink-faint">
          {queued} of {rows.length} markets queued
          <Button variant="ghost" onClick={onClear}>Close</Button>
        </span>
      } />
      <CurrencyNote symbols={rows.map((r) => r.symbol)} />
      <p className="px-4 pt-3 text-xs text-ink-muted" data-batch-not-summed>{NOT_SUMMED}</p>
      <div className="relative overflow-x-auto">
        <table data-batch-results className="w-full min-w-[760px] text-sm tabular">
          <thead>
            <tr className="border-b border-border text-left text-xs text-ink-muted">
              <th className="px-4 py-2 font-medium">Market</th>
              <th className="px-4 py-2 font-medium">Status</th>
              <th className="px-4 py-2 text-right font-medium">Net %</th>
              <th className="px-4 py-2 text-right font-medium">PF</th>
              <th className="px-4 py-2 text-right font-medium">Trades</th>
              <th className="px-4 py-2 text-right font-medium">Win %</th>
              <th className="px-4 py-2 text-right font-medium">Max drawdown</th>
              <th className="px-4 py-2 font-medium"><span className="sr-only">Result</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const run = r.run;
              if (!run) {
                return (
                  <tr key={r.symbol} data-batch-row={r.symbol} className="border-b border-border/50">
                    <td className="px-4 py-2 font-medium">{marketLabel(r.symbol)}</td>
                    <td colSpan={7} className="px-4 py-2 text-down" data-batch-refusal>
                      {r.unreadable ?? `Not run. ${r.refusal}`}
                    </td>
                  </tr>
                );
              }
              // C-07: figures from settings the server now refuses are not printed.
              const refused = refusedSettingsNotice(run);
              const m = run.status === "done" && !refused ? run.metrics : null;
              const f = m ? tradeFigures(m) : null;
              const ending = run.status === "error" ? jobEnding(run) : null;
              const failure = ending ? ending.headline : run.status === "error" ? runFailure(run.error).headline : null;
              return (
                <tr key={r.symbol} data-batch-row={r.symbol} className="border-b border-border/50">
                  <td className="px-4 py-2 font-medium">{marketLabel(r.symbol)}</td>
                  <td className="px-4 py-2">
                    <StatusBadge status={jobStatusLabel(run)} />
                    {failure && <div className="mt-1 max-w-[260px] text-xs text-down" title={run.error ?? undefined}>{failure}</div>}
                    {refused && <div className="mt-1 max-w-[260px] text-xs text-down">{refused}</div>}
                  </td>
                  <td className="px-4 py-2 text-right">{m ? fmtPct(m.netProfitPct) : "—"}</td>
                  <td className="px-4 py-2 text-right">{f ? profitFactorText(f) : "—"}</td>
                  <td className="px-4 py-2 text-right">
                    {f ? f.count : "—"}
                    {f?.basis === "legs" && <span className="ml-1 text-xs text-ink-faint">legs</span>}
                  </td>
                  <td className="px-4 py-2 text-right">{f ? winRateText(f) : "—"}</td>
                  <td className="px-4 py-2 text-right">{m ? drawdownText(m.maxDrawdownPct) : "—"}</td>
                  <td className="px-4 py-2">
                    <Link href={`/research/${run.id}`} className="text-accent underline-offset-2 hover:underline">
                      Open result<span className="sr-only"> for {marketLabel(r.symbol)}</span>
                    </Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** As the Optimize results write them. */
const pct = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(1)} %`);

export function SearchBatchResults({ rows, running, onStop, onOpen, onClear }: {
  rows: SearchBatchRow[];
  /** The batch is still starting searches. */
  running: boolean;
  onStop: () => void;
  onOpen: (runId: string) => void;
  onClear: () => void;
}) {
  const ended = rows.filter((r) => r.state === "ended").length;
  return (
    <Card>
      <CardHeader title="Several markets — one search each" right={
        <span className="flex items-center gap-2 text-xs text-ink-faint">
          {ended} of {rows.length} searches ended
          {running
            ? <Button variant="ghost" label="Stop the remaining markets" onClick={onStop}>Stop</Button>
            : <Button variant="ghost" onClick={onClear}>Close</Button>}
        </span>
      } />
      <div className="space-y-1 px-4 pt-3 text-xs text-ink-muted">
        <p>Your account runs one search at a time, so the markets run one after another. Keep this page open until the
          last one starts; a search that has started finishes on the server either way.</p>
        <p data-batch-not-summed>{NOT_SUMMED} Each row shows that market&rsquo;s rank-1 setting.</p>
      </div>
      <CurrencyNote symbols={rows.map((r) => r.symbol)} />
      <div className="relative overflow-x-auto">
        <table data-batch-results className="w-full min-w-[820px] text-sm tabular">
          <thead>
            <tr className="text-left text-xs text-ink-muted">
              <th className="px-4 py-1" />
              <th className="px-4 py-1" />
              <th colSpan={4} className="border-b border-border px-4 py-1 font-medium">Rank-1 setting · first part</th>
              <th colSpan={2} className="border-b border-l border-border px-4 py-1 font-medium">Later part · the check</th>
              <th className="px-4 py-1" />
            </tr>
            <tr className="border-b border-border text-left text-xs text-ink-muted">
              <th className="px-4 py-2 font-medium">Market</th>
              <th className="px-4 py-2 font-medium">Search</th>
              <th className="px-4 py-2 text-right font-medium">Net result</th>
              <th className="px-4 py-2 text-right font-medium">Worst drop</th>
              <th className="px-4 py-2 text-right font-medium">Trades</th>
              <th className="px-4 py-2 text-right font-medium">Profit factor</th>
              <th className="border-l border-border px-4 py-2 text-right font-medium">Net result</th>
              <th className="px-4 py-2 text-right font-medium">Trades</th>
              <th className="px-4 py-2 font-medium"><span className="sr-only">Result</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const d = r.detail;
              const best = d ? bestSetting(d) : null;
              const status = r.state === "refused" ? "Not run" : r.state === "not_started" ? "Not started"
                : r.state === "waiting" ? "Waiting" : r.state === "unread" ? "Status could not be read" : null;
              return (
                <tr key={r.symbol} data-batch-row={r.symbol} className="border-b border-border/50">
                  <td className="px-4 py-2 font-medium">{marketLabel(r.symbol)}</td>
                  <td className="px-4 py-2">
                    {status ? <span className={r.state === "waiting" ? "text-ink-faint" : "text-down"}>{status}</span>
                      : d ? <StatusBadge status={d.run.status} /> : <StatusBadge status="running" />}
                    {d && <div className="text-xs text-ink-faint">Tested {d.progress.done} of {d.progress.total} settings</div>}
                    {r.note && <div data-batch-refusal className="mt-1 max-w-[280px] text-xs text-down">{r.note}</div>}
                    {d?.run.error && <div className="mt-1 max-w-[280px] text-xs text-down">{d.run.error}</div>}
                  </td>
                  {best ? (<>
                    <td className="px-4 py-2 text-right">{pct(best.inSample.netPct)}</td>
                    <td className="px-4 py-2 text-right">{best.inSample.worstDropPct === null ? "—" : `${best.inSample.worstDropPct.toFixed(1)} %`}</td>
                    <td className="px-4 py-2 text-right">
                      {best.inSample.trades ?? "—"}
                      {best.fewTrades && (
                        <span className="ml-1 rounded bg-warn/20 px-1 text-[10px] text-ink"
                          title="Fewer than 30 trades: much of this result can be luck.">few trades</span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right">{best.inSample.profitFactor === null ? "—" : best.inSample.profitFactor.toFixed(2)}</td>
                    <td className="border-l border-border px-4 py-2 text-right">{pct(best.outOfSample.netPct)}</td>
                    <td className="px-4 py-2 text-right">{best.outOfSample.trades ?? "—"}</td>
                  </>) : (
                    <td colSpan={6} className="px-4 py-2 text-xs text-ink-faint">
                      {d && r.state === "ended" ? "No setting met the ranking rules; open the search to see each one." : ""}
                    </td>
                  )}
                  <td className="px-4 py-2">
                    {r.runId && (
                      <Button variant="ghost" label={`Open the search for ${marketLabel(r.symbol)}`} onClick={() => onOpen(r.runId!)}>
                        Open search
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
