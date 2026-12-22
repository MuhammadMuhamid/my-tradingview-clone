"use client";
/**
 * Derivatives (R23 C4; R25 rebuilt): market context for the verified
 * underlying of a spot listing — never something to trade here. Contracts
 * are not ownership; the Shariah screen excludes derivatives; nothing here
 * enables futures, shorting, leverage or an order.
 *
 * ── Units (R25) ──────────────────────────────────────────────────────────────
 * Venues report open interest and volume in different units (contracts,
 * base coin, quote currency, USD). Before anything is added up, each figure
 * is converted to a USD notional ONLY where that is exact from the venue's
 * own data: a USD figure the venue states; quote-currency amounts on a USD,
 * USDT or USDC quote (stablecoins counted 1:1 with USD — said in the help);
 * base-coin amounts × the venue's own mark price; contracts × the contract
 * size from the venue's metadata. Anything else stays out of the total and
 * is named. The native figure is always shown beside the USD one.
 *
 * Funding: each venue's rate is for ITS interval (1h, 4h, 8h); the table
 * shows the rate per interval as reported and an annualised figure
 * (rate × periods per year) so venues compare. Unavailable is "—", never 0.
 *
 * History (OI by venue, OI/volume, funding, liquidations) comes from
 * `/analysis/derivatives` and is drawn with the shared AnalyticsChart.
 */
import { useMemo, type ReactNode } from "react";
import { api, type DerivativeInstrument, type DerivativeObservation, type QuantityUnit } from "@/lib/api";
import { canonicalDisplayParts } from "@/lib/instrument";
import { fmtPrice } from "@/lib/format";
import { Disclosure, InfoTip, Notice } from "@/components/ui";
import { compact, DivergingBars } from "@/components/analysis/charts";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { useCryptoAnalysis } from "@/components/analysis/AssetFactsView";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { KeyFigures, PanelGrid, ViewFooter, ViewHeading, ViewState, panelSourceNote, type KeyFigure } from "@/components/analysis/analysisKit";
import { AnalyticsChart, ChartHeading } from "@/components/analysis/AnalyticsChart";
import type { DailySeries, Panel } from "@/lib/analysis/types";

const DAY = 86_400_000;
const YEAR_MS = 365 * DAY;
const USD_LIKE: Record<string, string | null> = { USD: null, USDT: "USDT counted 1:1 with USD", USDC: "USDC counted 1:1 with USD" };

function unitLabel(unit: QuantityUnit, base: string, quote: string): string {
  return unit === "base" ? base : unit === "quote" ? quote : unit === "usd" ? "USD" : "contracts";
}
export const intervalLabel = (ms: number) => { const h = ms / 3_600_000; return Number.isInteger(h) ? `${h}h` : `${Math.round(ms / 60_000)}m`; };
const signedPct = (v: number, digits: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(digits)}%`;

/** Venue ids as people write them (GATEIO → Gate, binance → Binance). */
const VENUE_NAMES: Record<string, string> = { OKX: "OKX", GATEIO: "Gate", GATE: "Gate", KRAKEN: "Kraken", KRAKEN_FUTURES: "Kraken", HYPERLIQUID: "Hyperliquid",
  BINANCE: "Binance", BYBIT: "Bybit", KUCOIN: "KuCoin", DERIBIT: "Deribit", COINBASE: "Coinbase" };
export const venueName = (id: string) => VENUE_NAMES[id.toUpperCase()] ?? id;

export interface Notional { usd: number | null; how: string }

/**
 * A venue-reported quantity → USD notional, only where exact from the venue's
 * own data (see the file header). Pure; exported for tests.
 */
/** The reference's key-figure numbers: two fixed decimals on a compact magnitude ("8.00 M", "13.37 B"). */
function compact2(v: number): string {
  const a = Math.abs(v), u = ([[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const).find(([f]) => a >= f);
  return u ? `${v < 0 ? "−" : ""}${(a / u[0]).toFixed(2)} ${u[1]}` : v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function usdNotional(q: { value: number; unit: QuantityUnit; converted?: { value: number; unit: QuantityUnit } } | null,
  instrument: DerivativeInstrument, mark: number | undefined): Notional {
  if (!q) return { usd: null, how: "not reported" };
  const { quoteAsset, baseAsset } = instrument.identity;
  const fromQuote = (amount: number, how: string): Notional => quoteAsset in USD_LIKE
    ? { usd: amount, how: [how, USD_LIKE[quoteAsset]].filter(Boolean).join("; ") }
    : { usd: null, how: `quoted in ${quoteAsset}, not converted` };
  const fromBase = (amount: number, how: string): Notional => mark && mark > 0
    ? fromQuote(amount * mark, `${how} × venue mark price`) : { usd: null, how: `${baseAsset} amount without a mark price` };
  if (q.converted?.unit === "usd") return { usd: q.converted.value, how: "venue-stated USD value" };
  if (q.unit === "usd") return { usd: q.value, how: "venue-stated USD value" };
  if (q.converted?.unit === "quote") return fromQuote(q.converted.value, "venue-stated quote value");
  if (q.unit === "quote") return fromQuote(q.value, "quote amount");
  if (q.converted?.unit === "base") return fromBase(q.converted.value, `venue-stated ${baseAsset} amount`);
  if (q.unit === "base") return fromBase(q.value, `${baseAsset} amount`);
  const d = instrument.derivative;
  if (!d || d.kind !== "contract" || !(d.contractSize.value > 0)) return { usd: null, how: "contract size unknown" };
  // The contract size alone is the per-contract amount (as the backtester settles it); some venues'
  // metadata repeats the same figure as `multiplier` (Gate's quanto_multiplier), so it is not applied twice.
  const per = d.contractSize.value;
  return d.contractSize.unit === "quote" ? fromQuote(q.value * per, `contracts × ${per} ${quoteAsset}`)
    : fromBase(q.value * per, `contracts × ${per} ${baseAsset}`);
}

/** A venue's funding rate, annualised in %: rate × periods per year × 100. */
export const annualised = (rate: number, intervalMs: number) => rate * (YEAR_MS / intervalMs) * 100;

export type Row = { instrument: DerivativeInstrument; quote: DerivativeObservation | undefined };

/** Annualised % → the equivalent rate per 8 hours, in % (the reference's convention: 1095 eight-hour periods a year). */
export const per8h = (annualisedPct: number) => annualisedPct / 1095;
const signed8h = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(4)}%`;

