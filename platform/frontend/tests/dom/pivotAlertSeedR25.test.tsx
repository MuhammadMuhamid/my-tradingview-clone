/**
 * R25 COMPAT review (MAJOR): the pivot alert dialog opens on the chart study's
 * type and period, defaults to Traditional, and says when the period the chart
 * draws is one an alert cannot watch. Unit logic: tests/pivotAlertSeedR25.test.ts.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { LevelAlertModal } from "@/components/tv/LevelAlertModal";
import { pivotAlertSeed } from "@/lib/alertEditing";
import type { Interval } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const noop = () => undefined;
const selects = () => screen.getAllByRole("combobox") as HTMLSelectElement[];
const valueOf = (label: string) => selects().find((s) => [...s.options].some((o) => o.text === label))?.value;

test("no seed: Traditional, Daily, no notice", async () => {
  render(<LevelAlertModal open onClose={noop} symbol="BTCUSDT" defaultTimeframe={"15m" as Interval}
    initialKind="pivot_level" existing={[]} onSaved={noop} />);
  await settle();
  assert.equal(valueOf("Camarilla"), "Traditional");
  assert.equal(valueOf("12 hours"), "1d");
  assert.equal(screen.queryByTestId("pivot-alert-period-notice"), null);
});

test("seeded from a Fibonacci / Daily study: the dialog opens on it", async () => {
  render(<LevelAlertModal open onClose={noop} symbol="BTCUSDT" defaultTimeframe={"1h" as Interval}
    initialKind="pivot_level" pivotSeed={pivotAlertSeed({ type: "Fibonacci", anchor: "1d" }, 3_600_000)}
    existing={[]} onSaved={noop} />);
  await settle();
  assert.equal(valueOf("Camarilla"), "Fibonacci");
  assert.equal(valueOf("12 hours"), "1d");
});

test("the default study on a 4h chart draws Weekly pivots: the dialog says the alert watches Daily", async () => {
  render(<LevelAlertModal open onClose={noop} symbol="BTCUSDT" defaultTimeframe={"4h" as Interval}
    initialKind="pivot_level" pivotSeed={pivotAlertSeed({ type: "Traditional", anchor: "auto" }, 4 * 3_600_000)}
    existing={[]} onSaved={noop} />);
  await settle();
  assert.equal(valueOf("Camarilla"), "Traditional");
  const notice = screen.getByTestId("pivot-alert-period-notice").textContent ?? "";
  assert.match(notice, /draws Weekly pivots/);
  assert.match(notice, /watches Daily levels/);
});
