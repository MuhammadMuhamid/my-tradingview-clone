/**
 * OWNER17:CMP-11 — measured memory pressure on a computer's sample, and the
 * computer's reuse of the market data columns it was already sent.
 *
 * No database and no network beyond a loopback fake Platform. The memory
 * parsers are fed RECORDED outputs (macOS `sysctl`, Linux /proc files), never
 * this host's, so the tests mean the same on every machine.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  MEMORY_EVERY_MS, MEMORY_FRESH_MS, memoryReader, parseDarwinSysctl, parseLinuxMeminfo, parseLinuxPsi, parseSample, readMemory,
  type DeviceSample, type MemoryReading, type MemorySources,
} from "../src/compute/deviceSample";
import { BLOB_MIN_CHARS, InputCache, MAX_HELD, compactWire, parseHeld, wireBlobs, type InputPart } from "../src/compute/inputCache";
import { encodeWire } from "../src/compute/wire";
import { REUSE_GIVE_UP_AFTER, startDeviceRunner } from "../src/compute/deviceRunner";
import { FREE_RELEASES } from "../src/compute/deviceJobs";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

// ── Recorded outputs ──────────────────────────────────────────────────────────
/** `sysctl kern.memorystatus_level kern.memorystatus_vm_pressure_level vm.swapusage` on a 16 GB Mac (recorded). */
const DARWIN = `kern.memorystatus_level: 58
kern.memorystatus_vm_pressure_level: 1
vm.swapusage: total = 2048.00M  used = 666.94M  free = 1381.06M  (encrypted)
`;
/** The same Mac under pressure; one name unknown to an older macOS (sysctl still prints the rest). */
const DARWIN_CRITICAL = `kern.memorystatus_level: 7
kern.memorystatus_vm_pressure_level: 4
vm.swapusage: total = 6.00G  used = 5.50G  free = 512.00M  (encrypted)
`;
const DARWIN_PARTIAL = "kern.memorystatus_level: 31\n";
const MEMINFO = `MemTotal:       32768000 kB
MemFree:         1024000 kB
MemAvailable:   20480000 kB
Buffers:          102400 kB
SwapCached:            0 kB
SwapTotal:       8388608 kB
SwapFree:        7340032 kB
`;
const PSI_CALM = "some avg10=0.00 avg60=0.12 avg300=0.05 total=123456\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=2345\n";
const PSI_WARN = "some avg10=23.50 avg60=10.00 avg300=2.00 total=1\nfull avg10=3.10 avg60=1.00 avg300=0.10 total=1\n";
const PSI_CRIT = "some avg10=71.25 avg60=40.00 avg300=9.00 total=1\nfull avg10=42.00 avg60=20.00 avg300=3.00 total=1\n";

test("macOS: available, swap and the kernel's pressure level from one sysctl", () => {
  assert.deepStrictEqual(parseDarwinSysctl(DARWIN, 16384),
    { memAvailableMb: 9503, memPressure: "normal", memPressureFrom: "macos", swapTotalMb: 2048, swapUsedMb: 667 });
  assert.deepStrictEqual(parseDarwinSysctl(DARWIN_CRITICAL, 16384),
    { memAvailableMb: 1147, memPressure: "critical", memPressureFrom: "macos", swapTotalMb: 6144, swapUsedMb: 5632 });
  assert.deepStrictEqual(parseDarwinSysctl(DARWIN.replace(": 1\n", ": 2\n"), 16384).memPressure, "warning");
  assert.deepStrictEqual(parseDarwinSysctl(DARWIN_PARTIAL, 8192), { memAvailableMb: 2540 }, "what is missing is left out");
  assert.deepStrictEqual(parseDarwinSysctl(DARWIN.replace(": 1\n", ": 3\n"), 16384).memPressure, undefined, "an unknown level is not guessed");
  assert.deepStrictEqual(parseDarwinSysctl("", 16384), {});
  assert.deepStrictEqual(parseDarwinSysctl("kern.memorystatus_level: 140\n", 16384), {}, "out of range is dropped");
});

