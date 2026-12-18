/**
 * OWNER17:CMP-08 — a computer's own small, measured sample of itself.
 *
 * Used by the device runner (sent on its claim poll and job heartbeat) and by
 * a local-mode server describing itself. It imports only `node:os`: no
 * database, no engine. Every figure is measured here and now; nothing is
 * estimated. `parseSample` is the server's check of what a computer sent.
 */
import os from "node:os";

export interface DeviceSample {
  /** Busy share of all cores since the previous sample (or since boot for the first). 0–100. */
  cpuPct: number;
  /** One-minute load average (0 where the platform does not report one, e.g. Windows). */
  load1: number;
  cores: number;
  memFreeMb: number;
  memTotalMb: number;
  /** Runs this computer may hold at once, and how many it holds now. */
  lanes: number;
  busyLanes: number;
  /**
   * OWNER17:CMP-10: the heap one native / one Pine run may use on this
   * computer (its own `NATIVE_WORKER_HEAP_MB` / `PINE_WORKER_HEAP_MB`, as its
   * runner clamped them). Optional: an older runner does not say.
   */
  nativeHeapMb?: number;
  pineHeapMb?: number;
}

type CpuTimes = { idle: number; total: number };
const cpuTimes = (): CpuTimes => os.cpus().reduce((acc, c) => {
  const t = c.times;
  return { idle: acc.idle + t.idle, total: acc.total + t.user + t.nice + t.sys + t.idle + t.irq };
}, { idle: 0, total: 0 });

/** A sampler: each call measures CPU since the previous call. */
export function sampler(): (lanes: number, busyLanes: number) => DeviceSample {
  let prev = cpuTimes();
  return (lanes, busyLanes) => {
    const now = cpuTimes();
    const total = now.total - prev.total;
    const idle = now.idle - prev.idle;
    const cpuPct = total > 0 ? Math.round(1000 * (1 - idle / total)) / 10 : 0;
    prev = now;
    return {
      cpuPct: Math.min(100, Math.max(0, cpuPct)),
      load1: Math.round(100 * (os.loadavg()[0] ?? 0)) / 100,
      cores: os.cpus().length,
      memFreeMb: Math.round(os.freemem() / 1048576),
      memTotalMb: Math.round(os.totalmem() / 1048576),
      lanes,
      busyLanes,
    };
  };
}

/** The runner's version words: node and platform. Never a path, a host name or a user name. */
export const runnerWords = (): string => `node ${process.version} · ${process.platform} ${process.arch}`;

const num = (v: unknown, lo: number, hi: number, round = 10): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * round) / round : null;

/**
 * What a computer sent, checked: every figure a finite number in range, or the
 * sample is dropped (null). Unknown keys are ignored, so the stored JSON is
 * bounded to these seven numbers, plus the two optional heaps (CMP-10).
 */
export function parseSample(raw: unknown): DeviceSample | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const s = {
    cpuPct: num(r.cpuPct, 0, 100),
    load1: num(r.load1, 0, 100_000, 100),
    cores: num(r.cores, 1, 4096, 1),
    memFreeMb: num(r.memFreeMb, 0, 1 << 26, 1),
    memTotalMb: num(r.memTotalMb, 1, 1 << 26, 1),
    lanes: num(r.lanes, 1, 256, 1),
    busyLanes: num(r.busyLanes, 0, 256, 1),
  };
  if (Object.values(s).some((v) => v === null)) return null;
  const ok = s as DeviceSample;
  if (ok.memFreeMb > ok.memTotalMb || ok.busyLanes > ok.lanes) return null;
  // CMP-10: the heaps, when stated, each a whole number of MB in range (else left out).
  for (const key of ["nativeHeapMb", "pineHeapMb"] as const) {
    const heap = num(r[key], 64, 1 << 20, 1);
    if (heap !== null) ok[key] = heap;
  }
  return ok;
}

/** The runner words a computer sent, as one bounded line (or null). */
export function parseRunner(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const words = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return words || null;
}
