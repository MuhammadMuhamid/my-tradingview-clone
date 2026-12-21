/**
 * The Bot section: what the administrator sees in each state, and that an
 * ordinary account is never shown or fetches any of it.
 *
 * WS-BOTCMD (2026-11-09): the page was read-only and this file pinned exactly
 * three buttons. It now operates the Bot through signed, step-up-confirmed
 * commands, so the pin is replaced, deliberately, by the exact list of
 * controls the page may offer. Opening the page still sends nothing but GETs.
 * The command flows themselves are in `botControls.test.tsx`.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import BotPage from "@/app/bot/page";
import BotsPage from "@/app/bot/bots/page";
import { legacyBotsTarget } from "@/components/bot/BotView";
import { resetSessionForTests } from "@/lib/session";
import { account, botFixtures, failing, page, panel, SUMMARY, TRADE } from "./botFixtures";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const body = () => document.body.textContent ?? "";
/** OWNER17:LANE-D: the retired page refusal ("This page is for the administrator…"); no account is shown it. */
const RETIRED_PAGE_REFUSAL = "This page is for the administrator";
const botCalls = () => server.calls.filter((c) => c.path.startsWith("/api/bot"));
const DOWN = panel({ signed: { state: "UNREACHABLE", cause: null }, facts: null });

// OWNER17 ACCT-C supersedes "an ordinary account gets the notice": every account opens its OWN
// Bot page (the backend signs each read for it; the Bot answers only for its rows). It commands its
// own bots, trades and its own halt / pause; the global Halt, Resume and risk limits stay the operator's.
test("ACCT-C: an ordinary account opens its own Bot page with its own controls, not the global ones", async () => {
  account("user");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.equal(body().includes(RETIRED_PAGE_REFUSAL), false);
  assert.ok(screen.getByRole("heading", { level: 1, name: "Execution Bot" }));
  assert.ok(screen.getByRole("button", { name: "Halt all my automation…" }));
  assert.ok(screen.queryByRole("button", { name: /Halt Bot/ }) === null);
  assert.ok(screen.queryByRole("button", { name: /Pause new entries/ }) === null);
  assert.equal((screen.getByRole("button", { name: "Edit limits…" }) as HTMLButtonElement).disabled, true);
  assert.ok(botCalls().length > 0 && botCalls().every((c) => c.method === "GET"));
  // R20-06: its own bots are on Execution Bot → Bots.
  document.body.innerHTML = "";
  render(<AppRoute path="/bot/bots"><BotsPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getAllByText("Trend bot", { selector: "span" }).length >= 1);
  assert.ok(screen.getAllByRole("button").some((b) => b.textContent === "Stop…"), "the account's own bot can be stopped");
  assert.ok(botCalls().every((c) => c.method === "GET"));
});

test("the administrator sees the mode, the bots, open trades and an order id", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getByRole("heading", { level: 1, name: "Execution Bot" }));
  // Dry run is the Bot's own simulation, never the Platform's PAPER.
  assert.ok(screen.getAllByText("Dry run (simulated)").length >= 1);
  assert.equal(body().includes("Paper simulation"), false);
  assert.ok(screen.getAllByText("BTCUSDT").length >= 1);
  assert.ok(screen.getAllByText("order-77").length >= 1);
  // R20-06: the bots themselves are on Execution Bot → Bots, with the same trades below them.
  document.body.innerHTML = "";
  render(<AppRoute path="/bot/bots"><BotsPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getAllByText("Trend bot", { selector: "span" }).length >= 1);
  assert.ok(body().includes("Testnet account (testnet)"));
  assert.ok(body().includes("Stop loss 3%"));
  assert.ok(screen.getAllByText("order-77").length >= 1);
});

test("the page offers exactly these controls, and opening it sends only reads", async () => {
  account("admin");
  botFixtures({ panel: panel({}, { halted: true }) });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  // P-32 filter chips and OD-3 pause/resume joined the list (2026-11-09 parity); still no command on open.
  const allowed = ["Refresh", "Open trades", "Trade history", "Halt Bot…", "Resume Bot…", "Edit limits…",
    "Stop…", "Start…", "Partial…", "Close…", "Pause new entries…", "Resume new entries…",
    // OWNER17 ACCT-C: the account's own halt / pause card.
    "Halt all my automation…", "Resume my automation…", "Pause my new entries…", "Resume my entries…",
    "All (1)", "Active (1)", "Stopped (0)"];
  const names = screen.getAllByRole("button").map((b) => b.textContent ?? "");
  for (const name of names) assert.ok(allowed.includes(name), `unexpected control: ${name}`);
  for (const name of ["Halt Bot…", "Resume Bot…", "Edit limits…", "Close…", "Partial…"]) {
    assert.ok(names.includes(name), `missing control: ${name}`);
  }
  // Owner decision 10: the Classic appearance switch is gone.
  assert.equal(screen.queryByRole("checkbox", { name: /classic/i }), null);
  assert.ok(botCalls().every((c) => c.method === "GET"));
  // R20-06: the Bots view offers the same vocabulary, with the bots' Start/Stop and filter chips.
  document.body.innerHTML = "";
  render(<AppRoute path="/bot/bots"><BotsPage /></AppRoute>);
  await settle(6);
  const botNames = screen.getAllByRole("button").map((b) => b.textContent ?? "");
  for (const name of botNames) assert.ok(allowed.includes(name), `unexpected control on Bots: ${name}`);
  for (const name of ["Stop…", "Close…", "Partial…", "All (1)"]) {
    assert.ok(botNames.includes(name), `missing control on Bots: ${name}`);
  }
  assert.ok(!botNames.includes("Halt Bot…") && !botNames.includes("Edit limits…"), "halts and limits stay on the Overview");
  assert.ok(botCalls().every((c) => c.method === "GET"));
});

