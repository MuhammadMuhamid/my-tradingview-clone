/**
 * UX-01 — one contextual-help mechanism, and a rail that says where it goes.
 *
 * `ChromeTooltip` is the product's one tooltip: a control names itself with
 * `data-tooltip` (shown after 260 ms) and may explain itself with `data-help`
 * (joins the name after a 1.75 s dwell, or at once on keyboard focus). These
 * drive the real component through real DOM events, with the clock mocked so
 * the two delays are asserted rather than waited for.
 *
 * The rail: names beside the icons at 1280px and wider, icons with accessible
 * names below that, a remembered collapse. And when the account cannot be
 * read the page says so instead of silently losing the administrator's pages.
 */
import { after, afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { giveLayout } from "./harness/register";
import { AppRoute } from "./harness/routing";
import { ChromeTooltip, HELP_DWELL_MS, InfoTip, LONG_PRESS_MS, TOOLTIP_NAME_DELAY_MS } from "@/components/ui";
import { PageFrame, RAIL_LABELS_QUERY, RAIL_PREFERENCE_KEY, SESSION_CHECK_NOTICE } from "@/components/PageFrame";
import { Nav } from "@/components/Nav";
import { resetSessionForTests } from "@/lib/session";

const desktopMatchMedia = window.matchMedia;
function viewport(wide: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: wide && query === RAIL_LABELS_QUERY, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); window.matchMedia = desktopMatchMedia; });
afterEach(() => { mock.timers.reset(); });
after(() => { window.matchMedia = desktopMatchMedia; closeBrowser(); });

const tick = (ms: number): void => { act(() => { mock.timers.tick(ms); }); };
const bubble = (): HTMLElement | null => document.querySelector('[data-chrome-tooltip="true"]');
const helpText = (): string | null =>
  document.querySelector('[data-chrome-tooltip="true"] [data-chrome-help]')?.textContent ?? null;

function Controls() {
  return (
    <div>
      <ChromeTooltip />
      <button type="button" aria-label="Halt" data-tooltip="Halt" data-help="Stops new orders. Open positions stay open.">
        <svg aria-hidden="true" />
      </button>
      <button type="button" aria-label="Zoom" data-tooltip="Zoom">z</button>
      <a href="/alerts" data-help="Price alerts for your devices.">Alerts</a>
      <span data-testid="elsewhere">elsewhere</span>
    </div>
  );
}

async function mountControls(): Promise<void> {
  render(<Controls />);
  await settle();
  mock.timers.enable({ apis: ["setTimeout"] });
}

// ── ChromeTooltip, stage by stage ───────────────────────────────────────────

test("the name at ~260 ms, the explanation joins it at ~1.75 s of dwell", async () => {
  await mountControls();
  const halt = screen.getByRole("button", { name: "Halt" });
  fireEvent.pointerOver(halt);

  tick(TOOLTIP_NAME_DELAY_MS - 10);
  assertAbsent(bubble(), "nothing before the name delay");
  tick(10);
  assert.equal(bubble()?.textContent, "Halt", "the name chip, alone");
  assert.equal(helpText(), null, "no explanation yet");
  assert.equal(halt.getAttribute("aria-describedby"), null, "nothing to describe yet");

  tick(HELP_DWELL_MS - TOOLTIP_NAME_DELAY_MS - 10);
  assert.equal(helpText(), null, "the explanation waits for the full dwell");
  tick(10);
  assert.equal(helpText(), "Stops new orders. Open positions stay open.");
  assert.ok(bubble()?.textContent?.startsWith("Halt"), "in the same bubble, under the name");
  assert.equal(bubble()?.getAttribute("role"), "tooltip");
  assert.equal(halt.getAttribute("aria-describedby"), bubble()?.id, "a screen reader is pointed at it");

  fireEvent.pointerOver(screen.getByTestId("elsewhere"));
  tick(200);
  assertAbsent(bubble(), "leaving the control closes it, after the short grace");
  assert.equal(halt.getAttribute("aria-describedby"), null, "and the description is withdrawn");
});

test("a control without data-help never shows an explanation", async () => {
  await mountControls();
  fireEvent.pointerOver(screen.getByRole("button", { name: "Zoom" }));
  tick(HELP_DWELL_MS * 2);
  assert.equal(bubble()?.textContent, "Zoom");
  assert.equal(helpText(), null);
});

test("a text link with only data-help gets the explanation alone, after the dwell", async () => {
  await mountControls();
  fireEvent.pointerOver(screen.getByRole("link", { name: "Alerts" }));
  tick(TOOLTIP_NAME_DELAY_MS);
  assertAbsent(bubble(), "a text link names itself; no name chip");
  tick(HELP_DWELL_MS);
  assert.equal(helpText(), "Price alerts for your devices.");
});

