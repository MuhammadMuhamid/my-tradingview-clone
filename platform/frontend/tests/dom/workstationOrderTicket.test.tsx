/**
 * R20-05 — the chart's capability ticket for a non-Binance market.
 *
 * Owner evidence (2026-12-18 16:37): a Coinbase BTC/USDT ticket wore an
 * accent "COINBASE PAPER / TESTNET" badge while its own notice said the
 * provider reports NO paper/demo/testnet capability — and printed the raw
 * canonical id as primary text. The refusal is correct; the badge was a
 * claim made from the instrument TYPE, not from the provider's answer.
 *
 * This ticket never sends an order. It must say so, name the instrument as a
 * ticker and venue, show what the provider actually lists, and keep the
 * canonical id only inside technical details. Catalogue answers below are
 * labelled fixtures.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { WorkstationOrderTicket } from "@/components/tv/WorkstationOrderTicket";

beforeEach(() => { resetBrowser(); });
after(closeBrowser);

const BTC_CB = "instrument:v1:COINBASE:spot:BTC:USDT:USDT:spot";

function catalogue(instrument: string, availability: { paper: boolean; testnet: boolean; live: boolean } | "error"): void {
  server.routes.set(`GET /api/market/v1/instrument/${encodeURIComponent(instrument)}`, () => {
    if (availability === "error") return new Response(JSON.stringify({ error: "catalogue unavailable (fixture)" }), { status: 503 });
    return {
      contractVersion: "market.v1", providerId: "coinbase", providerSymbol: "BTC-USDT",
      instrument: {
        identity: { canonicalId: instrument, venueId: "COINBASE", instrumentType: "spot", baseAsset: "BTC",
          quoteAsset: "USDT", settlementAsset: "USDT", assetClass: "crypto", series: { kind: "spot" } },
        listing: { status: "active" }, currency: "USDT", derivative: null,
        execution: { availability, directions: { long: true, short: false } },
      },
    };
  });
  // Shariah Mode off: the ticket's own Shariah block is covered by shariahListingTicket.test.tsx.
  server.routes.set("GET /api/shariah/status", () => ({ symbol: "BTCUSDT", mode: "off",
    shariah: { mode: "off", policyVersion: null, assetId: null, baseAsset: "BTC", effectiveStatus: "REVIEW", publicationId: null },
    buyAllowed: true, buyBlockedReason: null, sellAllowed: true }));
}

const ticket = (): HTMLElement => document.querySelector<HTMLElement>("[data-order-ticket]")!;

test("a provider with no sandbox never gets a Paper/Testnet badge, and the ticket names ticker and venue", async () => {
  catalogue(BTC_CB, { paper: false, testnet: false, live: false });
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  const text = ticket().textContent ?? "";
  assert.doesNotMatch(text, /PAPER \/ TESTNET/i, "no environment badge may contradict the provider's answer");
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "View only");
  const heading = ticket().querySelector("[data-ticket-instrument]")?.textContent ?? "";
  assert.match(heading, /BTCUSDT/);
  assert.match(heading, /Coinbase/);
  assert.match(heading, /Spot/);
  assert.match(ticket().querySelector("[data-ticket-sandbox]")?.textContent ?? "", /None listed/);
  const alert = ticket().querySelector("[role=alert]")?.textContent ?? "";
  assert.match(alert, /no paper, demo or testnet capability for this instrument/);
  assert.match(alert, /No request was sent to Bot/);
  // The canonical id is technical detail, never primary copy.
  const details = ticket().querySelector("details");
  assert.ok(details, "technical details are expandable");
  assert.equal(details!.open, false);
  assert.match(details!.textContent ?? "", /instrument:v1:COINBASE:spot:BTC:USDT:USDT:spot/);
  const outside = text.replace(details!.textContent ?? "", "");
  assert.doesNotMatch(outside, /instrument:v1:/);
  assert.doesNotMatch(outside, /X3-X5/);
});

test("a listed sandbox is reported as the provider's answer, not as an active mode, and nothing can be submitted", async () => {
  catalogue(BTC_CB, { paper: true, testnet: true, live: false });
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "View only");
  assert.match(ticket().querySelector("[data-ticket-sandbox]")?.textContent ?? "", /Paper, Testnet/);
  assert.match(ticket().textContent ?? "", /does not place orders/);
  assert.equal(ticket().querySelector("button[type=submit], form"), null, "the capability ticket has no order form");
});

test("an unreadable catalogue says the capability is unverified, never available", async () => {
  catalogue(BTC_CB, "error");
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "Unverified");
  assert.match(ticket().querySelector("[data-ticket-sandbox]")?.textContent ?? "", /Could not be checked/);
  assert.match(ticket().querySelector("[role=alert]")?.textContent ?? "", /Capability could not be verified/);
});
