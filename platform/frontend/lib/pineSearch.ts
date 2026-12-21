/**
 * PINEOPT-01: Research → Optimize over a Pine strategy, and the way back.
 *
 *   - `pineFields`: a script's input() declarations as the Optimize form's
 *     fields (`paramSchema.Field`). Source, colour and timeframe inputs and
 *     free-text string inputs are not offered: a search cannot vary them
 *     (the server refuses them too, by name).
 *   - `pineDefaultValues`: the values the form proposes — the default and a
 *     step either side, inside the input's own bounds; every option of a list.
 *   - `pineApplyHref` / `parsePineApplyLink`: the "Apply to script" link from
 *     a result row to the chart's Pine editor with those input values. Opening
 *     it writes nothing (FE-06): the editor shows the script with the values;
 *     the reader adds it to the chart (which keeps the values with the chart's
 *     study, the existing persistence) or saves it.
 */
import type { OptimizationValue, PineInputDef } from "@/lib/api";
import type { Field } from "@/lib/paramSchema";
import { isInterval, type Interval } from "@/lib/types";

/** The inputs a search can vary, as form fields. */
export function pineFields(inputs: readonly PineInputDef[]): Field[] {
  const out: Field[] = [];
  for (const i of inputs) {
    const label = i.title || i.key;
    const base = { key: i.key, label, default: i.defval, ...(i.tooltip ? { help: i.tooltip } : {}) };
    if (i.type === "bool") out.push({ ...base, type: "bool" });
    else if (i.type === "int" || i.type === "float") {
      // A number input with options takes only those (the server refuses others, review L3).
      out.push({ ...base, type: i.type,
        ...(i.minval !== undefined ? { min: i.minval } : {}), ...(i.maxval !== undefined ? { max: i.maxval } : {}),
        ...(i.step !== undefined ? { step: i.step } : {}),
        ...(i.options && i.options.length > 0 ? { options: i.options.map(String) } : {}) });
    } else if (i.type === "string" && i.options && i.options.length > 0) {
      out.push({ ...base, type: "select", options: i.options.map(String) });
    }
  }
  return out;
}

/**
 * The default and about a quarter of it either side (never less than one step), on
 * the input's step and within its bounds; every option (a number input's too); on and off.
 */
export function pineDefaultValues(f: Field): OptimizationValue[] {
  if (f.type === "bool") return [true, false];
  if (f.type === "select" || f.type === "timeframe") return (f.options ?? []).slice(0, 20);
  if (f.options && f.options.length > 0) return f.options.slice(0, 20).map(Number);
  const d = Number(f.default);
  const quarter = f.type === "int" ? Math.round(Math.abs(d) * 0.25) : Math.abs(d) * 0.25;
  const step = f.step !== undefined
    ? Math.max(f.step, Math.round(quarter / f.step) * f.step)
    : f.type === "int" ? Math.max(1, quarter) : quarter || 0.1;
  const clamp = (v: number) => {
    let x = v;
    if (f.min !== undefined) x = Math.max(f.min, x);
    if (f.max !== undefined) x = Math.min(f.max, x);
    return f.type === "int" ? Math.round(x) : Number(x.toFixed(6));
  };
  return [...new Set([clamp(d - step), clamp(d), clamp(d + step)])];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYMBOL_RE = /^(instrument:v1:[A-Za-z0-9:._-]{1,160}|[A-Z0-9]{2,24})$/;
/*
 * An input's key is its variable name, or — for an inline input() outside any
 * declaration — its TITLE ("Fast length"), as the interpreter keys it. So any
 * short printable text is a key (review L6), except names that would reach an
 * object's prototype.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const KEY_RE = /^[^\u0000-\u001f\u007f]{1,100}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** The strategy properties a search sent (the rest came from the script's strategy()). */
export interface PineRunSettings {
  initialCapital?: number; commissionPct?: number; slippageTicks?: number; qtyCash?: number; fillOnBarClose?: boolean;
}
const SETTING_KEYS = ["initialCapital", "commissionPct", "slippageTicks", "qtyCash", "fillOnBarClose"] as const;

export interface PineApplyLink {
  scriptId: string;
  symbol: string;
  interval: Interval;
  params: Record<string, number | string | boolean>;
  /** "Backtest these": run the strategy on the chart once the editor holds the values. */
  run: boolean;
  /** "Backtest these": the search's dates, so the one run covers what the row was scored on. */
  window?: { startTime: string; endTime: string };
  /** "Backtest these": the strategy properties the search sent; the script's strategy() supplies the rest. */
  settings?: PineRunSettings;
}

/** Only the known properties, each a finite number (or a boolean for fillOnBarClose); null when any is malformed. */
function checkSettings(raw: unknown): PineRunSettings | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: PineRunSettings = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(SETTING_KEYS as readonly string[]).includes(key)) return null;
    if (key === "fillOnBarClose") {
      if (typeof value !== "boolean") return null;
      out.fillOnBarClose = value;
    } else {
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      out[key as Exclude<keyof PineRunSettings, "fillOnBarClose">] = value;
    }
  }
  return out;
}