test("keyboard focus shows the name and the explanation at once; Escape dismisses", async () => {
  await mountControls();
  const halt = screen.getByRole("button", { name: "Halt" });
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => { halt.focus(); });
  assert.ok(bubble()?.textContent?.startsWith("Halt"));
  assert.equal(helpText(), "Stops new orders. Open positions stay open.", "no dwell for the keyboard");
  assert.equal(halt.getAttribute("aria-describedby"), bubble()?.id);

  fireEvent.keyDown(halt, { key: "Escape" });
  assertAbsent(bubble(), "Escape closes it");
  assert.equal(document.activeElement, halt, "…without moving focus");
});

test("focus that a click caused does not pop the explanation; a press, a scroll and blur all dismiss", async () => {
  await mountControls();
  const halt = screen.getByRole("button", { name: "Halt" });
  fireEvent.pointerDown(halt);
  act(() => { halt.focus(); });
  assertAbsent(bubble(), "a click is not a keyboard visit");

  fireEvent.pointerOver(screen.getByRole("button", { name: "Zoom" }));
  tick(TOOLTIP_NAME_DELAY_MS);
  assert.ok(bubble());
  fireEvent.pointerDown(document.body);
  assertAbsent(bubble(), "pointerdown");

  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => { screen.getByRole("button", { name: "Zoom" }).focus(); });
  assert.ok(bubble());
  fireEvent.scroll(window);
  assertAbsent(bubble(), "scroll");

  act(() => { halt.focus(); });
  assert.ok(bubble());
  act(() => { halt.blur(); });
  assertAbsent(bubble(), "focus leaving the control");
});

test("the bubble is placed against the control, clamped inside the window, and flips above near the bottom", async () => {
  await mountControls();
  const halt = screen.getByRole("button", { name: "Halt" });
  const zoom = screen.getByRole("button", { name: "Zoom" });
  const margin = 8;
  const maxWidth = 320;

  // Near the right edge: centred would run off the window.
  giveLayout(halt, { x: window.innerWidth - 20, y: 10, width: 20, height: 20 });
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => { halt.focus(); });
  let left = parseFloat(bubble()!.style.left);
  assert.ok(left + maxWidth <= window.innerWidth - margin, `runs off the right edge: left=${left}`);
  assert.equal(bubble()!.style.top, "34px", "4px below the control, never at the pointer");
  assert.equal(bubble()!.dataset.placement, "below");

  // At the left edge.
  giveLayout(zoom, { x: 0, y: 10, width: 20, height: 20 });
  act(() => { zoom.focus(); });
  left = parseFloat(bubble()!.style.left);
  assert.equal(left, margin, "clamped 8px inside the left edge");

  // Near the bottom, with an explanation to fit: above the control instead.
  giveLayout(halt, { x: 300, y: window.innerHeight - 30, width: 20, height: 20 });
  act(() => { halt.focus(); });
  assert.equal(bubble()!.dataset.placement, "above");
  assert.equal(bubble()!.style.bottom, "34px", "4px above the control's top");
  assert.equal(bubble()!.style.top, "");
});

test("only one ChromeTooltip listens, however many are mounted", async () => {
  render(<><ChromeTooltip /><Controls /></>);
  await settle();
  mock.timers.enable({ apis: ["setTimeout"] });
  fireEvent.pointerOver(screen.getByRole("button", { name: "Zoom" }));
  tick(TOOLTIP_NAME_DELAY_MS);
  assert.equal(document.querySelectorAll('[data-chrome-tooltip="true"]').length, 1);
});

// ── Touch: a long press is the hover a finger cannot do (UX-03) ─────────────

function Pressable({ onPress }: { onPress: () => void }) {
  return (
    <div>
      <ChromeTooltip />
      <button type="button" aria-label="Halt" data-tooltip="Halt" data-help="Stops new orders. Open positions stay open."
        onClick={onPress}>h</button>
    </div>
  );
}

async function mountPressable(): Promise<{ halt: HTMLElement; presses: () => number }> {
  let n = 0;
  render(<Pressable onPress={() => { n += 1; }} />);
  await settle();
  mock.timers.enable({ apis: ["setTimeout"] });
  return { halt: screen.getByRole("button", { name: "Halt" }), presses: () => n };
}

const touch = { pointerType: "touch", clientX: 40, clientY: 40 };

