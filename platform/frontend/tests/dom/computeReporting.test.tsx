/*
 * OWNER17:CMP-08 — the owner never clicks Run and is left guessing.
 *
 *  - a search's activity in each state: waiting for a computer, running on
 *    your computer (with its sample), stale, interrupted with its reason,
 *    completed with a measured rate; no time estimate without evidence; an
 *    online computer that took nothing is never shown as working;
 *  - a single run on a computer: its stage, freshness and, when silent, what
 *    happens next; an interrupted run says the server's exact reason;
 *  - Research → Computers: list, enrol with the confirmation the server asks
 *    for, the key shown once with the setup and service steps, disconnect.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { SearchActivityPanel } from "@/components/research/SearchActivityPanel";
import { ComputersPanel } from "@/components/research/ComputersPanel";
import { jobEnding, waitingNote } from "@/components/research/jobState";
import type { Computer, SearchActivity } from "@/lib/api";

beforeEach(() => { resetBrowser(); });
after(closeBrowser);

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const iso = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();
const SAMPLE = { cpuPct: 62.4, load1: 5.1, cores: 10, memFreeMb: 6144, memTotalMb: 16384, lanes: 2, busyLanes: 2 };

function activity(over: Partial<SearchActivity>): SearchActivity {
  return {
    stage: "running", sentence: "", updatedAt: iso(3), stale: null, elapsedMs: 95_000, retried: 0,
    perMinute: null, etaMs: null, measuredOver: 0, mode: "devices", server: null, computers: [], ...over,
  };
}
const mac = (over: Partial<SearchActivity["computers"][number]> = {}) => ({
  id: "d1", name: "Ada's Mac", authorized: true, online: true, working: 0, finished: 0,
  lastSeenAt: iso(5), reportedAt: iso(5), sample: SAMPLE, engineMatch: true, ...over,
});

test("waiting for a computer: the exact reason, last update, no estimate, and the way to connect one", () => {
  render(<SearchActivityPanel nowMs={NOW} active activity={activity({
    stage: "waiting_computer", updatedAt: iso(40),
    sentence: "Waiting for a computer: research runs only on computers you connect, and none is connected yet. Connect one in Research → Computers.",
  })} />);
  const panel = screen.getByRole("region", { name: "What this search is doing" });
  assert.match(panel.textContent ?? "", /Waiting for a computer\. Waiting for a computer: research runs only on computers you connect/);
  assert.match(panel.textContent ?? "", /Last update 40 s ago/);
  assert.match(panel.textContent ?? "", /no time estimate until 3 settings have finished/);
  assert.ok(!/left at that rate/.test(panel.textContent ?? ""), "no ETA");
  assert.equal(within(panel).getByRole("link", { name: "Your computers" }).getAttribute("href"), "/research?tab=computers");
  assert.ok(panel.querySelector("[data-activity-provisional]"), "ranks are provisional while it runs");
  cleanup();
});

test("running on your computer: which computer works, its fresh sample; an idle online computer is not 'working'", () => {
  render(<SearchActivityPanel nowMs={NOW} active activity={activity({
    stage: "running", sentence: 'Running 2 settings on your computer "Ada\'s Mac" (2). 5 settings of 20 tested, 13 waiting.',
    perMinute: 2.5, etaMs: 360_000, measuredOver: 5, retried: 1,
    computers: [mac({ working: 2, finished: 5 }), mac({ id: "d2", name: "Ada's laptop", working: 0, finished: 0 })],
  })} />);
  const panel = screen.getByRole("region", { name: "What this search is doing" });
  const text = panel.textContent ?? "";
  assert.match(text, /2\.5 settings\/min, measured over 5 · about 6 min left at that rate/);
  assert.match(text, /1 taken again after a computer was lost or stopped/);
  const busy = panel.querySelector('[data-activity-computer="Ada\'s Mac"]')!.textContent ?? "";
  assert.match(busy, /online · working on 2 settings of this search · finished 5 here/);
  assert.match(busy, /CPU 62 % of 10 cores · memory 6\.0 of 16 GB free · 2 of 2 lanes busy \(measured 5 s ago\)/);
  const idle = panel.querySelector('[data-activity-computer="Ada\'s laptop"]')!.textContent ?? "";
  assert.match(idle, /online · not working on this search/);
  assert.ok(!/working on \d/.test(idle));
  cleanup();
});

test("stale: a silent computer is marked, with what happens next; an offline one says when it was last seen", () => {
  render(<SearchActivityPanel nowMs={NOW} active activity={activity({
    stage: "running", sentence: "Running 1 setting on your computer \"Ada's Mac\" (1).", updatedAt: iso(31),
    stale: "No report from the computer for 31 s. If it stays silent for 60 s in all, its setting goes back to the queue for one of your computers.",
    computers: [mac({ working: 1, online: false, lastSeenAt: iso(120), reportedAt: iso(120) })],
  })} />);
  const panel = screen.getByRole("region", { name: "What this search is doing" });
  assert.match(panel.querySelector("[data-activity-stale]")!.textContent ?? "", /No report from the computer for 31 s/);
  const row = panel.querySelector('[data-activity-computer="Ada\'s Mac"]')!.textContent ?? "";
  assert.match(row, /offline, last seen 2 min ago/);
  assert.ok(!/CPU/.test(row), "an offline computer's old sample is not shown as current");
  cleanup();
});

test("interrupted and completed: the server's reason; a finished search has no estimate and no provisional note", () => {
  const reason = "Interrupted: the server or its worker stopped before any setting finished, so there is nothing to rank. Nothing was saved. Start the search again with the same inputs.";
  render(<SearchActivityPanel nowMs={NOW} active={false} activity={activity({ stage: "interrupted", sentence: reason })} />);
  let panel = screen.getByRole("region", { name: "What this search is doing" });
  assert.equal(panel.querySelector("[data-activity-stage]")!.getAttribute("data-activity-stage"), "interrupted");
  assert.match(panel.textContent ?? "", new RegExp(`Interrupted\\. ${reason.slice(0, 40)}`));
  cleanup();
  render(<SearchActivityPanel nowMs={NOW} active={false} activity={activity({
    stage: "completed", sentence: "Completed: 20 settings of 20 tested.", perMinute: 3.1, measuredOver: 20, elapsedMs: 420_000,
    computers: [mac({ finished: 20, online: false, lastSeenAt: iso(600) })],
  })} />);
  panel = screen.getByRole("region", { name: "What this search is doing" });
  const text = panel.textContent ?? "";
  assert.match(text, /Completed\. Completed: 20 settings of 20 tested\./);
  assert.match(text, /elapsed 7 min · 3\.1 settings\/min, measured over 20/);
  assert.ok(!/no time estimate|left at that rate/.test(text));
  assert.equal(panel.querySelector("[data-activity-provisional]"), null);
  assert.match(panel.querySelector('[data-activity-computer="Ada\'s Mac"]')!.textContent ?? "", /not working on this search · finished 20 here/);
  cleanup();
});

test("a server that runs research itself describes itself, measured", () => {
  render(<SearchActivityPanel nowMs={NOW} active activity={activity({ mode: "local", stage: "waiting_queue",
    sentence: "Waiting in the queue: runs ahead of it go first. 0 settings of 4 tested.",
    server: { lanes: 2, working: 1, sample: SAMPLE, sampledAt: iso(0) } })} />);
  const panel = screen.getByRole("region", { name: "What this search is doing" });
  assert.match(panel.querySelector("[data-activity-server]")!.textContent ?? "", /This server · working on 1 of 2 lanes · CPU 62 %/);
  assert.equal(within(panel).queryByRole("link", { name: "Your computers" }), null);
  cleanup();
});

test("a single run on a computer: stage, freshness, silence; interrupted says the server's reason", () => {
  const base = { status: "running", error: null, createdAt: iso(100), startedAt: iso(90) } as const;
  assert.equal(waitingNote({ ...base, computeDevice: "Ada's Mac", computeStage: "simulating", heartbeatAt: iso(4) } as never, NOW),
    'Running on your computer "Ada\'s Mac" · simulating · last report 4 s ago.');
  assert.equal(waitingNote({ ...base, computeDevice: "Ada's Mac", computeStage: "preparing", computeAttempts: 2, heartbeatAt: iso(2) } as never, NOW),
    'Running on your computer "Ada\'s Mac" · this server is preparing its price history · attempt 2 · last report 2 s ago.');
  assert.match(waitingNote({ ...base, computeDevice: "Ada's Mac", computeStage: "simulating", heartbeatAt: iso(25) } as never, NOW) ?? "",
    /No report from it for 25 s: if it stays silent for 60 s in all, the run goes back to the queue/);
  assert.match(waitingNote({ ...base, heartbeatAt: iso(45) } as never, NOW) ?? "", /No report from the worker running it for 45 s/);
  const lost = "Interrupted: the computers that took this run stopped reporting 3 times, so it was not tried again. Nothing was saved.";
  assert.equal(jobEnding({ status: "error", endReason: "interrupted", error: lost, createdAt: iso(100), startedAt: null } as never)?.headline, lost);
  assert.match(jobEnding({ status: "error", endReason: "interrupted", error: null, createdAt: iso(100), startedAt: null } as never)?.headline ?? "",
    /the worker running it stopped reporting/);
});

const jsonRes = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function computer(over: Partial<Computer>): Computer {
  return {
    id: "c1", name: "Ada's Mac", authorized: true, status: "active", createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2027-03-01T00:00:00.000Z", lastSeenAt: new Date().toISOString(), online: true, reportedAt: new Date().toISOString(),
    sample: SAMPLE, runner: "node v22.11.0 · darwin arm64", engineMatch: true, running: 1, finished: 12, lastFinishedAt: null, ...over,
  };
}

test("Research → Computers: online and offline computers, refused engine, a sample only when fresh", async () => {
  server.routes.set("GET /api/compute/devices", () => ({ mode: "devices", limit: 10, devices: [
    computer({}),
    computer({ id: "c2", name: "Old iMac", online: false, lastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      engineMatch: false, running: 0, finished: 0 }),
  ] }));
  render(<ComputersPanel />);
  await settle();
  const mine = document.querySelector('[data-computer="Ada\'s Mac"]')!;
  assert.match(mine.querySelector("[data-computer-status]")!.textContent ?? "", /^online$/);
  assert.match(mine.textContent ?? "", /running 1 now · 12 finished · engine matches · node v22\.11\.0 · darwin arm64/);
  assert.match(mine.querySelector("[data-computer-sample]")!.textContent ?? "", /CPU 62 % of 10 cores/);
  const old = document.querySelector('[data-computer="Old iMac"]')!;
  assert.match(old.querySelector("[data-computer-status]")!.textContent ?? "", /offline · last seen 3 h 0 min ago/);
  assert.match(old.textContent ?? "", /refused: it runs a different engine version than this site/);
  assert.equal(old.querySelector("[data-computer-sample]"), null);
  assert.match(document.querySelector("[data-computers-mode]")!.textContent ?? "", /This site does not run research itself/);
  cleanup();
});

test("connect: the server asks for the confirmation; the key is shown once with the exact setup and service steps", async () => {
  let listed: Computer[] = [];
  server.routes.set("GET /api/compute/devices", () => ({ mode: "devices", limit: 10, devices: listed }));
  const posts: Record<string, unknown>[] = [];
  server.routes.set("POST /api/compute/devices", (body) => {
    const b = body as Record<string, unknown>;
    posts.push(b);
    if (!b.credential) return jsonRes(400, { code: "step_up_required", method: "password", error: "Confirm it is you." });
    listed = [computer({ id: "new", name: "Studio Mac", online: false, lastSeenAt: null, reportedAt: null, sample: null, engineMatch: null, running: 0, finished: 0 })];
    return jsonRes(201, { device: { id: "new", name: "Studio Mac", createdAt: "2026-12-18T00:00:00.000Z", expiresAt: "2027-03-18T00:00:00.000Z" },
      token: "tsk_FIXTURE_KEY_NOT_REAL" });
  });
  render(<ComputersPanel />);
  await settle();
  assert.match(screen.getByText("No computer is connected.").textContent ?? "", /No computer/);
  fireEvent.change(screen.getByLabelText("Name of the computer"), { target: { value: "Studio Mac" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect a computer" }));
  await settle();
  const password = screen.getByLabelText("Your password, to confirm");
  assert.equal(document.querySelector('[role="alert"]'), null, "the first ask is not shown as an error");
  fireEvent.change(password, { target: { value: "hunter2 horse" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm and connect" }));
  await settle();
  assert.deepStrictEqual(posts.map((p) => p.credential ?? null), [null, { password: "hunter2 horse" }]);
  const done = document.querySelector("[data-computer-enrolled]")!;
  assert.match(done.textContent ?? "", /“Studio Mac” is ready\. Copy its key now — it is shown only once\./);
  assert.equal(screen.getByLabelText("Computer key").textContent, "tsk_FIXTURE_KEY_NOT_REAL");
  assert.match(screen.getByLabelText("Save the key").textContent ?? "", /umask 077; mkdir -p "\$HOME\/\.trading-scene" && pbpaste > "\$HOME\/\.trading-scene\/device-token"/);
  const origin = window.location.origin;
  assert.equal(screen.getByLabelText("Run it once").textContent,
    `TRADING_SCENE_URL=${origin} TRADING_SCENE_DEVICE_TOKEN_FILE="$HOME/.trading-scene/device-token" npm run compute-device`);
  assert.equal(screen.getByLabelText("Install as a service").textContent,
    `../scripts/compute-device-service.sh install --url ${origin} --token-file "$HOME/.trading-scene/device-token"`);
  assert.match(done.textContent ?? "", /Windows without WSL is not supported yet/);
  assert.match(document.querySelector('[data-computer="Studio Mac"]')!.textContent ?? "", /never connected yet/);
  fireEvent.click(screen.getByRole("button", { name: "Done — I saved the key" }));
  assert.equal(screen.queryByLabelText("Computer key"), null, "the key is gone once dismissed");
  assert.ok(!JSON.stringify(window.localStorage).includes("tsk_FIXTURE"), "never stored by the browser");
  cleanup();
});

test("disconnect asks first, then says what happened to the runs it held", async () => {
  let listed = [computer({})];
  server.routes.set("GET /api/compute/devices", () => ({ mode: "local", limit: 10, devices: listed }));
  server.routes.set("DELETE /api/compute/devices/c1", () => { listed = []; return { ok: true, released: 1 }; });
  render(<ComputersPanel />);
  await settle();
  assert.match(document.querySelector("[data-computers-mode]")!.textContent ?? "", /runs research on the computer it is installed on/);
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Ada's Mac" }));
  fireEvent.click(screen.getByRole("button", { name: "Disconnect now" }));
  await settle();
  assert.match(screen.getByRole("status").textContent ?? "", /Its key stops working at once; 1 run it held went back to the queue\./);
  assert.ok(screen.getByText("No computer is connected."));
  cleanup();
});
