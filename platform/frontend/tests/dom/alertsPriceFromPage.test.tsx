/**
 * UXFIX-01 — a plain price alert can be set from the Alerts page.
 *
 * Before: the page's only create action was "Add level alert", which opened
 * on support/resistance zones with a 0.2–0.5% band, and the empty state sent
 * the reader to a chart for the alert most people want ("tell me when SOL
 * reaches 150"). The page now leads with Price alert, which opens the same
 * dialog the chart's price scale opens.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import AlertsPage from "@/app/alerts/page";
import { createLabel } from "@/components/tv/LevelAlertModal";

beforeEach(resetBrowser);
after(closeBrowser);

function alertsServer(): void {
  server.routes.set("GET /api/ma-alerts", () => []);
  server.routes.set("/api/ma-alerts/events", () => []);
  server.routes.set("/api/ma-alerts/options", () => ({
    maTypes: ["sma", "ema"], maLengths: [20, 50], modes: ["cross"], conditionKinds: ["price"],
    priceDirections: ["either"], noteMaxLength: 280, defaultFrequency: "once_per_bar_close",
    intrabarWarning: "", frequencies: [], evaluation: { enabled: true, reason: null },
  }));
}

test("the empty Alerts page leads with a price alert and says how to make one here", async () => {
  alertsServer();
  render(<AlertsPage />);
  await settle(6);
  const price = screen.getByRole("button", { name: "Price alert" });
  assert.match(price.className, /bg-accent/, "Price alert is not the primary action");
  assert.ok(price.getAttribute("data-help"), "Price alert carries no explanation");
  const level = screen.getByRole("button", { name: "Level alert" });
  assert.doesNotMatch(level.className, /bg-accent/, "two primary actions side by side");
  assert.match(document.body.textContent ?? "", /choose Price alert to be notified at a price/);
});

test("Price alert opens the price dialog and arms a price alert on the typed symbol", async () => {
  alertsServer();
  render(<AlertsPage />);
  await settle(6);
  const field = screen.getByRole("textbox", { name: "Symbol for a new alert" });
  fireEvent.change(field, { target: { value: "btcusdt" } });
  fireEvent.click(screen.getByRole("button", { name: "Price alert" }));
  await settle(4);
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Alert price level"), { target: { value: "150" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await settle(6);
  const writes = server.callsTo("/api/ma-alerts").filter((call) => call.method === "POST");
  assert.equal(writes.length, 1, "Create did not reach the server");
  const sent = writes[0]!.body as { symbol: string; conditionKind: string; targetPrice: number };
  assert.equal(sent.symbol, "BTCUSDT");
  assert.equal(sent.conditionKind, "price");
  assert.equal(sent.targetPrice, 150);
});

test("the level dialog's button counts alerts, not a bare number", () => {
  assert.equal(createLabel(1), "Create 1 alert");
  assert.equal(createLabel(4), "Create 4 alerts");
  assert.equal(createLabel(0), "Create");
});
