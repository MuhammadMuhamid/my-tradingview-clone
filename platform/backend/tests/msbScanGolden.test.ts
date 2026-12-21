/**
 * R26 perf — `marketStructure` (MSB-OB) pinned to the output it had before its
 * order-block scans were made O(1) per bar (ta/core.ts `lastMatch`).
 *
 * The digests were produced by the unchanged code (commit 13bc14f0) over the
 * same SYNTHETIC series: every market state, pivot, zig-zag segment, break,
 * zone (with its left/right edges and removal bar) and zone hit. A different
 * digest is a changed indicator, chart drawing and msb_sr / msb_st backtest.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { marketStructure } from "../src/ta/core";

/** SYNTHETIC: a seeded random walk with swings, doji bars (open == close) and flat runs. */
function series(n: number, seed: number) {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const open: number[] = [], high: number[] = [], low: number[] = [], close: number[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    const r = rnd();
    px = r < 0.08 ? o : Math.max(1, o * (1 + Math.sin(i / (40 + (seed % 37))) * 0.004 + (rnd() - 0.5) * 0.02));
    open.push(o); close.push(px);
    high.push(Math.max(o, px) * (1 + rnd() * 0.004));
    low.push(Math.min(o, px) * (1 - rnd() * 0.004));
  }
  return { open, high, low, close };
}

export const MSB_CASES: { n: number; seed: number; len: number; fib: number }[] = [
  { n: 3000, seed: 1, len: 9, fib: 0.33 }, { n: 3000, seed: 2, len: 20, fib: 0.33 },
  { n: 5000, seed: 3, len: 10, fib: 0.33 }, { n: 5000, seed: 4, len: 3, fib: 0 },
  { n: 2000, seed: 5, len: 1, fib: 0.5 }, { n: 4000, seed: 6, len: 50, fib: 0.2 },
  { n: 400, seed: 7, len: 7, fib: 0.33 }, { n: 60, seed: 8, len: 9, fib: 0.33 },
];

export function msbDigest(c: (typeof MSB_CASES)[number]): string {
  const { open, high, low, close } = series(c.n, c.seed);
  return createHash("sha256").update(JSON.stringify(marketStructure(open, high, low, close, c.len, c.fib))).digest("hex");
}

const GOLDEN: string[] = [
  "f5fd184428f1e9b8eeee4c869ea7340eff7cb1c56d9bf1b8de39e6058a435add",
  "f9f02d5f7c76d3f2a6cc063898ff40847fe8a25d7e303f9b5e839ddcbff0bbd9",
  "96e34a98d4f4c81c1b5a3f3f49add5e85e279ec1005ec32bc920784807cbad19",
  "451b5e776025fa22600835586ef54d4c394ddc47bdf7197dab0002fabdd853e7",
  "93a134ed81787785e6aae2af559de031e285f2f4942265d77adcc52d7903c2d2",
  "0e6854caecc78097a5b2cc48f8023c7df694bbecb70a49c58b36ad433fb591f9",
  "fc0c3764209aeb0becbb317b4d90587e1d7eaaf7b9e784c3cb64975f00f5b891",
  "2c2651b9c5373b4b45e34277d84db6f2ae61f6f89936a8b7a3aa1ef255c3f8cb",
];

test("the cases are not trivial: zones, breaks and hits on most of them", () => {
  const busy = MSB_CASES.filter((c) => {
    const { open, high, low, close } = series(c.n, c.seed);
    const ms = marketStructure(open, high, low, close, c.len, c.fib);
    return ms.zones.length > 4 && ms.breaks.length > 2 && ms.hits.length > 0;
  });
  assert.ok(busy.length >= 6, `${busy.length} busy cases`);
});

test("SYNTHETIC: marketStructure is unchanged on every case (digests from the code before the R26 change)", () => {
  assert.equal(GOLDEN.length, MSB_CASES.length);
  MSB_CASES.forEach((c, i) => assert.equal(msbDigest(c), GOLDEN[i], `case ${JSON.stringify(c)}`));
});
