/**
 * OWNER17:CMP-11 — a computer reuses the market data it was already sent.
 *
 * Every setting of a search reads the same candles, and each claim used to
 * carry them again (CMP-09: 11.75 MB per setting, 846 MB per 72-setting
 * search). Now a computer keeps the large number columns of the inputs it
 * received — the base64 text of each `"b64":"…"` in the wire input
 * (`compute/wire.ts`: the feeds' Float64 columns, a Pine run's bar columns) —
 * in a small in-memory cache keyed by the sha256 of their exact text, and
 * names those hashes on its next claim. The server, which builds the claimed
 * job's full input exactly as before, then sends that input as parts: the
 * text between the columns, and `{ref}` in place of each column this computer
 * named. Nothing is stored on the server and nothing about any other job is
 * involved: a reference only ever replaces a piece of THIS job's own input,
 * and it is only ever satisfied from this computer's own cache.
 *
 * Integrity stays end to end: the computer rebuilds the full text and checks
 * the job's `inputSha256` (the same hash the result must name) before it
 * runs anything; a reference it cannot satisfy, or a rebuilt input whose hash
 * differs, is refused — the referenced entries are dropped, the run is handed
 * back, and the next claim names no hashes, so the run arrives in full.
 *
 * A computer that names no hashes (an older runner) gets the full `input`, as
 * before; a server that does not know this simply ignores the hashes.
 */
import { createHash } from "node:crypto";

/** Columns shorter than this (base64 characters) are sent as they are: a reference would save little. */
export const BLOB_MIN_CHARS = 4096;
/** At most this many hashes are named on a claim (and kept in a computer's cache). */
export const MAX_HELD = 256;
const SHA256 = /^[0-9a-f]{64}$/;
const KEY = "\"b64\":\"";
const B64_RUN = /[A-Za-z0-9+/]*={0,2}/y;

const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/** A piece of a claimed input: its text, or a column this computer said it holds. */
export type InputPart = string | { ref: string };

/** Where the large columns are in a wire text: the contents of every `"b64":"…"` of at least `BLOB_MIN_CHARS`. */
export function wireBlobs(wire: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (let i = wire.indexOf(KEY); i >= 0; ) {
    const start = i + KEY.length;
    const end = wire.indexOf("\"", start);
    if (end < 0) break;
    // Review LOW 2: only base64 text is a column (ASCII: its string and its bytes hash alike on both sides).
    B64_RUN.lastIndex = start;
    if (end - start >= BLOB_MIN_CHARS && B64_RUN.exec(wire)?.[0].length === end - start) out.push({ start, end });
    i = wire.indexOf(KEY, end + 1);
  }
  return out;
}

/** The hashes a claim named, checked: at most `MAX_HELD` well-formed ones; null when the computer named none. */
export function parseHeld(raw: unknown): ReadonlySet<string> | null {
  const held = (raw as { held?: unknown } | null | undefined)?.held;
  if (!Array.isArray(held)) return null;
  const out = new Set<string>();
  for (const h of held.slice(0, MAX_HELD)) if (typeof h === "string" && SHA256.test(h)) out.add(h);
  return out.size > 0 ? out : null;
}

/**
 * Server side: this job's own wire text, with each large column the computer
 * holds replaced by a reference. Null when none of them is held (send it whole).
 */
export function compactWire(wire: string, held: ReadonlySet<string> | null): { parts: InputPart[]; refs: number; sentChars: number } | null {
  if (!held || held.size === 0) return null;
  const parts: InputPart[] = [];
  let at = 0;
  let refs = 0;
  let sentChars = 0;
  for (const b of wireBlobs(wire)) {
    const sha = sha256(wire.slice(b.start, b.end));
    if (!held.has(sha)) continue;
    const text = wire.slice(at, b.start);
    parts.push(text, { ref: sha });
    sentChars += text.length;
    at = b.end;
    refs += 1;
  }
  if (refs === 0) return null;
  parts.push(wire.slice(at));
  sentChars += wire.length - at;
  return { parts, refs, sentChars };
}

/**
 * Computer side: a bounded least-recently-used cache of column texts, by the
 * sha256 this computer computed itself from bytes it verified. In memory only.
 */
export class InputCache {
  private readonly entries = new Map<string, Buffer>();
  private bytes = 0;

  constructor(readonly maxBytes: number, readonly maxEntries = MAX_HELD) {}

  get size(): number { return this.entries.size; }
  get heldBytes(): number { return this.bytes; }

  /**
   * What to name on the next claim, and the entries themselves, as they are
   * now: a reference in the answer is satisfied from this snapshot, so another
   * lane evicting meanwhile cannot break it.
   */
  offer(): Map<string, Buffer> {
    return new Map([...this.entries].reverse());
  }

  /**
   * Rebuild a claimed input from its parts and the snapshot offered on that
   * claim. Null when a part is malformed or names a hash that was not offered.
   * (The caller then checks the rebuilt text against the job's inputSha256.)
   */
  static assemble(parts: unknown, offered: ReadonlyMap<string, Buffer>): { input: string; refs: string[] } | null {
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > 2 * MAX_HELD + 1) return null;
    const out: string[] = [];
    const refs: string[] = [];
    for (const p of parts) {
      if (typeof p === "string") { out.push(p); continue; }
      const ref = (p as { ref?: unknown } | null)?.ref;
      const blob = typeof ref === "string" ? offered.get(ref) : undefined;
      if (!blob) return null;
      out.push(blob.toString("latin1"));
      refs.push(ref as string);
    }
    return { input: out.join(""), refs };
  }

  /**
   * Keep the large columns of an input whose whole-input hash was verified.
   * Columns that arrived as references are only marked as just used.
   */
  learn(wire: string, referenced: readonly string[] = []): void {
    if (this.maxBytes <= 0) return;
    for (const ref of referenced) this.touch(ref);
    const seen = new Set(referenced);
    for (const b of wireBlobs(wire)) {
      // A copy, so the cache never keeps the whole input alive through a sliced string;
      // keyed by the sha256 of exactly the bytes kept (review LOW 2).
      const blob = Buffer.from(wire.slice(b.start, b.end), "latin1");
      const sha = sha256(blob);
      if (seen.has(sha)) continue;
      seen.add(sha);
      if (this.touch(sha)) continue;
      if (blob.byteLength > this.maxBytes) continue;
      this.entries.set(sha, blob);
      this.bytes += blob.byteLength;
      this.evict();
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  drop(shas: Iterable<string>): void {
    for (const sha of shas) {
      const blob = this.entries.get(sha);
      if (!blob) continue;
      this.entries.delete(sha);
      this.bytes -= blob.byteLength;
    }
  }

  private touch(sha: string): boolean {
    const blob = this.entries.get(sha);
    if (!blob) return false;
    this.entries.delete(sha);
    this.entries.set(sha, blob);
    return true;
  }

  private evict(): void {
    for (const [sha, blob] of this.entries) {
      if (this.bytes <= this.maxBytes && this.entries.size <= this.maxEntries) return;
      this.entries.delete(sha);
      this.bytes -= blob.byteLength;
    }
  }
}