test("Resume is offered only while the Bot is (or may be) halted; Halt always", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getByRole("button", { name: "Halt Bot…" }));
  assert.ok(screen.queryByRole("button", { name: "Resume Bot…" }) === null);
});

test("the mode is the per-account routing, not the process default", async () => {
  account("admin");
  botFixtures({ panel: panel({}, { routing: "MAINNET", dryRun: false }) });
  // The Bot's PROCESS default says testnet; one account is mainnet. The page must say mainnet.
  server.routes.set("GET /api/bot/summary", () => ({ ...SUMMARY, mode: { dryRun: false, binanceTestnet: true } }));
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getAllByText("Mainnet").length >= 1);
  assert.ok(screen.queryByText("Testnet") === null);
  assert.ok(screen.queryByText("Dry run (simulated)") === null);
});

test("routing that could not be read is unknown, never the process default", async () => {
  account("admin");
  botFixtures({ panel: DOWN });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getByText("Routing unknown"));
  assert.ok(screen.getAllByText("Unreachable").length >= 1);
});

test("the Bot being down says so, never a blank page, and Refresh recovers", async () => {
  account("admin");
  const down = failing(502, "the execution bot could not be reached");
  server.routes.set("GET /api/bot/summary", down);
  server.routes.set("GET /api/bot/bots", down);
  server.routes.set("GET /api/bot/trades", down);
  server.routes.set("GET /api/bot/control/status", () => DOWN);
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const alerts = screen.getAllByRole("alert");
  assert.equal(alerts.length, 1, "one outage is one notice");
  assert.match(alerts[0].textContent ?? "", /Bot unreachable/);
  assert.ok(screen.getByRole("heading", { level: 1, name: "Execution Bot" }));

  botFixtures();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await settle(6);
  assert.ok(screen.queryByRole("alert") === null);
  assert.ok(screen.getAllByText("order-77").length >= 1);
});

test("a failed refresh keeps what was already read", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const down = failing(502, "the execution bot could not be reached");
  server.routes.set("GET /api/bot/summary", down);
  server.routes.set("GET /api/bot/bots", down);
  server.routes.set("GET /api/bot/trades", down);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await settle(6);
  assert.match(screen.getByRole("alert").textContent ?? "", /Bot unreachable/);
  assert.ok(screen.getAllByText("Dry run (simulated)").length >= 1);
  assert.ok(screen.getAllByText("order-77").length >= 1);
});

test("the read-only views being off is stated as a setting, and the controls still work", async () => {
  account("admin");
  const off = failing(404, "manual trading is disabled");
  server.routes.set("GET /api/bot/summary", off);
  server.routes.set("GET /api/bot/bots", off);
  server.routes.set("GET /api/bot/trades", off);
  server.routes.set("GET /api/bot/control/status", () => panel());
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.queryByRole("alert") === null);
  assert.ok(body().includes("read-only views are off"));
  assert.equal((screen.getByRole("button", { name: "Halt Bot…" }) as HTMLButtonElement).disabled, false);
});

test("no control channel: everything is shown and every command is off", async () => {
  account("admin");
  botFixtures({ panel: panel({ channel: { configured: false }, signed: { state: "NOT_CONFIGURED", cause: null }, facts: null }) });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(body().includes("Bot control channel not configured."));
  for (const name of ["Halt Bot…", "Edit limits…", "Close…"]) {
    for (const button of screen.getAllByRole("button", { name: new RegExp(`^${name.replace("…", "")}`) })) {
      assert.equal((button as HTMLButtonElement).disabled, true, name);
    }
  }
  document.body.innerHTML = "";
  render(<AppRoute path="/bot/bots"><BotsPage /></AppRoute>);
  await settle(6);
  assert.ok(body().includes("Bot control channel not configured."));
  for (const name of ["Stop…", "Close…"]) {
    const buttons = screen.getAllByRole("button", { name: new RegExp(`^${name.replace("…", "")}`) });
    assert.ok(buttons.length > 0, name);
    for (const button of buttons) assert.equal((button as HTMLButtonElement).disabled, true, name);
  }
});

