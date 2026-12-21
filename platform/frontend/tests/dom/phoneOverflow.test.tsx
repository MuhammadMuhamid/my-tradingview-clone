/**
 * UX-02 — two pages that scrolled sideways (or cut a control off) on a 390px phone.
 *
 * Measured in Chrome at 390×844 against the preview (EVIDENCE/ux02/before, after):
 *  - admin /research: the document was 1092px wide. The runs table sits in an
 *    `overflow-x-auto` box, but its `sr-only` header labels are absolutely
 *    positioned and had no positioned ancestor, so they resolved against the
 *    viewport, escaped every overflow clip and widened the page. The page panel
 *    is now `relative` (the containing block), so they are clipped with it.
 *  - /shariah: the "Exchange or market" select was 522px wide (its longest
 *    option, "… — not available") and pushed its card past the right edge.
 *  - admin /optimizers and Research → Results: the Recipe / Rank selects sat in
 *    an implicit grid column sized to the longest recipe name (right = 578px).
 *
 * jsdom lays nothing out, so the classes ARE the contract here (the same
 * approach as `alertsPhoneHeader.test.tsx`); the browser measurement is in the
 * evidence folder.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import { PageFrame } from "@/components/PageFrame";
import { Nav } from "@/components/Nav";
import ShariahPage from "@/app/shariah/page";
import { RecipeLeaderboards } from "@/components/research/RecipeLeaderboards";
import { resetSessionForTests } from "@/lib/session";

function admin(): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, github: false, signups: true, email: false },
    user: { id: "11111111-1111-4111-8111-111111111111", email: "admin@example.test", displayName: "admin",
      avatarUrl: null, role: "admin", onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
  }));
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); admin(); });
after(closeBrowser);

const classes = (el: Element | null): string[] => (el?.getAttribute("class") ?? "").split(/\s+/);

test("the page panel is the containing block of the page, so an sr-only table label cannot widen the document", async () => {
  render(<AppRoute path="/research"><Nav /><PageFrame><p>page</p></PageFrame></AppRoute>);
  await settle(6);
  const main = document.getElementById("main");
  assert.ok(main, "the framed page has its main panel");
  const c = classes(main);
  assert.ok(c.includes("relative"), "the panel is positioned, so absolute descendants resolve against it");
  assert.ok(c.includes("overflow-x-hidden"), "and it clips them horizontally");
  assert.ok(c.includes("min-w-0"), "and it may shrink below its content in the frame's flex row");
});

test("Shariah: the Exchange or market select is capped at its card's width on a phone", async () => {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle(6);
  const select = screen.getByRole("combobox", { name: "Exchange or market" });
  assert.ok(classes(select).includes("max-w-full"), "the select never exceeds its wrapper");
  const wrapper = select.parentElement;
  assert.ok(classes(wrapper).includes("max-w-full") && classes(wrapper).includes("min-w-0"),
    "the help wrapper is a flex item that can shrink to the row");
});

test("Recipe leaderboards: the Recipe and Rank selects share a column that fits the phone", async () => {
  // R25 final-2 F1: the leaderboards are the installation owner's; inside Results only the owner asks for them.
  server.routes.set("GET /api/auth/me", () => ({ authenticated: false, authEnabled: false, user: null,
    providers: { google: false, signups: true } }));
  resetSessionForTests();
  render(<AppRoute path="/optimizers"><RecipeLeaderboards embedded /></AppRoute>);
  await settle(8);
  const label = screen.getByText("Rank leaderboard by").closest("label");
  const grid = label?.parentElement ?? null;
  const c = classes(grid);
  assert.ok(c.includes("grid") && c.includes("grid-cols-1"), "one minmax(0, 1fr) column below md, not an implicit max-content one");
  assert.ok(c.includes("md:grid-cols-2"), "two columns from md up, as before");
});
