/**
 * R20-05 — the chart's capability ticket for a non-Binance market.
 *
 * Owner evidence (2026-12-18 16:37): a Coinbase BTC/USDT ticket wore an
 * accent "COINBASE PAPER / TESTNET" badge while its own notice said the
 * provider reports NO paper/demo/testnet capability — and printed the raw
 * canonical id as primary text. The refusal is correct; the badge was a
 * claim made from the instrument TYPE, not from the provider's answer.
 *
 * This ticket never sends an order to a provider sandbox. It must name the
 * instrument as a ticker and venue, show what the provider actually lists,
 * and keep the canonical id only inside technical details. Catalogue answers
 * below are labelled fixtures.
 *
 * R20-Q1 (owner decision 2026-12-20 §3) supersedes "no order form": for spot,
 * stocks/ETFs and FX/metals the ticket now places MANUAL PAPER orders through
 * the Platform's own simulator (`/api/paper-trading/*`), labelled PAPER, with
 * every assumption stated — and still never a Bot, exchange or sandbox call.
 * Paper answers below are labelled fixtures too.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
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

const ASSUMPTIONS = { feeRatePct: 0.1, referenceMaxAgeMs: 180000,
  separation: "PAPER only: simulated by Trading Scene. Nothing is sent to an exchange, broker, testnet or the Execution Bot.",
  reference: "Fills at the close of the last fully closed 1-minute bar (fixture).", freshness: "Refused when stale (fixture).",
  fees: "0.1% of the order value per side (fixture).", slippage: "No slippage, market impact, partial fills or queue position are modelled (fixture).",
  limit: "A limit order fills only if crossed at submission; it never rests and never fills later (fixture).",
  sizing: "Paper cash is not limited (fixture).", position: "Long only, one position per instrument (fixture)." };
const REFERENCE = { price: 2000, basis: "last_close", barOpenAt: Date.UTC(2026, 11, 16, 15, 29), barCloseAt: Date.UTC(2026, 11, 16, 15, 30),
  ageMs: 20_000, source: "Coinbase Exchange" };

/** Paper endpoints as the backend answers them (fixture). `quote: string` is a refusal in the server's words. */
function paper(opts: { quote?: string; order?: (body: Record<string, unknown>) => Response | object } = {}): void {
  server.routes.set("GET /api/paper-trading/state", () => ({ environment: "PAPER", assumptions: ASSUMPTIONS, positions: [], orders: [] }));
  server.routes.set("GET /api/paper-trading/quote", (_b, url) => typeof opts.quote === "string"
    ? new Response(JSON.stringify({ error: opts.quote, code: "stale_reference" }), { status: 422 })
    : { environment: "PAPER", instrument: url.searchParams.get("instrument"), side: url.searchParams.get("side"),
      reference: REFERENCE, assumptions: ASSUMPTIONS });
  if (opts.order) server.routes.set("POST /api/paper-trading/orders", (body) => opts.order!(body as Record<string, unknown>));
}

/** No request may reach the Bot or any execution route from this ticket. */
function assertNoExecutionCalls(): void {
  const execution = server.calls.filter((c) => /\/api\/(manual-trading|spot-execution|derivative-execution|equity-execution|traditional-execution|bot)\b/.test(c.path));
  assert.deepEqual(execution, [], "the ticket never contacts the Bot or an execution route");
}