test("touch: holding a control ~500 ms shows its name and explanation, and the lift does not press it", async () => {
  const { halt, presses } = await mountPressable();
  // A finger arrives with a pointerover; it must not start the hover timers that outlive the press.
  fireEvent.pointerOver(halt, touch);
  fireEvent.pointerDown(halt, touch);
  tick(LONG_PRESS_MS - 10);
  assertAbsent(bubble(), "nothing before the hold completes");
  tick(10);
  assert.equal(bubble()?.querySelector("div")?.textContent, "Halt", "the name");
  assert.equal(helpText(), "Stops new orders. Open positions stay open.", "and the explanation, together");
  assert.equal(halt.getAttribute("aria-describedby"), bubble()?.id);

  fireEvent.pointerUp(halt, touch);
  fireEvent.click(halt);
  assert.equal(presses(), 0, "the lift after a long press pressed the control");
  assert.ok(bubble(), "the bubble stays after the finger lifts");

  // The next tap is an ordinary tap: it closes the bubble and presses the control.
  fireEvent.pointerDown(halt, touch);
  assertAbsent(bubble(), "a new press closes it");
  fireEvent.pointerUp(halt, touch);
  fireEvent.click(halt);
  assert.equal(presses(), 1);
});

test("touch: a quick tap presses the control and shows nothing; a moving finger is a scroll", async () => {
  const { halt, presses } = await mountPressable();
  fireEvent.pointerDown(halt, touch);
  tick(120);
  fireEvent.pointerUp(halt, touch);
  fireEvent.click(halt);
  tick(LONG_PRESS_MS * 4);
  assertAbsent(bubble(), "a tap is not a question");
  assert.equal(presses(), 1);

  fireEvent.pointerDown(halt, touch);
  fireEvent.pointerMove(halt, { ...touch, clientY: 40 + 30 });
  tick(LONG_PRESS_MS * 2);
  assertAbsent(bubble(), "a finger that moved was scrolling");

  // A mouse held down is a mouse press, not a question; it has hover for that.
  fireEvent.pointerDown(halt, { pointerType: "mouse", clientX: 40, clientY: 40 });
  tick(LONG_PRESS_MS * 2);
  assertAbsent(bubble(), "a held mouse button showed the touch bubble");
});

test("touch: a control named only by aria-label is named in the bubble; one with its own hold is left alone", async () => {
  render(<div>
    <ChromeTooltip />
    <button type="button" aria-label="Magnet" data-help="Snaps drawing points to a bar's open, high, low or close.">m</button>
    <button type="button" aria-label="Trendline" data-hold-action="" data-help="Draws a line.">t</button>
  </div>);
  await settle();
  mock.timers.enable({ apis: ["setTimeout"] });
  fireEvent.pointerDown(screen.getByRole("button", { name: "Magnet" }), touch);
  tick(LONG_PRESS_MS);
  assert.equal(bubble()?.querySelector("div")?.textContent, "Magnet", "a finger never sees the rail's hover pill");
  assert.match(helpText() ?? "", /Snaps drawing points/);

  fireEvent.pointerDown(screen.getByRole("button", { name: "Trendline" }), touch);
  tick(LONG_PRESS_MS * 2);
  assertAbsent(bubble(), "a control whose hold opens its own menu got the help bubble as well");
});

// ── InfoTip ─────────────────────────────────────────────────────────────────

test("InfoTip: a tap opens the explanation, Escape closes it, focus stays on the button", async () => {
  render(<p>Trade percent <InfoTip label="Trade percent">Each BUY spends this share of free equity.</InfoTip></p>);
  await settle();
  const button = screen.getByRole("button", { name: "About Trade percent" });
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assertAbsent(screen.queryByText(/Each BUY spends/), "closed at rest");

  act(() => { button.focus(); });
  fireEvent.click(button);
  await settle();
  const note = screen.getByText("Each BUY spends this share of free equity.");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(button.getAttribute("aria-controls"), note.id);

  fireEvent.keyDown(window, { key: "Escape" });
  await settle();
  assertAbsent(screen.queryByText(/Each BUY spends/), "Escape closes it");
  assert.equal(document.activeElement, button, "focus stays where it was");

  fireEvent.click(button);
  await settle();
  assert.ok(screen.getByText(/Each BUY spends/));
  fireEvent.click(button);
  await settle();
  assertAbsent(screen.queryByText(/Each BUY spends/), "the button toggles it");
});

// ── The rail ────────────────────────────────────────────────────────────────

function account(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, github: false, signups: true, email: false },
    user: { id: role === "admin" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
      email: `${role}@example.test`, displayName: role, avatarUrl: null, role, onboarded: true,
      hasPassword: true, passwordManagedByServer: false, googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
  }));
}

async function mountFrame(path = "/alerts"): Promise<HTMLElement> {
  render(<AppRoute path={path}><Nav /><PageFrame><p>page</p></PageFrame></AppRoute>);
  await settle(6);
  return screen.getByRole("navigation", { name: "Destinations" });
}

