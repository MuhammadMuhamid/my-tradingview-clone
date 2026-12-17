import { test } from "node:test";
import assert from "node:assert/strict";
import { appendRows } from "../src/engine/marketSource";

test("chunked reads append any number of rows without spreading them as arguments", () => {
  const big = Array.from({ length: 500_000 }, (_, i) => ({ openTime: i }));
  // The form it replaces overflows at this size.
  assert.throws(() => { const t: { openTime: number }[] = []; t.push(...big); }, RangeError);
  const target = [{ openTime: -1 }];
  appendRows(target, big);
  assert.equal(target.length, 500_001);
  assert.equal(target[0]!.openTime, -1);
  assert.equal(target[500_000]!.openTime, 499_999);
});