/**
 * The at-a-glance figures from the live venue snapshot; venues without a USD-exact figure are counted out, by
 * name. `weights`: each venue's USD open interest (by venue name) — the funding aggregate's weights. Exported for tests.
 */
export function derivativeSummary(rows: Row[]): { figures: KeyFigure[]; excluded: string[]; weights: Record<string, number> } {
  let oi = 0, oiN = 0, vol = 0, volN = 0, pairedOi = 0, pairedVol = 0, wSum = 0, w = 0;
  const excluded: string[] = [];
  const funding: number[] = [];
  const weights: Record<string, number> = {};
  for (const { instrument, quote } of rows) {
    const name = `${instrument.identity.venueId} ${instrument.listing.providerSymbol}`;
    const o = usdNotional(quote?.openInterest ?? null, instrument, quote?.prices.mark);
    const v = usdNotional(quote?.volume24h ?? null, instrument, quote?.prices.mark);
    if (o.usd !== null) {
      oi += o.usd; oiN++;
      const venue = venueName(instrument.identity.venueId);
      weights[venue] = (weights[venue] ?? 0) + o.usd;
    } else excluded.push(`${name} (${o.how})`);
    if (v.usd !== null) { vol += v.usd; volN++; }
    if (o.usd !== null && v.usd !== null && v.usd > 0) { pairedOi += o.usd; pairedVol += v.usd; }
    if (quote?.funding) {
      const a = annualised(quote.funding.rate, quote.funding.intervalMs);
      funding.push(a);
      if (o.usd !== null) { wSum += a * o.usd; w += o.usd; }
    }
  }
  const n = rows.length;
  const figures: KeyFigure[] = [
    { key: "oi", label: "Open interest", value: oiN ? compact2(oi) : "—", unit: "USD",
      sub: oiN ? (oiN === n ? `${n} contracts` : `${oiN} of ${n} contracts`) : "no USD-exact figure", help: "USD notional: the sum of the contracts whose open interest converts exactly to USD; the rest are named below the table." },
    { key: "oi_volume", label: "Open interest / Volume (24h)", value: pairedVol > 0 ? (pairedOi / pairedVol).toFixed(4) : "—",
      sub: "contracts reporting both", help: "Over the contracts that report both, in USD." },
    { key: "funding", label: "Funding rate", value: w > 0 ? signed8h(per8h(wSum / w)) : "—",
      // No gain/loss colour: positive funding is a transfer from longs to shorts, not a gain for the reader.
      sub: w > 0 ? `≈ ${signedPct(wSum / w, 2)} a year` : "not reported", note: w > 0 ? "current · OI-weighted · per 8h" : undefined,
      help: `The CURRENT rate each venue reports for its funding period in progress, weighted by the open interest of the contracts in the venue table, per 8 hours (each venue's rate × 8h ÷ its interval). The Funding rate chart is different: the daily average of rates already settled — so the two can differ, even in sign, on a day the market turns. Positive: longs pay shorts.${funding.length ? ` Venues range ${signedPct(Math.min(...funding), 1)} to ${signedPct(Math.max(...funding), 1)} a year.` : ""}` },
    { key: "volume", label: "Volume (24h)", value: volN ? compact2(vol) : "—", unit: "USD", sub: volN ? (volN === n ? `${n} contracts` : `${volN} of ${n} contracts`) : "not reported" },
  ];
  return { figures, excluded, weights };
}