test("a provider with no sandbox never gets a Paper/Testnet badge, and the ticket names ticker and venue", async () => {
  catalogue(BTC_CB, { paper: false, testnet: false, live: false });
  paper();
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  const text = ticket().textContent ?? "";
  assert.doesNotMatch(text, /PAPER \/ TESTNET/i, "no environment badge may contradict the provider's answer");
  // The mode is the Platform's own simulation, never the provider's sandbox.
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "Paper");
  assert.equal(ticket().querySelector("[data-ticket-orders]")?.textContent, "Paper only (simulated)");
  const heading = ticket().querySelector("[data-ticket-instrument]")?.textContent ?? "";
  assert.match(heading, /BTCUSDT/);
  assert.match(heading, /Coinbase/);
  assert.match(heading, /Spot/);
  assert.match(ticket().querySelector("[data-ticket-sandbox]")?.textContent ?? "", /None listed/);
  assert.equal(ticket().querySelector("[role=alert]"), null, "paper needs no provider sandbox");
  // The canonical id is technical detail, never primary copy.
  // Selector only: the paper section's assumptions are a second <details> now.
  const details = ticket().querySelector<HTMLDetailsElement>("details[data-ticket-technical]");
  assert.ok(details, "technical details are expandable");
  assert.equal(details!.open, false);
  assert.match(details!.textContent ?? "", /instrument:v1:COINBASE:spot:BTC:USDT:USDT:spot/);
  const outside = text.replace(details!.textContent ?? "", "");
  assert.doesNotMatch(outside, /instrument:v1:/);
  assert.doesNotMatch(outside, /X3-X5/);
});

test("a listed sandbox is reported as the provider's answer, not as an active mode, and the only form is PAPER", async () => {
  catalogue(BTC_CB, { paper: true, testnet: true, live: false });
  paper();
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "Paper");
  assert.match(ticket().querySelector("[data-ticket-sandbox]")?.textContent ?? "", /Paper, Testnet/);
  assert.match(ticket().textContent ?? "", /this ticket does not use it/);
  const forms = [...ticket().querySelectorAll("form")];
  assert.equal(forms.length, 1);
  assert.ok(forms[0]!.closest("[data-paper-ticket]"), "the one order form is the PAPER form");
  assert.equal(ticket().querySelector("[data-paper-badge]")?.textContent, "PAPER");
});

test("a derivative stays view only: the provider's missing sandbox is the answer and no paper form is offered", async () => {
  const PERP = "instrument:v1:COINBASE:perpetual:BTC:USDC:USDC:perpetual";
  catalogue(PERP, { paper: false, testnet: false, live: false });
  render(<WorkstationOrderTicket instrument={PERP} />);
  await settle(6);
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "View only");
  assert.equal(ticket().querySelector("[data-paper-ticket]"), null);
  const alert = ticket().querySelector("[role=alert]")?.textContent ?? "";
  assert.match(alert, /no paper, demo or testnet capability for this instrument/);
  assert.match(alert, /No request was sent to Bot/);
  assert.equal(server.calls.filter((c) => c.path.startsWith("/api/paper-trading")).length, 0);
});

test("an unreadable catalogue says the capability is unverified, never available", async () => {
  catalogue(BTC_CB, "error");
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  assert.equal(ticket().querySelector("[data-ticket-mode]")?.textContent, "Unverified");
  assert.match(ticket().querySelector("[data-ticket-sandbox]")?.textContent ?? "", /Could not be checked/);
  assert.match(ticket().querySelector("[role=alert]")?.textContent ?? "", /Capability could not be verified/);
  assert.equal(ticket().querySelector("[data-paper-ticket]"), null, "no paper form on an unverified instrument");
});

