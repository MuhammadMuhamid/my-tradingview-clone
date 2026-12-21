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

function MenuHarness() {
  const [menu, setMenu] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div data-host="">
        <button type="button" onClick={() => setMenu(true)}>More</button>
        {menu && <div role="menu"><button type="button" onClick={() => { setMenu(false); setOpen(true); }}>Settings row</button></div>}
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="Probe"><button type="button">Inside</button></Modal>
    </div>
  );
}

test("a dialog opened from a menu row that closed returns focus to the menu's own button", async () => {
  const view = render(<MenuHarness />);
  fireEvent.click(view.getByRole("button", { name: "More" }));
  await settle();
  const row = view.getByRole("button", { name: "Settings row" });
  row.focus();
  fireEvent.click(row);
  await settle();
  assert.ok(document.querySelector('[role="dialog"]'));
  fireEvent.keyDown(document, { key: "Escape" });
  await settle();
  assert.equal((document.activeElement as HTMLElement).textContent, "More", "focus fell to the page instead of the menu's button");
});
