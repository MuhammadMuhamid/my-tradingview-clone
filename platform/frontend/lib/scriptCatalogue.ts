/**
 * R24 E — how the Indicators dialog files the Pine library.
 *
 * `GET /api/pine` answers with every script this account can read: the
 * installation's shared built-ins (`owned: false`, read-only for everyone)
 * and the account's own. The dialog showed ALL of them under PERSONAL → "My
 * scripts" and filtered the BUILT-IN → Strategies tab down to the native
 * study registry, which has no strategies — so the owner saw an empty
 * Strategies catalogue on an installation with thirteen engine-tested
 * built-in strategies. This module is the one place that decides which
 * library a script belongs to; the dialog renders what it returns.
 *
 *   - built-in strategies → BUILT-IN · Strategies (with the installation's
 *     server-engine strategies, `/api/strategies`);
 *   - built-in indicators → BUILT-IN · Indicators, EXCEPT a Pine example whose
 *     name is exactly a native study's name or alias (Bollinger Bands, RSI,
 *     MACD, Supertrend, Pivot Points Standard): the native study is the
 *     catalogue's entry for that name — it computes in the browser on the
 *     pane's bars with the canonical maths the alerts use — and two rows of
 *     one name are the confusing duplicate O23-STUDIES rules out ("aliases are
 *     not counted as features"). The Pine example stays readable in the editor;
 *   - My scripts → the account's own scripts only.
 */
import { isBuiltinScript, type PineScript } from "@/lib/api";
import type { NativeStudyDef } from "@/lib/native/registry";
import { recallJson, rememberJson } from "@/lib/browserStorage";

export interface ScriptCatalogue {
  /** Built-in Pine indicators that are not a native study's twin. */
  builtinIndicators: PineScript[];
  /** Built-in Pine strategies. */
  builtinStrategies: PineScript[];
  /** Built-in Pine indicators withheld because a native study answers to the same name. */
  nativeTwins: PineScript[];
  /** The account's own scripts (indicators and strategies). */
  own: PineScript[];
}

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);

/** The native study a built-in Pine indicator would duplicate by exact name or alias, or null. */
export function nativeTwinOf(name: string, natives: readonly NativeStudyDef[]): NativeStudyDef | null {
  const wanted = name.trim().toLowerCase();
  return natives.find((d) => d.name.toLowerCase() === wanted
    || (d.aliases ?? []).some((a) => a.toLowerCase() === wanted)) ?? null;
}

export function partitionScripts(scripts: readonly PineScript[], natives: readonly NativeStudyDef[]): ScriptCatalogue {
  const out: ScriptCatalogue = { builtinIndicators: [], builtinStrategies: [], nativeTwins: [], own: [] };
  for (const s of scripts) {
    if (!isBuiltinScript(s)) out.own.push(s);
    else if (s.kind === "strategy") out.builtinStrategies.push(s);
    else if (nativeTwinOf(s.name, natives)) out.nativeTwins.push(s);
    else out.builtinIndicators.push(s);
  }
  out.builtinIndicators.sort(byName);
  out.builtinStrategies.sort(byName);
  out.own.sort(byName);
  return out;
}

/**
 * R26-D1: four library strategies' `strategy()` titles — what the chart legend
 * and the Strategy Tester showed before LIBRARY_VERSION 6 — keyed by library
 * name. The titles now equal the names; the old titles still find the script.
 * Mirrors `FORMER_LIBRARY_TITLES` in backend/src/pine/library.ts.
 */
export const FORMER_LIBRARY_TITLES: Readonly<Record<string, string>> = {
  "RSI Mean Reversion Strategy (SL/TP)": "RSI Mean Reversion with SL/TP",
  "Bollinger Breakout Strategy": "Bollinger Breakout",
  "EMA Cross Partial Take-Profit Strategy": "Partial take profit",
  "MTF Trend Filter Strategy": "MTF trend filter",
};

/** Case-insensitive name match, the scripts' half of the dialog's search. */
export function scriptMatches(name: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return [name, FORMER_LIBRARY_TITLES[name]].some((text) => {
    if (!text) return false;
    const hay = text.toLowerCase();
    // "ema cross" finds "EMA Crossover Strategy"; every word must be present.
    return hay.includes(needle) || needle.split(/\s+/).every((w) => hay.includes(w));
  });
}

/*
 * Favourites for scripts and server strategies. The native favourites
 * (`lib/native/catalog`) are validated against the study registry and feed the
 * toolbar's favourites bar, which adds native studies only — so a script id
 * cannot live there. These are a separate, equally small list.
 */
export const SCRIPT_FAVOURITES_KEY = "tv.scriptFavourites.v1";

/** `script:<uuid>` for a Pine script, `strategy:<key>` for a server strategy. */
export const scriptFavId = (s: Pick<PineScript, "id">): string => `script:${s.id}`;
export const strategyFavId = (key: string): string => `strategy:${key}`;

export function loadScriptFavourites(): string[] {
  const raw = recallJson<unknown>(SCRIPT_FAVOURITES_KEY, []);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

export function toggleScriptFavourite(id: string): string[] {
  const current = loadScriptFavourites();
  const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
  rememberJson(SCRIPT_FAVOURITES_KEY, next);
  return next;
}

/**
 * What the Strategy Tester is asked to select. A server strategy is named by
 * its catalog key (the identity stored runs carry); a Pine strategy by its
 * script id (built-in or the account's own).
 */
export type TesterPick = { kind: "native"; key: string } | { kind: "pine"; id: string };
