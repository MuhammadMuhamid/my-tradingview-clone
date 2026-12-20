/**
 * R23 D3 — Automations reads as one status line and compact lists.
 *
 * Owner evidence (new-ui/03, 08): prose header, a full-width runner paragraph and two near-empty
 * bordered tables. What is pinned: the account's own count, the installation runner's state in
 * words (and "unknown" never read as "running"), one empty state when there is nothing yet, the
 * signals list once an automation exists, and that "+ New automation" says it starts nothing.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import DeploymentsPage from "@/app/trading/page";
import type { Deployment } from "@/lib/types";
import { resetSessionForTests } from "@/lib/session";
import { account } from "./botFixtures";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const body = () => document.body.textContent ?? "";
const dep = (id: string, over: Partial<Deployment> = {}): Deployment => ({
  id, strategyId: 1, configId: null, symbol: "SOLUSDT", timeframe: "15m", params: {},
  status: "active", delivery: "paper", webhookUrl: null, botUuid: null, buyQuoteQty: 100,
  runtimeState: { position: "flat", entryPrice: null }, lastBarTime: null, ownerUserId: "u1",
  createdAt: "2026-01-01T00:00:00.000Z", ...over,
} as Deployment);

function serve(deps: Deployment[], runner: "off" | "live" | "forbidden"): void {
  server.routes.set("GET /api/deployments", () => deps);
  server.routes.set("/api/alerts", () => []);
  server.routes.set("/api/symbols", () => []);
  server.routes.set("/api/ops/runner", () => runner === "forbidden"
    ? new Response(JSON.stringify({ code: "installation_control", error: "operator only" }), { status: 403, headers: { "content-type": "application/json" } })
    : { state: runner, evaluating: runner === "live", reason: "x" });
}

test("R23 D3: an empty account sees one status line and one empty state; the signals table waits for an automation", async () => {
  serve([], "off");
  render(<DeploymentsPage />);
  await settle(6);
  const status = document.querySelector("[data-automations-status]")!;
  assert.match(status.textContent ?? "", /Yours: 0 saved · 0 active · runner off/);
  assert.doesNotMatch(status.textContent ?? "", /Strategy runner:/, "runner off is said once, in the count and its sentence");
  assert.match(status.textContent ?? "", /The strategy runner is off on this installation — an installation setting, not a fault/);
  assert.match(status.textContent ?? "", /Paper simulates fills · Live sends real Spot orders to the execution bot · Off records signals only/);
  assert.ok(status.querySelector("[data-runner-off]"), "the runner-off sentence is inside the one status line");
  assert.match(body(), /Nothing is automated yet\. Start with Paper.*Its buy and sell signals are listed here once it is active\./);
  assertAbsent(screen.queryByRole("heading", { name: "Strategy signals" }), "a second, empty signals card");
  // The header is one sentence now, not the old prose.
  assert.doesNotMatch(body(), /Paper simulates fills; Live sends real Spot orders/);
});

test("R23 D3: '+ New automation' opens the form and says it starts nothing", async () => {
  serve([], "off");
  render(<DeploymentsPage />);
  await settle(6);
  const create = screen.getByRole("button", { name: "+ New automation" });
  assert.match(create.closest("[data-help]")?.getAttribute("data-help") ?? create.getAttribute("data-help") ?? "",
    /saved paused and does nothing until you activate it/);
  fireEvent.click(create);
  await settle(2);
  assert.ok(screen.getByRole("button", { name: "Create automation" }));
  assert.match(body(), /Created paused\. Activate it to start acting on each closed bar/);
});

test("R23 D3: an account that cannot read the runner is told so, and its active automations are 'active', never 'running'", async () => {
  account("user");
  serve([dep("d1"), dep("d2", { delivery: "custom", status: "paused" })], "forbidden");
  render(<DeploymentsPage />);
  await settle(6);
  const status = document.querySelector("[data-automations-status]")!;
  assert.match(status.textContent ?? "", /Yours: 2 saved · 1 active · 1 paper, 0 live/);
  assert.match(status.textContent ?? "", /Strategy runner: not readable from your account/);
  assert.doesNotMatch(body(), /\brunning\b/);
  assertAbsent(document.querySelector("[data-runner-off]"), "unknown read as off");
  // With automations saved, the signals list is there with its own compact empty line.
  assert.ok(screen.getByRole("heading", { name: "Strategy signals" }));
  assert.match(body(), /No signals yet\. An active automation records one here/);
});

test("R23 D3: with the runner live, active paper and live automations are counted separately", async () => {
  serve([dep("d1"), dep("d2", { delivery: "3commas" }), dep("d3", { delivery: "off", status: "paused" }), dep("d4", { delivery: "off" })], "live");
  render(<DeploymentsPage />);
  await settle(6);
  const status = document.querySelector("[data-automations-status]")!;
  assert.match(status.textContent ?? "", /Yours: 4 saved · 3 running · 1 paper, 1 live, 1 signals only/);
  assert.match(status.textContent ?? "", /Strategy runner: evaluating closed bars/);
});
