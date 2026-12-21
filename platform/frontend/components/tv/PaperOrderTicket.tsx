"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  api, ApiError, type PaperAssumptions, type PaperOrderResult, type PaperPosition, type PaperQuote,
} from "@/lib/api";
import { canonicalDisplayParts } from "@/lib/instrument";
import { autoPriceDigits, fmtNum, fmtPrice, fmtPriceAt } from "@/lib/format";
import { usePriceTick } from "@/lib/instrumentTick";
import { Button, TextInput } from "@/components/ui";
import type { TicketSideRequest } from "@/lib/chartQuote";
import { startVisiblePolling } from "@/lib/visiblePolling";

/**
 * R20-Q1 (owner decision 2026-12-20 §3): a MANUAL PAPER order for the chart's
 * instrument. The Platform simulates it with its own paper engine at the
 * reference shown here; nothing is sent to an exchange, broker, testnet or the
 * Execution Bot. Every assumption the simulation makes is on this panel, and
 * a refusal (stale or missing data, closed market, Shariah) is shown in the
 * server's own words — never a fill.
 */
const QUOTE_REFRESH_MS = 30_000;

/** A server refusal is product copy; anything else (network, fixture, 5xx) is not. */
function refusalText(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.code !== null ? error.detail : fallback;
}

/** A quantity or fee as entered/stored, without padding zeros ("0.5", not "0.50000000"). */
const plain = (n: number): string => Number(n.toPrecision(12)).toLocaleString("en-US", { maximumFractionDigits: 12 });
const newKey = (): string => `paper-${crypto.randomUUID()}`;
const utcMinute = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const BASIS: Record<PaperQuote["reference"]["basis"], string> = {
  last_close: "close", ask_close: "ask close", bid_close: "bid close",
};

