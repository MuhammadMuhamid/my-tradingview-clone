"use client";

import { useEffect, useState } from "react";
import { api, type TraditionalInstrumentResponse } from "@/lib/api";
import { canonicalDisplayParts, displayTicker, displayVenue, instrumentTypeLabel } from "@/lib/instrument";
import { shariahApi, type ShariahSymbolStatus } from "@/lib/shariah";
import { ShariahBuyNotice } from "@/components/shariah/ShariahBuyNotice";
import { PaperOrderTicket } from "@/components/tv/PaperOrderTicket";
import type { TicketSideRequest } from "@/lib/chartQuote";

/** Types the Platform paper engine can price from its own data (backend `engine/manualPaper.ts`). */
const PAPER_TYPES = new Set(["spot", "stock", "etf", "fx_pair", "commodity"]);

/**
 * Capability-aware ticket boundary for canonical markets.  X3-X5 order APIs
 * require a durable deployment/dedupe/bar identity, so this panel never
 * fabricates an ad-hoc Bot intent. It states the exact sandbox surface and
 * rejects products that cannot be ordered before any Bot request can exist.
 *
 * R20-Q1 (owner decision 2026-12-20 §3): for spot, stocks/ETFs and FX/metals
 * it places MANUAL PAPER orders, simulated by the Platform and never sent to
 * an exchange, broker or the Bot (`PaperOrderTicket`). The provider's own
 * sandbox list stays a fact beside it, never the ticket's mode.
 */
