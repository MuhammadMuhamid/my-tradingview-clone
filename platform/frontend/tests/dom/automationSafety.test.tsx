/**
 * SAFE-01 on screen.
 *
 * X-01: the chart's Automate dialog listed every strategy, research-only MSB
 * included, and starting one left a dead "active" automation. It now lists
 * only the strategies the server says the live runner can run, and names the
 * others with the reason.
 *
 * X-03: the chart's automation rail resumed a paused automation — live orders
 * included — in one click, while /trading asked for an acknowledgement. Every
 * activation surface now shows the same acknowledgement, and an automation
 * that sends real orders is confirmed with step-up when the server asks.
 * Pause stays one click.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertPresent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AlertModal, RESEARCH_ONLY_REASON } from "@/components/tv/AlertModal";
import { AlertsPanel } from "@/components/tv/AlertsPanel";
import DeploymentsPage from "@/app/trading/page";
import { loadSession, resetSessionForTests } from "@/lib/session";
import type { Deployment, Strategy } from "@/lib/types";
import { account } from "./botFixtures";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const strategy = (id: number, key: string, name: string): Strategy =>
  ({ id, key, name, description: null, pineSource: null });
const STRATEGIES = [
  strategy(1, "ma_rr_v9", "MA + R:R Strategy (SR+Trend v9)"),
  strategy(2, "srtrend_v10", "SR+Trend Final (v10)"),
  strategy(3, "mtf_lean", "MTF Confluence Lean"),
  strategy(4, "msb_st", "MSB + Supertrend"),
  strategy(5, "msb_sr", "MSB + S/R"),
];
const AUTOMATABLE = { keys: ["ma_rr_v9", "srtrend_v10", "mtf_lean"] };

const DEP_ID = "33333333-3333-4333-8333-333333333333";
const deployment = (over: Partial<Deployment> = {}): Deployment => ({
  id: DEP_ID, revision: "fixture-revision-one", strategyId: 1, configId: null, symbol: "SOLUSDT", timeframe: "15m", params: {},
  status: "paused", delivery: "custom", webhookUrl: "https://bot.example.test/hook", botUuid: null,
  buyQuoteQty: 25, runtimeState: { position: "flat", entryPrice: null }, lastBarTime: null,
  createdAt: "2026-12-14T00:00:00.000Z", ...over,
});
const STEP_UP = { code: "step_up_required", error: "Enter the code from your authenticator app to confirm.",
  method: "totp", tier: "grant" };

function automateDialog(chartStrategy: Strategy, onCreated: (name: string) => void = () => undefined) {
  render(<AlertModal open onClose={() => undefined} symbol="SOLUSDT" timeframe={"15m" as never}
    strategy={chartStrategy} strategies={STRATEGIES} params={{}} onCreated={onCreated} />);
}

test("X-01 the Automate dialog lists only strategies the live runner can run, and says why the others are missing", async () => {
  server.routes.set("GET /api/deployments/automatable-strategies", () => AUTOMATABLE);
  automateDialog(STRATEGIES[4]!); // the chart is showing msb_sr
  await settle(6);
  const select = screen.getByRole("combobox", { name: "Strategy to automate" }) as HTMLSelectElement;
  const offered = [...select.options].map((o) => o.textContent);
  assert.deepEqual(offered, ["MA + R:R Strategy (SR+Trend v9)", "SR+Trend Final (v10)", "MTF Confluence Lean"]);
  assert.equal(select.value, "ma_rr_v9", "a research-only chart strategy must not be preselected");
  const note = assertPresent(document.querySelector("[data-research-only]"), "the research-only reason is not shown");
  assert.match(note.textContent ?? "", new RegExp(`^${RESEARCH_ONLY_REASON}: MSB \\+ Supertrend, MSB \\+ S/R\\.$`));
  assert.equal(RESEARCH_ONLY_REASON, "Research only — can be backtested, not automated");
});

test("X-01 when the list cannot be read, nothing can start", async () => {
  server.routes.set("GET /api/deployments/automatable-strategies", () => json(503, { error: "down" }));
  automateDialog(STRATEGIES[0]!);
  await settle(6);
  assert.match(screen.getByRole("alert").textContent ?? "", /Could not check which strategies can be automated/);
  fireEvent.click(screen.getByRole("checkbox"));
  await settle(2);
  assert.equal((screen.getByRole("button", { name: "Start trading" }) as HTMLButtonElement).disabled, true);
});

test("X-03 starting a live automation from the chart: same acknowledgement, then step-up, then it starts", async () => {
  account("admin", { twoFactorEnabled: true });
  await loadSession();
  server.routes.set("GET /api/deployments/automatable-strategies", () => AUTOMATABLE);
  server.routes.set("GET /api/auth/step-up/status", () => ({ twoFactorEnabled: true, method: "totp", grant: { valid: false } }));
  server.routes.set("POST /api/deployments", () => json(201, deployment({ buyQuoteQty: 800 })));
  const activations: unknown[] = [];
  server.routes.set(`POST /api/deployments/${DEP_ID}/activate`, (body) => {
    activations.push(body);
    return (body as { credential?: unknown }).credential ? deployment({ status: "active" }) : json(400, STEP_UP);
  });
  const created: string[] = [];
  automateDialog(STRATEGIES[0]!, (name) => created.push(name));
  await settle(6);
  const ack = screen.getByRole("checkbox");
  assert.match(ack.closest("label")!.textContent ?? "",
    /^I understand activating SOLUSDT 15m starts trading immediately and sends real 800 USDT buy orders to my bot\.$/);
  fireEvent.click(ack);
  fireEvent.click(screen.getByRole("button", { name: "Start trading" }));
  await settle(8);

  const box = screen.getByRole("dialog", { name: "Confirm: start real orders" });
  assert.equal(created.length, 0, "it must not report started before the step-up");
  fireEvent.change(within(box).getByLabelText("Code from your authenticator app"), { target: { value: "123456" } });
  await settle(8);
  assert.deepEqual(activations, [
    { acknowledgedRevision: deployment().revision },
    { acknowledgedRevision: deployment().revision, credential: { code: "123456" } },
  ]);
  assert.equal(server.callsTo("/api/deployments").filter((c) => c.method === "POST" && c.path === "/api/deployments").length, 1,
    "one automation, created once");
  assert.deepEqual(created, ["MA + R:R Strategy (SR+Trend v9)"]);
});

function railServer(dep: Deployment) {
  server.routes.set("GET /api/deployments", () => [dep]);
  server.routes.set("/api/alerts", () => []);
  server.routes.set("/api/ops/runner", () => ({ state: "live", evaluating: true, reason: "lease" }));
}

test("X-03 the chart rail resumes through the acknowledgement; nothing is sent until it is ticked", async () => {
  account("admin", { twoFactorEnabled: true });
  await loadSession();
  railServer(deployment({ delivery: "paper" }));
  let activated = 0;
  server.routes.set(`POST /api/deployments/${DEP_ID}/activate`, () => { activated += 1; return deployment({ status: "active", delivery: "paper" }); });
  render(<AlertsPanel onCreateAlert={() => undefined} />);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Resume the automation on SOLUSDT 15m" }));
  await settle(3);
  const box = screen.getByRole("dialog", { name: "Activate deployment" });
  const activate = within(box).getByRole("button", { name: "Activate" }) as HTMLButtonElement;
  assert.equal(activate.disabled, true, "Activate must wait for the acknowledgement");
  assert.equal(activated, 0, "the rail activated in one click");
  assert.match(box.textContent ?? "", /PAPER mode/);
  fireEvent.click(within(box).getByRole("checkbox"));
  fireEvent.click(activate);
  await settle(6);
  assert.equal(activated, 1);
  assert.equal(screen.queryByRole("dialog", { name: "Activate deployment" }), null);
});

test("X-03 pausing from the rail stays one click and never asks for a code", async () => {
  account("admin", { twoFactorEnabled: true });
  await loadSession();
  railServer(deployment({ status: "active" }));
  let paused = 0;
  server.routes.set(`POST /api/deployments/${DEP_ID}/pause`, () => { paused += 1; return deployment({ status: "paused" }); });
  render(<AlertsPanel onCreateAlert={() => undefined} />);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Pause the automation on SOLUSDT 15m" }));
  await settle(4);
  assert.equal(paused, 1);
  assert.equal(screen.queryByRole("dialog"), null, "pausing opened a dialog");
  assert.equal(server.callsTo("/api/auth/step-up/status").length, 0);
});

test("X-03 /trading: a live activation the step-up refuses stays paused, and the dialog says why", async () => {
  account("admin", { twoFactorEnabled: true });
  await loadSession();
  railServer(deployment());
  server.routes.set("GET /api/auth/step-up/status", () => ({ twoFactorEnabled: true, method: "totp", grant: { valid: false } }));
  server.routes.set(`POST /api/deployments/${DEP_ID}/activate`, (body) =>
    (body as { credential?: unknown }).credential
      ? json(400, { ...STEP_UP, code: "step_up_failed", error: "That code isn't correct, or it was already used. Wait for the next one." })
      : json(400, STEP_UP));
  render(<DeploymentsPage />);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Activate" }));
  await settle(3);
  const ack = screen.getByRole("dialog", { name: "Activate deployment" });
  fireEvent.click(within(ack).getByRole("checkbox"));
  fireEvent.click(within(ack).getByRole("button", { name: "Activate" }));
  await settle(6);
  const stepUp = screen.getByRole("dialog", { name: "Confirm: start real orders" });
  fireEvent.change(within(stepUp).getByLabelText("Code from your authenticator app"), { target: { value: "000000" } });
  await settle(6);
  assert.match(within(stepUp).getByRole("alert").textContent ?? "", /isn't correct/);
  fireEvent.click(within(stepUp).getByRole("button", { name: "Cancel" }));
  await settle(4);
  assert.equal(screen.queryByRole("dialog"), null);
});

test("a changed saved automation is not retried with the creation form's prior consent", async () => {
  server.routes.set("GET /api/deployments/automatable-strategies", () => AUTOMATABLE);
  server.routes.set("POST /api/deployments", () => json(201, deployment({ buyQuoteQty: 800 })));
  const path = `/api/deployments/${DEP_ID}/activate`;
  server.routes.set(`POST ${path}`, () => json(409, { code: "deployment_changed", error: "Settings changed." }));
  automateDialog(STRATEGIES[0]!, () => assert.fail("a conflict cannot report started"));
  await settle(6);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Start trading" }));
  await settle(6);
  assert.match(screen.getByRole("alert").textContent ?? "", /Open Automations to review the saved settings/);
  assert.equal((screen.getByRole("checkbox") as HTMLInputElement).checked, false);
  assert.equal((screen.getByRole("button", { name: "Start trading" }) as HTMLButtonElement).disabled, true);
  assert.equal(server.callsTo(path).length, 1);
});

test("creation cannot auto-start when the server returns a different size than the acknowledged draft", async () => {
  server.routes.set("GET /api/deployments/automatable-strategies", () => AUTOMATABLE);
  server.routes.set("POST /api/deployments", () => json(201, deployment({ buyQuoteQty: 25 })));
  automateDialog(STRATEGIES[0]!, () => assert.fail("the saved settings did not match"));
  await settle(6);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Start trading" }));
  await settle(6);
  assert.equal(server.callsTo(`/api/deployments/${DEP_ID}/activate`).length, 0);
  assert.match(screen.getByRole("alert").textContent ?? "", /Open Automations to review the saved settings/);
});

test("/trading conflict refreshes the row and requires a new acknowledgement", async () => {
  account("admin", { twoFactorEnabled: true });
  await loadSession();
  let current = deployment({ delivery: "paper" });
  railServer(current);
  server.routes.set("GET /api/deployments", () => [current]);
  const revisions: string[] = [];
  const path = `/api/deployments/${DEP_ID}/activate`;
  server.routes.set(`POST ${path}`, (body) => {
    const revision = (body as { acknowledgedRevision: string }).acknowledgedRevision;
    revisions.push(revision);
    if (revision !== current.revision) return json(409, { code: "deployment_changed", error: "Review the current settings." });
    return (current = { ...current, status: "active" });
  });
  render(<DeploymentsPage />);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Activate" }));
  let box = screen.getByRole("dialog", { name: "Activate deployment" });
  assert.match(box.textContent ?? "", /25 USDT/);
  fireEvent.click(within(box).getByRole("checkbox"));
  current = { ...current, revision: "fixture-revision-two", buyQuoteQty: 50 };
  fireEvent.click(within(box).getByRole("button", { name: "Activate" }));
  await settle(6);
  assert.match(screen.getByRole("alert").textContent ?? "", /Review the current settings/);
  assert.deepEqual(revisions, [deployment().revision]);
  fireEvent.click(screen.getByRole("button", { name: "Activate" }));
  box = screen.getByRole("dialog", { name: "Activate deployment" });
  assert.match(box.textContent ?? "", /50 USDT/);
  const activate = within(box).getByRole("button", { name: "Activate" }) as HTMLButtonElement;
  assert.equal(activate.disabled, true);
  fireEvent.click(within(box).getByRole("checkbox"));
  fireEvent.click(activate);
  await settle(6);
  assert.deepEqual(revisions, [deployment().revision, "fixture-revision-two"]);
});
