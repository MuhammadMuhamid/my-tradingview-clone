import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { money } from "../components/bot/BotTrades";

test("R22: Bot money says zero without a sign; gains and losses keep theirs", () => {
  assert.equal(money(0), "$0.00");
  assert.match(money(12.5), /^\+\$12\.50$/);
  assert.match(money(-3), /^−\$3\.00$/);
});

test("R22: the Bot summary colours zero P&L neutral, not as a gain", () => {
  const src = readFileSync(new URL("../components/bot/BotView.tsx", import.meta.url), "utf8");
  assert.match(src, /const pnlClass = \(n: number \| null \| undefined\) => \(n === 0 \? "text-ink" : signClass\(n\)\)/);
  assert.doesNotMatch(src, /signClass\(summary\.stats\./, "summary P&L figures use pnlClass");
});
