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
      out.push({ ...base, type: i.type,
        ...(i.minval !== undefined ? { min: i.minval } : {}), ...(i.maxval !== undefined ? { max: i.maxval } : {}),
        ...(i.step !== undefined ? { step: i.step } : {}) });
    } else if (i.type === "string" && i.options && i.options.length > 0) {
      out.push({ ...base, type: "select", options: i.options.map(String) });
    }
  }
  return out;
}

/** The default and one step either side, within the bounds; every option; on and off. */
export function pineDefaultValues(f: Field): OptimizationValue[] {
  if (f.type === "bool") return [true, false];
  if (f.type === "select" || f.type === "timeframe") return (f.options ?? []).slice(0, 20);
  const d = Number(f.default);
  const step = f.step ?? (f.type === "int" ? Math.max(1, Math.round(Math.abs(d) * 0.25)) : Math.abs(d) * 0.25 || 0.1);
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
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export interface PineApplyLink {
  scriptId: string;
  symbol: string;
  interval: Interval;
  params: Record<string, number | string | boolean>;
  /** "Backtest these": run the strategy on the chart once the editor holds the values. */
  run: boolean;
}

function encode(params: Record<string, OptimizationValue>): string {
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
    if (!KEY_RE.test(key)) return null;
    if (typeof value === "number" ? !Number.isFinite(value)
      : typeof value === "string" ? value.length > 200 : typeof value !== "boolean") return null;
    params[key] = value as number | string | boolean;
  }
  return { scriptId, symbol, interval, params, run: q.get("pineRun") === "1" };
}
