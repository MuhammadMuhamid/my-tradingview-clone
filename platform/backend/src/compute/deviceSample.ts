/**
 * OWNER17:CMP-08 — a computer's own small, measured sample of itself.
 *
 * Used by the device runner (sent on its claim poll and job heartbeat) and by
 * a local-mode server describing itself. It imports only `node:os`, `node:fs`
 * and `node:child_process`: no database, no engine. Every figure is measured
 * here and now; nothing is estimated. `parseSample` is the server's check of
 * what a computer sent.
 *
 * OWNER17:CMP-11: memory as the operating system itself measures it —
 * available memory, swap in use, and the kernel's memory-pressure level — read
 * in the background at most every `MEMORY_EVERY_MS` (one `sysctl` on macOS,
 * two small /proc reads on Linux; nothing on other systems) and attached to a
 * sample while at most `MEMORY_FRESH_MS` old. Where a system has no source, or
 * a read fails, the figure is simply left out ("not reported"), never guessed.
 */
import os from "node:os";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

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
  /*
   * OWNER17:CMP-11 — optional, each measured by the operating system (see
   * `MemoryReading`); an older runner, or a system without a source, omits them.
   */
  memAvailableMb?: number;
  swapUsedMb?: number;
  swapTotalMb?: number;
  memPressure?: MemPressure;
  memPressureFrom?: MemPressureSource;
  /** Linux only: PSI "some avg10", the share of the last 10 s some task waited for memory. 0–100. */
  memStallPct?: number;
}

export type MemPressure = "normal" | "warning" | "critical";
/** Where the pressure level came from: macOS's kernel level, or Linux pressure-stall information (PSI). */
export type MemPressureSource = "macos" | "linux-psi";
const PRESSURES: readonly MemPressure[] = ["normal", "warning", "critical"];
const PRESSURE_SOURCES: readonly MemPressureSource[] = ["macos", "linux-psi"];

/** OWNER17:CMP-11: the memory figures of one operating-system read. Every key optional. */
export type MemoryReading = Pick<DeviceSample,
  "memAvailableMb" | "swapUsedMb" | "swapTotalMb" | "memPressure" | "memPressureFrom" | "memStallPct">;

/** Memory is read in the background at most this often... */
export const MEMORY_EVERY_MS = 5_000;
/** ...and a reading older than this is not attached to a sample. */
export const MEMORY_FRESH_MS = 30_000;
const READ_TIMEOUT_MS = 2_000;
/** The sysctl names read on macOS, in one call. */
export const DARWIN_SYSCTL_NAMES = ["kern.memorystatus_level", "kern.memorystatus_vm_pressure_level", "vm.swapusage"] as const;

const mbOf = (value: number, unit: string): number | null => {
  const scale = ({ B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 } as Record<string, number>)[unit.toUpperCase()];
  return scale === undefined || !Number.isFinite(value) || value < 0 ? null : Math.round(value * scale);
};

/**
 * macOS `sysctl kern.memorystatus_level kern.memorystatus_vm_pressure_level vm.swapusage`:
 *  - `kern.memorystatus_level` is the kernel's own "memory free" percentage
 *    (what `memory_pressure` prints as "System-wide memory free percentage");
 *    available = that share of the physical memory (`os.freemem()` on macOS
 *    counts only never-used pages, far below what is actually available);
 *  - `kern.memorystatus_vm_pressure_level` is the kernel's pressure level:
 *    1 normal, 2 warning, 4 critical (the levels Activity Monitor shows);
 *  - `vm.swapusage`: "total = 2048.00M  used = 666.94M  free = …".
 * A missing or unreadable line leaves its figure out.
 */
export function parseDarwinSysctl(text: string, totalMb: number): MemoryReading {
  const out: MemoryReading = {};
  const line = (name: string): string | null => {
    const m = new RegExp(`^${name.replace(/\./g, "\\.")}\\s*[:=]\\s*(.+)$`, "m").exec(text);
    return m ? m[1]!.trim() : null;
  };
  const level = line("kern.memorystatus_level");
  if (level !== null && /^\d{1,3}$/.test(level) && Number(level) <= 100 && totalMb > 0) {
    out.memAvailableMb = Math.round((Number(level) / 100) * totalMb);
  }
  const pressure = line("kern.memorystatus_vm_pressure_level");
  const named = pressure === null ? undefined : ({ 1: "normal", 2: "warning", 4: "critical" } as Record<string, MemPressure>)[pressure];
  if (named) { out.memPressure = named; out.memPressureFrom = "macos"; }
  const swap = line("vm.swapusage");
  if (swap !== null) {
    const total = /total\s*=\s*([\d.]+)\s*([BKMGT])/i.exec(swap);
    const used = /used\s*=\s*([\d.]+)\s*([BKMGT])/i.exec(swap);
    const totalSwap = total ? mbOf(Number(total[1]), total[2]!) : null;
    const usedSwap = used ? mbOf(Number(used[1]), used[2]!) : null;
    if (totalSwap !== null && usedSwap !== null && usedSwap <= totalSwap + 1) {
      out.swapTotalMb = totalSwap;
      out.swapUsedMb = Math.min(usedSwap, totalSwap);
    }
  }
  return out;
}

