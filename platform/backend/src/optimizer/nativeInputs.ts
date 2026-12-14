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
 * Why not freeze the candles themselves into the database: a run is at most
 * 200 × 100,000 bars, the candle cache keeps closed bars only, and the
 * fingerprint is enough to prove two runs (or two combinations) used the
 * same data — without copying megabytes of JSON per search.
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
export function feedFingerprint(candles: readonly Candle[]): FeedFingerprint {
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
}

export function datasetFingerprint(feeds: Record<string, FeedFingerprint>): DatasetFingerprint {
  return { feeds, fingerprint: digest(feeds) };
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
  };
  /** sha256 over `dataset` + `config` + `engine`: equal digests, equal requests. */
  configDigest: string;
}

export function buildManifest(m: Omit<InputManifest, "version" | "configDigest">): InputManifest {
  const body = { version: "optimization-inputs.v1" as const, ...m };
  return { ...body, configDigest: digest(body) };
}

/**
 * Whether every finished combination simulated the same candles. `null` when
 * none has finished (or none recorded a fingerprint, e.g. a row from before).
 */
export function datasetAgreement(fingerprints: readonly (string | null)[]):
  { fingerprint: string | null; consistent: boolean; recorded: number } {
  const seen = fingerprints.filter((f): f is string => typeof f === "string");
  const distinct = new Set(seen);
  return {
    fingerprint: distinct.size === 1 ? seen[0]! : null,
    consistent: distinct.size <= 1,
    recorded: seen.length,
  };
}
