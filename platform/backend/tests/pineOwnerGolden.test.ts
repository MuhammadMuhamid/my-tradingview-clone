/**
 * R25 perf review (adopted): pin the OWNER's real scripts, not only synthetic ones.
 * Digests below were produced IDENTICALLY by the pre-change interpreter (7f6c4eb3) and by r25-perf HEAD
 * (143d6bf3 interpreter) over this synthetic fixture (15m chart, 6 days, seed 11, HTF feeds from the
 * declaration pass, broker below), with defaults and with the first six numeric/bool inputs overridden.
 * The scripts are read from the repository root (tracked files).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { aggregate, minuteSeries } from "./support/marketFixture";
import { executePine } from "../src/pine/runner.worker";
import { PineInterpreter } from "../src/pine/interpreter";

const ROOT = path.resolve(__dirname, "../../..");
const minute = minuteSeries(1440 * 6, 11);
const bars = aggregate(minute, "15m");
const TF: Record<string, string> = { "1": "1m", "3": "3m", "5": "5m", "15": "15m", "30": "30m", "60": "1h", "120": "2h", "240": "4h", "D": "1d", "1D": "1d" };
const BROKER = { initialCapital: 10000, commissionPct: 0.1, slippageTicks: 2, tickSize: 0.01, qtyCash: 930 };

function overridesFor(src: string): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  let n = 0;
  for (const d of PineInterpreter.compile(src).meta.inputs) {
    if (n >= 6) break;
    if ((d.type === "int" || d.type === "float") && typeof d.defval === "number" && !d.options) {
      const v = d.defval + (d.type === "int" ? 1 : (d.step ?? 0.1));
      if ((d.maxval === undefined || v <= d.maxval) && (d.minval === undefined || v >= d.minval)) { out[d.key] = Number(v.toFixed(8)); n++; }
    } else if (d.type === "bool") { out[d.key] = !d.defval; n++; }
  }
  return out;
}
function digest(file: string, override: boolean): string {
  const src = readFileSync(path.join(ROOT, file), "utf8");
  const params = override ? overridesFor(src) : undefined;
  const { meta } = PineInterpreter.compile(src, params);
  const htf: Record<string, ReturnType<typeof aggregate>> = {};
  for (const tf of meta.securityTimeframes) htf[tf] = aggregate(minute, (TF[tf] ?? tf) as never);
  const res = executePine({ source: src, bars, startIdx: 0, endIdx: bars.length - 1, params,
    broker: meta.kind === "strategy" ? BROKER : null, timeBudgetMs: 300_000, htf });
  return `${res.kind}:${createHash("sha256").update(JSON.stringify(res.kind === "ok" ? res.run : res)).digest("hex").slice(0, 12)}`;
}

test("owner script alphatrendscalping.pine (+HTF) is byte-identical to the pre-R25 interpreter", () => {
  assert.equal(digest("alphatrendscalping.pine", false), "ok:1cc8bf278311");
  assert.equal(digest("alphatrendscalping.pine", true), "ok:fb7b9ce9a6e6");
});
test("owner script master-trading-strategy.pine (+HTF) is byte-identical to the pre-R25 interpreter", () => {
  assert.equal(digest("master-trading-strategy.pine", false), "ok:c6fbd5fea97a");
  assert.equal(digest("master-trading-strategy.pine", true), "ok:0658829e852d");
});
