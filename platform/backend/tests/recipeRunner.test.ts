/**
 * OWNER17:D1 review fixes — the runner's recipe lane (`compute/recipeRunner.ts`)
 * against a stand-in Research controller (loopback HTTP, the paths the real
 * one serves) and a stand-in Platform (the lane's `call`). No database, no engine.
 *
 *  - HIGH-1: told "reattached" (this computer follows the run under a newer
 *    attempt), the lane lets go and never stops the run on its Research service;
 *  - MEDIUM-2: it keeps beating while it reads the results and uploads them;
 *  - LOW-1: it forwards only the allowed request fields, output scope "run";
 *  - LOW-2: a Stop the Research service refused is asked again.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { localRequest, runRecipeLane, type RecipeJob } from "../src/compute/recipeRunner";

const BACKEND = path.resolve(__dirname, "..");
const HASHES = Object.fromEntries(Object.entries({
  backtester: "src/engine/backtester.ts", canonicalMultiAssetBacktester: "src/engine/canonicalMultiAssetBacktester.ts",
  corrections: "src/engine/corrections.ts", gaDriver: "src/optimizer/gaDriver.ts",
}).map(([k, rel]) => [k, createHash("sha256").update(readFileSync(path.join(BACKEND, rel))).digest("hex")]));
const ID = "bt-20261219T120000Z-0000000000aa";
const JOB: RecipeJob = {
  id: ID, attemptId: "00000000-0000-4000-8000-000000000001", kind: "search", treeId: "t1", requestSha256: "f".repeat(64),
  request: { name: "Optimize", tree: "t1", symbols: ["BTCUSDT"], evaluationBudget: 50, outputScope: "run", workers: "maximum" },
};

test("LOW-1: only the allowed fields reach the Research service, always for the run's own output", () => {
  const sneaky = { ...JOB, request: { ...JOB.request, outputScope: "tree", shariahMode: "off", parentCandidateRef: "x" } } as unknown as RecipeJob;
  assert.deepStrictEqual(localRequest(sneaky, 4),
    { name: "Optimize", tree: "t1", symbols: ["BTCUSDT"], outputScope: "run", runId: ID, evaluationBudget: 50, workers: 4 });
  assert.equal(localRequest({ ...JOB, id: "../../etc" }, undefined), null);
  assert.equal(localRequest({ ...JOB, request: { ...JOB.request, tree: "other" } }, undefined), null, "tree must be the job's");
});

type Scenario = {
  beat: (n: number) => { status: number; json?: unknown }; stopFailures?: number; artifactDelayMs?: number;
  /** Status reads from this poll on fail (500), for `silentPolls` reads (Infinity: for good). */
  silentFrom?: number; silentPolls?: number; serviceSilentMs?: number; job?: RecipeJob;
};