export function WorkstationOrderTicket({ instrument, requestedSide = null, onSideUsed }: {
  instrument: string;
  onSideUsed?: (seq: number) => void;
  /** R22-02: a side chosen on the chart's status line, for this instrument. Preselects; never submits. */
  requestedSide?: TicketSideRequest | null;
}) {
  const identity = canonicalDisplayParts(instrument);
  const [metadata, setMetadata] = useState<TraditionalInstrumentResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setMetadata(null);
    setError(null);
    void api.traditionalInstrument(instrument, controller.signal).then(setMetadata)
      .catch((cause) => { if (!controller.signal.aborted) setError((cause as Error).message); });
    return () => controller.abort();
  }, [instrument]);
  /*
   * OWNER17 SH-01C: a spot listing's Shariah status is the gate's answer for
   * THIS exact listing and this account — never the Binance pair's or another
   * venue's. R20-09: every other type asks the same gate too, which answers
   * by instrument type (a conventional derivative is EXCLUDED; an index, FX
   * pair, metal, stock or fund is REVIEW), so the ticket labels it under
   * Shariah Mode instead of staying silent. The chart itself stays usable.
   */
  const [shariah, setShariah] = useState<ShariahSymbolStatus | null>(null);
  const known = identity !== null;
  useEffect(() => {
    setShariah(null);
    if (!known) return;
    let current = true;
    void shariahApi.status(instrument).then((status) => { if (current) setShariah(status); })
      .catch(() => { if (current) setShariah(null); });
    return () => { current = false; };
  }, [instrument, known]);
  if (!identity) return null;
  const item = metadata?.instrument;
  const continuous = identity.type === "continuous_future";
  const reference = identity.type === "index";
  const expired = item?.listing.status === "delisted" || (identity.expiry ? Date.parse(identity.expiry) < Date.now() : false);
  const availability = item?.execution.availability;
  const sandbox = availability?.paper === true || availability?.testnet === true;
  /*
   * R20-05: what the PROVIDER lists for this exact instrument, in its own
   * words. The badge used to be derived from the instrument type
   * ("COINBASE PAPER / TESTNET") and so contradicted a provider that lists
   * no sandbox at all. This ticket never sends an order to a provider
   * sandbox whatever the answer: its mode is "Paper" (Platform simulation,
   * R20-Q1) or "View only", and the provider's list is a fact beside it.
   */
  const listed = availability
    ? (["paper", "testnet", "live"] as const).filter((key) => availability[key])
      .map((key) => ({ paper: "Paper", testnet: "Testnet", live: "Live" })[key])
    : [];
  const sandboxLine = error ? "Could not be checked" : !item ? "Checking…"
    : listed.length ? listed.join(", ") : "None listed";
  const paperType = PAPER_TYPES.has(identity.type);
  const blocker = error ? "Capability could not be verified."
    : reference ? "Reference indices are not orderable instruments."
    : continuous ? "Continuous futures are research series; choose a specific contract."
      : expired ? "This contract/listing is expired or delisted."
        : item && !sandbox && !paperType ? "The provider reports no paper, demo or testnet capability for this instrument." : null;
  // Paper needs no provider sandbox: the Platform simulates it from its own data,
  // and the paper route refuses (in words) whatever it cannot price.
  const paper = paperType && !error && !reference && !continuous && !expired;
  const venue = displayVenue(instrument) ?? identity.venue;
  const kind = instrumentTypeLabel(identity.type);
  return <aside data-order-ticket className="flex h-full w-[85vw] max-w-[294px] shrink-0 flex-col overflow-y-auto border-l border-border bg-surface p-4 md:w-[294px]">
    <div className="flex items-center justify-between gap-2"><h2 className="text-sm font-semibold text-ink">Order ticket</h2>
      <span data-ticket-mode className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${error || paper
        ? "border-warn/40 text-warn" : "border-border text-ink-muted"}`}>{paper ? "Paper" : error ? "Unverified" : "View only"}</span></div>
    <p data-ticket-instrument className="mt-2 text-xs text-ink">
      <span className="font-semibold">{displayTicker(instrument)}</span>
      <span className="text-ink-muted"> · {venue} · {kind[0]}{kind.slice(1).toLowerCase()}</span></p>
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] leading-4">
      <dt className="text-ink-faint">Orders</dt><dd data-ticket-orders className="text-ink-muted">{paper
        ? "Paper only (simulated)" : "Not placed from this ticket"}</dd>
      <dt className="text-ink-faint">Provider sandbox</dt><dd data-ticket-sandbox className="text-ink-muted">{sandboxLine}</dd>
    </dl>
    <div className="mt-3 empty:hidden"><ShariahBuyNotice status={shariah}
      href={shariah?.shariah.assetId ? `/shariah?asset=${encodeURIComponent(shariah.shariah.assetId)}` : "/shariah?view=screening"} /></div>
    {paper && <PaperOrderTicket instrument={instrument} requestedSide={requestedSide} onSideUsed={onSideUsed} />}
    {blocker ? <p role="alert" className="mt-3 rounded border border-warn/40 bg-warn/10 p-2 text-xs leading-5 text-warn">{blocker} No request was sent to Bot.</p>
      : item && sandbox && <details className="mt-3 rounded border border-border bg-surface-2/50 p-2 text-xs leading-5 text-ink-muted">
        <summary className="cursor-pointer font-medium text-ink">The provider lists a sandbox; this ticket does not use it.</summary>
        <p>{identity.type === "fx_pair" ? "Buy uses ask; sell uses bid. Market/limit only while the provider session is open."
          : identity.type === "stock" || identity.type === "etf" ? "Regular-session market/limit; extended hours requires an eligible limit order."
            : identity.type === "future" ? "Whole contracts, valid tick, active contract and open exchange session required."
              : identity.type === "spot" ? "Base/quote quantity, order type and tick/lot rules must match the selected sandbox provider."
              : "Order type, quantity unit, margin mode, leverage and reduce-only must match provider capability."}</p>
      </details>}
    <div className="mt-auto border-t border-border pt-3 text-[10px] leading-4 text-ink-faint">
      <p>Manual chart orders are available for Binance Spot through the Execution Bot (paper/testnet accounts only). For other markets this ticket places PAPER orders only, simulated by Trading Scene; a market-data connection does not make an instrument tradable.</p>
      <details data-ticket-technical className="mt-2">
        <summary className="cursor-pointer text-ink-muted hover:text-ink">Technical details</summary>
        <p className="mt-1 break-all">{instrument}</p>
        {error && <p className="mt-1 break-words">Catalogue answer: {error}</p>}
        <p className="mt-1">Canonical X3-X5 order routes accept only durable deployment-owned identities. Ad-hoc production activation is intentionally unavailable.</p>
      </details>
    </div>
  </aside>;
}
