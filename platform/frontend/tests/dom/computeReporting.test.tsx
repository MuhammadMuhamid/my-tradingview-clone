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
 *  - OWNER17:CMP-11: measured memory available, pressure and swap, with their
 *    age; "not reported" where a computer has no source; critical pressure
 *    says the computer takes no new work until it eases.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { SearchActivityPanel } from "@/components/research/SearchActivityPanel";
import { ComputersPanel, computerState, computerStatus } from "@/components/research/ComputersPanel";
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
  assert.match(panel.textContent ?? "", /^Waiting for a computer: research runs only on computers you connect/);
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
  // CMP-11: a computer that did not report memory pressure or swap (an older runner) says so.
  assert.match(busy, /CPU 62 % of 10 cores · memory 6\.0 of 16 GB free · memory pressure not reported · swap not reported · 2 of 2 lanes busy \(measured 5 s ago\)/);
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
  assert.ok((panel.textContent ?? "").startsWith(reason.slice(0, 40)), "the server's reason, said once");
  cleanup();
  render(<SearchActivityPanel nowMs={NOW} active={false} activity={activity({
    stage: "completed", sentence: "Completed: 20 settings of 20 tested.", perMinute: 3.1, measuredOver: 20, elapsedMs: 420_000,
    computers: [mac({ finished: 20, online: false, lastSeenAt: iso(600) })],
  })} />);
  panel = screen.getByRole("region", { name: "What this search is doing" });
  const text = panel.textContent ?? "";
  assert.match(text, /Completed: 20 settings of 20 tested\./);
  assert.doesNotMatch(text, /Completed\. Completed/, "the stage is said once");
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
  server.routes.set("GET /api/compute/devices", () => ({ mode: "devices", limit: 10, engine: "native:0123456789ab · pine:0123456789ab", devices: [
    computer({}),
    computer({ id: "c3", name: "Pine-old Mac", running: 0, pineMatch: false }),
    computer({ id: "c2", name: "Old iMac", online: false, lastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      engineMatch: false, running: 0, finished: 0 }),
  ] }));
  render(<ComputersPanel />);
  await settle();
  const mine = document.querySelector('[data-computer="Ada\'s Mac"]')!;
  assert.match(mine.querySelector("[data-computer-status]")!.textContent ?? "", /^busy · running 1$/);
  assert.equal(mine.querySelector("[data-computer-status]")!.getAttribute("data-computer-state"), "busy");
  assert.match(mine.textContent ?? "", /running 1 now · 12 finished · engine matches · node v22\.11\.0 · darwin arm64/);
  // R25 review: native engine matches, Pine does not — said, and "engine matches" is not.
  const pineOld = document.querySelector('[data-computer="Pine-old Mac"]')!;
  assert.match(pineOld.querySelector("[data-computer-pine-differs]")!.textContent ?? "", /Pine engine differs \(native runs only\)/);
  assert.doesNotMatch(pineOld.textContent ?? "", /engine matches/);
  assert.equal(pineOld.querySelector("[data-computer-status]")!.getAttribute("data-computer-state"), "idle");
  assert.match(mine.querySelector("[data-computer-sample]")!.textContent ?? "", /CPU 62 % of 10 cores/);
  const old = document.querySelector('[data-computer="Old iMac"]')!;
  // R25: a computer refused for its engine reads "incompatible", not merely offline.
  assert.match(old.querySelector("[data-computer-status]")!.textContent ?? "", /^incompatible — different engine version/);
  assert.equal(old.querySelector("[data-computer-status]")!.getAttribute("data-computer-state"), "incompatible");
  assert.match(old.textContent ?? "", /engine differs from this site's/);
  assert.equal(old.querySelector("[data-computer-sample]"), null);
  assert.match(document.querySelector("[data-computers-engine]")!.textContent ?? "", /Engine on this site: native:0123456789ab · pine:0123456789ab/);
  assert.match(document.querySelector("[data-computers-mode]")!.textContent ?? "", /This site does not run research itself/);
  // R22-05: hosted, recipes go to the account's own computers; no sentence says they run only on the installation computer.
  assert.match(document.querySelector("[data-computers-mode]")!.textContent ?? "", /Research recipes also run on your own connected computers/);
  assert.doesNotMatch(document.querySelector("[data-computers-panel]")!.textContent ?? "", /installation computer|installed on/);
  cleanup();
});