async function lane(sc: Scenario) {
  const seen: { method: string; path: string; body: unknown; at: number }[] = [];
  let state = "absent";
  let polls = 0;
  let stopFailures = sc.stopFailures ?? 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const p = req.url!;
      seen.push({ method: req.method!, path: p, body, at: Date.now() });
      const send = (status: number, payload: unknown, delay = 0) => setTimeout(() => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload));
      }, delay);
      if (p === "/health") return send(200, { ok: true });
      if (p === "/api/catalog") return send(200, { trees: [{ id: "t1", kind: "search", strategy: "s", timeframe: "1h", label: "T" }],
        resourceProfiles: { low: 1, balanced: 2, maximum: 4 } });
      if (p === "/api/preflight") return send(200, { ok: true, preview: { provenance: { engine: { fileHashes: HASHES } } } });
      if (p === "/api/runs" && req.method === "POST") { state = "created"; return send(201, {}); }
      if (p === `/api/runs/${ID}/start`) { state = "running"; return send(200, {}); }
      if (p === `/api/runs/${ID}/stop`) {
        if (stopFailures > 0) { stopFailures -= 1; return send(500, { error: "busy" }); }
        state = "stopped"; return send(200, { state });
      }
      if (p === `/api/runs/${ID}/status`) {
        if (state === "absent") return send(404, { error: "run or experiment not found" });
        if (state === "running" && sc.silentFrom !== undefined && polls + 1 >= sc.silentFrom
          && polls + 1 < sc.silentFrom + (sc.silentPolls ?? Infinity)) { polls += 1; return send(500, { error: "down" }); }
        if (state === "running" && ++polls > 4 && sc.beat(0).status === 200) state = "completed";
        return send(200, { state, progress: { completed: polls, total: 10 } });
      }
      if (p === `/api/runs/${ID}/manifest`) return send(200, { tree: { id: "t1" }, effectiveConfiguration: { output: { scope: "run" } },
        provenance: { engine: { fileHashes: HASHES, fingerprint: "a".repeat(64) } } });
      if (p === `/api/runs/${ID}/artifacts`) return send(200, { artifacts: [1, 2, 3].map((i) => ({ relativeToRun: `artifacts/output/best/S${i}.json` })) });
      if (p.startsWith(`/api/runs/${ID}/artifact?`)) return send(200, { format: "json", content: { score: 1 } }, sc.artifactDelayMs ?? 0);
      return send(404, { error: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const calls: { path: string; body: Record<string, unknown>; at: number }[] = [];
  const stopping = new AbortController();
  let claimed = false;
  let beats = 0;
  const done = runRecipeLane({
    controller: { url }, pollMs: 20, heartbeatMs: 30, stopping: stopping.signal, log: () => {},
    ...(sc.serviceSilentMs !== undefined ? { serviceSilentMs: sc.serviceSilentMs } : {}),
    engine: () => ({ code: "x" }), report: () => ({}), isFatal: () => false,
    call: async (p, body) => {
      calls.push({ path: p, body: body as Record<string, unknown>, at: Date.now() });
      if (p === "/api/compute/claim") {
        if (claimed) { stopping.abort(); return { status: 200, json: { recipe: null } }; }
        claimed = true;
        return { status: 200, json: { recipe: sc.job ?? JOB } };
      }
      if (p.endsWith("/heartbeat")) return sc.beat(++beats) as { status: number; json: unknown };
      if (p.endsWith("/result")) return { status: 200, json: { outcome: "accepted" } };
      return { status: 200, json: {} };
    },
  });
  await done;
  server.close();
  return { seen, calls };
}

test("HIGH-1: told 'reattached', the lane lets go and never stops the run on its Research service", async () => {
  const { seen, calls } = await lane({ beat: (n) => (n >= 2 ? { status: 409, json: { stop: "reattached" } } : { status: 200 }) });
  assert.ok(seen.some((r) => r.path === "/api/runs" && r.method === "POST"), "created there");
  assert.equal(seen.filter((r) => /\/(stop|dequeue)$/.test(r.path)).length, 0, "never stopped there");
  assert.equal(calls.filter((c) => c.path.endsWith("/result")).length, 0, "the newer attempt sends the results");
  const created = seen.find((r) => r.path === "/api/runs" && r.method === "POST")!.body as Record<string, unknown>;
  assert.deepStrictEqual(created, { name: "Optimize", tree: "t1", symbols: ["BTCUSDT"], outputScope: "run", runId: ID,
    evaluationBudget: 50, workers: 4 }, "the profile resolved on this computer (Maximum = 4)");
});

test("HIGH-1: a run another computer took (or nobody holds) is stopped here", async () => {
  const { seen } = await lane({ beat: (n) => (n >= 2 ? { status: 409, json: { stop: "replaced" } } : { status: 200 }) });
  assert.equal(seen.filter((r) => r.path === `/api/runs/${ID}/stop`).length, 1);
});

test("MEDIUM-2: the lane keeps beating while it reads the results and uploads them", async () => {
  const { seen, calls } = await lane({ beat: () => ({ status: 200 }), artifactDelayMs: 120 });
  const firstRead = seen.find((r) => r.path.startsWith(`/api/runs/${ID}/artifact?`))!.at;
  const uploaded = calls.find((c) => c.path.endsWith("/result"))!;
  const during = calls.filter((c) => c.path.endsWith("/heartbeat") && c.at > firstRead && c.at < uploaded.at);
  assert.ok(during.length >= 3, `beats while reading 3 slow files: ${during.length}`);
  assert.equal((uploaded.body.outcome as { state: string; files: string[] }).state, "completed");
  assert.equal((uploaded.body.outcome as { files: string[] }).files.length, 3);
});

test("LOW-2: a Stop the Research service refused is asked again until it is accepted", async () => {
  const { seen, calls } = await lane({ beat: (n) => (n >= 2 ? { status: 409, json: { stop: "cancelled" } } : { status: 200 }), stopFailures: 2 });
  assert.equal(seen.filter((r) => r.path === `/api/runs/${ID}/stop`).length, 3, "two refusals, then accepted");
  const uploaded = calls.find((c) => c.path.endsWith("/result"))!;
  assert.equal((uploaded.body.outcome as { state: string }).state, "stopped", "what it wrote is sent as stopped");
});

test("recheck MEDIUM-4: a Research service that stops answering ends the run in words, and its beats stop", async () => {
  const { calls } = await lane({ beat: () => ({ status: 200 }), silentFrom: 2, serviceSilentMs: 150 });
  const result = calls.find((c) => c.path.endsWith("/result"));
  assert.ok(result, "the run is reported, not left 'running'");
  assert.equal((result!.body.outcome as { kind: string }).kind, "error");
  assert.match((result!.body.outcome as { message: string }).message, /Research service stopped answering/);
  assert.equal(calls.filter((c) => c.path.endsWith("/heartbeat") && c.at > result!.at).length, 0, "no beat after it is reported");
});

test("recheck MEDIUM-4: a service that answers again before the limit carries on as normal", async () => {
  const { calls } = await lane({ beat: () => ({ status: 200 }), silentFrom: 2, silentPolls: 2, serviceSilentMs: 2_000 });
  const result = calls.find((c) => c.path.endsWith("/result"))!;
  assert.deepStrictEqual([(result.body.outcome as { kind: string }).kind, (result.body.outcome as { state: string }).state], ["ok", "completed"]);
});

test("recheck LOW: a job the runner refuses as malformed is reported in words; nothing reaches the Research service", async () => {
  const bad = { ...JOB, request: { ...JOB.request, tree: "someone-elses" } } as RecipeJob;
  const { calls, seen } = await lane({ beat: () => ({ status: 200 }), job: bad });
  const result = calls.find((c) => c.path.endsWith("/result"))!;
  assert.match((result.body.outcome as { message: string }).message, /runner refused the recipe/);
  assert.equal(seen.filter((r) => r.path.startsWith("/api/runs") || r.path === "/api/preflight").length, 0);
});
