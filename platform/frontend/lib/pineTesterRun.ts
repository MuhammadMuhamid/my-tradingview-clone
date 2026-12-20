/**
 * R24 F — a Pine strategy's run in the chart's Strategy Tester, read by the
 * same report the stored runs use.
 *
 * `POST /api/pine/run` is the Pine engine's one entry point (the editor, the
 * chart study and every Pine settings-search combination run through it — a
 * search combination "equals a direct run with the same inputs",
 * `backend/src/pine/searchCombination.ts`). Its answer already carries the
 * engine's own metrics, trades, equity curve and the strategy properties it
 * applied. This module only RE-SHAPES that answer into the `Backtest` record
 * the shared report components read (`components/report/StrategyReport`,
 * `lib/backtestFigures`, `lib/strategyReport`). Nothing here computes a figure:
 * every number shown is the engine's.
 *
 * What it is not: a stored run. It has no id the server knows, so the report
 * offers no Research link for it, and the tester says so.
 */
import type { PineRunResult } from "@/lib/api";
import type { Backtest, Interval } from "@/lib/types";

/** The applied strategy properties the run answers with (backend `pine/strategy.ts` StrategySettings). */
interface AppliedSettings {
  initialCapital?: number;
  qtyType?: "fixed" | "cash" | "percent_of_equity";
  qtyValue?: number;
  commissionType?: string;
  commissionValue?: number;
  slippageTicks?: number;
  processOrdersOnClose?: boolean;
}

export interface PineTesterAsk {
  scriptId: string;
  scriptName: string;
  symbol: string;
  timeframe: Interval;
  /** The window the engine was asked for (already clamped to what one run may load). */
  startTime: string;
  endTime: string;
  /** When the answer arrived (ms). */
  at: number;
}

/** The prefix that marks a chart-local Pine run's id; never a server id. */
export const PINE_CHART_RUN = "chart-pine-run";

export const isChartPineRun = (bt: Pick<Backtest, "id">): boolean => bt.id.startsWith(PINE_CHART_RUN);

/**
 * The run as a `Backtest`, or null when it is not a strategy result (an
 * indicator, a compile failure, or an answer without metrics).
 */
export function pineRunAsBacktest(result: PineRunResult, ask: PineTesterAsk): Backtest | null {
  if (!result.ok || !result.metrics) return null;
  const applied = ((result as { strategySettings?: AppliedSettings }).strategySettings ?? {}) as AppliedSettings;
  const market = (result.market ?? {}) as Record<string, unknown>;
  const curve = result.equityCurve ?? [];
  const percentFee = applied.commissionType === undefined || applied.commissionType === "percent";
  const sizing = applied.qtyType === "percent_of_equity"
    ? { mode: "percent_of_equity" as const, value: applied.qtyValue ?? 0 }
    : applied.qtyType === "fixed"
      ? { mode: "fixed_quantity" as const, value: applied.qtyValue ?? 0 }
      : applied.qtyType === "cash" ? { mode: "fixed_cash" as const, value: applied.qtyValue ?? 0 } : null;
  return {
    id: `${PINE_CHART_RUN}:${ask.scriptId}:${ask.at}`,
    // A Pine run has no catalog strategy; the report names it by its script (R22-06).
    strategyId: null as unknown as number,
    configId: null,
    symbol: ask.symbol,
    timeframe: ask.timeframe,
    startTime: ask.startTime,
    endTime: ask.endTime,
    params: {},
    initialCapital: applied.initialCapital ?? curve[0]?.equity ?? 0,
    commissionPct: percentFee && typeof applied.commissionValue === "number" ? applied.commissionValue : NaN,
    slippageTicks: applied.slippageTicks ?? 0,
    status: "done",
    error: null,
    metrics: result.metrics,
    equityCurve: curve,
    holdoutFraction: null,
    segments: null,
    executionTruth: sizing ? {
      sizing,
      fillTiming: applied.processOrdersOnClose ? "signal_bar_close" : "next_bar_open",
    } as unknown as Backtest["executionTruth"] : null,
    stressRunId: null,
    resultProvenance: {
      engineVersion: "pine",
      pine: { name: ask.scriptName, scriptId: ask.scriptId, strategySettings: applied },
      ...(typeof market.accountCurrency === "string" ? { accountCurrency: market.accountCurrency } : {}),
      ...(market.venueLabel || market.providerLabel ? {
        dataSource: { venueLabel: market.venueLabel, providerLabel: market.providerLabel },
      } : {}),
      costs: {
        ...(market.fee ? { fee: market.fee } : {}),
        ...(typeof market.tickSize === "number" ? { tickSize: market.tickSize } : {}),
        ...(market.spread ? { spread: market.spread } : {}),
        slippageTicks: applied.slippageTicks,
      },
      margin: { model: "cash", leverage: 1, position: "long_only" },
    },
    createdAt: new Date(ask.at).toISOString(),
    finishedAt: new Date(ask.at).toISOString(),
  } as unknown as Backtest;
}