test("R25 computer states: busy, idle, incompatible, offline, never, disconnected, expired, signed out", () => {
  const now = Date.now();
  const cases: Array<[Partial<Computer>, string, RegExp]> = [
    [{}, "busy", /^busy · running 1$/],
    [{ running: 0 }, "idle", /^idle · online, waiting for research$/],
    [{ engineMatch: false, online: true, running: 0 }, "incompatible", /^incompatible/],
    [{ online: false, running: 0, lastSeenAt: new Date(now - 120_000).toISOString() }, "offline", /^offline · last seen 2 min/],
    [{ online: false, running: 0, lastSeenAt: null, engineMatch: null }, "never", /^never connected yet$/],
    [{ status: "disconnected", authorized: false, online: false }, "disconnected", /^disconnected$/],
    [{ status: "expired", authorized: false, online: false }, "expired", /^key expired/],
    [{ status: "ended", authorized: false, online: false }, "ended", /signed out everywhere/],
  ];
  for (const [over, state, words] of cases) {
    assert.equal(computerState(computer(over)), state, JSON.stringify(over));
    assert.match(computerStatus(computer(over), now), words, state);
  }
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
  // R22-05: local installation, recipes stay on the installation computer — said only in this mode.
  assert.match(document.querySelector("[data-computers-mode]")!.textContent ?? "", /research recipes run on the installation computer\./);
  assert.doesNotMatch(document.querySelector("[data-computers-mode]")!.textContent ?? "", /your own connected computers/);
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Ada's Mac" }));
  fireEvent.click(screen.getByRole("button", { name: "Disconnect now" }));
  await settle();
  assert.match(screen.getByRole("status").textContent ?? "", /Its key stops working at once; 1 run it held went back to the queue\./);
  assert.ok(screen.getByText("No computer is connected."));
  cleanup();
});

// ── OWNER17:CMP-11: memory pressure, available memory and swap ────────────────
const MAC_SAMPLE = { ...SAMPLE, memAvailableMb: 9503, swapTotalMb: 2048, swapUsedMb: 667, memPressure: "normal" as const,
  memPressureFrom: "macos" as const };

test("CMP-11: measured memory available, pressure and swap on a search's computers and on a local server", () => {
  render(<SearchActivityPanel nowMs={NOW} active activity={activity({ stage: "running", sentence: "Running.",
    computers: [mac({ working: 1, sample: MAC_SAMPLE }),
      mac({ id: "d3", name: "Linux box", working: 1, sample: { ...SAMPLE, memAvailableMb: 20000, memTotalMb: 32000, swapTotalMb: 0,
        swapUsedMb: 0, memPressure: "critical", memPressureFrom: "linux-psi", memStallPct: 71.25 } })] })} />);
  const panel = screen.getByRole("region", { name: "What this search is doing" });
  const macRow = panel.querySelector('[data-activity-computer="Ada\'s Mac"]')!;
  assert.match(macRow.textContent ?? "", /memory 9\.3 of 16 GB available · memory pressure normal · swap 0\.7 of 2\.0 GB used · 2 of 2 lanes busy \(measured 5 s ago\)/);
  assert.equal(macRow.getAttribute("title"), "Memory pressure: the macOS kernel's own level");
  assert.ok(!/taking no new/.test(macRow.textContent ?? ""));
  const linux = panel.querySelector('[data-activity-computer="Linux box"]')!;
  assert.match(linux.textContent ?? "", /memory 20 of 31 GB available · memory pressure critical · no swap/);
  assert.match(linux.textContent ?? "", /taking no new settings until its memory pressure eases/);
  assert.match(linux.getAttribute("title") ?? "", /Linux pressure-stall information \(tasks waited for memory 71\.25 % of the last 10 s\)/);
  cleanup();
  render(<SearchActivityPanel nowMs={NOW} active activity={activity({ mode: "local", stage: "running", sentence: "Running.",
    server: { lanes: 2, working: 1, sample: MAC_SAMPLE, sampledAt: iso(0) } })} />);
  const here = screen.getByRole("region", { name: "What this search is doing" }).querySelector("[data-activity-server]")!;
  assert.match(here.textContent ?? "", /This server · working on 1 of 2 lanes · CPU 62 % of 10 cores · memory 9\.3 of 16 GB available · memory pressure normal · swap 0\.7 of 2\.0 GB used/);
  cleanup();
});

test("CMP-11: Research → Computers shows pressure, available and swap with their age; critical says it takes no new runs", async () => {
  server.routes.set("GET /api/compute/devices", () => ({ mode: "devices", limit: 10, devices: [
    computer({ sample: { ...MAC_SAMPLE, memPressure: "critical" } }),
    computer({ id: "c3", name: "Windows PC", sample: SAMPLE }),
  ] }));
  render(<ComputersPanel />);
  await settle();
  const mine = document.querySelector('[data-computer="Ada\'s Mac"] [data-computer-sample]')!;
  assert.match(mine.textContent ?? "", /memory 9\.3 of 16 GB available · memory pressure critical · swap 0\.7 of 2\.0 GB used · 2 of 2 lanes busy · measured \d+ s ago · taking no new runs until its memory pressure eases/);
  const pc = document.querySelector('[data-computer="Windows PC"] [data-computer-sample]')!;
  assert.match(pc.textContent ?? "", /memory 6\.0 of 16 GB free · memory pressure not reported · swap not reported/);
  assert.ok(!/taking no new/.test(pc.textContent ?? ""));
  cleanup();
});
