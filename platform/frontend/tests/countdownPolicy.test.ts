/**
 * R25 owner C3: the bar-close countdown is Auto / On / Off, one rule
 * (`countdownShown`), and the old boolean migrates by what it MEANT when it
 * was stored (`storedCountdownMode`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { countdownShown, storedCountdownMode, type CountdownContext } from "../lib/barCountdown";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings } from "../lib/chartSettings";

const NOW = Date.UTC(2026, 11, 21, 12, 10, 45);
const M30 = 30 * 60_000;
const LIVE: CountdownContext = {
  replaying: false, marketClosed: false, marketStatus: "open", syntheticTime: false,
  closeTime: Date.UTC(2026, 11, 21, 12, 30), intervalMs: M30, nowMs: NOW,
};

test("Auto: a live time-based bar with a known close on an open market counts down", () => {
  assert.equal(countdownShown("auto", LIVE), true);
  // The bar just closed and the next has not arrived: still one interval old → still shown (rolls).
  assert.equal(countdownShown("auto", { ...LIVE, closeTime: NOW - 60_000 }), true);
  assert.equal(countdownShown("auto", { ...LIVE, intervalMs: 0, calendar: true }), true, "week/month");
});

test("Auto hides it wherever there is nothing trustworthy to count", () => {
  assert.equal(countdownShown("auto", { ...LIVE, marketClosed: true }), false, "closed session (AAPL after hours)");
  assert.equal(countdownShown("auto", { ...LIVE, marketStatus: "closed" }), false);
  assert.equal(countdownShown("auto", { ...LIVE, marketStatus: "delayed" }), false, "stale feed");
  assert.equal(countdownShown("auto", { ...LIVE, marketStatus: null }), false, "session unknown");
  assert.equal(countdownShown("auto", { ...LIVE, replaying: true }), false, "replay is history");
  assert.equal(countdownShown("auto", { ...LIVE, syntheticTime: true }), false, "Renko/Kagi/P&F/Range");
  assert.equal(countdownShown("auto", { ...LIVE, closeTime: Number.NaN }), false, "no close time");
  assert.equal(countdownShown("auto", { ...LIVE, closeTime: undefined }), false);
  assert.equal(countdownShown("auto", { ...LIVE, closeTime: NOW - 3 * M30 }), false, "tail older than a bar");
  assert.equal(countdownShown("auto", { ...LIVE, intervalMs: Number.NaN }), false, "unknown bar length");
});

test("On keeps the old explicit behaviour (closed → 'Market closed', replay counts) but never invents a clock", () => {
  assert.equal(countdownShown("on", { ...LIVE, marketClosed: true }), true);
  assert.equal(countdownShown("on", { ...LIVE, replaying: true }), true);
  assert.equal(countdownShown("on", { ...LIVE, marketStatus: null }), true);
  assert.equal(countdownShown("on", { ...LIVE, syntheticTime: true }), false);
  assert.equal(countdownShown("on", { ...LIVE, closeTime: null }), false);
});

test("Off is off everywhere", () => {
  for (const ctx of [LIVE, { ...LIVE, marketClosed: true }, { ...LIVE, replaying: true }]) {
    assert.equal(countdownShown("off", ctx), false);
  }
});

test("migration: the old boolean maps by what it meant when stored", () => {
  // Before v6 the default was TRUE: true = default → auto; false = a user's off.
  assert.equal(storedCountdownMode({ countdownToBarClose: true }), "auto");
  assert.equal(storedCountdownMode({ countdownToBarClose: false }), "off");
  assert.equal(storedCountdownMode({ appearanceVersion: 5, countdownToBarClose: false }), "off");
  // From v6 the default was FALSE: false = default → auto; true = a user's on.
  assert.equal(storedCountdownMode({ appearanceVersion: 6, countdownToBarClose: false }), "auto");
  assert.equal(storedCountdownMode({ appearanceVersion: 6, countdownToBarClose: true }), "on");
  // A stored mode always wins; junk and absence are auto.
  assert.equal(storedCountdownMode({ appearanceVersion: 6, countdownToBarClose: true, countdownMode: "off" }), "off");
  assert.equal(storedCountdownMode({ countdownMode: "sometimes" }), "auto");
  assert.equal(storedCountdownMode({}), "auto");
});

test("normalizeChartSettings: default Auto, explicit choices survive a save/load round trip", () => {
  assert.equal(DEFAULT_CHART_SETTINGS.countdownMode, "auto");
  assert.equal(normalizeChartSettings({}).countdownMode, "auto");
  assert.equal(normalizeChartSettings({ appearanceVersion: 6, countdownToBarClose: true }).countdownMode, "on");
  assert.equal(normalizeChartSettings({ countdownToBarClose: false }).countdownMode, "off");
  for (const mode of ["auto", "on", "off"] as const) {
    const saved = JSON.parse(JSON.stringify(normalizeChartSettings({ ...DEFAULT_CHART_SETTINGS, countdownMode: mode })));
    assert.equal(normalizeChartSettings(saved).countdownMode, mode);
    assert.equal("countdownToBarClose" in saved, false, "the legacy key is not written back");
  }
});
