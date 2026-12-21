/**
 * R25 owner review: a recipe run's Max drawdown read "+6.24%" beside a Net of
 * "−5.76%". A drawdown is a loss: it is stated as the rest of the app states
 * it (`drawdownText`: "-6.24%"), never with a plus sign.
 */
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render, closeBrowser, resetBrowser, settle } from "./harness/env";
import { researchApi, type ResearchRecipeRunResults } from "@/lib/api";
import { RecipeRunResults } from "@/components/research/RecipeRunResults";

const real = researchApi.recipeResults;
afterEach(() => { researchApi.recipeResults = real; resetBrowser(); });
after(() => closeBrowser());

test("Max drawdown cells show a loss without a plus sign", async () => {
  const data: ResearchRecipeRunResults = {
    id: "run-1", scope: "run", state: "completed",
    results: {
      kind: "search", provisional: false, readAt: "2026-12-21T12:00:00Z",
      search: [{
        symbol: "BTCUSDT", score: 1.2, inputs: {},
        metrics: { netPct: -5.76, ddPct: 6.24, winRate: null, trades: 12, profitFactor: null },
        outOfSample: { netPct: 1.5, ddPct: 3.1, winRate: null, trades: 4, profitFactor: null },
        full: { netPct: 2, ddPct: 7.5, winRate: null, trades: 16, profitFactor: null },
      }],
    },
  };
  researchApi.recipeResults = async () => data;
  const { container } = render(<RecipeRunResults runId="run-1" />);
  await settle();
  const cells = [...container.querySelectorAll("[data-recipe-results-search] tbody td")].map((td) => td.textContent ?? "");
  assert.ok(cells.includes("-6.24%"), cells.join(" | "));
  assert.ok(cells.includes("-3.10%"), cells.join(" | "));
  assert.ok(cells.includes("-7.50%"), cells.join(" | "));
  assert.ok(!cells.some((c) => /^\+(6\.24|3\.10|7\.50)%$/.test(c)), cells.join(" | "));
});
