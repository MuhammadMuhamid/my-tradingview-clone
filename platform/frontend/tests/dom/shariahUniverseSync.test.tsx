/*
 * The Shariah registry can be populated from inside the product.
 *
 * `POST /api/shariah/universe/sync` describes itself as "the registry's only
 * production entry point". It had no caller anywhere: no button, no client
 * method, no script, no scheduled job. So a fresh install had an empty
 * registry, every symbol resolved to REVIEW, and turning Shariah Mode on was a
 * total BUY stop with no action inside the product able to lift it — the whole
 * feature unreachable without curl.
 *
 * What makes a button safe here is that discovery is not classification: the
 * route creates newly seen assets UNSCREENED, which reads as REVIEW, and has
 * no path that writes ELIGIBLE or EXCLUDED. Running it can only widen what
 * needs reviewing, never what may be bought. The control has to say that, or
 * an operator will reasonably read "sync" as "approve".
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";

/*
 * F-3: the fixture origin had no `/api/shariah/*` route, so `universe` was
 * null, the page rendered none of the three things below, and each test's
 * `if (x === null) return` made it pass while asserting nothing. An EMPTY
 * universe is served now — the state the warning is about — and the guards
 * are assertions.
 */
function seedEmptyUniverse(): void {
  let reviewMaxAgeDays: number | null = 365;
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1",
    prohibitedCategories: [],
    reviewPolicy: { reviewMaxAgeDays },
    counts: { total: 0, active: 0, eligible: 0, review: 0, excluded: 0, dueForReReview: 0 },
    assets: [],
  }));
  // The page loads the universe together with the snapshot list and the mode,
  // and shows nothing until all of them answer.
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1" }));
  server.routes.set("GET /api/shariah/catalog", () => ({
    policyVersion: "TS_SHARIAH_V1", venue: { id: "binance-spot-usdt", label: "Binance — Spot, USDT pairs" },
    venues: [{ id: "binance-spot-usdt", label: "Binance — Spot, USDT pairs", supported: true, reason: null }],
    lastRefreshedAt: null, assets: [],
  }));
  server.routes.set("GET /api/shariah/research-batches", () => ({ batches: [] }));
  server.routes.set("PUT /api/shariah/review-policy", (body) => {
    reviewMaxAgeDays = (body as { reviewMaxAgeDays: number | null }).reviewMaxAgeDays;
    return { reviewMaxAgeDays };
  });
}

beforeEach(() => { resetBrowser(); seedEmptyUniverse(); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle();
  // SHARIAH-01: the page opens on Research; these tests are about the Status view.
  fireEvent.click(screen.getByRole("tab", { name: "Status" }));
  await settle();
}

/** The page as it opens: on Research, where "Refresh available assets" lives (SHARIAH-01). */
async function mountResearch(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle(4);
}

test("the registry has a populate control, and it reaches the catalog refresh (which runs the sync)", async () => {
  await mountResearch();
  const refresh = screen.getByRole("button", { name: "Refresh available assets" });
  fireEvent.click(refresh);
  await settle();
  const calls = server.callsTo("/api/shariah/catalog/refresh").filter((c) => c.method === "POST");
  assert.ok(calls.length > 0, "the control exists but asks nothing — the registry is still unreachable");
});

test("the refresh notice counts what was loaded and says nothing was classified", async () => {
  server.routes.set("POST /api/shariah/catalog/refresh", () => ({
    venue: { id: "binance-spot-usdt", label: "Binance — Spot, USDT pairs" },
    catalog: { listed: 412, added: ["AAA", "BBB"], noLongerListed: [], refreshedAt: "2026-12-14T09:00:00.000Z" },
    registry: { policyVersion: "TS_SHARIAH_V1", qualifying: 3, created: [], reactivated: [], deactivated: [] },
  }));
  await mountResearch();
  fireEvent.click(screen.getByRole("button", { name: "Refresh available assets" }));
  await settle(4);
  assert.ok(screen.getByText("Loaded 412 listed assets from Binance, 2 new. Nothing was classified; statuses are unchanged."));
});

test("the control says discovery is not approval", async () => {
  await mountResearch();
  const help = screen.getByRole("button", { name: "Refresh available assets" }).closest("[data-help]")
    ?.getAttribute("data-help") ?? "";
  assert.match(help, /Nothing is classified and no status changes/,
    "an operator will read 'refresh' as 'approve' unless told otherwise");
});

test("an empty registry says what it means and what to do about it", async () => {
  /*
   * An empty registry is not a neutral state: with enforcement on it refuses
   * every BUY on the install. Rendering four zeroes and saying nothing leaves
   * an operator to work that out from the refusals.
   */
  await mount();
  const warning = screen.queryByText(/This registry is empty/i);
  assert.ok(warning, "an empty registry rendered no warning");
  const text = warning.textContent ?? "";
  assert.match(text, /every asset counts as REVIEW \(UNSCREENED\) until a decision is published/i);
  assert.match(text, /would refuse every BUY/i);
  assert.match(text, /Refresh available assets/,
    "the warning must name the control that fixes it");
  // And it must not overstate: syncing does not classify anything.
  assert.match(text, /classifies nothing/i);
});

test("the page never claims an unread universe is an empty one", async () => {
  await mount();
  assertAbsent(
    screen.queryByText(/^No assets in the screening universe\.?$/i),
    "a confident empty state for a question that may not have been answered",
  );
});

test("the re-review horizon is a control, not a curl-only setting", async () => {
  /*
   * `PUT /api/shariah/review-policy` and `GET /api/shariah/mode/history` were
   * added to the API and to nothing else — the same "no caller" defect the
   * universe-sync button had just been added to fix, one commit earlier. A
   * control that exists only in an HTTP client does not exist.
   */
  await mount();
  const horizon = screen.queryByLabelText(
    /Days after which a settled decision is surfaced as due for re-review/i);
  assert.ok(horizon, "the re-review horizon has no control");
  assert.equal(horizon.tagName, "SELECT");

  fireEvent.change(horizon, { target: { value: "730" } });
  await settle();
  const calls = server.callsTo("/api/shariah/review-policy").filter((c) => c.method === "PUT");
  assert.ok(calls.length > 0, "changing the horizon asked nothing");
  assert.equal((calls[0]!.body as { reviewMaxAgeDays?: number }).reviewMaxAgeDays, 730);
});

test("the horizon control says age withdraws nothing", async () => {
  // The whole design turns on this being ADVISORY. A control that looked like
  // it could invalidate decisions would be read as one that does.
  await mount();
  const note = screen.queryByText(/an aged decision still stands and is still enforced/i);
  assert.ok(note, "the horizon control does not say age withdraws nothing");
  assert.match(note.textContent ?? "", /Advisory only/i);
});