test("only the trades failing leaves the rest on screen", async () => {
  account("admin");
  botFixtures();
  server.routes.set("GET /api/bot/trades", failing(500, "boom"));
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.match(screen.getByRole("alert").textContent ?? "", /trades could not be read/);
  assert.ok(screen.getAllByText("Dry run (simulated)").length >= 1);
});

test("nothing yet is an empty state in each section", async () => {
  account("admin");
  botFixtures({ trades: () => page([]) });
  server.routes.set("GET /api/bot/bots", () => []);
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(body().includes("No open trades."));
  assert.ok(!body().includes("No bots yet."), "the bot list is the Bots view's, not the Overview's");
  document.body.innerHTML = "";
  render(<AppRoute path="/bot/bots"><BotsPage /></AppRoute>);
  await settle(6);
  assert.ok(body().includes("No bots yet."));
  assert.ok(body().includes("No open trades."));
  fireEvent.click(screen.getByRole("button", { name: "Trade history" }));
  await settle(6);
  assert.ok(body().includes("No closed trades yet."));
});

test("the history tab asks for closed trades and pages through them, with no actions", async () => {
  account("admin");
  botFixtures({ trades: (url) => {
    const status = url.searchParams.get("status");
    const pageNumber = Number(url.searchParams.get("page"));
    if (status === "active") return page([TRADE]);
    return { total: 60, page: pageNumber, pageSize: 50, rows: [{ ...TRADE, id: `c${pageNumber}`, status: "closed",
      exchangeOrderId: `closed-${pageNumber}`, closedAt: "2026-10-21T00:00:00.000Z", closedReason: "signal" }] };
  } });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Trade history" }));
  await settle(6);
  assert.ok(screen.getAllByText("closed-1").length >= 1);
  assert.ok(body().includes("Page 1 of 2"));
  assert.ok(screen.queryByRole("button", { name: /^Close / }) === null, "a closed trade has nothing to close");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await settle(6);
  assert.ok(screen.getAllByText("closed-2").length >= 1);
  assert.ok(body().includes("Page 2 of 2"));
});

test("R20-06: no duplicate Journal/Operations links in the Bot's tab row; the Platform halt still points to Operations; the recovery path is stated", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  // Journal is the Trading header's tab and Operations the System menu's (owner, 2026-12-18).
  const nav = screen.getByRole("navigation", { name: "Execution Bot" });
  assert.equal(nav.querySelector('a[href="/journal"], a[href="/operations"]'), null);
  const operations = screen.getAllByRole("link", { name: "Operations" });
  assert.ok(operations.length >= 1 && operations.every((a) => a.getAttribute("href") === "/operations"),
    "the Platform halt's own switch is still one click away");
  assert.ok(body().includes("If Trading Scene cannot reach the Bot, the Bot keeps running"));
  assert.ok(body().includes("break-glass command"), "the Platform-independent controls are named (C2 review O1)");
  // OWNER17:C2: the Classic dashboard is gone, so the note never offers it as a fallback.
  assert.ok(!/VITE_PLATFORM_URL|standalone dashboard/.test(body()));
});

test("BOTUNIFY-01: Execution Bot tabs Overview · Bots · Exchange accounts; no Classic dashboard link", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const nav = screen.getByRole("navigation", { name: "Execution Bot" });
  const tabs = Array.from(nav.querySelectorAll("a[href]")).map((a) =>
    [a.textContent, a.getAttribute("href"), a.getAttribute("aria-current")]);
  assert.deepEqual(tabs, [["Overview", "/bot", "page"], ["Bots", "/bot/bots", null], ["Exchange accounts", "/bot/accounts", null]]);
  // R26: these are links — `aria-pressed` is for buttons; the current one is `aria-current="page"` only.
  assert.equal(nav.querySelectorAll("a[aria-pressed]").length, 0);
  assert.equal(nav.querySelector('a[aria-current="page"]')?.textContent, "Overview");
  assert.ok(!/classic dashboard|own dashboard|5180/i.test(body()), "no way into a second dashboard");
});

test("R20-06: Bots is its own selected view with the bot list, and the overview's sections are not repeated there", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot/bots"><BotsPage /></AppRoute>);
  await settle(6);
  const nav = screen.getByRole("navigation", { name: "Execution Bot" });
  assert.equal(nav.querySelector('a[aria-current="page"]')?.textContent, "Bots");
  assert.equal(nav.querySelector('a[href="/bot"]')?.getAttribute("aria-current"), null);
  assert.ok(document.getElementById("bots")?.textContent?.includes("Trend bot"), "the selected view IS the bot list");
  assert.equal(screen.queryByRole("button", { name: "Halt Bot…" }), null);
  assert.ok(screen.getByRole("button", { name: "Open trades" }), "the bots' trades are below them");
});

test("R20-06: an old /bot#bots link lands on /bot/bots", () => {
  assert.equal(legacyBotsTarget("#bots"), "/bot/bots");
  assert.equal(legacyBotsTarget(""), null);
  assert.equal(legacyBotsTarget("#accounts"), null);
});
