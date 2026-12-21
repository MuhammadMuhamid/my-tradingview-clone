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
import { compact } from "@/components/analysis/charts";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { useCryptoAnalysis } from "@/components/analysis/AssetFactsView";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { KeyFigures, SecondaryFigures, NotShown, PanelGrid, SourceChip, ViewHeading, ViewState, type KeyFigure } from "@/components/analysis/analysisKit";

const YEAR_MS = 365 * 86_400_000;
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

/** The at-a-glance figures; venues without a USD-exact figure are counted out, by name. Exported for tests. */
export function derivativeSummary(rows: Row[]): { figures: KeyFigure[]; excluded: string[] } {
  let oi = 0, oiN = 0, vol = 0, volN = 0, pairedOi = 0, pairedVol = 0, wSum = 0, w = 0;
  const excluded: string[] = [];
  const funding: number[] = [];
  for (const { instrument, quote } of rows) {
    const name = `${instrument.identity.venueId} ${instrument.listing.providerSymbol}`;
    const o = usdNotional(quote?.openInterest ?? null, instrument, quote?.prices.mark);
    const v = usdNotional(quote?.volume24h ?? null, instrument, quote?.prices.mark);
    if (o.usd !== null) { oi += o.usd; oiN++; } else excluded.push(`${name} (${o.how})`);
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
    { key: "oi", label: "Open interest", value: oiN ? `$${compact(oi)}` : "—",
      sub: oiN ? (oiN === n ? `${n} contracts` : `${oiN} of ${n} contracts`) : "no USD-exact figure", help: "USD notional: the sum of the contracts whose open interest converts exactly to USD; the rest are named below the table." },
    { key: "volume", label: "24h volume", value: volN ? `$${compact(vol)}` : "—", sub: volN ? (volN === n ? `${n} contracts` : `${volN} of ${n} contracts`) : "not reported" },
    { key: "oi_volume", label: "Open interest ÷ volume", value: pairedVol > 0 ? (pairedOi / pairedVol).toFixed(2) : "—",
      sub: "contracts reporting both", help: "Over the contracts that report both, in USD." },
    { key: "funding", label: "Funding, annualised", value: w > 0 ? signedPct(wSum / w, 2) : "—",
      // No gain/loss colour: positive funding is a transfer from longs to shorts, not a gain for the reader.
      sub: funding.length ? `range ${signedPct(Math.min(...funding), 1)} to ${signedPct(Math.max(...funding), 1)}` : "not reported",
      help: "Open-interest-weighted mean of each venue's current rate × its periods per year. Positive: longs pay shorts." },
  ];
  return { figures, excluded };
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
      // One short line under the number: the venue names are in the sources line above, the unreachable ones in the tooltip and under the table.
      sub: <>{f.sub}{missing.length > 0 && <span className="text-warn"> · {missing.length} venue{missing.length === 1 ? "" : "s"} unreachable</span>}</>,
      help: `${f.help ?? ""} Venues: ${venues.join(", ")}.${missing.length > 0 ? ` Not reachable: ${missing.join(", ")} — missing, not zero.` : ""}`.trim() } : f) };
  }, [load]);

  if (underlying.loading) return <ViewState state={{ status: "loading" }} what="derivative market data" />;
  if (!contract && !underlying.base) return <Notice tone="info">{underlying.why ?? "No verified underlying for this listing."} Derivative context is shown only for a verified asset.</Notice>;
  if (load.status !== "ready") return <ViewState state={load.status === "refused" ? { status: "error", reason: load.reason } : load} what="derivative market data" retry={retry} />;
  const rows = load.value.rows;
  const label = underlying.base ?? parts?.base ?? "the asset";
  const failed = load.value.errors;
  const liq = history.status === "ready" ? history.value.panels.find((p) => p.key === "liquidations") : undefined;
  const liqFigures: KeyFigure[] = [];
  if (liq) {
    for (const key of ["liq_long", "liq_short"] as const) {
      const s = liq.series.find((x) => x.key === key);
      if (!s) continue;
      let i = s.values.length - 1;
      while (i >= 0 && s.values[i] === null) i--;
      if (i >= 0) liqFigures.push({ key, label: key === "liq_long" ? "Long liquidations" : "Short liquidations",
        value: `$${compact(Math.abs(s.values[i]!))}`, sub: `Gate only · ${new Date(s.t0 + i * 86_400_000).toISOString().slice(0, 10)}`,
        help: "Gate's own daily total for its USDT perpetual — one venue, not the market." });
    }
  }

  return (
    <div className="space-y-8 pb-6" data-derivatives="">
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
          <ContextNote label={label} />
          {history.status === "ready" && <SourceChip sources={history.value.sources} label="History sources" />}
        </div>
        {/* R26 §2: the market-wide measures lead; one venue's liquidations are secondary. */}
        {summary && rows.length > 0 && <KeyFigures size="primary" label={`${label} derivatives at a glance`} items={summary.figures} />}
        {liqFigures.length > 0 && <SecondaryFigures label={`${label} liquidations`} items={liqFigures} />}
      </section>

      <section className="space-y-2">
        <ViewHeading right={<span className="text-[12px] text-ink-faint">{contract ? "This contract's own venue figures — a cross-venue comparison comes from a verified spot listing, never matched by contract code" : `Perpetuals whose venue names ${label} in its own contract metadata`} · live snapshot</span>}>
          By venue
        </ViewHeading>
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

      {!contract && (
        history.status === "loading" ? <p role="status" className="text-sm text-ink-muted">Reading venue history…</p>
          : history.status === "refused" ? <Notice tone="info">{history.reason}</Notice>
            : history.status === "error" ? <Notice tone="error">Derivatives history could not be read: {history.reason}{" "}
              <button type="button" onClick={retryHistory} className="underline">Try again</button></Notice>
              : (
                <section className="space-y-6">
                  <ViewHeading>History</ViewHeading>
                  <PanelGrid panels={history.value.panels} sources={history.value.sources} />
                  <NotShown what={`${label} derivatives`} items={history.value.unavailable} />
                </section>
              )
      )}
    </div>
  );
}