/** Linux /proc/meminfo: MemAvailable (the kernel's own estimate of memory available to start new work), and swap. */
export function parseLinuxMeminfo(text: string): MemoryReading {
  const kb = (name: string): number | null => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB\\s*$`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const out: MemoryReading = {};
  const available = kb("MemAvailable");
  if (available !== null) out.memAvailableMb = Math.round(available / 1024);
  const swapTotal = kb("SwapTotal");
  const swapFree = kb("SwapFree");
  if (swapTotal !== null && swapFree !== null && swapFree <= swapTotal) {
    out.swapTotalMb = Math.round(swapTotal / 1024);
    out.swapUsedMb = Math.round((swapTotal - swapFree) / 1024);
  }
  return out;
}

/** Linux PSI thresholds (share of the last 10 s): "some" task waiting ≥ 10 % is a warning; all tasks ("full") ≥ 10 % is critical. */
export const PSI_WARNING_PCT = 10;
export const PSI_CRITICAL_FULL_PCT = 10;

/** Linux /proc/pressure/memory (kernel 4.20+, where enabled): "some avg10=… / full avg10=…". */
export function parseLinuxPsi(text: string): MemoryReading {
  const avg10 = (kind: string): number | null => {
    const m = new RegExp(`^${kind}\\s+avg10=([\\d.]+)\\b`, "m").exec(text);
    const v = m ? Number(m[1]) : NaN;
    return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
  };
  const some = avg10("some");
  if (some === null) return {};
  const full = avg10("full") ?? 0;
  return {
    memStallPct: Math.round(some * 100) / 100,
    memPressure: full >= PSI_CRITICAL_FULL_PCT ? "critical" : some >= PSI_WARNING_PCT ? "warning" : "normal",
    memPressureFrom: "linux-psi",
  };
}

/** What the operating system says, as text (injectable: tests feed recorded outputs, never this host's). */
export interface MemorySources {
  platform: NodeJS.Platform;
  sysctl: () => Promise<string>;
  readProc: (path: string) => Promise<string>;
}

const hostSources = (): MemorySources => ({
  platform: process.platform,
  // One process per read, absolute path (no PATH lookup), bounded in time and output.
  sysctl: () => new Promise((resolve, reject) => {
    execFile("/usr/sbin/sysctl", [...DARWIN_SYSCTL_NAMES], { timeout: READ_TIMEOUT_MS, maxBuffer: 16 * 1024, encoding: "utf8" },
      // A name this macOS lacks makes sysctl exit non-zero while still printing the others.
      (err, stdout) => (stdout ? resolve(stdout) : reject(err ?? new Error("no output"))));
  }),
  readProc: (path) => readFile(path, "utf8"),
});

/** One read of this computer's memory, from its own system's source; {} where it has none. */
export async function readMemory(src: MemorySources, totalMb: number): Promise<MemoryReading> {
  if (src.platform === "darwin") return parseDarwinSysctl(await src.sysctl().catch(() => ""), totalMb);
  if (src.platform === "linux") {
    const [mem, psi] = await Promise.all([
      src.readProc("/proc/meminfo").catch(() => ""), src.readProc("/proc/pressure/memory").catch(() => ""),
    ]);
    return { ...parseLinuxMeminfo(mem), ...parseLinuxPsi(psi) };
  }
  return {};
}

/**
 * The latest memory reading, refreshed in the background: a call returns at
 * once with the last reading (if fresh) and, when it is older than
 * `MEMORY_EVERY_MS`, starts one new read (never two at once).
 */
export function memoryReader(src: MemorySources = hostSources(), now: () => number = Date.now): () => MemoryReading {
  let latest: { at: number; reading: MemoryReading } | null = null;
  let startedAt = -Infinity;
  let reading = false;
  return () => {
    const t = now();
    if (!reading && t - startedAt >= MEMORY_EVERY_MS) {
      reading = true;
      startedAt = t;
      readMemory(src, Math.round(os.totalmem() / 1048576))
        .then((r) => { latest = { at: now(), reading: r }; }, () => { latest = null; })
        .finally(() => { reading = false; });
    }
    return latest && t - latest.at <= MEMORY_FRESH_MS ? latest.reading : {};
  };
}

type CpuTimes = { idle: number; total: number };
const cpuTimes = (): CpuTimes => os.cpus().reduce((acc, c) => {
  const t = c.times;
  return { idle: acc.idle + t.idle, total: acc.total + t.user + t.nice + t.sys + t.idle + t.irq };
}, { idle: 0, total: 0 });

/** A sampler: each call measures CPU since the previous call. */
export function sampler(memory: () => MemoryReading = memoryReader()): (lanes: number, busyLanes: number) => DeviceSample {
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
      ...memory(),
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
 * bounded to these seven numbers, plus the two optional heaps (CMP-10) and
 * the optional memory figures (CMP-11), each kept only when in range.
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
  // CMP-11: each memory figure on its own: in range, or left out (an older runner sends none).
  const available = num(r.memAvailableMb, 0, ok.memTotalMb, 1);
  if (available !== null) ok.memAvailableMb = available;
  const swapTotal = num(r.swapTotalMb, 0, 1 << 26, 1);
  const swapUsed = num(r.swapUsedMb, 0, 1 << 26, 1);
  if (swapTotal !== null && swapUsed !== null && swapUsed <= swapTotal) { ok.swapTotalMb = swapTotal; ok.swapUsedMb = swapUsed; }
  if (PRESSURES.includes(r.memPressure as MemPressure) && PRESSURE_SOURCES.includes(r.memPressureFrom as MemPressureSource)) {
    ok.memPressure = r.memPressure as MemPressure;
    ok.memPressureFrom = r.memPressureFrom as MemPressureSource;
  }
  const stall = num(r.memStallPct, 0, 100, 100);
  if (stall !== null && ok.memPressureFrom === "linux-psi") ok.memStallPct = stall;
  return ok;
}

/** The runner words a computer sent, as one bounded line (or null). */
export function parseRunner(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const words = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return words || null;
}
