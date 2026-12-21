"use client";
/**
 * R25 (review G1-2): what the server says about a listing, for the category registry — today
 * whether a crypto spot listing's asset is VERIFIED by the curated mapping. One static read per
 * listing (`/api/market/v1/analysis/identity`, no upstream source), cached for the session and
 * shared by the switcher and the workspace, so the menu never offers Financials/Derivatives that
 * would only open a refusal. Unknown (loading, or a server without the route) → null, and the
 * market type decides as before.
 */
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { analysisInstrumentId, marketKind, UNKNOWN_CONTEXT, type ViewContext } from "@/lib/analysis/workspace";

const cache = new Map<string, Promise<ViewContext>>();
const settled = new Map<string, ViewContext>();
export function clearViewContextCache(): void { cache.clear(); settled.clear(); }

function contextFor(symbol: string): Promise<ViewContext> {
  const id = analysisInstrumentId(symbol) ?? symbol;
  let hit = cache.get(id);
  if (!hit) {
    hit = api.analysisIdentity(id)
      .then((r) => ({ cryptoVerified: r.crypto.ok }))
      .catch(() => UNKNOWN_CONTEXT) // a server without the route (or a failed read): unknown for this session, asked once
      .then((ctx) => { if (ctx.cryptoVerified !== null) settled.set(symbol, ctx); return ctx; });
    cache.set(id, hit);
  }
  return hit;
}

export function useViewContext(symbol: string): ViewContext {
  const needs = marketKind(symbol) === "crypto_spot";
  const [ctx, setCtx] = useState<ViewContext>(() => settled.get(symbol) ?? UNKNOWN_CONTEXT);
  useEffect(() => {
    if (!needs) { setCtx(UNKNOWN_CONTEXT); return; }
    const known = settled.get(symbol);
    if (known) { setCtx(known); return; }
    setCtx(UNKNOWN_CONTEXT);
    let live = true;
    void contextFor(symbol).then((c) => { if (live) setCtx(c); });
    return () => { live = false; };
  }, [symbol, needs]);
  return ctx;
}
