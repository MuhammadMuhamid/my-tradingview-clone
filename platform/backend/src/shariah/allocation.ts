/**
 * How a research selection is split into files (CONTRACTS.md "Identity").
 *
 * Pure and deterministic. Two ways to ask, one rule underneath:
 *
 * - k files: every file gets floor(N/k) assets and the first (N mod k) files
 *   get one more — 100 → 25·25·25·25, 103 → 26·26·26·25.
 * - at most m per file: k = ceil(N/m), then the same balanced split —
 *   103 at most 25 → 21·21·21·20·20.
 *
 * Refused rather than "tidied": N = 0, k < 1, k > N, m < 1, and any split that
 * would put more than MAX_REVIEW_BATCH_SIZE (100) assets in one file — that is
 * the existing per-file limit of the results importer, so a file larger than
 * it could never be imported back.
 *
 * Choosing a file size is not a religious decision; nothing here touches
 * TS_SHARIAH_V1.
 */
import { MAX_REVIEW_BATCH_SIZE } from "./reviewPack";

export type AllocationRequest = { fileCount: number } | { maxPerFile: number };

export type AllocationResult =
  | { ok: true; sizes: number[] }
  | { ok: false; error: string; /** Only the per-file limit was exceeded (the request itself is well formed). */ tooLarge?: true };

const whole = (n: unknown): number | null =>
  typeof n === "number" && Number.isInteger(n) ? n : null;

export function allocateFiles(assetCount: number, request: AllocationRequest): AllocationResult {
  const n = whole(assetCount);
  if (n === null || n <= 0) {
    return { ok: false, error: "Select at least one asset before exporting research files." };
  }
  let k: number;
  if ("fileCount" in request) {
    const files = whole(request.fileCount);
    if (files === null || files < 1) return { ok: false, error: "The number of files must be a whole number of at least 1." };
    if (files > n) {
      return { ok: false, error: `You selected ${n} asset${n === 1 ? "" : "s"}; you cannot make ${files} files.` };
    }
    k = files;
  } else {
    const max = whole(request.maxPerFile);
    if (max === null || max < 1) return { ok: false, error: "The maximum assets per file must be a whole number of at least 1." };
    if (max > MAX_REVIEW_BATCH_SIZE) {
      return { ok: false, error: `One file can hold at most ${MAX_REVIEW_BATCH_SIZE} assets; choose ${MAX_REVIEW_BATCH_SIZE} or fewer per file.` };
    }
    k = Math.ceil(n / max);
  }
  const base = Math.floor(n / k);
  const extra = n % k;
  const sizes = Array.from({ length: k }, (_, i) => base + (i < extra ? 1 : 0));
  if (sizes[0]! > MAX_REVIEW_BATCH_SIZE) {
    const minimum = Math.ceil(n / MAX_REVIEW_BATCH_SIZE);
    return {
      ok: false,
      error: `One file can hold at most ${MAX_REVIEW_BATCH_SIZE} assets. Use at least ${minimum} files for ${n} assets.`,
      tooLarge: true,
    };
  }
  return { ok: true, sizes };
}

/** Cuts an already-ordered list into consecutive, non-overlapping files of the given sizes. */
export function splitBySizes<T>(items: readonly T[], sizes: readonly number[]): T[][] {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total !== items.length) throw new Error(`split sizes sum to ${total}, not ${items.length}`);
  const out: T[][] = [];
  let at = 0;
  for (const size of sizes) {
    out.push(items.slice(at, at + size));
    at += size;
  }
  return out;
}
