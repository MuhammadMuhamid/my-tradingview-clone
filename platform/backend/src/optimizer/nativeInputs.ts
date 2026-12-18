/**
 * RES-01 — what a settings search ran on, recorded so it can be reproduced.
 *
 * Two records, each written once:
 *
 *   - The run's `input_manifest` (at creation): the dataset range and its
 *     in-sample / out-of-sample split, the closed-bar end the range was clamped
 *     to, the fully resolved settings (engine defaults filled in, so a later
 *     change of a default cannot change what a stored run means), objective,
 *     costs, seed and the engine identity. `configDigest` hashes all of it.
 *   - Each tested combination's provenance `dataset` (at execution): a
 *     fingerprint of the exact closed candles the engine simulated, per feed.
 *     The run reports whether every combination saw the same candles.
 *
 * The candle cache holds closed bars. Fingerprints let runs verify the
 * price history they used without copying it into every result.
 */
import { createHash } from "node:crypto";
import type { Candle } from "../types/market";

/** Keys sorted at every level: Postgres jsonb does not keep object key order. */
export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, canonical(o[k])]));
  }
  return v;
}

export const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

export interface FeedFingerprint {
  bars: number;
  firstOpenMs: number | null;
  lastOpenMs: number | null;
  sha256: string;
}

/** Every field the simulation reads, in order. Two equal fingerprints = the same bars. */
export function feedFingerprint(
  candles: readonly Pick<Candle, "openTime" | "closeTime" | "open" | "high" | "low" | "close" | "volume">[],
): FeedFingerprint {
  const hash = createHash("sha256");
  for (const c of candles) {
    hash.update(`${c.openTime},${c.closeTime},${c.open},${c.high},${c.low},${c.close},${c.volume}\n`);
  }
  return {
    bars: candles.length,
    firstOpenMs: candles[0]?.openTime ?? null,
    lastOpenMs: candles.at(-1)?.openTime ?? null,
    sha256: hash.digest("hex"),
  };
}

export interface DatasetFingerprint {
  /** `SYMBOL interval` → that feed's fingerprint, warm-up included. */
  feeds: Record<string, FeedFingerprint>;
  /** One hash over every feed. */
  fingerprint: string;
  /**
   * `SYMBOL interval` → the sha256 of that feed's candles inside the simulated
   * range only (warm-up excluded). What combinations of one search are
   * compared on: warm-up differs with the settings, the range does not.
   */
  windowFeeds?: Record<string, string>;
}

export function datasetFingerprint(
  feeds: Record<string, FeedFingerprint>, windowFeeds?: Record<string, FeedFingerprint>,
): DatasetFingerprint {
  return {
    feeds, fingerprint: digest(feeds),
    ...(windowFeeds ? { windowFeeds: Object.fromEntries(Object.entries(windowFeeds).map(([k, f]) => [k, f.sha256])) } : {}),
  };
}

export interface InputManifest {
  version: "optimization-inputs.v1";
  engine: { version: string; fingerprint: string };
  dataset: {
    provider: string;
    symbol: string;
    timeframe: string;
    /** As asked. */
    requested: { startMs: number; endMs: number };
    /** What every combination runs: the end clamped to the last closed bar at creation. */
    startMs: number;
    endMs: number;
    holdoutFraction: number;
    /** Requested-range split; the engine re-derives it over the covered bars. */
    inSample: { startMs: number; endMs: number };
    outOfSample: { startMs: number; endMs: number };
    /**
     * RESBT-01 review F1: on a venue that keeps only recent history (Kraken),
     * the warm-up start per interval every combination loads, fixed when the
     * search was created. Absent for every other market.
     */
    warmupFloorMs?: Record<string, number>;
  };
  config: {
    strategyKey: string;
    /** Every setting, resolved: engine defaults ∪ the form's base ∪ nothing varied. */
    baseParams: Record<string, unknown>;
    varied: { key: string; values: unknown[] }[];
    objective: unknown;
    budget: number;
    gridSize: number;
    total: number;
    sampled: boolean;
    seed: number | null;
    initialCapital: number;
    commissionPct: number;
    slippageTicks: number;
    /** PINEOPT-01: a Pine search's script, frozen revision and source hash, and the properties it runs with. */
    pine?: Record<string, unknown>;
  };
  /** sha256 over the effective dataset range, config and engine. */
  configDigest: string;
}

export function buildManifest(m: Omit<InputManifest, "version" | "configDigest">): InputManifest {
  const body = { version: "optimization-inputs.v1" as const, ...m };
  // What was typed (`requested`) is recorded but not part of the identity: the
  // effective range is. So "Use these inputs again" — which sends the
  // effective range — reproduces the same digest.
  const { requested: _requested, ...effective } = body.dataset;
  return { ...body, configDigest: digest({ ...body, dataset: effective }) };
}

/**
 * Whether every finished combination simulated the same candles over the
 * search's range. Compared per feed, over the range only (warm-up excluded,
 * review F4): a feed only some combinations load is compared among those.
 * `fingerprint` is the chart feed's (`chartKey`) when all agree on it.
 * Rows without window fingerprints (from before them) are not counted.
 */
export function datasetAgreement(windows: readonly (Record<string, string> | null)[], chartKey: string):
  { fingerprint: string | null; consistent: boolean; recorded: number } {
  const seen = windows.filter((w): w is Record<string, string> => !!w && typeof w === "object");
  const byFeed = new Map<string, Set<string>>();
  for (const w of seen) {
    for (const [feed, sha] of Object.entries(w)) {
      if (!byFeed.has(feed)) byFeed.set(feed, new Set());
      byFeed.get(feed)!.add(sha);
    }
  }
  const consistent = [...byFeed.values()].every((s) => s.size <= 1);
  const chart = byFeed.get(chartKey);
  return {
    fingerprint: consistent && chart && chart.size === 1 ? [...chart][0]! : null,
    consistent,
    recorded: seen.length,
  };
}
