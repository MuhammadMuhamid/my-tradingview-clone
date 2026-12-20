/*
 * R22-03: the chart names the browser tab after its active pane — instrument,
 * last loaded close and its change since the previous UTC day's close — and a
 * stream of updates is throttled into at most one title write per interval,
 * the newest value always landing.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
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
