/*
 * R25 C4: the closed dock takes no space, so each of its views is findable by
 * name in the command search, and the ⇧⌥P toggle keeps one consistent label.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCommands, rankCommands, runCommand, type DockView } from "../lib/commandPalette";
import { BINDINGS } from "../lib/shortcuts";

test("Open Strategy Tester / Pine Editor / Positions & Orders are commands that open that view", () => {
  const commands = buildCommands([], true);
  for (const [label, view] of [["Open Strategy Tester", "tester"], ["Open Pine Editor", "pine"], ["Open Positions & Orders", "trading"]] as const) {
    const c = commands.find((x) => x.label === label);
    assert.ok(c, label);
    const opened: DockView[] = [];
    runCommand(c, { drawing: () => {}, indicator: () => {}, chartType: () => {}, action: () => {}, dock: (v) => opened.push(v) });
    assert.deepEqual(opened, [view]);
  }
  assert.equal(rankCommands(commands, "strategy tester", [])[0]?.label, "Open Strategy Tester");
  assert.equal(rankCommands(commands, "pine", []).some((c) => c.label === "Open Pine Editor"), true);
  // Without a dock handler the toggle runs instead — never a silent row.
  const toggled: string[] = [];
  runCommand(commands.find((x) => x.label === "Open Pine Editor")!, { drawing: () => {}, indicator: () => {}, chartType: () => {}, action: (a) => toggled.push(a) });
  assert.deepEqual(toggled, ["bottom-panel"]);
});

test("the ⇧⌥P toggle has one label that names the dock's views", () => {
  const b = BINDINGS.find((x) => x.action === "bottom-panel")!;
  assert.equal(b.key.toLowerCase(), "p");
  assert.ok(b.alt && b.shift);
  assert.match(b.label, /Workstation dock — Positions & Orders, Strategy Tester, Pine Editor/);
  const row = buildCommands([], true).find((c) => c.id === "action:bottom-panel");
  assert.equal(row?.shortcut, "⌥⇧P");
});
