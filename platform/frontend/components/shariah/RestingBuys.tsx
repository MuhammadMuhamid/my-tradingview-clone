"use client";

/*
 * R26 M-3 (owner decision 2026-12-21): resting LIMIT BUYs under Shariah Mode.
 *
 * A LIMIT BUY already working at the exchange creates its exposure when it
 * fills, which can be after Mode was turned on or after an asset stopped being
 * ELIGIBLE. Nothing is cancelled on its own: this lists the account's resting
 * BUYs with the server's current answer, preselects the ones a BUY would now be
 * refused for, and cancels only what the owner confirms. SELL orders (exits,
 * protective, reduce-only) are never listed or cancelled. Stays visible while
 * any affected order is still resting.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Checkbox, Notice } from "@/components/ui";
import { ShariahRequestError, shariahApi, type ShariahRestingBuy, type ShariahRestingBuyCancel } from "@/lib/shariah";

const OUTCOME_WORD: Record<ShariahRestingBuyCancel["outcome"], string> = {
  canceled: "cancelled", already_terminal: "no longer resting", unknown: "outcome unknown — check the order",
  failed: "not cancelled — still working", not_a_buy: "not a BUY (left alone)", not_found: "not found",
};

const requestId = () => `rbc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;

export function RestingBuys({ modeOn, reloadKey = 0 }: { modeOn: boolean; reloadKey?: number }) {
  const [orders, setOrders] = useState<ShariahRestingBuy[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ShariahRestingBuyCancel[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const answer = await shariahApi.restingBuys();
      setOrders(answer.orders);
      setSelected(new Set(answer.orders.filter((o) => o.affected).map((o) => o.id)));
      setFailed(null);
    } catch (e) {
      setOrders(null);
      // A server without this read (404) has nothing to offer; any other failure is said.
      setFailed(e instanceof ShariahRequestError && e.status === 404 ? null
        : "Your resting BUY orders could not be read, so none are shown. Nothing was changed.");
    }
  }, []);
  useEffect(() => { if (modeOn) void load(); else { setOrders(null); setResults(null); } }, [modeOn, load, reloadKey]);

  if (!modeOn) return null;
  if (failed) return <div data-resting-buys-unavailable><Notice tone="warn" role="status">{failed}</Notice></div>;
  const affected = (orders ?? []).filter((o) => o.affected);
  if (affected.length === 0 && !results) return null;

  const cancel = async () => {
    setBusy(true); setConfirming(false);
    try {
      const answer = await shariahApi.cancelRestingBuys([...selected], requestId());
      setResults(answer.results);
      await load();
    } catch (e) {
      setFailed(`The cancel did not complete: ${e instanceof Error ? e.message : String(e)}. Some orders may still be working.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-3" data-resting-buys>
      <Notice tone="warn" role="status">
        {affected.length > 0 && <>
          <span className="block font-semibold">
            {affected.length} resting BUY order{affected.length === 1 ? "" : "s"} could still fill for assets your
            Shariah Mode now refuses
          </span>
          <span className="block">
            They were placed before and are still working at the exchange; nothing has been cancelled. Choose which
            to cancel. SELL orders and protective exits are never touched, and nothing you hold is sold.
          </span>
          <ul className="my-2 text-xs">
            {affected.map((o) => (
              <li key={o.id} className="flex items-center gap-2 py-0.5">
                <Checkbox label={`Cancel the resting BUY of ${o.symbol}`} checked={selected.has(o.id)}
                  disabled={busy} onChange={(on) => setSelected((prev) => {
                    const next = new Set(prev);
                    if (on) next.add(o.id); else next.delete(o.id);
                    return next;
                  })} />
                <span className="text-ink">{o.symbol}</span>
                <span className="tabular text-ink-muted">
                  LIMIT {o.limitPrice ?? "?"} · {o.requestedBaseQty ?? o.requestedQuoteQty ?? "?"} · {o.status.replace("_", " ")}
                </span>
              </li>
            ))}
          </ul>
          {!confirming ? (
            <Button variant="primary" disabled={busy || selected.size === 0} onClick={() => setConfirming(true)}>
              Cancel {selected.size} selected resting BUY{selected.size === 1 ? "" : "s"}
            </Button>
          ) : (
            <span className="flex flex-wrap items-center gap-2">
              <span>Cancel {selected.size} order{selected.size === 1 ? "" : "s"} at the exchange now?</span>
              <Button variant="primary" disabled={busy} onClick={() => void cancel()}>Yes, cancel them</Button>
              <Button disabled={busy} onClick={() => setConfirming(false)}>Keep them</Button>
            </span>
          )}
        </>}
        {results && (
          <ul className="mt-2 text-xs" data-resting-buys-results>
            {results.map((r) => (
              <li key={r.orderId}>{r.symbol ?? r.orderId}: {OUTCOME_WORD[r.outcome]}</li>
            ))}
          </ul>
        )}
      </Notice>
    </div>
  );
}