/** The share of the weighted open interest that must report on a day for the funding aggregate to be drawn. */
export const FUNDING_MIN_COVERAGE = 0.5;

/**
 * R26 (reference "Funding rate"): ONE aggregated rate per day — the mean of the venues' daily funding weighted by
 * each venue's current USD open interest (the snapshot's), over the venues reporting that day, drawn only when
 * those hold at least half of the weight (else a gap: a day carried by one small venue is not "the market").
 * Venues without a USD open interest (no weight) are left out and named. Per 8 hours, in %. Pure; exported for tests.
 */
export function aggregateFunding(funding: Panel, weights: Record<string, number>, price?: DailySeries): { panel: Panel; used: string[]; left: string[] } | null {
  const layers = funding.series.filter((s) => s.role !== "price").map((s) => ({ s, venue: venueName(s.key.replace(/^funding_/, "")) }));
  const used = layers.filter((l) => (weights[l.venue] ?? 0) > 0);
  const left = layers.filter((l) => !((weights[l.venue] ?? 0) > 0)).map((l) => l.venue);
  if (used.length === 0) return null;
  const total = used.reduce((a, l) => a + weights[l.venue]!, 0);
  const t0 = Math.min(...used.map((l) => l.s.t0));
  const t1 = Math.max(...used.map((l) => l.s.t0 + (l.s.values.length - 1) * DAY));
  const values: Array<number | null> = [];
  for (let t = t0; t <= t1; t += DAY) {
    let num = 0, den = 0;
    for (const l of used) {
      const i = Math.round((t - l.s.t0) / DAY);
      const v = i >= 0 && i < l.s.values.length ? l.s.values[i] : null;
      if (v === null || v === undefined) continue;
      num += v * weights[l.venue]!; den += weights[l.venue]!;
    }
    values.push(den >= total * FUNDING_MIN_COVERAGE ? per8h(num / den) : null);
  }
  // The line starts where enough venues report and ends at the last such day (no leading or trailing gap).
  const first = values.findIndex((v) => v !== null);
  let lastI = values.length - 1;
  while (lastI >= 0 && values[lastI] === null) lastI--;
  if (first < 0 || values.slice(first, lastI + 1).filter((v) => v !== null).length < 2) return null;
  const drawn = values.slice(first, lastI + 1), start = t0 + first * DAY;
  const share = (v: string) => `${v} ${Math.round((weights[v]! / total) * 100)}%`;
  const panel: Panel = {
    key: "funding_aggregate", title: "Funding rate", logAllowed: false, scale: "linear", defaultRange: "All",
    description: "Daily average of settled funding across the venues read here, weighted by their open interest, per 8 hours — market bias and pressure.",
    definition: `Each day: the mean of the venues' funding (each venue's events averaged over the UTC day and converted to a rate per 8 hours: rate × 8h ÷ its own interval), weighted by each venue's current USD open interest — ${used.map((l) => share(l.venue)).join(", ")}. Drawn only on days the venues reporting hold at least ${FUNDING_MIN_COVERAGE * 100}% of that weight; venues' histories differ in length, so the line starts where enough of them report.${left.length ? ` Not weighted (no USD open interest in the snapshot): ${left.join(", ")}.` : ""} Positive: longs pay shorts.`,
    refLines: [{ value: 0, label: "", axis: "left" }],
    series: [{ key: "funding_aggregate", label: "Funding rate (daily average, settled)", unit: "%/8h", axis: "left", kind: "line", role: "metric", t0: start, values: drawn },
      ...(price ? [{ ...price, label: "Price" }] : [])],
    sources: funding.sources,
  };
  return { panel, used: used.map((l) => l.venue), left };
}

