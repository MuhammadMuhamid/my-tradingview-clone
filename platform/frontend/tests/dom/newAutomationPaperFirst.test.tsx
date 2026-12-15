/**
 * UXFIX-01 — a first automation starts on Paper.
 *
 * The Automations empty state says "Start with Paper", and "+ New automation"
 * opened a card titled "New live deployment" on "Custom bot (FastAPI)" with a
 * webhook URL and a secret to fill in. Paper is now the default; live delivery
 * is one choice away, labelled as real orders, and still has to be activated
 * through its own acknowledgement.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { DeploymentForm } from "@/components/DeploymentForm";
import type { SymbolInfo } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const SYMBOLS = [{ symbol: "SOLUSDT" }] as unknown as SymbolInfo[];

test("the new-automation form opens on Paper with nothing to wire up", async () => {
  server.routes.set("POST /api/deployments", () => ({ id: "x" }));
  render(<DeploymentForm symbols={SYMBOLS} onCreated={() => undefined} />);
  await settle(3);
  assert.ok(screen.getByRole("heading", { name: "New automation" }));
  assert.equal(document.body.textContent?.includes("New live deployment"), false);
  const delivery = screen.getByDisplayValue("Paper (simulate fills — no orders)") as HTMLSelectElement;
  assert.equal(delivery.value, "paper");
  assert.equal(screen.queryByPlaceholderText("http://your-bot/webhook"), null, "a webhook URL is asked for on Paper");
  // Every live choice says it sends real orders.
  const live = [...delivery.options].filter((o) => o.value === "custom" || o.value === "3commas");
  assert.equal(live.length, 2);
  for (const option of live) assert.match(option.textContent ?? "", /real orders/);

  fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
  await settle(4);
  const writes = server.callsTo("/api/deployments").filter((call) => call.method === "POST");
  assert.equal(writes.length, 1);
  const sent = writes[0]!.body as { delivery: string; webhookUrl?: string; secret?: string };
  assert.equal(sent.delivery, "paper");
  assert.equal(sent.webhookUrl, undefined);
  assert.equal(sent.secret, undefined);
});