test("Linux: MemAvailable and swap from /proc/meminfo; pressure from PSI with its stall share", () => {
  assert.deepStrictEqual(parseLinuxMeminfo(MEMINFO), { memAvailableMb: 20000, swapTotalMb: 8192, swapUsedMb: 1024 });
  assert.deepStrictEqual(parseLinuxMeminfo("MemTotal: 1 kB\n"), {});
  assert.deepStrictEqual(parseLinuxPsi(PSI_CALM), { memStallPct: 0, memPressure: "normal", memPressureFrom: "linux-psi" });
  assert.deepStrictEqual(parseLinuxPsi(PSI_WARN), { memStallPct: 23.5, memPressure: "warning", memPressureFrom: "linux-psi" });
  assert.deepStrictEqual(parseLinuxPsi(PSI_CRIT), { memStallPct: 71.25, memPressure: "critical", memPressureFrom: "linux-psi" });
  assert.deepStrictEqual(parseLinuxPsi(""), {}, "no PSI (old kernel, container): no pressure figure");
});

const sources = (over: Partial<MemorySources>): MemorySources => ({
  platform: "darwin", sysctl: async () => DARWIN, readProc: async () => { throw new Error("no such file"); }, ...over,
});

test("each system reads its own source; a failing read or a system without one reports nothing", async () => {
  assert.equal((await readMemory(sources({}), 16384)).memPressure, "normal");
  const files: Record<string, string> = { "/proc/meminfo": MEMINFO, "/proc/pressure/memory": PSI_WARN };
  assert.deepStrictEqual(await readMemory(sources({ platform: "linux", readProc: async (p) => files[p]! }), 32000),
    { memAvailableMb: 20000, swapTotalMb: 8192, swapUsedMb: 1024, memStallPct: 23.5, memPressure: "warning", memPressureFrom: "linux-psi" });
  assert.deepStrictEqual(await readMemory(sources({ platform: "linux", readProc: async (p) => {
    if (p === "/proc/meminfo") return MEMINFO; throw new Error("ENOENT"); } }), 32000),
  { memAvailableMb: 20000, swapTotalMb: 8192, swapUsedMb: 1024 });
  assert.deepStrictEqual(await readMemory(sources({ sysctl: async () => { throw new Error("timed out"); } }), 16384), {});
  assert.deepStrictEqual(await readMemory(sources({ platform: "win32" }), 16384), {}, "Windows: not reported, no failure");
});

test("the reader: in the background, at most one read at a time and every MEMORY_EVERY_MS; a stale reading is not attached", async () => {
  let t = 1_000_000;
  let reads = 0;
  let release: (() => void) | null = null;
  const read = memoryReader(sources({ sysctl: () => { reads += 1; return new Promise((r) => { release = () => r(DARWIN); }); } }), () => t);
  assert.deepStrictEqual(read(), {}, "nothing measured yet: nothing reported");
  assert.deepStrictEqual(read(), {});
  assert.equal(reads, 1, "never two reads at once");
  (release as unknown as () => void)();
  await new Promise((r) => setImmediate(r));
  assert.equal(read().memPressure, "normal");
  t += MEMORY_EVERY_MS - 1;
  read();
  assert.equal(reads, 1, "not read again within MEMORY_EVERY_MS");
  t += 1;
  assert.equal(read().memPressure, "normal", "the last reading while the next is taken");
  assert.equal(reads, 2);
  t += MEMORY_FRESH_MS + 1;
  assert.deepStrictEqual(read(), {}, "a reading older than MEMORY_FRESH_MS is left out");
});

const BASE_SAMPLE: DeviceSample = { cpuPct: 12.5, load1: 2.1, cores: 10, memFreeMb: 100, memTotalMb: 16384, lanes: 2, busyLanes: 1 };

