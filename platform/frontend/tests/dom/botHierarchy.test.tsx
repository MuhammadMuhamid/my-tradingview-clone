/**
 * R20-06 — the Execution Bot overview reads personal first, installation second.
 *
 * Owner evidence (2026-12-18 20:13): Bot status, the installation Halt and
 * long policy text came before "Your trading", and a "Classic Bot appearance"
 * label read like a way back into the retired dashboard. Every control and
 * critical warning is kept; only order, grouping and labels change. Bot
 * answers are the labelled fixtures in `botFixtures.ts`.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import BotPage from "@/app/bot/page";
import { resetSessionForTests } from "@/lib/session";
import { ACCOUNT_STATUS, account, botFixtures, panel } from "./botFixtures";
import { HALT_SCOPE_TEXT, PLATFORM_HALT_BLOCKS } from "@/components/bot/botCopy";
import { PERSONAL_HALT_DELIVERIES, PERSONAL_HALT_POLICY, PERSONAL_PAUSE_POLICY } from "@/components/bot/PersonalControlsCard";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const before = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

test("an ordinary account sees its own activity and controls before the read-only installation section", async () => {
  account("user");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const own = screen.getByRole("button", { name: "Halt all my automation…" });
  const installation = document.querySelector("[data-bot-installation]")!;
  assert.ok(installation, "the installation-wide controls are their own section");
  assert.ok(screen.getByRole("heading", { level: 2, name: "Whole installation" }));
  assert.ok(before(screen.getByRole("heading", { name: "Summary" }), own), "activity first");
  assert.ok(before(own, installation), "own controls before the installation's");
  assert.match(installation.textContent ?? "", /Set by the operator for every account, including yours\. Shown read-only\./);
  // Status, both halts and their scope stay inside the installation section.
  for (const fact of [HALT_SCOPE_TEXT, PLATFORM_HALT_BLOCKS]) assert.ok((installation.textContent ?? "").includes(fact));
  assert.ok(installation.querySelector("[aria-label='Bot status']"));
  // The operator's switches are still not offered to an ordinary account.
  assert.equal(screen.queryByRole("button", { name: /Halt Bot|Resume Bot/ }), null);
  // Critical personal facts stay visible, not behind a disclosure.
  for (const fact of [PERSONAL_HALT_POLICY, PERSONAL_HALT_DELIVERIES]) {
    const holder = [...document.querySelectorAll("p")].find((p) => p.textContent === fact);
    assert.ok(holder, `${fact.slice(0, 40)}… is shown`);
    assert.equal(holder!.closest("details"), null, "a critical fact is not hidden in a disclosure");
  }
});

test("the operator gets the installation switches in that section, after their own", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const installation = document.querySelector("[data-bot-installation]")!;
  const halt = screen.getByRole("button", { name: "Halt Bot…" });
  assert.ok(installation.contains(halt));
  assert.ok(before(screen.getByRole("button", { name: "Halt all my automation…" }), halt));
  assert.match(installation.textContent ?? "", /You operate these switches for every account/);
});

test("an installation halt is stated with its TP/SL consequence beside the personal controls", async () => {
  account("user");
  botFixtures();
  server.routes.set("GET /api/bot/account/status", () => ({ ...ACCOUNT_STATUS,
    global: { ...ACCOUNT_STATUS.global, halted: true } }));
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const notice = [...document.querySelectorAll("[role=status]")]
    .find((n) => /The operator has halted the whole installation/.test(n.textContent ?? ""));
  assert.ok(notice);
  assert.match(notice!.textContent ?? "", /TP\/SL protection is NOT being checked/);
  assert.ok(!(document.querySelector("[data-bot-installation]")!.contains(notice!)), "it sits with the personal controls");
});

// ── R22-05: state first, each switch beside what it does, own trades before the installation ──
test("R22-05: own state, then Pause (exits continue) and Halt (entries and exits) each beside its effect; own trades before the installation", async () => {
  account("user");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const state = document.querySelector("[data-control='personal']")!;
  const pause = document.querySelector("[data-switch='pause']")!;
  const halt = document.querySelector("[data-switch='halt']")!;
  assert.ok(state && pause && halt);
  assert.ok(before(state, pause) && before(state, halt), "the account's actual state comes before its switches");
  assert.ok(pause.contains(screen.getByRole("button", { name: "Pause my new entries…" })));
  assert.match(pause.textContent ?? "", /exits continue/);
  assert.ok((pause.textContent ?? "").includes(PERSONAL_PAUSE_POLICY));
  assert.ok(halt.contains(screen.getByRole("button", { name: "Halt all my automation…" })));
  assert.ok((halt.textContent ?? "").includes(PERSONAL_HALT_POLICY) && (halt.textContent ?? "").includes(PERSONAL_HALT_DELIVERIES));
  // The account's own trades are its activity: before the installation section, and shown once.
  const trades = screen.getByRole("group", { name: "Trades" });
  const installation = document.querySelector("[data-bot-installation]")!;
  assert.ok(before(trades, installation));
  assert.equal(screen.getAllByRole("group", { name: "Trades" }).length, 1);
  // Read-only for this account: one line of state, the detail one click away (nothing removed).
  const details = installation.querySelector("details[data-installation-details]") as HTMLDetailsElement;
  assert.ok(details, "the installation scope is condensed for an ordinary account");
  assert.equal(details.open, false, "nothing needs attention, so it is closed");
  assert.match(details.querySelector("summary")!.textContent ?? "", /Bot not halted · Platform not halted (· new-entry pause unknown )?· dry run/);
  assert.ok((details.textContent ?? "").includes(HALT_SCOPE_TEXT), "the halt scope is still there");
});

test("R22-05: a Bot halt opens the installation section for an ordinary account without a click", async () => {
  account("user");
  botFixtures({ panel: panel({}, { halted: true }) });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const details = document.querySelector("details[data-installation-details]") as HTMLDetailsElement;
  assert.equal(details.open, true, "a halt is shown without a click");
  assert.match(details.querySelector("summary")!.textContent ?? "", /Bot halted/);
});

// R23 D3 (owner: "explicit operator expansion") supersedes R22-05's "the operator's installation section is never
// folded": the section is folded for the operator too, but the emergency Halt Bot switch — with what it stops —
// stays outside the fold, and the fold opens by itself whenever something needs attention.
test("R23 D3: the operator's emergency Halt Bot is never behind a disclosure; the rest of the installation opens on request", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const halt = screen.getByRole("button", { name: "Halt Bot…" });
  assert.equal(halt.closest("details"), null, "the emergency switch is not folded");
  const emergency = halt.closest("[data-installation-emergency]")!;
  assert.match(emergency.textContent ?? "", /Bot halt · not halted — stops every account's automated Bot orders; TP\/SL is not checked while halted/);
  const details = document.querySelector("details[data-installation-details]") as HTMLDetailsElement;
  assert.ok(details, "status, halt scope, pause and limits are one disclosure");
  assert.equal(details.open, false, "nothing needs attention");
  assert.match(details.querySelector("summary")!.textContent ?? "", /Bot not halted · Platform not halted (· new-entry pause unknown )?· dry run/);
  // Every operator control is still there, one click away.
  assert.ok(details.contains(screen.getByRole("button", { name: "Pause new entries…" })));
  assert.ok(details.contains(screen.getByRole("button", { name: "Edit limits…" })));
  assert.equal(screen.getAllByRole("button", { name: "Halt Bot…" }).length, 1, "one Halt Bot switch, not two");
});

test("R23 D3: a Bot halt opens the operator's installation section by itself", async () => {
  account("admin");
  botFixtures({ panel: panel({}, { halted: true }) });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.equal((document.querySelector("details[data-installation-details]") as HTMLDetailsElement).open, true);
  assert.ok(screen.getByRole("button", { name: "Resume Bot…" }).closest("[data-installation-emergency]"));
});

test("R23 D3: the Bot's account floor and the account's own Shariah Mode are each read and named by scope", async () => {
  account("user");
  botFixtures();
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1" }));
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const status = document.querySelector("[data-bot-installation] [aria-label='Bot status']")!;
  const floor = [...status.querySelectorAll("dt")].find((dt) => dt.textContent === "Shariah floor")!.parentElement!;
  assert.match(floor.textContent ?? "", /· for your account/);
  assert.match(floor.textContent ?? "", /Your Shariah Mode \(Platform\): OFF\./);
  assert.match(floor.textContent ?? "", /fail closed/);
  assert.equal(server.calls.filter((c) => c.method !== "GET").length, 0, "nothing is saved: no mode or floor is changed");
});

test("R23 D3: an empty account's summary is one line with where to start; dry run and routing stay visible", async () => {
  account("user");
  botFixtures();
  server.routes.set("GET /api/bot/summary", () => ({ mode: { dryRun: true, binanceTestnet: true },
    stats: { upnl: 0, locked: 0, activeCount: 0, closedCount: 0, todayPnl: 0, totalRealizedPnl: 0, botCount: 0, activeBotCount: 0, stoppedBotCount: 0 } }));
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const empty = document.querySelector("[data-bot-summary-empty]")!;
  assert.match(empty.textContent ?? "", /No bots and no trades on your account yet/);
  assert.equal(screen.queryByText("Open P&L"), null, "no row of zeros");
  const summaryCard = screen.getByRole("heading", { name: "Summary" }).closest("section, div")!.parentElement!;
  assert.match(summaryCard.textContent ?? "", /Dry run \(simulated\)/);
});

// (The shared fixture's facts carry no `entries` — an older Bot — so its summary also says the pause is unknown.)
test("R23 D3 review: an unread new-entry pause is said in the folded summary, never read as 'not paused'", async () => {
  account("admin");
  botFixtures({ panel: panel({ platformEntries: null }) });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const summary = document.querySelector("details[data-installation-details] summary")!;
  assert.match(summary.textContent ?? "", /new-entry pause unknown/);
});

test("R23 G1: when the attention ends (resume / refresh) the installation section stays open under the operator", async () => {
  account("admin");
  botFixtures({ panel: panel({}, { halted: true }) });
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const details = document.querySelector("details[data-installation-details]") as HTMLDetailsElement;
  assert.equal(details.open, true, "a halt opens it");
  botFixtures({ panel: panel({}, { halted: false }) }); // the operator resumed; the next read says not halted
  const { fireEvent } = await import("@testing-library/react");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await settle(6);
  assert.match(document.body.textContent ?? "", /Bot halt · not halted/, "the new state was read");
  assert.equal((document.querySelector("details[data-installation-details]") as HTMLDetailsElement).open, true,
    "the section the operator is working in does not snap shut");
});
