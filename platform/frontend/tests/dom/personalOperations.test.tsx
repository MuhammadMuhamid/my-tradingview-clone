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
import { GLOBAL_HALT_NOTE, PERSONAL_HALT_POLICY } from "@/components/bot/PersonalControlsCard";
import { ACCOUNT_STATUS, account } from "./botFixtures";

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
  assert.ok(screen.getByRole("button", { name: "Halt my trading…" }));
  assert.ok(screen.getByRole("button", { name: "Pause my entries…" }));
  assert.equal(screen.queryByRole("button", { name: /Halt Bot|Resume Bot|Edit limits|Halt Platform/ }), null);
  assert.equal(server.callsTo("/api/ops").length, 0, "the installation's operations view was read");
  assert.ok(server.callsTo("/api/bot/account/status").length >= 1);
});

test("ACCT-C: halting one's own trading goes to the account route with a reason, never the global halt", async () => {
  account("user");
  server.routes.set("GET /api/bot/account/status", () => ACCOUNT_STATUS);
  server.routes.set("POST /api/bot/account/halt", () => ({ status: "succeeded",
    result: { personal: { halted: true, haltedReason: "break", haltedAt: null }, changed: true } }));
  render(<AppRoute path="/operations"><OperationsPage /></AppRoute>);
  await settle(6);

  fireEvent.click(screen.getByRole("button", { name: "Halt my trading…" }));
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
});