test("parseSample: the memory figures are optional, range-checked one by one, and an older runner's sample still passes", () => {
  assert.deepStrictEqual(parseSample(BASE_SAMPLE), BASE_SAMPLE, "an older runner: unchanged");
  const full = { ...BASE_SAMPLE, memAvailableMb: 9503, swapTotalMb: 2048, swapUsedMb: 667, memPressure: "normal", memPressureFrom: "macos" };
  assert.deepStrictEqual(parseSample(full), full);
  const psi = { ...BASE_SAMPLE, memPressure: "warning", memPressureFrom: "linux-psi", memStallPct: 23.5 };
  assert.deepStrictEqual(parseSample(psi), psi);
  const drop = (over: Record<string, unknown>) => parseSample({ ...BASE_SAMPLE, ...over });
  assert.deepStrictEqual(drop({ memAvailableMb: 16385 }), BASE_SAMPLE, "more available than installed: left out");
  assert.deepStrictEqual(drop({ memAvailableMb: -1 }), BASE_SAMPLE);
  assert.deepStrictEqual(drop({ swapUsedMb: 3000, swapTotalMb: 2048 }), BASE_SAMPLE, "more swap used than exists: left out");
  assert.deepStrictEqual(drop({ swapUsedMb: 10 }), BASE_SAMPLE, "swap without its total: left out");
  assert.deepStrictEqual(drop({ memPressure: "panic", memPressureFrom: "macos" }), BASE_SAMPLE);
  assert.deepStrictEqual(drop({ memPressure: "normal" }), BASE_SAMPLE, "a level without its source: left out");
  assert.deepStrictEqual(drop({ memPressure: "normal", memPressureFrom: "guess" }), BASE_SAMPLE);
  assert.deepStrictEqual(drop({ memStallPct: 50, memPressure: "normal", memPressureFrom: "macos" }),
    { ...BASE_SAMPLE, memPressure: "normal", memPressureFrom: "macos" }, "a stall share only with PSI");
  assert.deepStrictEqual(drop({ memAvailableMb: "9000", memNote: "x".repeat(10_000) }), BASE_SAMPLE, "unknown keys and strings ignored");
  assert.equal(parseSample({ ...full, cpuPct: 101 }), null, "the core figures still decide the whole sample");
});

// ── Market data reuse ─────────────────────────────────────────────────────────
const column = (seed: number, n = 2_000) => Float64Array.from({ length: n }, (_, i) => 100 + Math.sin(seed + i / 7) * 3 + i * 1e-3);
/** A native-shaped wire input: feeds as Float64 columns, plus a setting's own small values. */
const wireFor = (params: Record<string, unknown>, seeds = [1, 2, 3]) => encodeWire({
  strategyKey: "fixture", params, small: Float64Array.from([1, 2, 3]),
  feeds: seeds.map((s) => ({ time: column(s * 10), open: column(s * 10 + 1), close: column(s * 10 + 2) })),
});

test("the columns of a wire input are found exactly; small ones stay inline", () => {
  const wire = wireFor({ fast: 1 });
  const blobs = wireBlobs(wire);
  assert.equal(blobs.length, 9, "3 feeds × 3 columns; the 3-value column is too small to be worth a reference");
  for (const b of blobs) {
    assert.ok(b.end - b.start >= BLOB_MIN_CHARS);
    assert.match(wire.slice(b.start, b.end), /^[A-Za-z0-9+/]+=*$/);
    assert.equal(wire.slice(b.start - 7, b.start), "\"b64\":\"");
  }
});

test("review LOW 2: only base64 text is a column, and an entry's key is the sha256 of exactly the bytes it keeps", () => {
  const odd = encodeWire({ note: { b64: "é".repeat(BLOB_MIN_CHARS + 10) }, other: { b64: `${"A".repeat(BLOB_MIN_CHARS)}*x` },
    feeds: [{ close: column(1) }] });
  const blobs = wireBlobs(odd);
  assert.equal(blobs.length, 1, "non-base64 values under a \"b64\" key are never columns");
  const cache = new InputCache(64 * 1048576);
  cache.learn(odd);
  assert.equal(cache.size, 1);
  for (const [key, blob] of cache.offer()) assert.equal(key, sha(blob as unknown as string), "keyed by the stored bytes");
  assert.equal(compactWire(odd, new Set(cache.offer().keys()))!.refs, 1, "the server's hash of the same column agrees");
});

