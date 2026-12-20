"use client";
/**
 * Derivatives (R23 C4, bounded): perpetual contracts on the same underlying,
 * per venue — open interest, funding and basis as each venue's public market
 * data reports them, through the existing cross-venue comparison
 * (`/api/market/v1/compare`). Read once when opened; no polling.
 *
 * Kept apart from spot on purpose: this is market context, not something to
 * trade here. Contracts are not spot ownership; the Shariah screen treats
 * derivatives as excluded, and nothing here enables futures, shorting,
 * leverage or an order. Each venue's figure is its own, in its own unit:
 * nothing is summed into a "total" the venues never reported together.
 */
import type { ReactNode } from "react";
import { api, type DerivativeInstrument, type DerivativeObservation, type QuantityUnit } from "@/lib/api";
import { canonicalDisplayParts } from "@/lib/instrument";
import { fmtPrice } from "@/lib/format";
import { Notice } from "@/components/ui";
import { compact } from "@/components/analysis/charts";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { useCryptoAnalysis } from "@/components/analysis/AssetFactsView";

function unitLabel(unit: QuantityUnit, base: string, settlement: string): string {
  return unit === "base" ? base : unit === "quote" ? settlement : unit === "usd" ? "USD" : "contracts";
}
const hours = (ms: number) => { const h = ms / 3_600_000; return Number.isInteger(h) ? `${h}h` : `${Math.round(ms / 60_000)}m`; };
const signedPct = (v: number, digits: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(digits)}%`;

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

type Row = { instrument: DerivativeInstrument; quote: DerivativeObservation | undefined };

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

  if (underlying.loading) return <p role="status" className="py-8 text-sm text-ink-muted">Checking the asset identity…</p>;
  if (!contract && !underlying.base) return <Notice tone="info">{underlying.why ?? "No verified underlying for this listing."} Derivative context is shown only for a verified asset.</Notice>;
  if (load.status === "loading") return <p role="status" className="py-8 text-sm text-ink-muted">Reading venues&apos; perpetual contracts…</p>;
  if (load.status === "refused" || load.status === "error") {
    return <Notice tone="error">Derivative market data could not be read: {load.reason}{" "}
      <button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  }
  const rows = load.value.rows;
  const label = underlying.base ?? parts?.base ?? "the asset";
  const failed = load.value.errors;
  return (
    <div className="space-y-4">
      <Notice tone="warn">
        Market context only — separate from the spot listing. Contracts are not ownership of {label}; the Shariah screen
        excludes derivatives, and nothing here enables futures, shorting, leverage or an order.
      </Notice>
      <p className="text-[12px] text-ink-faint">
        {contract ? "This contract's own venue figures. Cross-venue comparison is offered from a spot listing whose asset identity is verified, never matched by contract code." :
          `Perpetuals whose venue names the verified underlying ${label} in its own contract metadata.`} Each figure is that venue&apos;s, in its own unit,
        as of its own time; funding is per the venue&apos;s interval; basis = (mark − index) ÷ index. Nothing is added across venues.
      </p>
      {rows.length === 0 ? <Notice tone="info">No reachable venue lists a perpetual on {label} right now.</Notice> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-[12px]">
            <thead><tr className="text-ink-muted">
              {["Venue · contract", "Settles", "Mark", "Funding", "Open interest", "Basis", "As of"].map((h, i) => (
                <th key={h} scope="col" className={`px-2 py-1 font-medium ${i < 2 ? "text-left" : "text-right"}`}>{h}</th>))}
            </tr></thead>
            <tbody>
              {rows.map(({ instrument, quote }) => {
                const id = instrument.identity;
                const oi = quote?.openInterest;
                return (
                  <tr key={id.canonicalId} className="border-t border-border">
                    <td className="px-2 py-1 text-ink">{id.venueId} · {instrument.listing.providerSymbol}</td>
                    <td className="px-2 py-1 text-ink-muted">{id.settlementAsset}</td>
                    <td className="px-2 py-1 text-right tabular text-ink">{quote?.prices.mark ? fmtPrice(quote.prices.mark) : "—"}</td>
                    <td className="px-2 py-1 text-right tabular text-ink">{quote?.funding ? `${signedPct(quote.funding.rate, 4)} / ${hours(quote.funding.intervalMs)}` : "—"}</td>
                    <td className="px-2 py-1 text-right tabular text-ink"
                      title={oi?.converted ? `${compact(oi.value)} ${unitLabel(oi.unit, id.baseAsset, id.settlementAsset)} as reported; the venue states the ${unitLabel(oi.converted.unit, id.baseAsset, id.settlementAsset)} equivalent` : undefined}>
                      {!oi ? "—" : oi.converted
                        ? `${compact(oi.converted.value)} ${unitLabel(oi.converted.unit, id.baseAsset, id.settlementAsset)}`
                        : `${compact(oi.value)} ${unitLabel(oi.unit, id.baseAsset, id.settlementAsset)}`}
                    </td>
                    <td className="px-2 py-1 text-right tabular text-ink">{quote?.basis ? signedPct(quote.basis.rate, 3) : "—"}</td>
                    <td className="px-2 py-1 text-right tabular text-ink-faint">{quote ? new Date(quote.observedAt).toISOString().slice(11, 19) + " UTC" : "no quote"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {failed.length > 0 && (
        <p className="text-[11px] text-ink-faint">Not reachable from this server: {failed.map((f) => f.providerId).join(", ")} — their contracts are missing above, not zero.</p>
      )}
      <p className="text-[11px] text-ink-faint">Liquidations, long/short ratios, historical open interest and on-chain/social metrics are not shown: no licensed, reachable source is connected for them.</p>
    </div>
  );
}