/** The search's own properties, as a "Backtest these" link carries them. */
export function pineRunSettings(raw: Record<string, unknown> | null | undefined): PineRunSettings {
  const out: Record<string, unknown> = {};
  for (const key of SETTING_KEYS) if (raw && raw[key] !== undefined) out[key] = raw[key];
  return checkSettings(out) ?? {};
}

function encode(params: object): string {
  const bytes = new TextEncoder().encode(JSON.stringify(params));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decode(text: string): unknown {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}

export function pineApplyHref(link: Omit<PineApplyLink, "run"> & { run?: boolean }): string {
  const q = new URLSearchParams({
    source: "pine-search", pineScript: link.scriptId, symbol: link.symbol, interval: link.interval,
    pineParams: encode(link.params),
  });
  if (link.run) q.set("pineRun", "1");
  if (link.window) { q.set("pineFrom", link.window.startTime); q.set("pineTo", link.window.endTime); }
  if (link.settings && Object.keys(link.settings).length > 0) q.set("pineSettings", encode(link.settings));
  return `/chart?${q.toString()}`;
}

/** The link's request, every field checked; null when it is not one or is malformed. Performs no I/O. */
export function parsePineApplyLink(search: string): PineApplyLink | null {
  const q = new URLSearchParams(search);
  if (q.get("source") !== "pine-search") return null;
  const scriptId = q.get("pineScript") ?? "";
  const symbol = q.get("symbol") ?? "";
  const interval = q.get("interval");
  if (!UUID_RE.test(scriptId) || !SYMBOL_RE.test(symbol) || !isInterval(interval)) return null;
  let raw: unknown;
  try { raw = decode(q.get("pineParams") ?? ""); } catch { return null; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 64) return null;
  const params: Record<string, number | string | boolean> = {};
  for (const [key, value] of entries) {
    if (!KEY_RE.test(key) || FORBIDDEN_KEYS.has(key)) return null;
    if (typeof value === "number" ? !Number.isFinite(value)
      : typeof value === "string" ? value.length > 200 : typeof value !== "boolean") return null;
    params[key] = value as number | string | boolean;
  }
  const link: PineApplyLink = { scriptId, symbol, interval, params, run: q.get("pineRun") === "1" };
  const from = q.get("pineFrom");
  const to = q.get("pineTo");
  if (from !== null || to !== null) {
    const startMs = Date.parse(from ?? "");
    const endMs = Date.parse(to ?? "");
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) return null;
    link.window = { startTime: new Date(startMs).toISOString(), endTime: new Date(endMs).toISOString() };
  }
  const settingsText = q.get("pineSettings");
  if (settingsText !== null) {
    let settings: PineRunSettings | null;
    try { settings = checkSettings(decode(settingsText)); } catch { return null; }
    if (settings === null) return null;
    link.settings = settings;
  }
  return link;
}

// ── PINEOPT-02: Save writes the values shown as the script's defaults ────────

type InputValue = number | string | boolean;

const BUILTIN_SOURCES = new Set(["open", "high", "low", "close", "volume", "hl2", "hlc3", "ohlc4", "hlcc4"]);

function sameValue(input: PineInputDef, value: InputValue): boolean {
  if (input.type === "int" || input.type === "float") return Number(value) === Number(input.defval);
  if (input.type === "bool") return String(value) === String(input.defval);
  return String(value) === String(input.defval);
}

/** The inputs whose shown value differs from the script's default. */
export function changedInputs(inputs: readonly PineInputDef[], params: Record<string, InputValue>): PineInputDef[] {
  return inputs.filter((i) => params[i.key] !== undefined && !sameValue(i, params[i.key]!));
}

