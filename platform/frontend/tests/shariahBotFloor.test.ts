/**
 * Whether the browser tells the truth about Bot enforcement.
 *
 * ── The failure this exists to prevent ─────────────────────────────────────
 *
 * "Shariah Mode: ON" describes one Platform's stored setting. The execution
 * Bot also accepts signals this Platform never sees, on its own webhook, and
 * only the Bot's own floor gates those. The backend reports four things —
 * `mode`, `botMode`, `inSync`, and `botFloorPushed` on a mutation — precisely
 * so an operator is never shown a green ON over an executing side that is not
 * armed. The browser was typed for one of them and discarded the rest.
 *
 * So the property under test is a negative, and it is the important one:
 * nothing except a positive, agreeing answer from BOTH sides may render as
 * confirmed enforcement. Unreachable is unknown. Not-pushed is unknown.
 * Disagreement is a warning. None of them is "off", and none is "fine".
 *
 * All of this is `describeShariahSync`, which is pure, so it is tested as
 * pure logic. The page is checked separately for two things a state test
 * cannot see: that it renders the panel at all, and that it introduces no poll.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  describeShariahSync, normalizeShariahMode,
  type ShariahModeResponse, type ShariahModeState,
} from "../lib/shariah";

const ROOT = path.join(__dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");
const readCode = (rel: string): string =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const PAGE = "app/shariah/page.tsx";

const state = (over: Partial<ShariahModeState> = {}): ShariahModeState => ({
  mode: "enforce", policyVersion: "TS_SHARIAH_V1",
  botMode: "enforce", inSync: true, botFloorPushed: true, botControlChannel: true, botFloorApplies: true, ...over,
});

// ── the four states ────────────────────────────────────────────────────────

test("Platform ON and Bot confirmed in sync shows a confirmed state", () => {
  const view = describeShariahSync(state());
  assert.equal(view.level, "confirmed");
  assert.equal(view.botEnforcing, true);
  assert.match(view.label, /enforcing/i);
  assert.match(view.detail, /the execution Bot confirms the same floor/i);
});

test("Platform OFF claims no Bot floor rather than a healthy one", () => {
  const view = describeShariahSync(state({ mode: "off", botMode: "off", inSync: true }));
  assert.equal(view.level, "off");
  assert.equal(view.botEnforcing, false, "OFF is not an enforcement confirmation");
  assert.match(view.detail, /Trading behaviour is unchanged/);
});

test("OWNER17:ACCT-B H1: an account whose Mode the Bot floor does not follow is told so — never 'not armed', never 'enforcing'", () => {
  // A friend's account: Mode ON, the Bot not read (its floor is the owner's), and a PUT that pushed nothing.
  for (const over of [
    { botFloorApplies: false, botMode: null, inSync: null, botControlChannel: null, botFloorPushed: null },
    { botFloorApplies: false, botMode: null, inSync: null, botControlChannel: null, botFloorPushed: false },
  ] as const) {
    const view = describeShariahSync(state(over));
    assert.equal(view.level, "off");
    assert.equal(view.botEnforcing, false);
    assert.equal(view.label, "Bot floor: not used by your account");
    assert.match(view.detail, /checked against your own decisions/);
    assert.match(view.detail, /follows the account that owns this installation's Bot, not yours/);
  }
  // The owner's account keeps every earlier state: a pushed=false with botFloorApplies true is still "not armed".
  assert.equal(describeShariahSync(state({ botFloorPushed: false })).label, "Bot floor: not armed");
  // A PUT answer without botFloorApplies keeps what the last read said.
  const read = normalizeShariahMode({ mode: "enforce", botFloorApplies: false } as ShariahModeResponse);
  assert.equal(normalizeShariahMode({ mode: "enforce", botFloorPushed: false } as ShariahModeResponse, read).botFloorApplies, false);
});

test("an unreachable Bot is UNKNOWN — not off, and never confirmed", () => {
  // `botMode: null` is what the backend sends when the control channel exists
  // but the Bot did not answer. Claiming `off` would invent agreement; claiming
  // `enforce` would invent protection.
  for (const over of [
    { botMode: null, inSync: null },
    { botMode: null, inSync: false },
    { botMode: "enforce" as const, inSync: null },
  ]) {
    const view = describeShariahSync(state({ ...over, botFloorPushed: null }));
    assert.equal(view.level, "unknown", JSON.stringify(over));
    assert.equal(view.botEnforcing, false);
    assert.match(view.detail, /not the same as off, and not a confirmation/);
  }
});

test("a READ that says no control channel is configured is NOT ARMED on load, not unknown", () => {
  // The PUT's `botFloorPushed:false` only exists right after a toggle. A reload
  // used to lose it and the same installation then read "unknown — the Bot
  // could not be reached", as if a Bot existed. The read now states the
  // channel, so a fresh page says what the toggle said.
  const fresh = normalizeShariahMode({ mode: "enforce", botControlChannel: false, botMode: null, inSync: null });
  assert.equal(fresh.botControlChannel, false);
  const view = describeShariahSync(fresh);
  assert.equal(view.level, "unknown");
  assert.match(view.label, /not armed/i);
  assert.match(view.detail, /no execution Bot control channel is configured/);
  assert.equal(view.botEnforcing, false);
  // With a channel configured, a Bot that did not answer is still unknown.
  const configured = normalizeShariahMode({ mode: "enforce", botControlChannel: true, botMode: null, inSync: null });
  assert.match(describeShariahSync(configured).label, /unknown/i);
  // An older API that does not state the channel is "not stated", never a claim.
  assert.equal(normalizeShariahMode({ mode: "enforce" }).botControlChannel, null);
  // A re-read after a toggle keeps the previously stated channel.
  assert.equal(normalizeShariahMode({ mode: "enforce" }, fresh).botControlChannel, false);
});

test("botFloorPushed:false is never rendered as confirmed Bot enforcement", () => {
  // A 200 with nothing armed: this installation has no Bot control channel, so
  // no floor was pushed. It is a real deployment and a truthful answer — and it
  // is checked BEFORE anything else, so no later field can promote it.
  const view = describeShariahSync(state({ botFloorPushed: false }));
  assert.equal(view.level, "unknown");
  assert.equal(view.botEnforcing, false);
  assert.match(view.label, /not armed/i);
  assert.match(view.detail, /no execution Bot control channel is configured/);
  assert.match(view.detail, /is not gated by this Platform/);

  // Even alongside fields that would otherwise read as agreement.
  const withAgreement = describeShariahSync(
    state({ botFloorPushed: false, botMode: "enforce", inSync: true }));
  assert.equal(withAgreement.botEnforcing, false);
  assert.notEqual(withAgreement.level, "confirmed");
});

test("Platform/Bot drift is visible and names both sides", () => {
  const view = describeShariahSync(state({ botMode: "off", inSync: false }));
  assert.equal(view.level, "drift");
  assert.equal(view.botEnforcing, false);
  assert.match(view.detail, /this Platform enforces but the execution Bot reports its floor as "off"/i);
  assert.match(view.detail, /must agree before either can be trusted/);
});

test("contradictory fields resolve to the unsafe reading, never the safe one", () => {
  // `inSync: true` with a disagreeing `botMode` is a contradiction. Trusting the
  // boolean would confirm enforcement on the strength of a field that is wrong.
  const view = describeShariahSync(state({ botMode: "off", inSync: true }));
  assert.notEqual(view.level, "confirmed");
  assert.equal(view.botEnforcing, false);
});

test("a state that has not been read yet is not confirmed", () => {
  const view = describeShariahSync(null);
  assert.equal(view.botEnforcing, false);
  assert.notEqual(view.level, "confirmed");
});

test("exactly one of the four levels ever sets botEnforcing", () => {
  const cases: ShariahModeState[] = [
    state(), state({ mode: "off" }), state({ botMode: null, inSync: null }),
    state({ botFloorPushed: false }), state({ botMode: "off", inSync: false }),
  ];
  const enforcing = cases.filter((c) => describeShariahSync(c).botEnforcing);
  assert.equal(enforcing.length, 1);
  assert.equal(describeShariahSync(enforcing[0]!).level, "confirmed");
});

// ── widening the response ──────────────────────────────────────────────────

test("an absent field becomes 'not stated', never 'false' and never 'off'", () => {
  // The GET reports botMode/inSync; the PUT reports botFloorPushed. Defaulting
  // a missing field to `false` would turn silence into a claim.
  const fromPut = normalizeShariahMode({ mode: "enforce", botFloorPushed: true });
  assert.equal(fromPut.botMode, null);
  assert.equal(fromPut.inSync, null);
  assert.equal(fromPut.botFloorPushed, true);

  const fromGet = normalizeShariahMode({ mode: "enforce", botMode: "enforce", inSync: true });
  assert.equal(fromGet.botFloorPushed, null);
  // A PUT-only field left unstated must not read as "no channel configured".
  assert.equal(describeShariahSync(fromGet).level, "confirmed");
});

test("a malformed or unknown mode is not read as enforcing", () => {
  const bad = normalizeShariahMode({ mode: "ENFORCE" } as unknown as ShariahModeResponse);
  assert.equal(bad.mode, "off");
  assert.equal(describeShariahSync(bad).botEnforcing, false);

  const badBot = normalizeShariahMode({ mode: "enforce", botMode: "yes" } as unknown as ShariahModeResponse);
  assert.equal(badBot.botMode, null, "an unrecognised bot floor is unknown, not off");
  assert.equal(describeShariahSync(badBot).level, "unknown");
});

test("normalising nothing is total and safe", () => {
  assert.deepEqual(normalizeShariahMode(null), {
    mode: "off", policyVersion: null, botMode: null, inSync: null, botFloorPushed: null, botControlChannel: null,
    botFloorApplies: null,
  });
  const previous = state();
  assert.deepEqual(normalizeShariahMode(undefined, previous), previous);
});

// ── the page ───────────────────────────────────────────────────────────────

test("the console renders the Bot floor, and the mode badge no longer claims to be the whole answer", () => {
  const source = read(PAGE);
  // R25 review F2: the panel also carries the Re-send to Bot action (busy + onResend).
  assert.match(source, /<BotFloorPanel state=\{modeState\} unreadable=\{loaded\} busy=\{busy\}\s+onResend=/);
  assert.match(source, /describeShariahSync\(state\)/);
  // OWNER17 SH-01 B1: the stored setting is now this ACCOUNT's, and the badge says so
  // (still not the whole answer: the Bot floor panel carries the other half).
  assert.match(source, /Your Shariah Mode: \{mode !== null/,
    "the badge is about this account's stored setting and must say so");
  // …and after a failed read it says "unknown" rather than sitting on an
  // ellipsis that promises an answer which is not coming.
  assert.match(source, /loaded \? "unknown" : "…"/);
  assert.doesNotMatch(source, /Shariah Mode: \{mode === null/);
});

test("the state carries every field the backend reports", () => {
  const source = read(PAGE);
  assert.match(source, /useState<ShariahModeState \| null>\(null\)/);
  assert.match(source, /setModeState\(normalizeShariahMode\(m\)\)/);
  assert.doesNotMatch(source, /useState<ShariahMode \| null>/,
    "typing the page for `mode` alone is exactly what hid the Bot's answer");
});

test("drift is announced, not merely coloured", () => {
  const source = read(PAGE);
  assert.match(source, /role=\{view\.level === "drift" \? "alert" : "status"\}/);
  // A shape as well as a colour: two greens are not a state an operator can be
  // asked to tell apart when the answer is "is the executing side armed". Each
  // level draws a distinct mark, and none of the four shares one.
  const marks = [...source.matchAll(/mark: (<[\s\S]*?\/>|<>[\s\S]*?<\/>)/g)].map((m) => m[1]);
  assert.equal(marks.length, 4, "every enforcement level needs its own mark");
  assert.equal(new Set(marks).size, 4, "two levels are drawn identically");
  // Drawn, not typed — the project renders control glyphs as inline SVG.
  assert.doesNotMatch(source, /glyph: "[✓✕✔✖]"/);
});

test("a refused or half-applied mode change re-reads instead of showing the stale value", () => {
  const source = read(PAGE);
  const toggle = source.slice(source.indexOf("const toggleMode"), source.indexOf("const createSnapshot"));
  assert.match(toggle, /await rereadMode\(saved\)/, "the PUT does not report the Bot's own floor");
  // R25 final review part 5: the re-read drops the stale `botFloorPushed` of the last PUT,
  // so an earlier successful push can never settle the Bot's state after a failed change.
  assert.match(toggle, /catch \(e\)[\s\S]*await rereadMode\(modeState && \{ \.\.\.modeState, botFloorPushed: null \}\)/,
    "a 502 or a drift 500 is exactly when the two sides can disagree");
});

test("no polling, no scheduler and no reconciliation service was introduced", () => {
  const source = readCode(PAGE);
  assert.doesNotMatch(source, /setInterval|setTimeout|requestAnimationFrame/,
    "the mode only moves when someone changes it; a loop would be a cost with no reader");
  const lib = readCode("lib/shariah.ts");
  assert.doesNotMatch(lib, /setInterval|setTimeout/);
});

test("the browser still decides no Shariah policy", () => {
  const lib = readCode("lib/shariah.ts");
  // describeShariahSync reports agreement between two reported values. It must
  // not evaluate eligibility, exposure or anything a gate decides.
  assert.doesNotMatch(lib, /ELIGIBLE\s*[?:=]==|buyAllowed\s*=/);
  assert.doesNotMatch(lib, /prohibitedCategories\.(includes|some)/);
});

// ── R25 shariah-fixes review F2: OFF here while the Bot still enforces ─────

test("Platform OFF while the Bot still enforces is drift, never 'not required — unchanged'", () => {
  const view = describeShariahSync(state({ mode: "off", botMode: "enforce", inSync: false }));
  assert.equal(view.level, "drift");
  assert.equal(view.label, "Bot floor: still enforcing");
  assert.match(view.detail, /still refused unless it carries a Platform decision/);
  assert.match(view.detail, /Re-send to Bot/);
  assert.doesNotMatch(view.detail, /Trading behaviour is unchanged/);
  // An account whose floor the Bot does not follow is still told so, not drift.
  assert.equal(describeShariahSync(state({ mode: "off", botMode: "enforce", inSync: false, botFloorApplies: false })).level, "off");
});

test("every not-in-sync remedy names an action the page offers (Re-send to Bot), not 're-apply the mode change'", () => {
  for (const over of [{ botMode: null, inSync: null }, { botMode: "off" as const, inSync: false }]) {
    const view = describeShariahSync(state(over));
    assert.match(view.detail, /Re-send to Bot/);
    assert.doesNotMatch(view.detail, /re-apply/i);
  }
});

test("R25 final review part 5: OFF with a control channel and no Bot answer is unknown, not 'not required'", () => {
  const view = describeShariahSync(state({ mode: "off", botMode: null, inSync: null, botFloorPushed: null }));
  assert.equal(view.level, "unknown");
  assert.equal(view.label, "Bot floor: unknown");
  assert.match(view.detail, /Re-send to Bot/);
  assert.doesNotMatch(view.detail, /Trading behaviour is unchanged/);
  // No control channel at all, a confirmed OFF push, or a floor this account does not use: still "off".
  assert.equal(describeShariahSync(state({ mode: "off", botMode: null, inSync: null, botControlChannel: false })).level, "off");
  assert.equal(describeShariahSync(state({ mode: "off", botMode: null, inSync: null, botFloorPushed: true })).level, "off");
  assert.equal(describeShariahSync(state({ mode: "off", botMode: null, inSync: null, botFloorApplies: false })).level, "off");
});
