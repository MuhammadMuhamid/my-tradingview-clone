/**
 * MCP-03 review F3: a stored symbol is data, never part of a path.
 *
 * Watchlists and layouts hold symbols a connected application can write. The
 * three legacy candle reads interpolated a non-canonical symbol into
 * `/api/symbols/${symbol}/candles` unencoded, so a stored `../../api/admin`
 * became a same-origin GET of another API path with the person's cookie.
 * Each now encodes it: the request stays under `/api/symbols/`.
 *
 * With the encoding reverted, the recorded path is `/api/admin/candles`
 * (the URL resolver folds the `..` segments) and every assertion fails.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { resetBrowser, server } from "./harness/env";
import { api } from "../../lib/api";

beforeEach(() => { resetBrowser(); });

const HOSTILE = "../../api/admin";

test("F3 — the legacy candle reads keep a hostile stored symbol inside /api/symbols/", async () => {
  const reads: [string, () => Promise<unknown>][] = [
    ["candles", () => api.candles(HOSTILE, "1h", 10)],
    ["candlesVerbose", () => api.candlesVerbose(HOSTILE, "1h", 10)],
    ["candlesRange", () => api.candlesRange(HOSTILE, "1h", 0, 3_600_000, 10)],
  ];
  for (const [name, read] of reads) {
    server.calls.length = 0;
    await read().catch(() => { /* the fixture may not serve it; the path is what matters */ });
    const call = server.calls.at(-1);
    assert.ok(call, `${name} sent no request`);
    assert.ok(call.path.startsWith(`/api/symbols/${encodeURIComponent(HOSTILE)}/candles?`),
      `${name} requested ${call.path}`);
  }
});
