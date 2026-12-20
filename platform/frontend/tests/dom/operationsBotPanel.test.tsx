/**
 * U1 on the Operations page: the execution Bot's facts, each under its own
 * name, the halt scope stated, and a way to the Bot page.
 *
 * The card used to lead with one word read only from a custom webhook
 * deployment, so a Platform with a working signed channel said NOT
 * CONFIGURED, and CONNECTED read as "ready" for a halted or simulated Bot.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import OperationsPage from "@/app/operations/page";
import { resetSessionForTests } from "@/lib/session";
import type { BotControlPanel, OpsStatus, OpsStatusBotControl } from "@/lib/api";
import { BOT_HALT_BLOCKS, HALT_SCOPE_TEXT, PLATFORM_HALT_BLOCKS } from "@/components/bot/botCopy";
import { account, panel } from "./botFixtures";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

function ops(botControl: BotControlPanel | undefined, bot?: OpsStatus["bot"]): OpsStatus & OpsStatusBotControl {
  const facts = botControl?.facts;
  return {
    mode: "DISABLED",
    emitter: { thisProcess: "p1", liveRunnerEnabled: false, holdsLease: false, lease: null },
    risk: {
      tradingHalted: false, haltedReason: null, haltedBy: null, haltedAt: null,
      maxTotalExposureQuote: null, maxConcurrentPositions: null, maxDailyLossQuote: null, dailyLossWindowHours: 24,
      snapshot: { currentExposureQuote: 0, openPositions: 0, realisedPnlInWindow: null },
      summary: "ACTIVE", dailyLossControl: { state: "DISABLED_UNFED", authority: "BOT", note: "" },
    },
    bot: bot ?? (facts ? { state: "CONNECTED", configuredEndpoints: 1, status: facts.operational }
      : { state: "UNAVAILABLE", configuredEndpoints: 1, reason: "request_failed" }),
    ...(botControl ? { botControl } : {}),
    database: { ready: true, checks: { database: "ok", schema: "current" }, schema: { expected: 1, applied: 1, missing: [] }, time: "2026-11-09T12:00:00.000Z" },
    alertRunner: { state: "disabled", active: 0, recent: 0, stale: 0, withoutEvidence: 0, lastEvaluatedAt: null, reason: "" },
    deployments: { total: 0, active: 0, long: 0, paused: 0, paper: 0, automated: 0, signalOnly: 0 },
    delivery: { state: "idle", summary: "", windowHours: 24, counts: { pending: 0, sent: 0, failed: 0, skipped: 0, blocked: 0 },
      total: 0, lastSentAt: null, lastFailureAt: null, stuckPending: 0, retried: 0 },
    exchange: { testnetConfigured: true, note: "" },
    feeds: { worst: "live", rows: [] },
    time: "2026-11-09T12:00:00.000Z",
  };
}

async function show(status: OpsStatus) {
  account("admin");
  server.routes.set("GET /api/ops/status", () => status);
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(8);
  const heading = screen.getByRole("heading", { name: /Execution bot — authoritative/ });
  return heading.closest(".rounded-md") as HTMLElement;
}

test("each Bot fact has its own line, there is no single state word, and the card links to /bot", async () => {
  const card = await show(ops(panel({}, { halted: false, dryRun: true })));
  assert.ok(card.querySelector('dl[aria-label="Bot status"]'), "the separate statuses are one labelled description list");
  for (const label of ["Link to the Bot", "Signed connection", "Webhook signals", "Execution",
    "Bot halt", "Exchange routing", "Risk limits", "Shariah floor", "TP/SL protection", "Manual trading"]) {
    assert.ok(within(card).getByText(label), label);
  }
  const text = card.textContent ?? "";
  assert.ok(text.includes("Dry run (simulated)"));
  assert.ok(text.includes("No custom webhook deployment"), "the webhook path is its own, separate fact");
  assert.ok(!/\bNOT CONFIGURED\b|\bCONNECTED\b/.test(text), "no one-word verdict");
  assert.ok(text.includes(HALT_SCOPE_TEXT));
  assert.equal(within(card).getByRole("link", { name: "Open the Bot page" }).getAttribute("href"), "/bot");
});

test("a halted Bot says TP/SL is not being checked", async () => {
  const card = await show(ops(panel({}, { halted: true, haltedBy: "daily_loss", latched: true })));
  const text = card.textContent ?? "";
  assert.ok(text.includes("TP/SL protection is NOT being checked."));
  assert.ok(text.includes("Halted by daily-loss limit (latched)"));
});

test("a configured channel with the Bot down is unreachable, not 'not configured'", async () => {
  const card = await show(ops(panel({ signed: { state: "UNREACHABLE", cause: null }, facts: null })));
  const text = card.textContent ?? "";
  assert.ok(text.includes("Unreachable"));
  assert.ok(text.includes("Set up"), "the channel is set up; the Bot did not answer");
  assert.ok(text.includes("Unknown (status not read)"), "could not read is not off");
});

test("SAFE-01 X-12 each halt states its own scope beside it, and the two pages link to each other", async () => {
  const card = await show(ops(panel({}, { halted: false, dryRun: true })));
  const bot = card.querySelector('[data-halt-scope="bot"]') as HTMLElement;
  assert.ok(bot, "the Bot card does not say what the Bot halt stops");
  assert.ok((bot.textContent ?? "").includes(BOT_HALT_BLOCKS));
  assert.equal(within(bot).getByRole("link", { name: "Bot page" }).getAttribute("href"), "/bot");

  const halt = screen.getByRole("button", { name: "Halt all trading" });
  const platform = document.querySelector('[data-halt-scope="platform"]') as HTMLElement;
  assert.ok(platform, "the Platform halt button has no scope sentence");
  assert.equal(platform.parentElement, halt.parentElement, "the scope sentence must sit beside the button");
  assert.ok((platform.textContent ?? "").includes(PLATFORM_HALT_BLOCKS));
  assert.equal(within(platform).getByRole("link", { name: "Bot page" }).getAttribute("href"), "/bot");
});

test("UXFIX-01 the Bot facts a newcomer cannot decode carry a plain explanation", async () => {
  const card = await show(ops(panel({}, { halted: false, dryRun: true })));
  for (const label of ["Link to the Bot", "Signed connection", "Webhook signals", "Execution", "Manual trading"]) {
    const term = within(card).getByText(label);
    assert.ok((term.getAttribute("data-help") ?? "").length > 20, `${label} has no data-help`);
  }
  const text = card.textContent ?? "";
  assert.ok(text.includes("nothing reaches an exchange"), "dry run does not say what it means");
  assert.ok(!text.includes("PAPER mode"), "the Platform's internal mode name is still page copy");
});

// R22-05: each health row reads as its sentence and status; the per-source diagnostics are one click away, not lost.
test("R22-05: Operational health shows each row's sentence first and keeps its diagnostics in a disclosure", async () => {
  await show(ops(panel({}, { halted: false, dryRun: true })));
  const db = document.querySelector("[data-health-details='database']") as HTMLDetailsElement;
  assert.ok(db, "the database row has its details");
  assert.equal(db.open, false);
  assert.match(db.querySelector("summary")!.textContent ?? "", /^Details and evidence source$/);
  assert.match(db.textContent ?? "", /1\/1 migrations applied/, "the facts are kept, inside the disclosure");
  const row = db.parentElement!;
  assert.match(row.querySelector("p")!.textContent ?? "", /Database is reachable/);
});

test("R23 D3: each section's owner tag is separated from its title for readers, copies and searches; one evidence time", async () => {
  await show(ops(panel({}, { halted: false, dryRun: true })));
  const titles = [...document.querySelectorAll("h2, h3, [role='heading']")].map((h) => (h.textContent ?? "").trim());
  for (const glued of ["PlatformSignal", "BotExecution", "PlatformWebhook", "PlatformMarket", "PlatformLive", "PlatformUnresolved"]) {
    assert.ok(!titles.some((t) => t.startsWith(glued)), `no glued "${glued}…" title`);
    assert.ok(!(document.body.textContent ?? "").includes(glued), `no glued "${glued}…" anywhere`);
  }
  assert.ok(titles.includes("Platform: Signal controls"), titles.join(" | "));
  assert.ok(titles.includes("Bot: Execution bot — authoritative"));
  // Accessible names carry the separator too (some engines add a space around inline boxes).
  assert.ok(screen.getByRole("heading", { name: /^Platform\s*:\s*Live runner$/ }));
  // The read time is said once, in the page header, not again on the health card.
  assert.doesNotMatch(document.body.textContent ?? "", /Evidence read/);
  // The platform's own daily-loss absence stays explicit.
  assert.match(document.body.textContent ?? "", /No platform daily-loss limit/);
});
