/*
 * OWNER17:ACCT-B — the shared Pine library is READ-ONLY built-ins for every
 * account (owner decision 2026-12-18): nobody edits or deletes a built-in in
 * the app; Save makes the account's own copy. Backend: `routes/pine.ts`
 * refuses PATCH/DELETE on a built-in with 403 for every account
 * (tests/tenUserIsolationDb.test.ts). This proves the editor, for an ordinary
 * signed-in account, never sends that refused write: it offers "Save a copy",
 * which POSTs a new script, and no Delete.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";

const BUILTIN = "11111111-1111-4111-8111-111111111111";
const SOURCE = '//@version=5\nindicator("Shared RSI")\nplot(close)';
const script = (id: string, owned: boolean) => ({
  id, name: "Shared RSI", source: SOURCE, kind: "indicator", owned,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", revision: "1",
});

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, signups: true },
    user: { id: "22222222-2222-4222-8222-222222222222", email: "trader@example.test", displayName: "Trader",
      role: "user", avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
  }));
  server.routes.set("GET /api/pine", () => [script(BUILTIN, false)]);
  server.routes.set(`GET /api/pine/${BUILTIN}`, () => script(BUILTIN, false));
  server.routes.set("POST /api/pine", (body) => ({ ...script("33333333-3333-4333-8333-333333333333", true),
    ...(body as object) }));
});
after(closeBrowser);

async function openPineEditor(): Promise<void> {
  fireEvent.click(screen.getAllByRole("button", { name: /go to another part of the application/ })[0]!);
  await settle();
  // R25 C4: the product menu has one row for the whole dock (the shortcuts sheet's label).
  fireEvent.click(screen.getByRole("menuitem", { name: /Workstation dock — Positions & Orders, Strategy Tester, Pine Editor/ }));
  await settle();
  const tab = screen.getByRole("tab", { name: /Pine Editor/ });
  if (tab.getAttribute("aria-selected") !== "true") {
    fireEvent.click(tab);
    await settle();
  }
}

test("an ordinary account opening a built-in gets 'Save a copy' (a new script of its own) and no Delete", async () => {
  await mountChart();
  await openPineEditor();
  const picker = screen.getByRole("combobox", { name: "Saved Pine script" }) as HTMLSelectElement;
  const option = [...picker.options].find((o) => o.value === BUILTIN);
  // R24 F: the picker files built-ins under their own read-only heading (as the Indicators dialog does).
  assert.match(option?.closest("optgroup")?.getAttribute("label") ?? "", /^Built-in .*\(read-only\)$/, "the built-in is labelled as such");
  fireEvent.change(picker, { target: { value: BUILTIN } });
  await settle(4);

  const copy = screen.getByRole("button", { name: "Save a copy" });
  const remove = screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
  assert.equal(remove.disabled, true, "a built-in cannot be deleted by any account");
  fireEvent.click(copy);
  await settle(6);

  const writes = server.calls.filter((c) => c.path.startsWith("/api/pine") && c.method !== "GET" && !c.path.startsWith("/api/pine/run")
    && !c.path.startsWith("/api/pine/compile"));
  assert.deepEqual(writes.map((c) => `${c.method} ${c.path}`), ["POST /api/pine"],
    "saving a built-in creates the account's own copy; it never PATCHes or DELETEs the shared one");
  assert.ok(screen.getByText(/Saved your own copy of “Shared RSI”; the built-in is unchanged/));
  assert.ok(screen.getByRole("button", { name: "Save" }), "the copy is the account's own: plain Save from here");
});

test("review L5: 'Save a copy' never replaces the account's own script of the same name — it takes the first free copy name", async () => {
  const OWN = "44444444-4444-4444-8444-444444444444";
  const own = (id: string, name: string) => ({ ...script(id, true), name });
  // The account already has its own "Shared RSI" and "Shared RSI (copy)" (names compare case-insensitively).
  server.routes.set("GET /api/pine", () => [script(BUILTIN, false), own(OWN, "shared rsi"),
    own("55555555-5555-4555-8555-555555555555", "Shared RSI (copy)")]);
  await mountChart();
  await openPineEditor();
  const picker = screen.getByRole("combobox", { name: "Saved Pine script" }) as HTMLSelectElement;
  fireEvent.change(picker, { target: { value: BUILTIN } });
  await settle(4);
  fireEvent.click(screen.getByRole("button", { name: "Save a copy" }));
  await settle(6);

  const writes = server.calls.filter((c) => c.path.startsWith("/api/pine") && c.method !== "GET" && !c.path.startsWith("/api/pine/run")
    && !c.path.startsWith("/api/pine/compile"));
  assert.deepEqual(writes.map((c) => `${c.method} ${c.path}`), ["POST /api/pine"], "a new script; the own ones are not PATCHed");
  assert.equal((writes[0]!.body as { name: string }).name, "Shared RSI (copy 2)", "a name none of the account's own scripts uses");
  assert.ok(screen.getByText(/Saved your own copy of “Shared RSI \(copy 2\)”; the built-in is unchanged/));
});
