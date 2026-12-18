/**
 * The retired Packages page (owner mission §8.4, X-21) and the retired
 * Members page: an old link or bookmark lands on a short plain notice for every
 * account, the administrator included. Nothing is fetched, and no form or
 * button that could record anything is drawn.
 *
 * Before the retirement this file tested Mahamid's Packages page (creating a
 * package, recording money through the confirmation dialog); that page and
 * these tests are in Git at the archive ref in docs/PACKAGES.md.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import PackagesPage from "@/app/packages/page";
import MembersPage from "@/app/members/page";
import { resetSessionForTests } from "@/lib/session";
import { account } from "./botFixtures";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const body = () => document.body.textContent ?? "";
const apiCalls = () => server.calls.filter((c) => c.path.startsWith("/api/admin") || c.path.startsWith("/api/packages"));

for (const role of ["admin", "user"] as const) {
  test(`Packages: a ${role} account sees only the retired notice, nothing is fetched and nothing can be recorded`, async () => {
    account(role);
    render(<AppRoute path="/packages"><PackagesPage /></AppRoute>);
    await settle(6);
    assert.equal(screen.getByRole("heading", { level: 1 }).textContent, "Packages");
    assert.match(body(), /Packages are retired for now\. Nothing new can be recorded/);
    assert.match(body(), /Records already kept are unchanged\./);
    assert.equal(screen.getByRole("link", { name: "Go to Trading" }).getAttribute("href"), "/trading");
    assert.deepEqual(screen.queryAllByRole("button").map((b) => b.textContent), [], "no control");
    assert.equal(document.querySelector("form, input, select, textarea"), null, "no form");
    assert.deepEqual(apiCalls(), []);
  });

  test(`Members: a ${role} account sees only the retired notice, nothing is fetched and no role can change`, async () => {
    account(role);
    render(<AppRoute path="/members"><MembersPage /></AppRoute>);
    await settle(6);
    assert.equal(screen.getByRole("heading", { level: 1 }).textContent, "Members");
    assert.match(body(), /The Members page is retired\. Accounts and their roles are unchanged/);
    assert.equal(screen.getByRole("link", { name: "Go to your profile" }).getAttribute("href"), "/profile");
    assert.deepEqual(screen.queryAllByRole("button").map((b) => b.textContent), []);
    assert.deepEqual(apiCalls(), []);
  });
}
