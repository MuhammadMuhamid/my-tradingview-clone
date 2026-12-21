/**
 * OWNER17:CMP-06 — a native run's input and result as they travel between a
 * hosted server and one of the account's computers, bit for bit.
 *
 * Plain JSON would lose what the engine can produce or read: NaN, ±Infinity
 * and -0 (JSON has none of them), a key present with the value `undefined`
 * (dropped), and it would print millions of candle doubles as decimal text.
 * So the text is JSON, with these values tagged:
 *
 *   {"$w":"num","v":"NaN" | "Infinity" | "-Infinity" | "-0"}
 *   {"$w":"undef"}
 *   {"$w":"f64","b64":"…"}   a Float64Array, little-endian bytes in base64
 *   {"$w":"f64a","b64":"…"}  a plain array of numbers, sent as those bytes
 *                            and read back as a plain array (OWNER17:CMP-10:
 *                            a Pine run's bar columns, value for value)
 *
 * The feeds go as the same `Float64Array` columns `packFeeds` already makes
 * for the worker thread, so a computer simulates exactly the doubles this
 * server would have.
 *
 * Decoding is strict: unknown tags, `__proto__`/`constructor` keys and
 * malformed base64 are refused. No code, prototype or class is ever revived.
 */
import { endianness } from "node:os";
import { packFeeds, unpackFeeds, type NativeSimulationInput, type PackedBars } from "../engine/nativeRun";

const TAG = "$w";

if (endianness() !== "LE") {
  throw new Error("This computer is big-endian; Trading Scene's compute connection needs a little-endian machine.");
}

export class WireError extends Error {}

export function encodeWire(value: unknown, packNumbers = false): string {
  return JSON.stringify(value, function replacer(this: unknown, _key: string, v: unknown): unknown {
    if (typeof v === "number") {
      if (Number.isNaN(v)) return { [TAG]: "num", v: "NaN" };
      if (v === Infinity) return { [TAG]: "num", v: "Infinity" };
      if (v === -Infinity) return { [TAG]: "num", v: "-Infinity" };
      if (Object.is(v, -0)) return { [TAG]: "num", v: "-0" };
      return v;
    }
    if (v === undefined) return { [TAG]: "undef" };
    if (v instanceof Float64Array) {
      return { [TAG]: "f64", b64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64") };
    }
    if (packNumbers && Array.isArray(v) && v.length >= PACK_AT_LEAST && isNumberArray(v)) {
      const f = Float64Array.from(v);
      return { [TAG]: "f64a", b64: Buffer.from(f.buffer).toString("base64") };
    }
    return v;
  });
}

/** Number arrays shorter than this stay plain JSON (not worth the tag). */
const PACK_AT_LEAST = 16;
/** Every element is a number (no hole, no other value): only then is it sent as doubles. */
function isNumberArray(v: unknown[]): boolean {
  for (let i = 0; i < v.length; i++) if (typeof v[i] !== "number") return false;
  return true;
}

const NUMS: Record<string, number> = { NaN: NaN, Infinity: Infinity, "-Infinity": -Infinity, "-0": -0 };
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

function revive(v: unknown, depth: number): unknown {
  if (depth > 64) throw new WireError("nested too deeply");
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = revive(v[i], depth + 1);
    return v;
  }
  const o = v as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(o, TAG)) {
    const tag = o[TAG];
    if (tag === "num" && typeof o.v === "string" && Object.prototype.hasOwnProperty.call(NUMS, o.v)) return NUMS[o.v];
    if (tag === "undef") return undefined;
    if ((tag === "f64" || tag === "f64a") && typeof o.b64 === "string" && B64.test(o.b64)) {
      const bytes = Buffer.from(o.b64, "base64");
      if (bytes.byteLength % 8 !== 0) throw new WireError("a number column has a partial value");
      const out = new Float64Array(bytes.byteLength / 8);
      new Uint8Array(out.buffer).set(bytes);
      return tag === "f64" ? out : Array.from(out);
    }
    throw new WireError("an unknown or malformed tagged value");
  }
  for (const key of Object.keys(o)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw new WireError(`a forbidden key (${key})`);
    o[key] = revive(o[key], depth + 1);
  }
  return o;
}

export function decodeWire(text: string): unknown {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new WireError("not JSON"); }
  try { return revive(parsed, 0); } catch (e) {
    if (e instanceof WireError) throw e;
    throw new WireError("could not be read");
  }
}

/** A native input for the wire: the feeds as the worker-thread columns. */
export function encodeNativeInput(input: NativeSimulationInput): string {
  return encodeWire({ ...input, feeds: packFeeds(input.feeds).packed });
}

/** Back to the input `simulateNative` reads, value for value. */
export function decodeNativeInput(text: string): NativeSimulationInput {
  const raw = decodeWire(text) as Omit<NativeSimulationInput, "feeds"> & { feeds: PackedBars[] };
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.feeds) || typeof raw.strategyKey !== "string") {
    throw new WireError("not a native run's input");
  }
  return { ...raw, feeds: unpackFeeds(raw.feeds) };
}

/**
 * OWNER17:CMP-10 — a Pine search setting's run request (`PineRunRequest`) for
 * the wire: its bar columns as doubles, everything else as tagged JSON.
 */
export function encodePineInput(request: unknown): string {
  return encodeWire(request, true);
}

/** Back to the request `runPineInWorker` takes, value for value. */
export function decodePineInput(text: string): Record<string, unknown> & { source: string; bars: unknown } {
  const raw = decodeWire(text) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.source !== "string"
    || !raw.bars || typeof raw.bars !== "object" || typeof raw.timeBudgetMs !== "number"
    || typeof raw.startIdx !== "number" || typeof raw.endIdx !== "number") {
    throw new WireError("not a Pine search setting's input");
  }
  return raw as Record<string, unknown> & { source: string; bars: unknown };
}

/**
 * R25: an engine identity in a form people can compare by eye — the server's
 * Computers list and a computer's start-up log line print the same words.
 */
export const engineLabel = (e: { code: string; pine?: string }): string =>
  `${e.code.slice(0, 19)}${e.pine ? ` · ${e.pine.slice(0, 17)}` : ""}`;