test("server side: only the job's own columns that the computer named become references; the parts rebuild the exact text", () => {
  const first = wireFor({ fast: 1 });
  const second = wireFor({ fast: 2 });
  const cache = new InputCache(64 * 1048576);
  cache.learn(first);
  assert.equal(cache.size, 9);
  const offered = cache.offer();
  const compact = compactWire(second, new Set(offered.keys()))!;
  assert.equal(compact.refs, 9, "every column of the next setting is already on the computer");
  assert.ok(compact.sentChars < second.length / 50, `sent ${compact.sentChars} of ${second.length}`);
  const rebuilt = InputCache.assemble(compact.parts, offered)!;
  assert.equal(rebuilt.input, second, "bit-identical to the full input");
  assert.equal(sha(rebuilt.input), sha(second));
  assert.equal(compactWire(second, null), null, "an older runner (names nothing): the whole input");
  assert.equal(compactWire(second, new Set()), null);

  // Cross-account / unrelated data: naming hashes of columns this input does not contain changes nothing.
  const other = wireFor({ fast: 1 }, [7, 8, 9]);
  assert.equal(compactWire(other, new Set(offered.keys())), null, "a reference only ever replaces a piece of THIS input");
  // A mix: only the shared feed becomes a reference, and every reference names a column of this input.
  const mixed = wireFor({ fast: 3 }, [1, 8, 9]);
  const m = compactWire(mixed, new Set(offered.keys()))!;
  assert.equal(m.refs, 3);
  const own = new Set(wireBlobs(mixed).map((b) => sha(mixed.slice(b.start, b.end))));
  for (const p of m.parts) if (typeof p !== "string") assert.ok(own.has(p.ref));
  assert.equal(InputCache.assemble(m.parts, offered)!.input, mixed);
});

test("named hashes are bounded and well-formed; anything else is ignored", () => {
  const good = Array.from({ length: MAX_HELD + 50 }, (_, i) => sha(String(i)));
  assert.equal(parseHeld({ held: good })!.size, MAX_HELD);
  assert.deepStrictEqual([...parseHeld({ held: ["ABC", 5, null, `${"a".repeat(64)}`, "../x"] })!], ["a".repeat(64)]);
  assert.equal(parseHeld({ held: "x" }), null);
  assert.equal(parseHeld(undefined), null);
  assert.equal(parseHeld({ held: [] }), null);
});

test("computer side: a reference it was not offered, a malformed part or tampered bytes never pass", () => {
  const first = wireFor({ fast: 1 });
  const second = wireFor({ fast: 2 });
  const cache = new InputCache(64 * 1048576);
  cache.learn(first);
  const offered = cache.offer();
  const parts = compactWire(second, new Set(offered.keys()))!.parts;
  assert.equal(InputCache.assemble([...parts, { ref: sha("not held") }], offered), null, "only from its own cache");
  assert.equal(InputCache.assemble([...parts, { ref: 5 }], offered), null);
  assert.equal(InputCache.assemble([...parts, null], offered), null);
  assert.equal(InputCache.assemble("text", offered), null);
  // A cached column whose bytes changed: it rebuilds, but not to the job's hash, so the computer refuses it.
  const [key, blob] = [...offered][0]!;
  const tampered = new Map(offered);
  const bad = Buffer.from(blob);
  bad[10] = bad[10] === 65 ? 66 : 65;
  tampered.set(key, bad);
  assert.notEqual(sha(InputCache.assemble(parts, tampered)!.input), sha(second));
});

test("the cache is bounded by bytes and by entries, least recently used first; 0 keeps nothing", () => {
  const one = wireBlobs(wireFor({}, [1])).map((b) => b.end - b.start)[0]!;
  const small = new InputCache(one * 4 + 10);
  small.learn(wireFor({}, [1]));
  small.learn(wireFor({}, [2]));
  assert.ok(small.heldBytes <= one * 4 + 10);
  assert.equal(small.size, 4);
  const newest = new Set(wireBlobs(wireFor({}, [2])).map((b) => sha(wireFor({}, [2]).slice(b.start, b.end))));
  for (const key of [...small.offer().keys()].slice(0, 3)) assert.ok(newest.has(key), "the most recent are kept");
  const few = new InputCache(1 << 30, 5);
  few.learn(wireFor({}, [1, 2, 3]));
  assert.equal(few.size, 5);
  const none = new InputCache(0);
  none.learn(wireFor({}, [1]));
  assert.equal(none.size, 0);
  few.drop(few.offer().keys());
  assert.deepStrictEqual([few.size, few.heldBytes], [0, 0]);
});

