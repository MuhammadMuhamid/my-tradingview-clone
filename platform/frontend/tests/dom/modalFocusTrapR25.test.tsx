/*
 * R25 owner review D: Tab never leaves an open dialog — every press, not just
 * the first/last element — and Escape restores focus to the opener.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { fireEvent, render } from "@testing-library/react";
import { closeBrowser, settle } from "./harness/env";
import { Modal } from "@/components/Modal";

after(closeBrowser);
// jsdom lays nothing out (offsetParent is always null); the dialog's "is it on screen" filter needs a laid-out tree.
Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return (this as HTMLElement).parentElement; } });

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>Opener</button>
      <button type="button">Behind</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Probe">
        <input aria-label="Query" />
        <button type="button" tabIndex={-1}>Not a stop</button>
        <button type="button">One</button>
        <button type="button" disabled>Off</button>
        <button type="button">Two</button>
      </Modal>
    </div>
  );
}

test("Tab and Shift+Tab cycle inside the dialog from any element; Escape returns focus to the opener", async () => {
  const view = render(<Harness />);
  const opener = view.getByRole("button", { name: "Opener" });
  opener.focus();
  fireEvent.click(opener);
  await settle();
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.ok(dialog);
  // Focus parked on a non-stop inside the panel: the next Tab still stays in.
  (view.getByRole("button", { name: "Not a stop" }) as HTMLElement).focus();
  // The dialog moves focus itself (the browser's own step is what used to wander out).
  for (let i = 0; i < 12; i++) {
    const was = document.activeElement;
    fireEvent.keyDown(document, { key: "Tab", shiftKey: i % 3 === 2 });
    assert.ok(dialog.contains(document.activeElement), `press ${i + 1} left the dialog`);
    assert.notEqual(document.activeElement, was, `press ${i + 1} did not move focus`);
    assert.notEqual((document.activeElement as HTMLElement).textContent, "Not a stop");
  }
  fireEvent.keyDown(document, { key: "Escape" });
  await settle();
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, opener, "focus did not return to the opener");
});