/**
 * The underlying to compare on — only the VERIFIED asset of a spot listing.
 * A contract listing has no verified cross-venue identity (the mapping covers
 * spot ownership only), so it shows its own venue's figures and nothing
 * matched by code.
 */
function useUnderlying(symbol: string, contract: boolean): { base: string | null; why: string | null; loading: boolean } {
  const [asset] = useCryptoAnalysis(contract ? null : symbol);
  if (contract) return { base: null, why: null, loading: false };
  if (asset.status === "loading") return { base: null, why: null, loading: true };
  if (asset.status === "ready") return { base: asset.value.identity.entryId, why: null, loading: false };
  return { base: null, loading: false,
    why: asset.status === "refused" ? asset.reason : `The asset identity could not be checked: ${asset.reason}` };
}

function ContextNote({ label }: { label: string }): ReactNode {
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-ink-muted" data-derivatives-notice="">
      <span className="whitespace-nowrap rounded border border-border px-1.5 py-px text-[11px] font-medium text-ink-muted">Read-only context</span>
      <span>Contracts are not ownership of {label} · excluded by the Shariah screen · no trading here{" "}
      <InfoTip label="derivatives context">
        Market context only, separate from the spot listing. Contracts are not ownership of {label}; the Shariah screen
        excludes derivatives, and nothing here enables futures, shorting, leverage or an order.
      </InfoTip></span>
    </p>
  );
}

/** The reference's range presets for derivatives history (its 1D needs intraday data, which these daily series are not). */
export const DERIVATIVE_RANGES = ["1M", "1Y"] as const;

/** A history chart with the reference's presets and its depth written into the ⓘ (venues' public history is short). */
export function withDepth(p: Panel): Panel {
  let first = Infinity, last = -Infinity;
  for (const s of p.series) {
    if (s.role === "price") continue;
    const i0 = s.values.findIndex((v) => v !== null);
    if (i0 < 0) continue;
    let i1 = s.values.length - 1;
    while (i1 > i0 && s.values[i1] === null) i1--;
    first = Math.min(first, s.t0 + i0 * DAY); last = Math.max(last, s.t0 + i1 * DAY);
  }
  const depth = Number.isFinite(first)
    ? ` History: ${new Date(first).toISOString().slice(0, 10)} to ${new Date(last).toISOString().slice(0, 10)} (${Math.round((last - first) / DAY) + 1} days) — as far back as the venues' public data goes.` : "";
  return { ...p, ranges: [...DERIVATIVE_RANGES], defaultRange: "All", definition: `${p.definition}${depth}` };
}