/** "Fast 20 and Slow 60": the inputs and values a sentence names. */
export function inputValueList(inputs: readonly PineInputDef[], params: Record<string, InputValue>): string {
  const parts = inputs.map((i) => `${i.title || i.key} ${String(params[i.key])}`);
  return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** The value as Pine source text for this input's kind, or null when it cannot be written as a plain literal. */
function literalFor(input: PineInputDef, value: InputValue): string | null {
  switch (input.type) {
    case "int": {
      const n = Number(value);
      return typeof value !== "boolean" && Number.isInteger(n) ? String(n) : null;
    }
    case "float": {
      const n = Number(value);
      if (typeof value === "boolean" || value === "" || !Number.isFinite(n)) return null;
      return Number.isInteger(n) ? n.toFixed(1) : String(n);
    }
    case "bool":
      return value === true || value === "true" ? "true" : value === false || value === "false" ? "false" : null;
    case "string": case "timeframe":
      return typeof value === "string"
        ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`
        : null;
    case "color":
      return typeof value === "string" && /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value) ? value : null;
    case "source":
      return typeof value === "string" && BUILTIN_SOURCES.has(value) ? value : null;
    default:
      return null;
  }
}

/** Whether the text at the default's place is the kind of literal this input's default is. */
function writtenAs(input: PineInputDef, text: string): boolean {
  switch (input.type) {
    case "int": case "float": return /^[-+]?(?:\d|\.\d)/.test(text) && Number(text) === Number(input.defval);
    case "bool": return text === String(input.defval);
    case "string": case "timeframe": return /^(["']).*\1$/s.test(text);
    case "color": return text.startsWith("#");
    case "source": return text === String(input.defval);
    default: return false;
  }
}

/**
 * Why a value cannot be an input's value, in the engine's own rules and words
 * (interpreter `checkOverride`), or null. A default is never checked when the
 * script runs, so Save must not write one the input itself refuses (review M2).
 */
function outOfBounds(input: PineInputDef, value: InputValue): string | null {
  if (input.type === "int" || input.type === "float") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(n)) return "expected a number";
    if (input.type === "int" && !Number.isInteger(n)) return "expected a whole number";
    if (input.minval !== undefined && n < input.minval) return `it is below its minimum ${input.minval}`;
    if (input.maxval !== undefined && n > input.maxval) return `it is above its maximum ${input.maxval}`;
  }
  if (input.type === "bool" && typeof value !== "boolean" && value !== "true" && value !== "false") return "expected true or false";
  if (input.options && input.options.length > 0 && !input.options.some((o) => String(o) === String(value))) {
    return `it is not one of its options ${input.options.map(String).join(", ")}`;
  }
  return null;
}

const sameSpan = (a: PineInputDef["defvalAt"], b: PineInputDef["defvalAt"]) =>
  a !== undefined && b !== undefined && a.line === b.line && a.col === b.col && a.len === b.len;

export type PineDefaultsPlan =
  /** Nothing shown differs from the script's defaults: Save saves the source as it is. */
  | { kind: "none" }
  /** Save saves `source`, with `changed` written as the defaults of those inputs. */
  | { kind: "write"; source: string; changed: PineInputDef[] }
  /** Save would not be truthful: the sentence says why and what to do. */
  | { kind: "refuse"; reason: string };

/**
 * The source Save should store so that what the editor shows is what the script
 * keeps: each input whose shown value differs from its default gets that value
 * written over its default literal, at the place the compile reported
 * (`defvalAt`), and nothing else in the source changes. An input whose default
 * is computed (a constant, an expression) cannot be rewritten that way, so Save
 * is refused in a sentence rather than storing something other than what is shown.
 *
 * `inputs` must be the compile of exactly `source`.
 */
export function writePineDefaults(
  source: string, inputs: readonly PineInputDef[], params: Record<string, InputValue>,
): PineDefaultsPlan {
  const changed = changedInputs(inputs, params);
  if (changed.length === 0) return { kind: "none" };
  const lines = source.split("\n");
  const edits: { line: number; col: number; len: number; text: string }[] = [];
  const notPlain = (input: PineInputDef, value: InputValue): PineDefaultsPlan => {
    const title = input.title || input.key;
    return {
      kind: "refuse",
      reason: `Save cannot make ${String(value)} the default of ${title}: the script does not write that default `
        + `as one plain value of its own. Set ${title} back to ${String(input.defval)} and Save, or edit that line of the script; `
        + "Add to chart keeps these values with the chart.",
    };
  };
  for (const input of changed) {
    const value = params[input.key]!;
    const title = input.title || input.key;
    const why = outOfBounds(input, value);
    if (why) {
      return { kind: "refuse", reason: `Save cannot make ${String(value)} the default of ${title}: ${why}. Nothing was saved.` };
    }
    const literal = literalFor(input, value);
    const at = input.defvalAt;
    const lineText = at ? lines[at.line - 1] : undefined;
    const current = at && lineText !== undefined ? lineText.slice(at.col - 1, at.col - 1 + at.len) : null;
    if (literal === null || !at || current === null || current.length !== at.len || !writtenAs(input, current)) {
      return notPlain(input, value);
    }
    // One literal that is the default of two inputs (a function declaring an input, called twice) cannot hold
    // two values, and changing it would change the other input too (review M1).
    if (inputs.some((other) => other !== input && sameSpan(other.defvalAt, at))) return notPlain(input, value);
    edits.push({ line: at.line, col: at.col, len: at.len, text: literal });
  }
  // Right to left, so an earlier edit does not move a later one's column.
  edits.sort((a, b) => b.line - a.line || b.col - a.col);
  for (let k = 1; k < edits.length; k++) {
    const right = edits[k - 1]!;
    const left = edits[k]!;
    if (left.line === right.line && left.col + left.len > right.col) {
      const input = changed.find((i) => i.defvalAt?.line === left.line && i.defvalAt.col === left.col) ?? changed[0]!;
      return notPlain(input, params[input.key]!);
    }
  }
  for (const e of edits) {
    const text = lines[e.line - 1]!;
    lines[e.line - 1] = `${text.slice(0, e.col - 1)}${e.text}${text.slice(e.col - 1 + e.len)}`;
  }
  return { kind: "write", source: lines.join("\n"), changed };
}
