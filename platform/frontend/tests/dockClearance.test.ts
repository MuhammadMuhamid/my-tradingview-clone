import { test } from "node:test";
import assert from "node:assert/strict";
import { dockTop } from "../lib/dockClearance";

/*
 * R20-10: the pattern dock (top-right of the price pane) covered the end of
 * the OHLC legend line and the relay's `Market closed` chip. It now starts
 * below whatever it would cover, and only that.
 */
const dock = { left: 700, right: 988 }; // a 288px dock at the right of a 996px pane

test("a dock with nothing under it stays at the top", () => {
  assert.equal(dockTop([], dock), 8);
  // Legend rows that end left of the dock do not move it.
  assert.equal(dockTop([
    { left: 8, right: 600, top: 6, bottom: 30 },
    { left: 8, right: 180, top: 32, bottom: 52 },
  ], dock), 8);
});

test("the OHLC line that runs under the dock pushes it below that line only", () => {
  assert.equal(dockTop([
    { left: 8, right: 950, top: 6, bottom: 30 },   // identity + O H L C + change
    { left: 8, right: 180, top: 32, bottom: 92 },  // study rows, short
  ], dock), 34);
});

test("stacked obstacles (a wrapped legend, then a top-right chip) are cleared in turn", () => {
  assert.equal(dockTop([
    { left: 8, right: 760, top: 6, bottom: 30 },
    { left: 8, right: 720, top: 30, bottom: 50 },  // readout wrapped under the title
    { left: 880, right: 988, top: 54, bottom: 72 }, // relay chip, below the band? no: inside it
  ], dock), 76);
});

test("something far down the pane (a chip at a phone pane's foot) never moves the dock", () => {
  assert.equal(dockTop([{ left: 600, right: 988, top: 700, bottom: 720 }], dock), 8);
});

test("an element with no layout is ignored", () => {
  assert.equal(dockTop([{ left: 0, right: 0, top: 0, bottom: 0 }], dock), 8);
});
