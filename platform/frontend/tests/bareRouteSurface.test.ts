/**
 * R20-06 — a bare route's page ground runs to the end of its content.
 *
 * Owner evidence (2026-12-18 20:12, Profile → Connected applications): the
 * near-black ground stopped part-way down the long form and the lighter page
 * colour showed beneath it. Bare routes render inside `PageFrame`'s `<main>`,
 * a scrolling FLEX COLUMN; a `min-h-screen` root there is a flex item that
 * may shrink back to one screen while its content overflows it, so its own
 * `bg-surface` ended at 100vh. `shrink-0` lets the root grow with its content.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("bare-route main is a flex column (the reason a root must not shrink)", () => {
  assert.match(read("components/PageFrame.tsx"),
    /return main\("flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden bg-surface outline-none"\)/);
  // R22-03: and the scroll container itself is the page surface, so an
  // overscroll bounce never shows the grey ground beneath a bare page.
});

test("Profile and the sign-in shell grow with their content instead of ending at one screen", () => {
  // R24 F (intentional): Profile left the bare routes and renders inside the workstation frame
  // (PageFrame's scrolling panel) through PageShell, so it grows with its content there.
  assert.match(read("app/profile/page.tsx"), /<PageShell width="narrow">/);
  assert.doesNotMatch(read("components/Nav.tsx"), /BARE_ROUTES = new Set\([^)]*"\/profile"/);
  assert.match(read("components/AuthShell.tsx"), /className="ts-app flex min-h-screen shrink-0 flex-col/);
});
