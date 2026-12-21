/*
 * R22-03: the chart names the browser tab after its active pane — instrument,
 * last loaded close and its change since the previous UTC day's close — and a
 * stream of updates is throttled into at most one title write per interval,
 * the newest value always landing.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, FakeSocket, lastClose, render, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { TITLE_THROTTLE_MS, useDocumentTitle } from "@/lib/documentTitle";

beforeEach(() => { resetBrowser(); document.title = "Trading Scene"; });
after(() => closeBrowser());

test("the chart tab reads symbol, last close and the change since the previous day's close", async () => {
  // Hourly bars across several UTC days, so a previous day exists in the window.
  server.setDefaultCandles(compactSeries(120, { intervalMs: 3_600_000 }));
  await mountChart();
  await settle(4);
  // The first write (before the bars) is immediate; the priced one follows the throttle.
  await act(async () => { await advance(TITLE_THROTTLE_MS + 50); });
  assert.match(document.title, /^SOLUSDT [\d.,]+ (▲ \+\d+\.\d\d%|▼ −\d+\.\d\d%|0\.00%)( · delayed)? · Trading Scene$/,
    `got "${document.title}"`);
  assert.doesNotMatch(document.title, /@|preview\.test/, "nothing personal");
});

function Titled({ title }: { title: string | null }) {
  useDocumentTitle(title);
  return null;
}

test("title writes are throttled; the newest value lands; null leaves it alone", async () => {
  const view = render(<Titled title="A" />);
  await settle();
  assert.equal(document.title, "A", "the first title is written at once");
  view.rerender(<Titled title="B" />);
  view.rerender(<Titled title="C" />);
  await settle();
  assert.equal(document.title, "A", "updates inside the window wait");
  await act(async () => { await advance(TITLE_THROTTLE_MS + 50); });
  assert.equal(document.title, "C", "the newest value lands, once");
  view.rerender(<Titled title={null} />);
  await settle();
  assert.equal(document.title, "C", "an inactive pane does not touch the title");
  view.unmount();
  assert.equal(document.title, "Trading Scene", "leaving puts the product name back");
});

test("a pane that goes inactive drops its pending write; the newly active pane's title stays", async () => {
  function Two({ active }: { active: "a" | "b" }) {
    return <><Titled title={active === "a" ? "A2" : null} /><Titled title={active === "b" ? "B" : null} /></>;
  }
  function First() { return <><Titled title="A1" /><Titled title={null} /></>; }
  const view = render(<First />);
  await settle();
  assert.equal(document.title, "A1");
  view.rerender(<Two active="a" />); // A2 is now pending behind A's throttle
  await settle();
  view.rerender(<Two active="b" />); // B becomes active and writes at once
  await settle();
  assert.equal(document.title, "B");
  await act(async () => { await advance(TITLE_THROTTLE_MS + 50); });
  assert.equal(document.title, "B", "A's stale pending title did not land over B's");
  view.unmount();
});

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
}

test("R25 C5: a hidden tab writes a changed title at once; returning to the front writes the newest", async () => {
  try {
    const view = render(<Titled title="A" />);
    await settle();
    assert.equal(document.title, "A");
    view.rerender(<Titled title="B" />);
    await settle();
    assert.equal(document.title, "A", "visible: inside the throttle window the write waits");
    // The tab goes to the background. Browsers throttle timers there, so the trailing write is not relied on.
    setHidden(true);
    await act(async () => { document.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event("visibilitychange")); });
    assert.equal(document.title, "B", "hiding the tab flushes the pending title");
    view.rerender(<Titled title="C" />);
    await settle();
    assert.equal(document.title, "C", "hidden: a new price is written without waiting for a timer");
    setHidden(false);
    view.rerender(<Titled title="D" />);
    await settle();
    await act(async () => { document.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event("visibilitychange")); });
    assert.equal(document.title, "D", "coming back to the front writes the newest title immediately");
    view.unmount();
  } finally {
    setHidden(false);
  }
});

test("R25 C5: a forming-bar tick moves the tab title to the chart's own price, not the bar's first price", async () => {
  const series = compactSeries(400, { intervalMs: 15 * 60_000 });
  server.setDefaultCandles(series);
  await mountChart();
  await settle(4);
  await act(async () => { await advance(TITLE_THROTTLE_MS + 50); });
  const before = document.title;
  const lastBar = series[series.length - 1]!;
  const socket = [...FakeSocket.opened].reverse().find((s) => /solusdt@kline_15m/i.test(s.url));
  assert.ok(socket, `no 15m kline socket: ${FakeSocket.opened.map((s) => s.url).join(", ")}`);
  const tickClose = Math.round((lastClose(series) * 1.0123) * 100) / 100;
  await act(async () => {
    socket.deliver({ e: "kline", E: lastBar[0] + 5, s: "SOLUSDT", k: { t: lastBar[0], T: lastBar[0] + 899_999,
      s: "SOLUSDT", i: "15m", o: String(lastBar[1]), h: String(Math.max(lastBar[2], tickClose)),
      l: String(lastBar[3]), c: String(tickClose), v: "1234", x: false } });
  });
  await settle(2);
  await act(async () => { await advance(TITLE_THROTTLE_MS + 50); });
  assert.notEqual(document.title, before, `the title did not follow the tick (still "${before}")`);
  const shown = Number(/^SOLUSDT ([\d.,]+)/.exec(document.title)?.[1]?.replace(/,/g, ""));
  assert.ok(Math.abs(shown - tickClose) < 0.011, `title price ${shown} is not the tick's ${tickClose}: "${document.title}"`);
});