export function PaperOrderTicket({ instrument, requestedSide = null, onSideUsed }: {
  instrument: string;
  /**
   * R22-02: the chart's Buy/Sell. Each new request (`seq`) selects its side,
   * exactly as pressing that side here would — also when the ticket is
   * already open, and on every switch. It fills in nothing else and submits
   * nothing: the order is placed only by `Place paper buy/sell` below.
   */
  requestedSide?: TicketSideRequest | null;
  /** Called once the request is applied, so it is consumed and never replayed on a later open. */
  onSideUsed?: (seq: number) => void;
}) {
  const identity = canonicalDisplayParts(instrument);
  // R23 A4: the instrument's own tick prints its prices here as on the chart (display only; the order carries exact values).
  const tick = usePriceTick(instrument);
  const price = (value: number | null | undefined): string =>
    tick !== null && value !== null && value !== undefined ? fmtPriceAt(value, autoPriceDigits(tick)) : fmtPrice(value);
  const [side, setSide] = useState<"BUY" | "SELL">(() => requestedSide?.side ?? "BUY");
  const [orderType, setOrderType] = useState<"MARKET" | "LIMIT">("MARKET");
  const [quantity, setQuantity] = useState("");
  const [limitPrice, setLimitPrice] = useState("");
  const [quote, setQuote] = useState<PaperQuote | null>(null);
  const [quoteRefusal, setQuoteRefusal] = useState<string | null>(null);
  const [assumptions, setAssumptions] = useState<PaperAssumptions | null>(null);
  const [position, setPosition] = useState<PaperPosition | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PaperOrderResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // One key per submission attempt: a retry after a lost answer reuses it, so
  // the server returns the stored outcome instead of simulating twice.
  const key = useRef<string>(newKey());

  const loadState = useCallback(async (signal?: AbortSignal) => {
    try {
      const state = await api.paperState(instrument, signal);
      setAssumptions(state.assumptions);
      setPosition(state.positions.find((p) => p.instrumentId === instrument) ?? null);
    } catch { /* the quote line already says whether paper pricing works */ }
  }, [instrument]);

  useEffect(() => {
    const controller = new AbortController();
    setPosition(null); setResult(null); setFailure(null); key.current = newKey();
    void loadState(controller.signal);
    return () => controller.abort();
  }, [loadState]);

  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const read = () => api.paperQuote(instrument, side, controller.signal)
      .then((next) => { if (live) { setQuote(next); setQuoteRefusal(null); setAssumptions(next.assumptions); } })
      .catch((error: unknown) => {
        if (!live || controller.signal.aborted) return;
        setQuote(null);
        setQuoteRefusal(refusalText(error, "Paper pricing could not be checked right now."));
      });
    setQuote(null); setQuoteRefusal(null);
    void read();
    const stop = startVisiblePolling(() => { void read(); }, QUOTE_REFRESH_MS);
    return () => { live = false; controller.abort(); stop(); };
  }, [instrument, side]);

  const terms = (next: () => void) => () => { next(); key.current = newKey(); setResult(null); setFailure(null); };

  const appliedSide = useRef<number | null>(requestedSide?.seq ?? null);
  useEffect(() => {
    if (!requestedSide) return;
    // Applied by the initial state on mount, or here when the ticket is already open.
    if (appliedSide.current !== requestedSide.seq) {
      appliedSide.current = requestedSide.seq;
      terms(() => setSide(requestedSide.side))();
    }
    onSideUsed?.(requestedSide.seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedSide]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setFailure(null); setResult(null);
    try {
      const placed = await api.paperOrder({ idempotencyKey: key.current, instrument, side, orderType,
        quantity: quantity.trim(), ...(orderType === "LIMIT" ? { limitPrice: limitPrice.trim() } : {}) });
      setResult(placed);
      key.current = newKey();
      await loadState();
    } catch (error) {
      // A refusal is an answer: the next submission is a new attempt. A lost
      // answer (network) keeps the key, so pressing again cannot double-fill.
      if (error instanceof ApiError) key.current = newKey();
      setFailure(refusalText(error, "The paper order could not be sent. Nothing was simulated; you can try again."));
    } finally { setBusy(false); }
  }

  if (!identity) return null;
  const baseUnit = identity.base;
  const quoteUnit = identity.quote;
  const ref = quote?.reference;
  const order = result?.order;
  const valid = /^\d+(\.\d+)?$/.test(quantity.trim()) && Number(quantity) > 0
    && (orderType === "MARKET" || (/^\d+(\.\d+)?$/.test(limitPrice.trim()) && Number(limitPrice) > 0));
  return <section data-paper-ticket aria-label="Paper order" className="mt-3 rounded border border-border p-2 text-xs">
    <div className="flex items-center justify-between">
      <h3 className="text-xs font-semibold text-ink">Paper order</h3>
      <span data-paper-badge className="rounded border border-warn/40 px-1.5 py-0.5 text-[10px] font-semibold text-warn">PAPER</span>
    </div>
    <p className="mt-1 text-[11px] leading-4 text-ink-muted">Simulated by Trading Scene. Never sent to an exchange, broker or the Execution Bot.</p>
    <form onSubmit={submit} className="mt-2 space-y-2">
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border" role="group" aria-label="Order side">
        {(["BUY", "SELL"] as const).map((s) => <button key={s} type="button" aria-pressed={side === s}
          onClick={terms(() => setSide(s))}
          className={`py-1.5 text-xs font-semibold transition-colors ${side === s
            ? (s === "BUY" ? "bg-up/20 text-up" : "bg-down/20 text-down")
            : "bg-surface text-ink-muted hover:bg-state-hover hover:text-ink"}`}>{s}</button>)}
      </div>
      <div className="flex border-b border-border" role="tablist" aria-label="Order type">
        {(["MARKET", "LIMIT"] as const).map((t) => <button key={t} type="button" role="tab" aria-selected={orderType === t}
          onClick={terms(() => setOrderType(t))}
          className={`px-2 py-1 text-[11px] ${orderType === t ? "border-b-2 border-ink text-ink" : "text-ink-muted hover:text-ink"}`}>
          {t === "MARKET" ? "Market" : "Limit"}</button>)}
      </div>
      <label className="block text-[11px] text-ink-faint">Quantity ({baseUnit})
        <TextInput data-paper-quantity inputMode="decimal" value={quantity} onChange={(e) => { setQuantity(e.target.value); key.current = newKey(); }}
          className="mt-0.5 w-full" /></label>
      {orderType === "LIMIT" && <label className="block text-[11px] text-ink-faint">Limit price ({quoteUnit})
        <TextInput data-paper-limit inputMode="decimal" value={limitPrice} onChange={(e) => { setLimitPrice(e.target.value); key.current = newKey(); }}
          className="mt-0.5 w-full" /></label>}
      {ref ? <p data-paper-reference className="text-[11px] leading-4 text-ink-muted">
          Reference {price(ref.price)} {quoteUnit} · 1-min {BASIS[ref.basis]} {utcMinute(ref.barOpenAt)} · {ref.source} · {Math.round(ref.ageMs / 1000)} s old</p>
        : quoteRefusal ? <p data-paper-refusal role="status" className="rounded border border-warn/40 bg-warn/10 p-1.5 text-[11px] leading-4 text-warn">
          Paper orders unavailable now: {quoteRefusal}</p>
        : <p className="text-[11px] text-ink-faint">Checking the reference price…</p>}
      <Button type="submit" disabled={busy || !valid || !ref} className="w-full">
        {busy ? "Simulating…" : `Place paper ${side === "BUY" ? "buy" : "sell"}`}</Button>
    </form>
    {order && <p data-paper-result role="status" className="mt-2 text-[11px] leading-4 text-ink">
      {order.status === "filled"
        ? `Paper ${order.side} filled: ${plain(order.fillQuantity ?? 0)} ${baseUnit} at ${price(order.fillPrice)}, fee ${plain(order.fee ?? 0)} ${quoteUnit} (${order.feeRatePct}%).`
          + (order.realisedPnl !== null ? ` Realized ${fmtNum(order.realisedPnl, 2)} ${quoteUnit} after fees.` : "")
        : `Paper limit not filled. ${order.detail ?? ""}`}
      {result?.replayed ? " (Already recorded; not simulated twice.)" : ""}</p>}
    {failure && <p role="alert" className="mt-2 rounded border border-warn/40 bg-warn/10 p-1.5 text-[11px] leading-4 text-warn">{failure}</p>}
    <p data-paper-position className="mt-2 text-[11px] text-ink-muted">{position
      ? `Paper position: ${plain(position.qty)} ${baseUnit}${position.entryPrice !== null ? ` · entry ${price(position.entryPrice)}` : ""}`
      : "No paper position in this instrument."}</p>
    {assumptions && <details data-paper-assumptions className="mt-2 text-[11px] leading-4 text-ink-muted">
      <summary className="cursor-pointer hover:text-ink">How paper orders are simulated</summary>
      <ul className="mt-1 list-disc space-y-1 pl-4">
        <li>{assumptions.reference}</li><li>{assumptions.freshness}</li><li>Fee: {assumptions.fees}</li>
        <li>{assumptions.slippage}</li><li>{assumptions.limit}</li><li>{assumptions.position}</li>
        <li>{assumptions.sizing}</li><li>{assumptions.separation}</li>
      </ul>
    </details>}
  </section>;
}
