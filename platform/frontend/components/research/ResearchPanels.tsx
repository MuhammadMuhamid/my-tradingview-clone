"use client";
/**
 * Research → Stress and Research → Results (the searches list).
 *
 * Stress keeps its own page (`/stress`), which is the whole guided analysis;
 * this tab says what it is, opens it, and lists the recent analyses with their
 * state so nothing has to be hunted for. Results lists your own searches; the
 * backtest list and the recipe leaderboards render beside it from the page.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, CardHeader, Empty, StatusBadge } from "@/components/ui";
import { api, researchApi, type OptimizationProgress, type OptimizationRun, type ResearchMarkets } from "@/lib/api";
import { useResearchMarketsRead } from "@/components/research/MarketPicker";
import { runSymbolLabel, runSymbolTitle } from "@/lib/backtestFigures";
import { fmtAgo, fmtDate } from "@/lib/format";
import type { Strategy, StressRun } from "@/lib/types";

const linkCls = "text-accent underline-offset-2 hover:underline";

/** "BINANCE" → "Binance"; an acronym-length id stays as it is (the rule `displayVenue` applies). */
const venueWord = (id: string) => (id.length <= 3 ? id : id[0]! + id.slice(1).toLowerCase());

/**
 * R22-05: what a Stress run charges, from the server's own venue fee table (never a fixed figure: a
 * Coinbase run is charged Coinbase's fee). A run started from a backtest reuses that run's fee and slippage.
 */
export function stressFeeSentence(markets: Pick<ResearchMarkets, "fees"> | null): string {
  const charged = Object.values(markets?.fees ?? {}).filter((f) => f.takerPct > 0)
    .sort((a, b) => a.venueId.localeCompare(b.venueId))
    .map((f) => `${venueWord(f.venueId)} ${f.takerPct} %`);
  return `Charges the market's default fee per fill${charged.length ? ` (${charged.join(", ")})` : ""} and 2 ticks of slippage; `
    + "started from a backtest, it reuses that run's own fee and slippage. Each analysis shows the figures it ran with.";
}

export function StressPanel({ strategies }: { strategies: Strategy[] }) {
  const [runs, setRuns] = useState<StressRun[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { api.listStressRuns().then(setRuns).catch(() => setFailed(true)); }, []);
  const { markets } = useResearchMarketsRead();
  const name = (id: number) => strategies.find((s) => s.id === id)?.name ?? `#${id}`;
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
          <p className="text-ink-muted" data-stress-assumptions>
            {stressFeeSentence(markets)} Windows are chosen from the market alone, before a strategy is named.
          </p>
          <Link href="/stress" className="tvc-control inline-flex h-[34px] items-center rounded-md border border-control-border px-3 text-sm font-medium text-ink">
            Open Stress
          </Link>
        </div>
      </Card>
      <Card>
        <CardHeader title="Recent stress analyses" />
        {failed ? <Empty>The stress analyses could not be loaded, so this is not a statement that you have none.</Empty>
          : !runs ? <div role="status" className="px-4 py-6 text-sm text-ink-faint">Loading…</div>
          : runs.length === 0 ? <Empty>No stress analysis yet. Open Stress to run one.</Empty> : (
            <ul className="divide-y divide-border/50 text-sm">
              {runs.slice(0, 10).map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-2">
                  <StatusBadge status={r.status} />
                  <Link className={linkCls} href={`/stress?run=${encodeURIComponent(r.id)}`} title={runSymbolTitle(r.symbol)}>
                    {name(r.strategyId)} · {runSymbolLabel(r.symbol)} {r.timeframe}
                  </Link>
                  <span className="text-xs text-ink-faint">{r.windows.length} windows · {fmtAgo(r.createdAt)}</span>
                  {r.status === "error" && r.error && <span className="text-xs text-ink-muted">{r.error}</span>}
                </li>
              ))}
            </ul>
          )}
      </Card>
    </div>
  );
}

export function SearchesList({ strategies, onOpen }: { strategies: Strategy[]; onOpen: (id: string) => void }) {
  const [runs, setRuns] = useState<(OptimizationRun & { progress: OptimizationProgress })[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { researchApi.listOptimizations().then((r) => setRuns(r.runs)).catch(() => setFailed(true)); }, []);
  // PINEOPT-01: a Pine search names its script (the name it had when the search started).
  const name = (r: OptimizationRun) => r.strategyId === null
    ? `Pine: ${r.pine?.name ?? "script"}`
    : strategies.find((s) => s.id === r.strategyId)?.name ?? `#${r.strategyId}`;
  return (
    <Card>
      <CardHeader title="Searches (Find better settings)" />
      {failed ? <Empty>The searches could not be loaded, so this is not a statement that you have none.</Empty>
        : !runs ? <div role="status" className="px-4 py-6 text-sm text-ink-faint">Loading…</div>
        : runs.length === 0 ? <Empty>No search yet. Start one with Find better settings.</Empty> : (
          <ul className="divide-y divide-border/50 text-sm">
            {runs.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-2">
                <StatusBadge status={r.status} />
                <button type="button" className={linkCls} onClick={() => onOpen(r.id)} title={runSymbolTitle(r.symbol)}>
                  {name(r)} · {runSymbolLabel(r.symbol)} {r.timeframe}
                </button>
                <span className="text-xs text-ink-faint">
                  {fmtDate(r.startTime)} → {fmtDate(r.endTime)} · tested {r.progress.done} of {r.progress.total} · {fmtAgo(r.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
    </Card>
  );
}
