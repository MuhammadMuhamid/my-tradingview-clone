/**
 * R22-01: the intermittent hydration mismatch on /bot and /bot/bots.
 *
 * Captured in the preview (admin, after Chart → Screener → Trading → Journal):
 * the server rendered `AccountPage`'s "Checking your account…" header, the
 * client rendered `BotView`. `/bot` has a `loading.tsx`, so its page is a
 * Suspense boundary that React hydrates AFTER the layout — and the layout's
 * own session read could finish first. `useSession` seeded its state from that
 * module-level answer, so the page's FIRST client render already knew the
 * account while the server's HTML did not.
 *
 * The first render of a hydrating tree must match the server's (no account
 * known); a later client navigation still opens on the known account.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { AccountPage } from "@/components/AccountPage";
import { loadSession, resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const page = <AccountPage title="Execution Bot" width="narrow"><p data-page="">the account&apos;s page</p></AccountPage>;

test("R22-01: a boundary hydrating after the session was read matches the server's HTML", async () => {
  const html = renderToString(page);
  assert.match(html, /Checking your account/, "the server cannot know the account");
  await loadSession();

  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  const recoverable: string[] = [];
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await act(async () => {
      hydrateRoot(host, page, { onRecoverableError: (error) => { recoverable.push(String(error)); } });
    });
    await settle(4);
  } finally {
    console.error = original;
  }
  assert.deepEqual(recoverable, [], "hydration recovered from a mismatch");
  assert.equal(errors.filter((line) => /hydrat|did not match/i.test(line)).length, 0, errors.join("\n"));
  assert.ok(host.querySelector("[data-page]"), "the page appears once hydrated, from the known session");
  host.remove();
});

test("R22-01: a client navigation (no hydration) still opens on the known account at once", async () => {
  await loadSession();
  const view = render(page);
  assert.ok(view.container.querySelector("[data-page]"), "no 'Checking your account…' flash after a client navigation");
});