test("a manual PAPER order: the reference, its source and age, the fill and fee, and every assumption are on the ticket", async () => {
  catalogue(BTC_CB, { paper: false, testnet: false, live: false });
  const sent: Record<string, unknown>[] = [];
  paper({ order: (body) => { sent.push(body); return new Response(JSON.stringify({ environment: "PAPER", replayed: false,
    order: { id: 7, instrumentId: BTC_CB, side: "BUY", orderType: "MARKET", quantity: 0.5, limitPrice: null, reference: REFERENCE,
      feeRatePct: 0.1, status: "filled", fillPrice: 2000, fillQuantity: 0.5, quoteAmount: 1000, fee: 1, realisedPnl: null,
      positionQtyAfter: 0.5, detail: null, createdAt: Date.now() },
    position: { instrumentId: BTC_CB, qty: 0.5, costBasis: 1001, entryPrice: 2000, openedAt: Date.now() }, assumptions: ASSUMPTIONS }), { status: 201 }); } });
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  const reference = ticket().querySelector("[data-paper-reference]")?.textContent ?? "";
  assert.match(reference, /2,000\.00/);
  assert.match(reference, /1-min close 15:29 UTC/);
  assert.match(reference, /Coinbase Exchange/);
  assert.match(reference, /20 s old/);
  const details = ticket().querySelector("[data-paper-assumptions]")?.textContent ?? "";
  for (const fact of [/No slippage/, /never fills later/, /0\.1% of the order value/, /Nothing is sent to an exchange, broker, testnet or the Execution Bot/]) {
    assert.match(details, fact);
  }
  fireEvent.change(screen.getByLabelText(/Quantity \(BTC\)/), { target: { value: "0.5" } });
  fireEvent.click(screen.getByRole("button", { name: "Place paper buy" }));
  await settle(6);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.instrument, BTC_CB);
  assert.deepEqual([sent[0]!.side, sent[0]!.orderType, sent[0]!.quantity], ["BUY", "MARKET", "0.5"]);
  assert.match(String(sent[0]!.idempotencyKey), /^paper-[0-9a-f-]{36}$/);
  const result = ticket().querySelector("[data-paper-result]")?.textContent ?? "";
  assert.match(result, /Paper BUY filled: 0\.5 BTC at 2,000\.00, fee 1(\.0+)? USDT \(0\.1%\)/);
  assertNoExecutionCalls();
});

test("a stale reference is refused in the server's words and nothing can be submitted", async () => {
  catalogue(BTC_CB, { paper: false, testnet: false, live: false });
  paper({ quote: "The latest price is 8 min old (paper orders need a bar closed within 3 minutes). No paper order was simulated." });
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  assert.match(ticket().querySelector("[data-paper-refusal]")?.textContent ?? "", /8 min old/);
  fireEvent.change(screen.getByLabelText(/Quantity \(BTC\)/), { target: { value: "1" } });
  await settle(2);
  assert.equal((screen.getByRole("button", { name: "Place paper buy" }) as HTMLButtonElement).disabled, true);
  assert.equal(server.calls.filter((c) => c.path.startsWith("/api/paper-trading/orders")).length, 0);
});

test("a Shariah refusal is shown as the server said it, and a lost answer is retried with the SAME idempotency key", async () => {
  catalogue(BTC_CB, { paper: false, testnet: false, live: false });
  const keys: string[] = [];
  paper({ order: (body) => { keys.push(String(body.idempotencyKey));
    return new Response(JSON.stringify({ error: "Shariah Mode is on and BTC is not ELIGIBLE (fixture).", code: "shariah_blocked" }), { status: 403 }); } });
  render(<WorkstationOrderTicket instrument={BTC_CB} />);
  await settle(6);
  fireEvent.change(screen.getByLabelText(/Quantity \(BTC\)/), { target: { value: "1" } });
  server.offline = true; // the first submission's answer is lost in transit
  fireEvent.click(screen.getByRole("button", { name: "Place paper buy" }));
  await settle(6);
  server.offline = false;
  assert.match(ticket().querySelector("[role=alert]")?.textContent ?? "", /could not be sent\. Nothing was simulated/);
  fireEvent.click(screen.getByRole("button", { name: "Place paper buy" }));
  await settle(6);
  assert.match(ticket().querySelector("[role=alert]")?.textContent ?? "", /not ELIGIBLE \(fixture\)/);
  fireEvent.click(screen.getByRole("button", { name: "Place paper buy" }));
  await settle(6);
  assert.equal(keys.length, 2, "the offline attempt never reached the server");
  assert.notEqual(keys[0], keys[1], "after a definitive refusal the next submission is a new attempt");
  const posts = server.calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/paper-trading/orders"));
  assert.equal(posts.length, 3);
  assert.equal((posts[0]!.body as { idempotencyKey: string }).idempotencyKey, keys[0], "the retry after a lost answer reused its key");
  assertNoExecutionCalls();
});
