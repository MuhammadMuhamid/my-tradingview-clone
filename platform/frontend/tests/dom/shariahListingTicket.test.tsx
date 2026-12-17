/**
 * OWNER17 SH-01C — the chart's order ticket for an exact non-Binance spot
 * listing shows the server gate's Shariah answer for THAT listing (asked by
 * its canonical id), the same block the Binance manual panel shows. Other
 * instrument types never ask. Decisions below are labelled fixtures.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { WorkstationOrderTicket } from "@/components/tv/WorkstationOrderTicket";

beforeEach(() => { resetBrowser(); });
after(closeBrowser);

const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const asked: string[] = [];

function serve(answer: { mode: "enforce" | "off"; assetId: string | null; status: "ELIGIBLE" | "REVIEW" | "EXCLUDED"; reason: string | null }): void {
  asked.length = 0;
  server.routes.set("GET /api/shariah/status", (_body, url) => {
    const symbol = url.searchParams.get("symbol")!;
    asked.push(symbol);
    return {
      symbol: symbol.toUpperCase(), mode: answer.mode,
      shariah: { mode: answer.mode, policyVersion: answer.mode === "enforce" ? "TS_SHARIAH_V1" : null,
        assetId: answer.assetId, baseAsset: "SOL", effectiveStatus: answer.status, publicationId: null },
      buyAllowed: answer.reason === null, buyBlockedReason: answer.reason, sellAllowed: true, uncoveredQuote: null,
    };
  });
}

test("a Coinbase spot ticket asks by the exact canonical id and shows a refusal with its recovery link", async () => {
  serve({ mode: "enforce", assetId: "10", status: "REVIEW", reason: "Shariah Mode is on and SOL is not ELIGIBLE (fixture)." });
  render(<WorkstationOrderTicket instrument={SOL_CB} />);
  await settle(6);
  assert.deepEqual(asked, [SOL_CB]);
  const notice = document.querySelector("[data-shariah-buy-notice]");
  assert.match(notice?.textContent ?? "", /Shariah REVIEW/);
  assert.match(notice?.textContent ?? "", /not ELIGIBLE \(fixture\)/);
  assert.equal(notice?.querySelector("a")?.getAttribute("href"), "/shariah?asset=10");
});

test("an ELIGIBLE listing says new exposure is allowed; Mode off shows nothing", async () => {
  serve({ mode: "enforce", assetId: "10", status: "ELIGIBLE", reason: null });
  const first = render(<WorkstationOrderTicket instrument={SOL_CB} />);
  await settle(6);
  assert.match(document.querySelector("[data-shariah-buy-notice]")?.textContent ?? "", /allowed under TS_SHARIAH_V1/);
  first.unmount();
  serve({ mode: "off", assetId: "10", status: "ELIGIBLE", reason: null });
  render(<WorkstationOrderTicket instrument={SOL_CB} />);
  await settle(6);
  assert.equal(document.querySelector("[data-shariah-buy-notice]"), null);
});

test("a perpetual ticket never asks for a spot Shariah status", async () => {
  serve({ mode: "enforce", assetId: null, status: "REVIEW", reason: "x" });
  render(<WorkstationOrderTicket instrument="instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual" />);
  await settle(6);
  assert.deepEqual(asked, []);
  assert.equal(document.querySelector("[data-shariah-buy-notice]"), null);
});
