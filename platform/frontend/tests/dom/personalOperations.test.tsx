/**
 * OWNER17 ACCT-C — one Operations page, a personal view for every account.
 *
 * An ordinary account opening /operations sees ITS OWN trading status and its
 * own halt / entries pause, beside the installation's global halt and pause
 * (read-only). It never reads /api/ops (the operator's installation view) and
 * is offered no global Halt / Resume / risk-limit control. Its own halt is
 * sent to the account route, never the global one.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import OperationsPage from "@/app/operations/page";
import { resetSessionForTests } from "@/lib/session";
import {
  GLOBAL_HALT_NOTE, INSTALLATION_LIMITS_NOTE, PERSONAL_HALT_DELIVERIES, PERSONAL_HALT_POLICY, PERSONAL_LIMITS_NOTE,
  PERSONAL_PAUSE_POLICY, SPLIT_STATE_NOTE,
  personalLimitsPatch,
} from "@/components/bot/PersonalControlsCard";
import { ACCOUNT_STATUS, account } from "./botFixtures";
import { FEATURE_SUPPORT_NOTE } from "@/lib/operationsHealth";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const body = () => document.body.textContent ?? "";

test("ACCT-C: an ordinary account's Operations is its own status and halt, never the installation's", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => ({ ...ACCOUNT_STATUS,
    global: { ...ACCOUNT_STATUS.global, halted: true } }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);

  assert.ok(screen.getByRole("heading", { level: 1, name: "Operations" }));
  assert.ok(body().includes(PERSONAL_HALT_POLICY));
  assert.ok(body().includes(GLOBAL_HALT_NOTE));
  assert.ok(body().includes("The operator has halted the whole installation"), "the global halt is stated");
  assert.ok(screen.getByRole("button", { name: "Halt all my automation…" }));
  assert.ok(screen.getByRole("button", { name: "Pause my new entries…" }));
  assert.equal(screen.queryByRole("button", { name: /Halt Bot|Resume Bot|Edit limits|Halt Platform/ }), null);
  assert.equal(server.callsTo("/api/ops").length, 0, "the installation's operations view was read");
  assert.ok(server.callsTo("/api/bot/account/status").length >= 1);
});

test("ACCT-C: halting one's own trading goes to the account route with a reason, never the global halt", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => ACCOUNT_STATUS);
  // R21 item 8: two halves — the account's own automations' deliveries (Platform), then the Bot.
  server.routes.set("POST /api/bot/account/halt", () => ({
    platform: { scope: "automation_deliveries", halted: true, at: null, reason: "taking a break", changed: true },
    bot: { httpStatus: 200, status: "succeeded",
      result: { personal: { halted: true, haltedReason: "break", haltedAt: null }, changed: true } } }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);

  fireEvent.click(screen.getByRole("button", { name: "Halt all my automation…" }));
  await settle(2);
  const dialog = screen.getByRole("dialog");
  const reason = dialog.querySelector("input[maxlength='200']") as HTMLInputElement;
  fireEvent.change(reason, { target: { value: "taking a break" } });
  const code = [...dialog.querySelectorAll("input")].find((i) => i !== reason) as HTMLInputElement | undefined;
  if (code) fireEvent.change(code, { target: { value: "123456" } });
  await settle(2);
  const confirm = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Halt");
  if (confirm && !(confirm as HTMLButtonElement).disabled) fireEvent.click(confirm);
  await settle(6);

  const sent = server.calls.filter((c) => c.method === "POST");
  assert.ok(sent.length >= 1, "nothing was sent");
  assert.ok(sent.every((c) => c.path === "/api/bot/account/halt"), JSON.stringify(sent.map((c) => c.path)));
  const payload = sent[0]!.body as { halted?: boolean; reason?: string; requestId?: string };
  assert.equal(payload.halted, true);
  assert.equal(payload.reason, "taking a break");
  assert.equal(server.callsTo("/api/bot/control/halt").length, 0);
  // Each half is reported from its own answer.
  assert.match(body(), /Your automations' deliveries \(3Commas, webhook, paper\): halted \(nothing is sent; nothing is closed at the provider\)\./);
});

test("R21-8: the deliveries half is shown from its own state; a Bot half that was not sent is never shown as done", async () => {
  account("user");
  let deliveriesHalted = false;
  server.routes.set("GET /api/bot/account/status", () => ({ ...ACCOUNT_STATUS,
    automationDeliveries: { halted: deliveriesHalted, haltedReason: deliveriesHalted ? "trip" : null, haltedAt: null,
      entriesPaused: false, entriesPausedReason: null, entriesPausedAt: null } }));
  server.routes.set("POST /api/bot/account/halt", () => {
    deliveriesHalted = true;
    return { platform: { scope: "automation_deliveries", halted: true, at: null, reason: "trip", changed: true },
      bot: { httpStatus: 503, code: "bot_channel_not_configured", error: "Bot control channel not configured." } };
  });
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);
  const own = document.querySelector("[data-control='deliveries']")!;
  assert.match(own.textContent ?? "", /Your automations' deliveries \(3Commas, webhook, paper\) · sending/);
  // The provider limitation and the pause/halt difference are stated at the control, not in a disclosure.
  for (const fact of [PERSONAL_HALT_DELIVERIES, PERSONAL_PAUSE_POLICY]) {
    const holder = [...document.querySelectorAll("p")].find((p) => p.textContent === fact);
    assert.ok(holder && !holder.closest("details"), `${fact.slice(0, 40)}… is shown`);
  }
  assert.match(PERSONAL_HALT_DELIVERIES, /cannot close or change a position held at 3Commas/);
  assert.match(PERSONAL_PAUSE_POLICY, /exit signals are still sent/);

  fireEvent.click(screen.getByRole("button", { name: "Halt all my automation…" }));
  await settle(2);
  const dialog = screen.getByRole("dialog");
  const reason = dialog.querySelector("input[maxlength='200']") as HTMLInputElement;
  fireEvent.change(reason, { target: { value: "trip" } });
  const code = [...dialog.querySelectorAll("input")].find((i) => i !== reason) as HTMLInputElement | undefined;
  if (code) fireEvent.change(code, { target: { value: "123456" } });
  await settle(2);
  const confirm = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Halt");
  if (confirm && !(confirm as HTMLButtonElement).disabled) fireEvent.click(confirm);
  await settle(8);

  assert.match(body(), /Your automations' deliveries \(3Commas, webhook, paper\): halted/);
  assert.match(document.querySelector("[data-control='deliveries']")!.textContent ?? "", /halted: nothing is sent/);
  assert.match(document.querySelector("[data-control='personal']")!.textContent ?? "", /Your Bot halt · not halted/,
    "the Bot half is not inferred from the Platform half");
  // One half is still running at the Bot, the other is halted: both actions are offered.
  assert.ok(screen.getByRole("button", { name: "Resume my automation…" }));
  assert.ok(screen.getByRole("button", { name: "Halt all my automation…" }));
});

test("R21 review MEDIUM-1: with the Bot unreadable, the deliveries half is still shown, settable and liftable", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => new Response(JSON.stringify({
    code: "bot_unreachable", error: "The execution bot could not be reached.",
    automationDeliveries: { halted: true, haltedReason: "trip", haltedAt: null, entriesPaused: false,
      entriesPausedReason: null, entriesPausedAt: null } }), { status: 502, headers: { "content-type": "application/json" } }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);
  assert.match(document.querySelector("[data-control='deliveries']")!.textContent ?? "", /halted: nothing is sent/);
  assert.match(document.querySelector("[data-control='personal']")!.textContent ?? "", /Your Bot halt · Bot unavailable/,
    "the Bot half is never pretended");
  assert.match(body(), /can still be halted, paused or resumed/);
  assert.ok(screen.getByRole("button", { name: "Resume my automation…" }), "a delivery halt can be lifted during a Bot outage");
  assert.ok(screen.getByRole("button", { name: "Halt all my automation…" }));
  assert.equal(document.querySelector("[data-control='global']"), null, "no Bot-only facts are invented");
});

test("R21 review LOW-3: a split state (Bot halted, deliveries sending) is stated, not contradicted", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => ({ ...ACCOUNT_STATUS,
    personal: { ...ACCOUNT_STATUS.personal, halted: true, haltedReason: "daily loss" },
    automationDeliveries: { halted: false, haltedReason: null, haltedAt: null, entriesPaused: false,
      entriesPausedReason: null, entriesPausedAt: null } }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);
  assert.ok(body().includes(SPLIT_STATE_NOTE));
  assert.match(document.querySelector("[data-control='personal']")!.textContent ?? "", /Your Bot halt · halted/);
  assert.match(document.querySelector("[data-control='deliveries']")!.textContent ?? "", /· sending/);
  assert.match(PERSONAL_HALT_POLICY, /paper or off automations/, "LOW-4: every held delivery kind is named");
});

test("ACCT-E: an account sees and sets its OWN risk limits, with what each switch stops; never the installation's", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => ({ ...ACCOUNT_STATUS, risk: {
    limits: { own: { maxTotalExposureQuote: null, maxConcurrentTrades: null, maxDailyLossQuote: 20 },
      effective: { maxTotalExposureQuote: null, maxConcurrentTrades: 4, maxDailyLossQuote: 20 },
      installation: { maxTotalExposureQuote: null, maxConcurrentTrades: 4, maxDailyLossQuote: 100 },
      dailyLossWindowHours: 24 },
    snapshot: { openExposureQuote: 10, openTrades: 1, realisedPnlInWindow: -5 }, latched: false } }));
  server.routes.set("PATCH /api/bot/account/risk-limits", () => ({ status: "succeeded", result: { limits: {} } }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);

  const card = document.querySelector("[data-control='personal-limits']")!;
  assert.ok(card, "the personal limits are shown");
  assert.ok((card.textContent ?? "").includes(PERSONAL_LIMITS_NOTE));
  assert.ok((card.textContent ?? "").includes(INSTALLATION_LIMITS_NOTE));
  assert.ok(body().includes(PERSONAL_HALT_DELIVERIES), "what a halt cannot do at an external provider is stated");
  assert.match(card.textContent ?? "", /5 of 20 USDT · yours/);
  assert.match(card.textContent ?? "", /1 of 4 · installation value/);

  fireEvent.click(screen.getByRole("button", { name: "Edit my limits…" }));
  await settle(2);
  const dialog = screen.getByRole("dialog");
  const inputs = [...dialog.querySelectorAll("input[type='number']")] as HTMLInputElement[];
  assert.equal(inputs.length, 3);
  fireEvent.change(inputs[2]!, { target: { value: "15" } });
  const code = [...dialog.querySelectorAll("input")].find((i) => !inputs.includes(i)) as HTMLInputElement | undefined;
  if (code) fireEvent.change(code, { target: { value: "123456" } });
  await settle(2);
  const confirm = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Save my limits");
  if (confirm && !(confirm as HTMLButtonElement).disabled) fireEvent.click(confirm);
  await settle(6);
  const sent = server.calls.filter((c) => c.method !== "GET");
  assert.ok(sent.length >= 1, "nothing was sent");
  assert.ok(sent.every((c) => c.path === "/api/bot/account/risk-limits"), JSON.stringify(sent.map((c) => c.path)));
  assert.equal((sent[0]!.body as { maxDailyLossQuote?: number }).maxDailyLossQuote, 15);
  assert.equal(server.callsTo("/api/bot/control/risk-limits").length, 0, "the installation limits were not touched");
});

test("ACCT-E: personal limit validation", () => {
  const own = { maxTotalExposureQuote: null, maxConcurrentTrades: 2, maxDailyLossQuote: null };
  assert.deepEqual(personalLimitsPatch(own, { maxTotalExposureQuote: "", maxConcurrentTrades: "", maxDailyLossQuote: "30" }),
    { patch: { maxConcurrentTrades: null, maxDailyLossQuote: 30 } });
  assert.ok("error" in personalLimitsPatch(own, { maxTotalExposureQuote: "0", maxConcurrentTrades: "2", maxDailyLossQuote: "" }));
  assert.ok("error" in personalLimitsPatch(own, { maxTotalExposureQuote: "", maxConcurrentTrades: "1.5", maxDailyLossQuote: "" }));
});

test("NAV-02: every account's Operations separates a source answering from a feature supporting its market", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => ACCOUNT_STATUS);
  const candles = { candles: { support: "supported" }, catalog: { support: "supported" } };
  const health = (state: string, extra: Record<string, unknown> = {}) => ({ state, consecutiveFailures: 0,
    lastSuccessAt: Date.now() - 60_000, lastFailureAt: null, stale: false, ...extra });
  server.routes.set("GET /api/market/v1/providers", () => ({ providers: [
    { id: "binance-spot", label: "Binance Spot", access: { mode: "public" }, capabilities: candles,
      health: health("unavailable", { consecutiveFailures: 5, lastSuccessAt: null,
        unavailable: { kind: "location", reason: "Binance is not available from this location" } }) },
    { id: "coinbase-spot", label: "Coinbase Exchange Spot", access: { mode: "public" }, capabilities: candles, health: health("healthy") },
    { id: "kraken-spot", label: "Kraken Spot", access: { mode: "public" }, capabilities: candles, health: health("healthy") },
  ] }));
  server.routes.set("GET /api/scanner/health", () => ({ ok: true, exchange: "binance", symbols: 12, resolved: 0,
    unresolved: 12, data: "unavailable", reason: "Binance refuses this server's location, so no pair can be scored.",
    last_refresh_at: Date.now(), last_refresh_error: null }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(8);

  const card = document.querySelector("[data-feature-support]")!;
  assert.ok(card, "the feature-support card is shown to an ordinary account");
  assert.ok(screen.getByRole("heading", { name: "What works for which market" }));
  assert.ok((card.textContent ?? "").includes(FEATURE_SUPPORT_NOTE));
  const row = (id: string) => card.querySelector(`[data-feature='${id}']`)?.textContent ?? "";
  assert.match(row("chart-history"), /Answering now: Coinbase Exchange Spot, Kraken Spot\./);
  assert.match(row("chart-history"), /Not answering here: Binance Spot/);
  // R22-05: the starter list is the installation's one exchange; own lists are personal and reach other venues.
  assert.match(row("screener"), /Shared starter list: Binance Spot/);
  assert.match(row("screener"), /Your own lists can also hold stocks, ETFs, FX, metals and crypto/);
  assert.doesNotMatch(row("screener"), /one shared list|not used by the Screener/);
  assert.match(row("screener"), /Not here/);
  assert.match(row("alerts"), /not perpetuals, futures or indices/);
  assert.match(row("shariah"), /Crypto research batches: exact spot listings on Binance \(USDT pairs\) and on Coinbase, Kraken\./);
  assert.match(row("shariah"), /U\.S\. stocks: a separate facts workflow/);
  // R23 D3: each row is feature, what it supports and one status; which sources answer now is a drill-down.
  for (const id of ["chart-history", "screener", "alerts", "shariah", "research"]) {
    const now = card.querySelector(`[data-feature-now='${id}']`) as HTMLDetailsElement | null;
    assert.ok(now && now.tagName === "DETAILS" && !now.open, `${id}: sources-now is a closed drill-down`);
  }
  assert.match(row("research"), /Backtest, Optimize, Stress/);
  assert.equal(server.callsTo("/api/ops").length, 0, "the installation's operations view was read");
});
