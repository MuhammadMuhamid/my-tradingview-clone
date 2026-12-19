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
import { ACCOUNT_STATUS, account, botFixtures } from "./botFixtures";
import { HALT_SCOPE_TEXT, PLATFORM_HALT_BLOCKS } from "@/components/bot/botCopy";
import { PERSONAL_HALT_DELIVERIES, PERSONAL_HALT_POLICY } from "@/components/bot/PersonalControlsCard";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const before = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

test("an ordinary account sees its own activity and controls before the read-only installation section", async () => {
  account("user");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  const own = screen.getByRole("button", { name: "Halt my trading…" });
  const installation = document.querySelector("[data-bot-installation]")!;
  assert.ok(installation, "the installation-wide controls are their own section");
  assert.ok(screen.getByRole("heading", { level: 2, name: "Whole installation" }));
  assert.ok(before(screen.getByRole("heading", { name: "Overview" }), own), "activity first");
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
  assert.ok(before(screen.getByRole("button", { name: "Halt my trading…" }), halt));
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

test("the appearance choice is labelled as colours, not as the retired Classic app", async () => {
  account("admin");
  botFixtures();
  render(<AppRoute path="/bot"><BotPage /></AppRoute>);
  await settle(6);
  assert.ok(screen.getByRole("checkbox", { name: "Classic Bot colours" }));
  assert.match(document.body.textContent ?? "", /Colours only; the retired standalone Bot app is not restored\./);
});
