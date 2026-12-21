/**
 * R26 touch targets: on a phone (≤640px, coarse pointer) every control answers a 44px touch.
 * jsdom cannot measure layout, so these assert the classes that carry the size; the measured
 * before/after is in the R26 evidence (390×844 touch, playwright).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, render, resetBrowser } from "./harness/env";
import { Checkbox } from "@/components/ui";

beforeEach(() => { resetBrowser(); });
after(closeBrowser);

test("R26: the shared Checkbox's phone hit area is 44px (18px box + 13px each side), absent from sm up", () => {
  render(<Checkbox checked={false} onChange={() => {}} label="Compare run" />);
  const hit = document.querySelector("[data-checkbox-hit]")!;
  assert.match(hit.className, /-inset-\[13px\]/);
  assert.match(hit.className, /sm:hidden/, "desktop density is unchanged");
  assert.ok(hit.hasAttribute("aria-hidden"), "the input stays the one accessible control");
});