// ── The runner and a fake Platform ───────────────────────────────────────────
type Call = { path: string; body: Record<string, unknown> };
async function fakePlatform(answer: (call: Call, n: number) => [number, unknown]) {
  const calls: Call[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const call = { path: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> };
      calls.push(call);
      const [status, json] = answer(call, calls.filter((c) => c.path === call.path).length);
      const text = JSON.stringify(json);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { calls, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}
const JOB = (n: number, input: { input: string } | { inputParts: InputPart[] }, inputSha256: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`, attemptId: `00000000-0000-4000-8000-00000000010${n}`,
  kind: "native", symbol: "SIMUSDT", timeframe: "1h", ...input, inputSha256 });
const until = async (ok: () => boolean) => { const end = Date.now() + 10_000; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); };

test("runner: learns the columns, names them, rebuilds the next input exactly; a damaged rebuild is handed back and resent whole", async () => {
  const first = wireFor({ fast: 1 });
  const second = wireFor({ fast: 2 });
  const third = wireFor({ fast: 3 });
  const parts = (wire: string, held: unknown) => compactWire(wire, parseHeld(held))!.parts;
  const p = await fakePlatform((call, n) => {
    if (call.path === "/api/compute/claim") {
      if (n === 1) return [200, { job: JOB(1, { input: first }, sha(first)) }];
      // The rebuilt text will not match: as if a cached column had been damaged.
      if (n === 2) return [200, { job: JOB(2, { inputParts: parts(second, call.body.inputCache) }, sha(`${second} `)) }];
      if (n === 3) return [200, { job: JOB(2, { input: second }, sha(second)) }];
      if (n === 4) return [200, { job: JOB(3, { inputParts: parts(third, call.body.inputCache) }, sha(third)) }];
      return [200, { job: null }];
    }
    if (call.path.endsWith("/release")) return [200, { released: true }];
    if (call.path.endsWith("/result")) return [200, { outcome: "accepted" }];
    return [200, { ok: true }];
  });
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const runner = startDeviceRunner({ url: p.url, token: "tsk_test", lanes: 1, pollMs: 20, log: (event, fields) => events.push({ event, fields }) });
  try {
    await until(() => p.calls.filter((c) => c.path.endsWith("/result")).length >= 3);
    runner.stop();
    await runner.done;
    const claims = p.calls.filter((c) => c.path === "/api/compute/claim").map((c) => (c.body.inputCache as { held: string[] }).held);
    assert.equal(claims[0]!.length, 0, "nothing held at first");
    assert.equal(claims[1]!.length, 9, "the first input's columns are named on the next claim");
    assert.equal(claims[2]!.length, 0, "after a damaged rebuild, the next claim names nothing (the run comes whole)");
    assert.equal(claims[3]!.length, 9);
    const released = p.calls.filter((c) => c.path.endsWith("/release"));
    assert.equal(released.length, 1);
    assert.deepStrictEqual(released[0]!.body, { attemptId: JOB(2, { input: "" }, "").attemptId, reason: "input_unreadable" });
    const results = p.calls.filter((c) => c.path.endsWith("/result"));
    assert.deepStrictEqual(results.map((r) => r.body.inputSha256), [sha(first), sha(second), sha(third)],
      "every computed input matched the hash the Platform sent: the rebuilt one too");
    for (const r of results) {
      // The fixture is not a real strategy input; what matters is it was not refused as damaged.
      assert.doesNotMatch(String((r.body.outcome as { message?: string }).message ?? ""), /damaged/);
    }
    const claimed = events.filter((e) => e.event === "job claimed").map((e) => e.fields!);
    assert.deepStrictEqual(claimed.map((f) => f.reusedColumns), [0, 0, 9]);
    assert.ok((claimed[2]!.receivedBytes as number) < (claimed[0]!.receivedBytes as number) / 20, JSON.stringify(claimed));
  } finally {
    p.close();
  }
});

test("runner: under critical memory pressure it reports in without taking work, and takes work again when it eases", async () => {
  let pressure: MemoryReading = { memPressure: "critical", memPressureFrom: "macos", memAvailableMb: 300 };
  const measure = (lanes: number, busyLanes: number): DeviceSample => ({ ...BASE_SAMPLE, lanes, busyLanes, ...pressure });
  const p = await fakePlatform(() => [200, { job: null }]);
  const events: string[] = [];
  const runner = startDeviceRunner({ url: p.url, token: "tsk_test", lanes: 1, pollMs: 10, measure, log: (e) => events.push(e) });
  try {
    await until(() => p.calls.length >= 2);
    pressure = { memPressure: "normal", memPressureFrom: "macos", memAvailableMb: 9000 };
    const seen = p.calls.length;
    await until(() => p.calls.length >= seen + 2);
    runner.stop();
    await runner.done;
    const takes = p.calls.map((c) => c.body.take);
    assert.equal(takes[0], false, "critical: the claim says take nothing");
    assert.ok(p.calls.every((c) => parseSample((c.body.report as { sample: unknown }).sample)), "each claim still reports");
    assert.equal(takes[takes.length - 1], undefined, "eased: an ordinary claim again");
    assert.ok(events.includes("memory pressure critical: taking no new run until it eases"));
    assert.ok(events.includes("memory pressure eased: taking runs again"));
  } finally {
    p.close();
  }
});

test("review LOW 1: a persistently bad rebuild switches reuse off for the process; every run then completes whole, within the free hand-backs", async () => {
  const wires = [1, 2, 3, 4].map((n) => wireFor({ fast: n }));
  let next = 0;
  const p = await fakePlatform((call) => {
    if (call.path === "/api/compute/claim") {
      if (next >= wires.length) return [200, { job: null }];
      const held = parseHeld(call.body.inputCache);
      const wire = wires[next]!;
      // A Platform/runner mismatch: whatever the runner names, the rebuilt text never matches the hash.
      if (held) return [200, { job: JOB(next + 1, { inputParts: compactWire(wire, held)!.parts }, sha(`${wire}!`)) }];
      next += 1;
      return [200, { job: JOB(next, { input: wire }, sha(wire)) }];
    }
    if (call.path.endsWith("/release")) return [200, { released: true }];
    if (call.path.endsWith("/result")) return [200, { outcome: "accepted" }];
    return [200, { ok: true }];
  });
  const events: string[] = [];
  const runner = startDeviceRunner({ url: p.url, token: "tsk_test", lanes: 1, pollMs: 10, log: (e) => events.push(e) });
  try {
    await until(() => p.calls.filter((c) => c.path.endsWith("/result")).length >= wires.length);
    runner.stop();
    await runner.done;
    const results = p.calls.filter((c) => c.path.endsWith("/result"));
    assert.deepStrictEqual(results.map((r) => r.body.inputSha256), wires.map((w) => sha(w)), "every run completed, from its whole input");
    const released = p.calls.filter((c) => c.path.endsWith("/release"));
    assert.equal(released.length, REUSE_GIVE_UP_AFTER, "handed back only until reuse was switched off");
    const perJob = new Map<string, number>();
    for (const r of released) perJob.set(r.path, (perJob.get(r.path) ?? 0) + 1);
    for (const n of perJob.values()) assert.ok(n < FREE_RELEASES, "never beyond a run's free hand-backs (no Interrupted)");
    const claims = p.calls.filter((c) => c.path === "/api/compute/claim");
    const lastFailure = p.calls.indexOf(released[released.length - 1]!);
    const after = claims.filter((c) => p.calls.indexOf(c) > lastFailure);
    assert.ok(after.length >= 2);
    for (const c of after) assert.equal(c.body.inputCache, undefined, "after switching off it names nothing, as an older runner");
    assert.equal(events.filter((e) => e.startsWith("market data reuse switched off")).length, 1, "logged once");
  } finally {
    p.close();
  }
});

test("R26-D5: a site on another Node.js major is said once; the same major says nothing", async () => {
  const own = process.versions.node.split(".")[0]!;
  const other = String(Number(own) + 1);
  for (const [siteNode, expected] of [[other, 1], [own, 0]] as const) {
    const p = await fakePlatform(() => [200, { job: null, pineEngine: true, siteNode }]);
    const events: { event: string; fields?: Record<string, unknown> }[] = [];
    const runner = startDeviceRunner({ url: p.url, token: "tsk_test", lanes: 1, pollMs: 10, log: (event, fields) => events.push({ event, fields }) });
    try {
      await until(() => p.calls.length >= 4);
      runner.stop();
      await runner.done;
      const said = events.filter((e) => /different Node\.js major/.test(e.event));
      assert.equal(said.length, expected, `site Node ${siteNode}, this computer ${own}`);
      if (expected) assert.deepStrictEqual(said[0]!.fields, { node: own, siteNode: other });
    } finally {
      p.close();
    }
  }
});
