/**
 * JOURNEYS-A: a study that cannot draw on this chart says why on its legend row.
 *
 * Trading Sessions and Opening Range are time-of-day studies; on daily bars
 * they return `unavailable` with a sentence. The Objects panel showed it, but
 * the legend row the reader is looking at read "∅ ∅ ∅" with no reason.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { render, closeBrowser, resetBrowser, settle } from "./harness/env";
import { useNativeStudies, type NativeStudiesApi } from "@/lib/useNativeStudies";
import type { Candle, Interval } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const bars = (interval: Interval, ms: number): Candle[] => Array.from({ length: 120 }, (_, i) => ({
  symbol: "BTCUSD", interval,
  openTime: Date.UTC(2026, 0, 5) + i * ms,
  open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i,
  volume: 1_000, closeTime: Date.UTC(2026, 0, 5) + (i + 1) * ms - 1,
}));

async function mount(interval: Interval, ms: number, scope: string): Promise<() => NativeStudiesApi> {
  let latest: NativeStudiesApi | null = null;
  const candles = bars(interval, ms);
  function Pane() {
    latest = useNativeStudies({ candles, interval, scope });
    return null;
  }
  render(<Pane />);
  await settle();
  return () => { assert.ok(latest); return latest; };
}

test("on daily bars, Trading Sessions' legend row carries the reason it draws nothing", async () => {
  const api = await mount("1d", 86_400_000, "u1");
  await act(async () => { api().add("trading_sessions"); });
  await settle(4);
  const mine = api().overlays.filter((o) => o.instanceTitle === "Trading Sessions");
  assert.ok(mine.length > 0, "the study has no legend overlays");
  const note = mine.find((o) => o.instanceNote)?.instanceNote ?? "";
  assert.ok(note.length > 0, "no reason on the legend row");
  const row = api().rows.find((r) => r.name === "Trading Sessions");
  assert.equal(note, row?.unavailable, "the legend and the Objects panel say the same thing");
});

test("on intraday bars the same study carries no note", async () => {
  const api = await mount("15m", 900_000, "u2");
  await act(async () => { api().add("trading_sessions"); });
  await settle(4);
  const mine = api().overlays.filter((o) => o.instanceTitle === "Trading Sessions");
  assert.ok(mine.length > 0);
  assert.equal(mine.some((o) => o.instanceNote), false);
});
