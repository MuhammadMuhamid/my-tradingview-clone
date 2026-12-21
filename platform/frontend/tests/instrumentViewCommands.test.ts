/**
 * R25 OR-A: the function search offers the focused listing's instrument views by name, from the same
 * registry as the view menu; the old "Seasonality" wording still finds Seasonals; a view row runs the
 * view handler (never a page navigation).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCommands, rankCommands, runCommand, type CommandHandlers } from "../lib/commandPalette";
import { INSTRUMENT_VIEW_GROUP_LABEL, offeredViews } from "../lib/analysis/workspace";

const BTC = "instrument:v1:COINBASE:spot:BTC:USDT:USDT:spot";
const views = offeredViews(BTC, { cryptoVerified: true }).map((v) => ({
  id: v.id, label: v.label, group: INSTRUMENT_VIEW_GROUP_LABEL[v.group],
  keywords: v.id === "seasonality" ? ["seasonality"] : [],
}));

test("instrument views are commands in their own group, labelled as the menu labels them", () => {
  const cmds = buildCommands([], false, undefined, [], views).filter((c) => c.kind === "view");
  assert.deepEqual(cmds.map((c) => c.label),
    ["Chart", "Financials", "Network", "Derivatives", "Ownership", "Social", "Technicals", "Seasonals", "News"]);
  assert.ok(cmds.every((c) => c.group === "Instrument views"));
  assert.ok(!cmds.some((c) => c.label === "Seasonality"), "user-facing label is Seasonals");
});

test("typing the old name finds Seasonals, and running it opens the view", () => {
  const cmds = buildCommands([], false, undefined, [], views);
  const top = rankCommands(cmds, "seasonality", [])[0]!;
  assert.equal(top.label, "Seasonals");
  let opened: string | null = null;
  const handlers = { drawing() {}, indicator() {}, chartType() {}, action() {}, navigate() { throw new Error("no nav"); },
    view: (id: string) => { opened = id; } } as unknown as CommandHandlers;
  runCommand(top, handlers);
  assert.equal(opened, "seasonality", "route id unchanged");
});

test("without views the group is absent (other callers unchanged)", () => {
  assert.equal(buildCommands([], false).filter((c) => c.kind === "view").length, 0);
});
