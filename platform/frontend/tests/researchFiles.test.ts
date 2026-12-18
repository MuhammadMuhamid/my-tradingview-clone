/*
 * OWNER17:SHARE-01 review M2: a research file is judged by the size the
 * server measures — compact JSON after parsing — so an export this product
 * downloaded (indented on disk, larger) always imports back.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_RESEARCH_FILE_BYTES, readResearchFileText } from "../lib/researchFiles";

/** A file whose compact JSON is `bytes` long, give or take one item. */
function fileOf(bytes: number) {
  const trade = { tradeNo: 1, direction: "long", entryTime: "2026-02-01T00:00:00.000Z", entryPrice: 100.0137, qty: 1.234567, pnl: 1.0123 };
  const per = JSON.stringify(trade).length + 1;
  return { format: "TS_RESEARCH_FILE_V1", items: [{ summary: { output: { trades: Array.from({ length: Math.floor(bytes / per) }, () => trade) } } }] };
}

test("an indented export near the cap is read by its compact size, and accepted", () => {
  const doc = fileOf(MAX_RESEARCH_FILE_BYTES - 64 * 1024);
  const pretty = JSON.stringify(doc, null, 2);
  assert.ok(pretty.length > MAX_RESEARCH_FILE_BYTES, "on disk it is over the cap");
  const read = readResearchFileText(pretty, pretty.length);
  assert.ok("document" in read, "problem" in read ? read.problem : "");
});

test("more than 8 MB of research, or more than 32 MB on disk, or not JSON, is refused in words", () => {
  const over = JSON.stringify(fileOf(MAX_RESEARCH_FILE_BYTES + 64 * 1024));
  assert.deepEqual(readResearchFileText(over, over.length),
    { problem: "This file holds more than 8 MB of research, the most one import can take. Ask for it in smaller selections." });
  assert.deepEqual(readResearchFileText("", 33 * 1024 * 1024), { problem: "This file is larger than 32 MB; a research file never is." });
  assert.deepEqual(readResearchFileText("not json", 8), { problem: "This is not a research file (it is not JSON)." });
});
