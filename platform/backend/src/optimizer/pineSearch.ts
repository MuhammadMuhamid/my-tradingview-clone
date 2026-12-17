/**
 * PINEOPT-01: what a settings search may vary on a Pine strategy, checked
 * against the script's own input() declarations (`PineMeta.inputs`) — pure,
 * so the refusals are tested without a database or a worker.
 *
 *   - every key must be an input of the script (by its variable name, the key
 *     the interpreter reads `params` by);
 *   - int: whole numbers; float: finite numbers; bool: true/false; string: text;
 *   - an input with `options` takes only those options;
 *   - `minval` / `maxval` bound the value, and a refusal names the input's title;
 *   - source, color and timeframe inputs are not varied: a source input picks
 *     a series, a colour changes nothing a search scores, and the timeframe is
 *     the search's own. They keep the script's default.
 *
 * `step` is TradingView's arrow increment in the settings dialog, not a
 * constraint on a typed value (TradingView accepts a value off the step), so
 * it is not enforced; the form uses it to propose values.
 */
import type { PineInputDef } from "../pine/interpreter";
import type { StrategySettings } from "../pine/strategy";
import type { PineStrategySettings } from "../pine/strategyRun";
import { DEFAULT_PINE_INITIAL_CAPITAL, DEFAULT_PINE_QTY_CASH, DEFAULT_PINE_SLIPPAGE_TICKS } from "../pine/strategyRun";
import type { ParamValue } from "./gridSearch";

/** Input types a search can vary. */
export const OPTIMIZABLE_PINE_TYPES: readonly PineInputDef["type"][] = ["int", "float", "bool", "string"];

/** The fields of an input the results need (titles, bounds), as recorded on the run. */
export type RecordedInput = Pick<PineInputDef, "key" | "title" | "type" | "defval" | "minval" | "maxval" | "step" | "options">;

export function recordedInputs(inputs: readonly PineInputDef[]): RecordedInput[] {
  return inputs.map(({ key, title, type, defval, minval, maxval, step, options }) => ({
    key, title, type, defval,
    ...(minval !== undefined ? { minval } : {}), ...(maxval !== undefined ? { maxval } : {}),
    ...(step !== undefined ? { step } : {}), ...(options !== undefined ? { options } : {}),
  }));
}

const quote = (v: unknown) => (typeof v === "string" ? `"${v}"` : String(v));
const label = (def: PineInputDef) => (def.title && def.title !== def.key ? `${def.title} (${def.key})` : def.key);

/** Why `value` cannot be given to `def`, or null. */
export function pineValueProblem(def: PineInputDef, value: unknown): string | null {
  const name = label(def);
  if (!OPTIMIZABLE_PINE_TYPES.includes(def.type)) {
    return def.type === "timeframe"
      ? `${name} is a timeframe input; a search runs on one chart timeframe, so it keeps the script's default.`
      : `${name} is a ${def.type} input, which a search cannot vary; it keeps the script's default.`;
  }
  if (def.type === "bool") return typeof value === "boolean" ? null : `${name} takes true or false; ${quote(value)} is not one.`;
  if (def.type === "string") {
    if (typeof value !== "string") return `${name} takes text; ${quote(value)} is not text.`;
  } else {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${name} takes numbers; ${quote(value)} is not one.`;
    if (def.type === "int" && !Number.isInteger(value)) return `${name} takes whole numbers; ${value} is not one.`;
    if (def.minval !== undefined && value < def.minval) return `${name}: ${value} is below its minimum ${def.minval}.`;
    if (def.maxval !== undefined && value > def.maxval) return `${name}: ${value} is above its maximum ${def.maxval}.`;
  }
  if (def.options && def.options.length > 0 && !def.options.some((o) => o === value)) {
    return `${name} has no option ${quote(value)}. Its options: ${def.options.map(quote).join(", ")}.`;
  }
  return null;
}

/** An unknown key, said with the inputs the script does have. */
export function unknownInput(key: string, scriptName: string, inputs: readonly PineInputDef[]): string {
  const known = inputs.filter((i) => OPTIMIZABLE_PINE_TYPES.includes(i.type)).map(label);
  return `${scriptName} has no input called "${key}", so it cannot be set or varied.`
    + (known.length > 0 ? ` Its inputs: ${known.join(", ")}.` : " It declares no input a search can vary.");
}

/**
 * The varied values and the fixed ones, against the script's inputs. Returns
 * the full resolved base (every optimizable input at its default unless the
 * form set it; source/color/timeframe inputs are left to the script).
 */
export function checkPineParams(inputs: readonly PineInputDef[], scriptName: string,
  varied: readonly { key: string; values: readonly ParamValue[] }[], base: Record<string, unknown>):
  { baseParams: Record<string, ParamValue> } | { error: string } {
  const byKey = new Map(inputs.map((i) => [i.key, i]));
  for (const v of varied) {
    const def = byKey.get(v.key);
    if (!def) return { error: unknownInput(v.key, scriptName, inputs) };
    for (const value of v.values) {
      const problem = pineValueProblem(def, value);
      if (problem) return { error: problem };
    }
  }
  const baseParams: Record<string, ParamValue> = {};
  for (const def of inputs) {
    if (OPTIMIZABLE_PINE_TYPES.includes(def.type)) baseParams[def.key] = def.defval as ParamValue;
  }
  for (const [key, value] of Object.entries(base)) {
    const def = byKey.get(key);
    if (!def) return { error: unknownInput(key, scriptName, inputs) };
    const problem = pineValueProblem(def, value);
    if (problem) return { error: problem };
    baseParams[key] = value as ParamValue;
  }
  for (const v of varied) delete baseParams[v.key];
  return { baseParams };
}

/**
 * The strategy properties a run of this script will use: what the user sent,
 * else the script's strategy() declaration, else the platform default — the
 * order the interpreter applies them in.
 */
export function effectivePineSettings(declared: Partial<StrategySettings> | undefined, sent: PineStrategySettings,
  venueCommissionPct: number) {
  const d = declared ?? {};
  // The interpreter's order (`pineStrategyOverrides`): a sent percentage, else sent cash, else the script's.
  const pct = sent.qtyPctEquity !== undefined && sent.qtyPctEquity > 0 ? sent.qtyPctEquity : undefined;
  const qtyType = pct !== undefined ? "percent_of_equity" : sent.qtyCash !== undefined ? "cash" : d.qtyType ?? "cash";
  return {
    initialCapital: sent.initialCapital ?? d.initialCapital ?? DEFAULT_PINE_INITIAL_CAPITAL,
    commissionType: sent.commissionPct !== undefined ? "percent" : d.commissionType ?? "percent",
    commissionValue: sent.commissionPct ?? d.commissionValue ?? venueCommissionPct,
    slippageTicks: sent.slippageTicks ?? d.slippageTicks ?? DEFAULT_PINE_SLIPPAGE_TICKS,
    qtyType,
    qtyValue: pct ?? sent.qtyCash ?? (d.qtyType !== undefined ? d.qtyValue ?? 1 : DEFAULT_PINE_QTY_CASH),
    processOrdersOnClose: sent.fillOnBarClose ?? d.processOrdersOnClose ?? false,
  };
}