export function DerivativesView({ symbol }: { symbol: string }): ReactNode {
  const parts = canonicalDisplayParts(symbol);
  const contract = parts?.type === "perpetual" || parts?.type === "future";
  const underlying = useUnderlying(symbol, contract);
  const [load, retry] = useSectionLoad<{ rows: Row[]; errors: Array<{ providerId: string }> }>(
    contract ? `derivative|${symbol}` : underlying.base ? `derivatives|${underlying.base}` : null,
    async (signal) => {
      if (contract) {
        const one = await api.derivative(symbol, signal);
        return { rows: [{ instrument: one.instrument, quote: one.observation ?? undefined }], errors: [] };
      }
      const all = await api.compareDerivatives(underlying.base!, "perpetual", signal);
      return { errors: all.errors, rows: all.providers.flatMap((p) => p.instruments.map((instrument) => ({ instrument,
        quote: p.observations.find((o) => o.canonicalInstrumentId === instrument.identity.canonicalId) }))) };
    });
  const spotId = contract ? null : analysisInstrumentId(symbol) ?? symbol;
  const [history, retryHistory] = useSectionLoad(!contract && underlying.base ? `derivhist|${spotId}` : null,
    (signal) => api.analysisDerivativesHistory(spotId!, signal));
  const summary = useMemo(() => {
    if (load.status !== "ready") return null;
    const s = derivativeSummary(load.value.rows);
    // Say which venues the totals cover and which could not be reached — it is not "the market".
    const venues = [...new Set(load.value.rows.map((r) => venueName(r.instrument.identity.venueId)))];
    const missing = load.value.errors.map((e) => venueName(e.providerId.replace(/-(derivatives|usdm|coinm|perps)$/, "")));
    return { ...s, figures: s.figures.map((f) => f.key === "oi" || f.key === "volume" ? { ...f,
      sub: <>{f.sub}{missing.length > 0 && <span className="text-warn"> · {missing.length} venue{missing.length === 1 ? "" : "s"} unreachable</span>}</>,
      help: `${f.help ?? ""} Venues: ${venues.join(", ")}.${missing.length > 0 ? ` Not reachable: ${missing.join(", ")} — missing, not zero.` : ""}`.trim() } : f) };
  }, [load]);

  if (underlying.loading) return <ViewState state={{ status: "loading" }} what="derivative market data" />;
  if (!contract && !underlying.base) return <Notice tone="info">{underlying.why ?? "No verified underlying for this listing."} Derivative context is shown only for a verified asset.</Notice>;
  if (load.status !== "ready") return <ViewState state={load.status === "refused" ? { status: "error", reason: load.reason } : load} what="derivative market data" retry={retry} />;
  const rows = load.value.rows;
  const label = underlying.base ?? parts?.base ?? "the asset";
  const failed = load.value.errors;
  const h = history.status === "ready" ? history.value : null;
  const panel = (key: string) => h?.panels.find((p) => p.key === key);
  const depth = (p: Panel | undefined) => p && withDepth(p);
  const oiTotal = depth(panel("oi_total")), oiBreakdown = depth(panel("oi_breakdown")), liqPanel = depth(panel("liquidations")), fundingPanel = panel("funding");
  const price = oiTotal?.series.find((x) => x.role === "price") ?? liqPanel?.series.find((x) => x.role === "price");
  const fundingAgg = fundingPanel && summary ? aggregateFunding(fundingPanel, summary.weights, price) : null;
  const funding = fundingAgg && { ...fundingAgg, panel: withDepth(fundingAgg.panel) };
  const liq24 = h?.liquidations24h;
  const extras = h ? h.panels.filter((p) => p.key === "oi_volume" || p.key === "funding").map(withDepth) : [];
  // The venues the open-interest history covers (the live figure and the table cover every venue reached).
  const historyVenues = oiBreakdown?.series.filter((x) => x.role !== "price").map((x) => x.label) ?? [];
  const venuesList = (v: string[]) => v.length > 1 ? `${v.slice(0, -1).join(", ")} and ${v[v.length - 1]}` : v[0] ?? "";
  const liveVenues = [...new Set(rows.map((r) => venueName(r.instrument.identity.venueId)))];

  // The reference's six figures, in its order; our 24h volume follows them in the same grid.
  const byKey = new Map((summary?.figures ?? []).map((f) => [f.key, f]));
  const figures: KeyFigure[] = [];
  const oiFigure = byKey.get("oi");
  if (oiFigure) {
    // The change is the covered venues' daily total (the "Historical trend" bars) over its last day.
    const tot = oiTotal?.series.find((x) => x.key === "oi_total");
    const last = tot ? tot.values.map((v, i) => [i, v] as const).filter(([, v]) => v !== null).slice(-2) : [];
    const change = last.length === 2 && last[0]![1]! > 0 ? (last[1]![1]! / last[0]![1]! - 1) * 100 : null;
    figures.push({ ...oiFigure, note: `live · ${rows.length} contracts on ${liveVenues.length} venues`, ...(change !== null ? { change: { text: signedPct(change, 2), tone: change > 0 ? "up" as const : change < 0 ? "down" as const : "flat" as const } } : {}),
      help: `Live: the sum of every contract in the venue table (${venuesList(liveVenues)}). ${oiFigure.help ?? ""}${historyVenues.length ? ` The history charts cover only ${venuesList(historyVenues)} (venues that publish an open-interest history), so their total is lower.` : ""}${change !== null ? ` Change: the last day's change in the daily total of the venues with history (${oiTotal!.description.replace(/^Open interest summed over /, "").replace(/, end of each UTC day.*$/, "")}).` : ""}` });
  }
  if (byKey.get("oi_volume")) figures.push(byKey.get("oi_volume")!);
  if (!contract) {
    const covered = liq24?.venues ?? [];
    const venuesText = covered.map((v) => v.venue).join(" + ");
    const sum = (f: (v: (typeof covered)[number]) => number) => covered.reduce((x, v) => x + f(v), 0);
    const why = h ? (liq24?.missing.length ? liq24.missing.map((m) => `${m.venue}: ${m.reason}`).join("; ") : "no venue reported") : history.status === "loading" ? "reading…" : "history not read";
    const liq = (key: string, lbl: string, f: (v: (typeof covered)[number]) => number): KeyFigure => covered.length
      ? { key, label: lbl, value: compact2(sum(f)), unit: "USD", note: `${venuesText} · last 24 complete hours`,
          help: `Forced closes over the 24 complete hours to ${liq24 ? new Date(liq24.to).toISOString().slice(11, 16) : ""} UTC at ${venuesText} only (OKX: its USDT perpetual's filled liquidation orders; Gate: its hourly statistics) — not every venue.` }
      : { key, label: lbl, value: "—", missing: why };
    figures.push(liq("liq_total", "Liquidations (24h)", (v) => v.long + v.short), liq("liq_long", "Long liquidations (24h)", (v) => v.long),
      liq("liq_short", "Short liquidations (24h)", (v) => v.short));
  }
  for (const k of ["funding", "volume"]) if (byKey.get(k)) figures.push(byKey.get(k)!);

  const sources = h?.sources ?? [];
  const noteFor = (p: Panel) => panelSourceNote(p, sources);
  const gainColour = "var(--ts-positive)", lossColour = "var(--ts-negative)";

  return (
    <div className="pb-6" data-derivatives="">
      {summary && rows.length > 0 && <KeyFigures label={`${label} derivatives at a glance`} items={figures} />}

      {!contract && (history.status === "loading" ? <p role="status" className="mt-[84px] text-[16px] text-ink-muted">Reading venue history…</p>
        : history.status === "refused" ? <div className="mt-[84px]"><Notice tone="info">{history.reason}</Notice></div>
          : history.status === "error" ? <div className="mt-[84px]"><Notice tone="error">Derivatives history could not be read: {history.reason}{" "}
            <button type="button" onClick={retryHistory} className="underline">Try again</button></Notice></div>
            : h && (
              <div className="mt-[84px] space-y-[88px]" data-derivatives-reference="">
                {(oiTotal || oiBreakdown) && (
                  <section data-derivatives-section="open_interest">
                    <ViewHeading description="Measures the total value of open derivative positions across the exchanges read here.">Open interest</ViewHeading>
                    <div className="mt-9 grid grid-cols-1 gap-x-[72px] gap-y-[56px] xl:grid-cols-2">
                      {oiTotal && <div className="min-w-0" data-panel={oiTotal.key}><AnalyticsChart panel={oiTotal} title="Historical trend" sourceNote={noteFor(oiTotal)}
                        description={`${venuesList(historyVenues)} — Hyperliquid and Deribit publish no history`} /></div>}
                      {oiBreakdown && <div className="min-w-0" data-panel={oiBreakdown.key}><AnalyticsChart panel={oiBreakdown} sourceNote={noteFor(oiBreakdown)} description="Each venue's own figure, stacked into the Historical trend" /></div>}
                    </div>
                  </section>
                )}
                {(liqPanel || (liq24 && liq24.venues.length > 0)) && (
                  <section data-derivatives-section="liquidations">
                    <ViewHeading description="Track long and short liquidations: Gate's daily history, and OKX and Gate over the last 24 complete hours.">Liquidations</ViewHeading>
                    <div className="mt-9 grid grid-cols-1 gap-x-[72px] gap-y-[56px] xl:grid-cols-2">
                      {liqPanel ? <div className="min-w-0" data-panel={liqPanel.key}><AnalyticsChart panel={liqPanel} description="Gate only · per UTC day" sourceNote={noteFor(liqPanel)} /></div> : <div />}
                      <figure className="min-w-0" data-panel="liquidations_24h">
                        <figcaption>
                          <ChartHeading title="Exchanges breakdown, 24h" description={liq24 ? `Last 24 complete hours, to ${new Date(liq24.to).toISOString().slice(11, 16)} UTC` : ""}
                            definition={liq24 ? `Long and short liquidations per venue over the 24 complete hours ${new Date(liq24.from).toISOString().slice(0, 16).replace("T", " ")} to ${new Date(liq24.to).toISOString().slice(11, 16)} UTC, in USD. OKX: its ${liq24.venues.find((v) => v.venue === "OKX")?.contract ?? "USDT perpetual"} filled liquidation orders (contracts × contract value × bankruptcy price); Gate: its hourly statistics for ${liq24.venues.find((v) => v.venue === "Gate")?.contract ?? "its USDT perpetual"}. Only venues that publish a long/short split keylessly are shown.${liq24.missing.length ? ` Not read: ${liq24.missing.map((m) => `${m.venue} (${m.reason})`).join("; ")}.` : ""}` : undefined}
                            sourceNote={liqPanel ? noteFor({ ...liqPanel, sources: ["okx", "gate"] }) : undefined} />
                        </figcaption>
                        <div className="h-5" aria-hidden="true" />
                        {liq24 && liq24.venues.length > 0 ? (
                          <DivergingBars label="Liquidations by venue, last 24 hours" format={(v) => compact(v, 0)}
                            rows={liq24.venues.map((v) => ({ key: v.venue, label: v.venue, left: v.short, right: v.long }))}
                            left={{ label: "Short", colour: lossColour }} right={{ label: "Long", colour: gainColour }} />
                        ) : <p className="text-[14px] text-ink-faint">No venue&apos;s 24-hour split could be read{liq24?.missing.length ? `: ${liq24.missing.map((m) => `${m.venue} — ${m.reason}`).join("; ")}` : ""}.</p>}
                        {liq24 && liq24.missing.length > 0 && liq24.venues.length > 0 && (
                          <p className="mt-2 text-[13px] text-ink-faint">Not read: {liq24.missing.map((m) => m.venue).join(", ")} — missing, not zero.</p>)}
                      </figure>
                    </div>
                  </section>
                )}
                {funding && (
                  <section data-derivatives-section="funding" data-panel={funding.panel.key}>
                    <AnalyticsChart panel={funding.panel} size="section" sourceNote={noteFor(funding.panel)} />
                  </section>
                )}
              </div>
            ))}

      {/* Our extra: every contract, venue by venue — after the reference's sections, quieter. */}
      <section className="mt-[88px] space-y-3" data-derivatives-venues="">
        <ViewHeading description={contract ? "This contract's own venue figures — a cross-venue comparison comes from a verified spot listing, never matched by contract code." : `Perpetuals whose venue names ${label} in its own contract metadata · live snapshot.`}>
          By venue
        </ViewHeading>
        <ContextNote label={label} />
        {rows.length === 0 ? <Notice tone="info">No reachable venue lists a perpetual on {label} right now.</Notice> : (<>
          {/* Phone: one stacked block per contract instead of an 860 px table. */}
          <ul className="divide-y divide-border border-y border-border sm:hidden" data-derivatives-cards="">
            {rows.map(({ instrument, quote }) => {
              const id = instrument.identity;
              const oi = quote?.openInterest ?? null;
              const oiUsd = usdNotional(oi, instrument, quote?.prices.mark);
              const volUsd = usdNotional(quote?.volume24h ?? null, instrument, quote?.prices.mark);
              const f = quote?.funding;
              const cell = (k: string, v: ReactNode) => <div className="flex justify-between gap-2"><dt className="text-ink-muted">{k}</dt><dd className="tabular text-ink">{v}</dd></div>;
              return (
                <li key={id.canonicalId} className="py-2.5 text-[13px]">
                  <div className="mb-1"><span className="font-medium text-ink">{id.venueId}</span> <span className="text-ink-muted">· {instrument.listing.providerSymbol} · {id.settlementAsset}</span></div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5">
                    {cell("Mark", quote?.prices.mark ? fmtPrice(quote.prices.mark) : "—")}
                    {cell("Funding", f ? `${signedPct(f.rate * 100, 4)} / ${intervalLabel(f.intervalMs)}` : "—")}
                    {cell("Annualised", f ? signedPct(annualised(f.rate, f.intervalMs), 2) : "—")}
                    {cell("OI (USD)", oiUsd.usd !== null ? `$${compact(oiUsd.usd)}` : "—")}
                    {cell("Open interest", oi ? `${compact(oi.value)} ${unitLabel(oi.unit, id.baseAsset, id.quoteAsset)}` : "—")}
                    {cell("24h vol (USD)", volUsd.usd !== null ? `$${compact(volUsd.usd)}` : "—")}
                    {cell("Basis", quote?.basis ? signedPct(quote.basis.rate * 100, 3) : "—")}
                    {cell("As of", quote ? new Date(quote.observedAt).toISOString().slice(11, 16) + " UTC" : "no quote")}
                  </dl>
                </li>
              );
            })}
          </ul>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[860px] border-collapse whitespace-nowrap text-[13px]" data-derivatives-table="">
              <thead><tr className="text-[12px] text-ink-muted">
                {["Venue · contract", "Margin", "Mark", "Funding / interval", "Annualised", "Open interest", "OI (USD)", "24h volume (USD)", "Basis", "As of"].map((h, i) => (
                  <th key={h} scope="col" className={`border-b border-border px-2 py-1.5 font-medium ${i < 2 ? "text-left" : "text-right"}`}>{h}</th>))}
              </tr></thead>
              <tbody>
                {rows.map(({ instrument, quote }) => {
                  const id = instrument.identity;
                  const oi = quote?.openInterest ?? null;
                  const oiUsd = usdNotional(oi, instrument, quote?.prices.mark);
                  const volUsd = usdNotional(quote?.volume24h ?? null, instrument, quote?.prices.mark);
                  const inverse = instrument.derivative?.kind === "contract" && instrument.derivative.settlement === "inverse";
                  const f = quote?.funding;
                  return (
                    <tr key={id.canonicalId} className="border-b border-border">
                      <td className="px-2 py-1.5 text-ink"><span className="font-medium">{id.venueId}</span> <span className="text-ink-muted">· {instrument.listing.providerSymbol}</span></td>
                      <td className="px-2 py-1.5 text-ink-muted" title={inverse ? `Inverse: margined and settled in ${id.settlementAsset}` : `Linear: margined and settled in ${id.settlementAsset}`}>
                        {id.settlementAsset}{inverse ? " · inverse" : ""}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink">{quote?.prices.mark ? fmtPrice(quote.prices.mark) : <span title="not reported">—</span>}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink">{f ? <>{signedPct(f.rate * 100, 4)} <span className="text-ink-faint">/ {intervalLabel(f.intervalMs)}</span></> : <span title="not reported">—</span>}</td>
                      <td className={`px-2 py-1.5 text-right tabular ${f ? (f.rate >= 0 ? "text-up" : "text-down") : "text-ink"}`}>{f ? signedPct(annualised(f.rate, f.intervalMs), 2) : "—"}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink-muted"
                        title={oi?.converted ? `${compact(oi.value)} ${unitLabel(oi.unit, id.baseAsset, id.quoteAsset)} as reported; the venue states ${compact(oi.converted.value)} ${unitLabel(oi.converted.unit, id.baseAsset, id.quoteAsset)}` : undefined}>
                        {oi ? `${compact(oi.value)} ${unitLabel(oi.unit, id.baseAsset, id.quoteAsset)}` : "—"}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink" title={oiUsd.how}>{oiUsd.usd !== null ? `$${compact(oiUsd.usd)}` : <span className="text-ink-faint">—</span>}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink" title={volUsd.how}>{volUsd.usd !== null ? `$${compact(volUsd.usd)}` : <span className="text-ink-faint">—</span>}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink">{quote?.basis ? signedPct(quote.basis.rate * 100, 3) : "—"}</td>
                      <td className="px-2 py-1.5 text-right tabular text-ink-faint">{quote ? new Date(quote.observedAt).toISOString().slice(11, 19) + " UTC" : "no quote"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>)}
        {/* What is missing stays visible; how the columns are computed folds away. */}
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[11.5px] text-ink-faint" data-derivatives-footnote="">
          {(failed.length > 0 || (summary && summary.excluded.length > 0)) && (
            <p>
              {failed.length > 0 && <>Not reachable from this server: {failed.map((x) => x.providerId).join(", ")} — missing, not zero.</>}
              {summary && summary.excluded.length > 0 && <> Left out of the totals: {summary.excluded.join(", ")}.</>}
            </p>
          )}
          <Disclosure summary="How these columns are computed">
            <p className="max-w-[860px] pt-1 text-[12px] leading-[18px] text-ink-muted">
              USD notional: venue-stated USD, or the venue&apos;s own quote amount (USDT/USDC counted 1:1), base amount × the venue&apos;s mark, or contracts × its contract size — hover a figure for how.
              Funding as reported per the venue&apos;s interval; annualised = rate × periods per year. Basis = (mark − index) ÷ index. “—” means not reported, never zero.
            </p>
          </Disclosure>
        </div>
      </section>

      {extras.length > 0 && (
        <section className="mt-[88px] space-y-6" data-derivatives-extras="">
          <ViewHeading description="Each venue's own history, side by side.">Per-venue history</ViewHeading>
          <PanelGrid panels={extras} sources={sources} />
        </section>
      )}

      {h && <ViewFooter what={`${label} derivatives`} sources={h.sources} panels={h.panels} notShown={h.unavailable} />}
    </div>
  );
}
