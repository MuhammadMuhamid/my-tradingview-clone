/**
 * UX-03: Research has one set of names and one way to move between them.
 *
 * Before: the header strip said "Quick backtest · Stress analysis · Optimizer
 * results" while the Research page said "Backtest · Optimize · Stress ·
 * Results"; a single backtest (/research/<id>) drew the strip as well, with
 * "Quick backtest" lit, beside its own "← Backtests" link; and /optimizers was
 * a sixth name for what the page calls Results.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import { Nav } from "@/components/Nav";
import { TAB_LABEL, RESEARCH_TABS } from "@/components/research/ResearchTabs";
import { isTabCurrent, primaryFor, SECTION_TABS, sectionTabsFor } from "@/lib/navigation";
import { resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

function admin(): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, signups: true },
    user: {
      id: "11111111-1111-4111-8111-111111111111", email: "admin@example.test", displayName: "admin",
      avatarUrl: null, role: "admin", onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
    },
  }));
}

const strip = (): HTMLElement => screen.getByRole("navigation", { name: "This page" });
const tabs = (): HTMLAnchorElement[] => [...strip().querySelectorAll("a")];

test("the header's Research tabs use the page's own names, in the page's order", () => {
  assert.deepEqual(
    SECTION_TABS["/research"].map((t) => t.label),
    RESEARCH_TABS.map((t) => TAB_LABEL[t]),
  );
  for (const t of SECTION_TABS["/research"]) assert.ok(t.help && t.help.length < 160, `${t.label} has no short help`);
});

test("a single backtest page draws no section strip; its own back link is the way back", async () => {
  admin();
  render(<AppRoute path="/research/42"><Nav /></AppRoute>);
  await settle(6);
  assert.equal(sectionTabsFor("/research/42"), null);
  assert.deepEqual(tabs().map((a) => a.textContent), [], "a strip was drawn above one backtest");
  assert.ok(strip().textContent?.includes("Research"), "the page lost its title");
});

test("/optimizers is Research → Results: the Results tab is current, nothing else is", async () => {
  admin();
  render(<AppRoute path="/optimizers"><Nav /></AppRoute>);
  await settle(6);
  assert.equal(primaryFor("/optimizers")?.href, "/research");
  // OWNER17:CMP-08: Computers is the fifth tab, every account's.
  assert.deepEqual(tabs().map((a) => a.textContent), ["Backtest", "Optimize", "Stress", "Results", "Computers"]);
  const current = tabs().filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);
  assert.deepEqual(current, ["Results"]);
});

test("/stress lights Stress only, and every tab explains itself on hover", async () => {
  admin();
  render(<AppRoute path="/stress"><Nav /></AppRoute>);
  await settle(6);
  const current = tabs().filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);
  assert.deepEqual(current, ["Stress"]);
  // R26: header tabs are LINKS — `aria-current="page"` announces the current one; `aria-pressed` is for buttons.
  assert.equal(tabs().filter((a) => a.hasAttribute("aria-pressed")).length, 0);
  for (const a of tabs()) assert.ok(a.getAttribute("data-help"), `${a.textContent} has no hover help`);
  // The Optimize tab opens the page on that tab.
  assert.equal(strip().querySelector("a[href='/research?tab=optimize']")?.textContent, "Optimize");
  fireEvent.click(screen.getByRole("button", { name: /go to another part of the application/ }));
  await settle();
  // R23 V1: the account menu offers Research once — current here — and the five tasks are this strip's.
  const rows = [...document.querySelectorAll('a[role="menuitem"]')].map((a) => a.getAttribute("href"));
  assert.deepEqual(rows.filter((h) => h?.startsWith("/research") || h === "/stress"), ["/research"]);
  assert.equal(document.querySelector('a[role="menuitem"][href="/research"]')?.getAttribute("aria-current"), "page");
  assert.deepEqual(tabs().map((a) => a.getAttribute("href")),
    ["/research", "/research?tab=optimize", "/stress", "/research?tab=results", "/research?tab=computers"]);
});

test("a tab for a page's ?tab= is never current from a pathname", () => {
  const results = SECTION_TABS["/research"].find((t) => t.label === "Results")!;
  assert.equal(isTabCurrent(results, "/research"), false);
  assert.equal(isTabCurrent(results, "/optimizers"), true);
});

// R25: Research's tasks are the top bar's tabs (the page no longer draws its own strip).
test("R25: /research shows the task strip; a ?tab= task switches in place and lights only itself", async () => {
  admin();
  window.history.replaceState(null, "", "/research");
  render(<AppRoute path="/research"><Nav /></AppRoute>);
  await settle(6);
  const current = () => tabs().filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);
  assert.deepEqual(tabs().map((a) => a.textContent), ["Backtest", "Optimize", "Stress", "Results", "Computers"]);
  assert.deepEqual(current(), ["Backtest"]);
  fireEvent.click(strip().querySelector("a[href='/research?tab=optimize']")!);
  await settle(2);
  assert.equal(window.location.pathname, "/research", "no navigation: the page keeps its forms");
  assert.equal(new URLSearchParams(window.location.search).get("tab"), "optimize");
  assert.deepEqual(current(), ["Optimize"]);
  fireEvent.click(strip().querySelector("a[href='/research']")!);
  await settle(2);
  assert.equal(new URLSearchParams(window.location.search).get("tab"), null);
  assert.deepEqual(current(), ["Backtest"]);
});
