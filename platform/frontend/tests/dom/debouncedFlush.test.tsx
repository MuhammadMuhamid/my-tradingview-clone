/**
 * R25 final review: a pending debounced study save is sent when the tab is
 * hidden or closed — never dropped.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { useDebouncedFlush } from "@/lib/debouncedFlush";

beforeEach(() => resetBrowser());
after(closeBrowser);

let schedule: ((run: () => void, ms: number) => void) | null = null;
function Harness() { schedule = useDebouncedFlush(); return null; }

test("pagehide sends the pending save at once; it is not sent twice", async () => {
  const view = render(<Harness />);
  await settle();
  let sent = 0;
  act(() => schedule!(() => { sent += 1; }, 60_000));
  window.dispatchEvent(new window.Event("pagehide"));
  assert.equal(sent, 1, "flushed on pagehide");
  window.dispatchEvent(new window.Event("pagehide"));
  assert.equal(sent, 1, "nothing pending any more");
  view.unmount();
  assert.equal(sent, 1);
});

test("a tab going hidden sends the pending save", async () => {
  const view = render(<Harness />);
  await settle();
  let sent = 0;
  act(() => schedule!(() => { sent += 1; }, 60_000));
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  document.dispatchEvent(new window.Event("visibilitychange"));
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  assert.equal(sent, 1, "flushed when hidden");
  view.unmount();
});