const railLinks = (rail: HTMLElement): HTMLAnchorElement[] => [...rail.querySelectorAll("a")];

test("at 1280px and wider the rail names every destination beside its icon", async () => {
  viewport(true);
  account("admin");
  const rail = await mountFrame();
  const names = railLinks(rail).map((a) => a.textContent);
  assert.deepEqual(names, ["Chart", "Screener", "Trading", "Alerts", "Research", "Operations", "Shariah screening"]);
  for (const a of railLinks(rail)) {
    assert.equal(a.getAttribute("data-tooltip"), null, `${a.textContent} repeats its visible name in a tooltip`);
    assert.ok(a.getAttribute("data-help"), `${a.textContent} has no explanation`);
  }
});

test("below 1280px the rail is icons, each with an accessible name and a tooltip", async () => {
  viewport(false);
  account("admin");
  const rail = await mountFrame();
  for (const a of railLinks(rail)) {
    assert.equal(a.textContent, "", "no label drawn at this width");
    assert.ok(a.getAttribute("aria-label"), `${a.getAttribute("href")} has no accessible name`);
    assert.equal(a.getAttribute("data-tooltip"), a.getAttribute("aria-label"));
  }
  assertAbsent(within(rail).queryByRole("button", { name: /page names/ }), "no toggle when there is no room for names");
});

test("the reader can collapse the rail to icons, and the choice is remembered", async () => {
  viewport(true);
  account("admin");
  const rail = await mountFrame();
  fireEvent.click(within(rail).getByRole("button", { name: "Hide page names" }));
  await settle();
  assert.ok(railLinks(rail).every((a) => a.textContent === "" && a.getAttribute("aria-label")));
  assert.equal(window.localStorage.getItem(RAIL_PREFERENCE_KEY), "icons");

  cleanup(); // a reload: the frame unmounts, storage stays
  const again = await mountFrame();
  assert.ok(railLinks(again).every((a) => a.textContent === ""), "the collapse did not survive a reload");
  fireEvent.click(within(again).getByRole("button", { name: "Show page names" }));
  await settle();
  assert.equal(railLinks(again)[0]!.textContent, "Chart");
});

test("every control in the rail and the header has an accessible name", async () => {
  viewport(false);
  account("admin");
  await mountFrame();
  const controls = [
    ...document.querySelectorAll('nav[aria-label="Destinations"] a, nav[aria-label="Destinations"] button, header a, header button'),
  ] as HTMLElement[];
  assert.ok(controls.length >= 8, "setup: the frame did not render");
  for (const el of controls) {
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
    assert.ok(name.length > 0, `unnamed control: ${el.outerHTML.slice(0, 80)}`);
  }
  const menu = screen.getByRole("button", { name: /go to another part of the application/ });
  assert.equal(menu.getAttribute("title"), null, "the menu no longer advertises destinations in a native title");
  assert.equal(menu.getAttribute("data-tooltip"), "Menu");
});

// OWNER17:LANE-D: the rail is not role-filtered — an ordinary account's is the whole rail, the same as every account's.
test("an ordinary account's rail is the whole rail", async () => {
  viewport(true);
  account("user");
  const rail = await mountFrame();
  // OWNER17 ACCT-C: Trading and Operations (a personal view) are every account's own.
  assert.deepEqual(railLinks(rail).map((a) => a.getAttribute("href")),
    ["/chart", "/screener", "/trading", "/alerts", "/research", "/operations", "/shariah"]);
});

// ── When the account cannot be read ─────────────────────────────────────────

test("a session that could not be read is said at the top of the page, with Retry", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("down", { status: 500 }));
  await mountFrame("/alerts");
  const alert = screen.getByText(SESSION_CHECK_NOTICE);
  assert.ok(alert);

  account("admin");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle(6);
  assertAbsent(screen.queryByText(SESSION_CHECK_NOTICE), "the notice, after a read that answered");
  assert.ok(railLinks(screen.getByRole("navigation", { name: "Destinations" })).some((a) => a.getAttribute("href") === "/trading"),
    "the rail is whole once the account is known");
});

test("an admin-only page says it itself, so the frame does not say it twice", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("down", { status: 500 }));
  await mountFrame("/journal");
  assertAbsent(screen.queryByText(SESSION_CHECK_NOTICE), "the frame's notice on an admin-only page");
});

test("a session that answered shows no notice", async () => {
  account("user");
  await mountFrame("/alerts");
  assertAbsent(screen.queryByText(SESSION_CHECK_NOTICE), "the notice for a readable session");
});
