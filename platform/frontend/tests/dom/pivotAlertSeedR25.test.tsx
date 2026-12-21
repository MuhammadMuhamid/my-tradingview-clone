/**
 * R25 COMPAT review (MAJOR): the pivot alert dialog opens on the chart study's
 * type and period and defaults to Traditional. R26-D1: Weekly / Monthly /
 * Quarterly / Yearly periods are watchable, so "Auto" no longer needs a notice. Unit logic: tests/pivotAlertSeedR25.test.ts.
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

test("the default study on a 4h chart draws Weekly pivots: the dialog opens on Weekly (R26-D1), no notice", async () => {
  render(<LevelAlertModal open onClose={noop} symbol="BTCUSDT" defaultTimeframe={"4h" as Interval}
    initialKind="pivot_level" pivotSeed={pivotAlertSeed({ type: "Traditional", anchor: "auto" }, 4 * 3_600_000)}
    existing={[]} onSaved={noop} />);
  await settle();
  assert.equal(valueOf("Camarilla"), "Traditional");
  assert.equal(valueOf("12 hours"), "1w");
  const periods = [...selects().find((s) => [...s.options].some((o) => o.text === "12 hours"))!.options].map((o) => o.text);
  assert.deepEqual(periods, ["Daily", "12 hours", "6 hours", "4 hours", "Weekly", "Monthly", "Quarterly", "Yearly"]);
  assert.equal(screen.queryByTestId("pivot-alert-period-notice"), null);
});
