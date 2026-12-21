/**
 * OWNER17:D1 — the compute runner's recipe lane, on one of the account's own
 * computers. It drives THIS computer's own Research service (the loopback
 * controller, `python3 -m backtester`) the way the Research gateway drives
 * the one beside a local install (`research/controllerClient.ts`).
 *
 * One recipe at a time, apart from the backtest lanes. While this computer's
 * Research service answers, the lane asks the Platform for a recipe run
 * (`POST /api/compute/claim` with `recipes: true`), naming the recipes the
 * service offers (sent when they change). For a run it takes it:
 *  - creates it on the Research service under the id the Platform chose —
 *    or, when that service already has it (this runner restarted), reattaches
 *    to it instead of creating it twice;
 *  - before anything runs, checks that the service runs the same Platform
 *    engine files as this runner (whose engine the Platform checked at the
 *    claim); a difference ends the run in words;
 *  - beats with the service's measured progress; Stop on the site stops the
 *    run there (what it wrote is kept); a lost run is stopped there too;
 *  - when it ends, reads the run's own output through the service's
 *    path-checked artifact routes and sends it, with the service's own
 *    provenance, for the Platform to keep.
 * When this runner is stopped the run keeps going in the Research service:
 * the attempt is handed back and the next start of this runner reattaches.
 *
 * It sends nothing but what the Research service wrote for this run, and runs
 * nothing itself: no command, script or executable comes from the Platform,
 * and it holds no exchange key.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ControllerRefused, Unavailable, controller, type ControllerAt } from "../research/controllerClient";
import { allResultFiles, MAX_RESULT_FILES, type ArtifactPreview, type ArtifactRecord } from "../research/recipeResults";

/** A recipe run as the Platform hands it over (`compute/recipeJobs.ts` ClaimedRecipe). */
export interface RecipeJob {
  id: string; attemptId: string; kind: string; treeId: string; requestSha256: string;
  request: {
    name: string; tree: string; symbols: string[]; outputScope: "run"; evaluationBudget?: number;
    workers?: number | "low" | "balanced" | "maximum"; algorithmOptions?: Record<string, unknown>; parentRunId?: string;
  };
}

export interface RecipeLaneDeps {
  /** POST to the Platform; throws on an unreachable Platform; `isFatal(e)` when this computer's key was refused. */
  call: (path: string, body: unknown, timeoutMs?: number) => Promise<{ status: number; json: unknown }>;
  isFatal: (e: unknown) => boolean;
  engine: () => unknown;
  report: () => unknown;
  stopping: AbortSignal;
  log: (event: string, fields?: Record<string, unknown>) => void;
  controller?: ControllerAt;
  pollMs?: number;
  heartbeatMs?: number;
  uploadPatienceMs?: number;
  /** Review MEDIUM-4 (tests): how long the Research service may stop answering before the run is ended in words. */
  serviceSilentMs?: number;
}

const FINAL = new Set(["completed", "stopped", "failed"]);
const RUN_ID = /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const TREE_ID = /^[a-z0-9][a-z0-9_-]{0,79}$/;
/**
 * Review MEDIUM-4: how long this computer's Research service may go without
 * answering a status read while it runs a recipe. Past it, the runner stops
 * beating for the run and reports, in words, that the service stopped
 * answering (the run ends rather than showing "running" for ever). A read
 * that succeeds before then carries on as normal.
 */
export const RESEARCH_SILENT_LIMIT_MS = 150_000;
export const researchSilentMessage = (ms: number): string =>
  `This computer's Research service stopped answering for ${Math.round(ms / 60_000 * 10) / 10} minutes while it ran this recipe, `
  + "so it was ended here. Anything it wrote stays in that service's own records. Restart the Research service, then run the recipe again.";
/** Review LOW-2: how many times a Stop is asked of the Research service before the runner stops asking. */
const STOP_TRIES = 20;

/**
 * Review LOW-1: what this runner forwards to its own Research service — only
 * the fields the Platform may ask for, re-checked here (a misbehaving site
 * cannot ask for the installation's leaderboards or any other request field):
 * output scope is always "run". Null when the job is not one this runner takes.
 */
export function localRequest(job: RecipeJob, workers: number | undefined): Record<string, unknown> | null {
  const r = (job.request ?? {}) as Record<string, unknown>;
  if (typeof job.id !== "string" || !RUN_ID.test(job.id) || typeof job.treeId !== "string" || !TREE_ID.test(job.treeId)
    || r.tree !== job.treeId || typeof r.name !== "string" || r.name.length === 0 || r.name.length > 200
    || !Array.isArray(r.symbols) || r.symbols.length === 0 || r.symbols.length > 500
    || !r.symbols.every((x) => typeof x === "string" && /^[A-Za-z0-9._:-]{1,120}$/.test(x))) return null;
  const out: Record<string, unknown> = { name: r.name, tree: job.treeId, symbols: r.symbols, outputScope: "run", runId: job.id };
  if (Number.isInteger(r.evaluationBudget) && (r.evaluationBudget as number) >= 1) out.evaluationBudget = r.evaluationBudget;
  if (workers !== undefined) out.workers = workers;
  const o = (r.algorithmOptions && typeof r.algorithmOptions === "object" ? r.algorithmOptions : null) as Record<string, unknown> | null;
  if (o) {
    const folds = Array.isArray(o.folds) ? o.folds.filter((f) => typeof f === "string" && f.length > 0 && f.length <= 80).slice(0, 100) : null;
    const topN = Number.isInteger(o.topN) && (o.topN as number) >= 1 ? o.topN : null;
    if (folds || topN !== null) out.algorithmOptions = { ...(folds ? { folds } : {}), ...(topN !== null ? { topN } : {}) };
  }
  if (typeof r.parentRunId === "string" && RUN_ID.test(r.parentRunId)) out.parentRunId = r.parentRunId;
  return out;
}
/** What one result upload may carry, below the Platform's 32 MB body limit. */
const UPLOAD_BUDGET = 24 * 1024 * 1024;
/** Send the catalog at least this often even when it did not change (the Platform keeps the latest). */
const CATALOG_EVERY_MS = 10 * 60_000;

/** The Research service's engine files, relative to this runner's Platform backend (research `contract._engine_facts`). */
const ENGINE_FILES: Record<string, string> = {
  backtester: "src/engine/backtester.ts",
  canonicalMultiAssetBacktester: "src/engine/canonicalMultiAssetBacktester.ts",
  corrections: "src/engine/corrections.ts",
  gaDriver: "src/optimizer/gaDriver.ts",
};
const BACKEND = path.resolve(__dirname, "..", "..");

/** Which engine files the Research service ran that differ from this runner's own (empty: the same). */
export function engineFilesDiffer(stated: unknown, backend = BACKEND): string[] {
  const hashes = (stated && typeof stated === "object" ? stated : {}) as Record<string, unknown>;
  return Object.entries(ENGINE_FILES).filter(([name, rel]) => {
    let own: string | null = null;
    try { own = createHash("sha256").update(readFileSync(path.join(backend, rel))).digest("hex"); } catch { own = null; }
    return (hashes[name] ?? null) !== own;
  }).map(([name]) => name);
}

/** The controller URL must be this computer's own (the Research service binds loopback only). */
export function loopbackOnly(url: string): boolean {
  try { return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(url).hostname); } catch { return false; }
}

/** The catalog fields the Platform reads (it checks them again): the rest of the service's catalog stays here. */
export function catalogForPlatform(catalog: { trees?: unknown[] }): { trees: Record<string, unknown>[] } {
  const keep = ["id", "strategy", "timeframe", "kind", "status", "label", "note", "universe", "defaultEvaluationBudget", "origin",
    "defaultWorkers", "algorithmOptions", "configuredDateWindow", "sourceTree", "outputScopes"];
  return {
    trees: (catalog.trees ?? []).filter((t): t is Record<string, unknown> => !!t && typeof t === "object"
      && ["search", "walk-forward", "holdout", "replay"].includes((t as { kind?: string }).kind ?? ""))
      .map((t) => {
        const out: Record<string, unknown> = Object.fromEntries(keep.filter((k) => k in t).map((k) => [k, t[k]]));
        const locked = (t.lockedConfig ?? {}) as Record<string, unknown>;
        out.lockedConfig = { initialCapital: locked.initialCapital, commissionPct: locked.commissionPct, slippageTicks: locked.slippageTicks };
        return out;
      }),
  };
}

/** A worker share named on the site, as this computer's own Research service counts it (never above its Maximum). */
export function resolveWorkers(requested: RecipeJob["request"]["workers"], catalog: { resourceProfiles?: Record<string, number> }):
  number | undefined {
  const p = catalog.resourceProfiles ?? {};
  const max = typeof p.maximum === "number" && p.maximum >= 1 ? p.maximum : null;
  if (requested === undefined || max === null) return undefined;
  const wanted = typeof requested === "number" ? requested : p[requested];
  return typeof wanted === "number" && wanted >= 1 ? Math.min(wanted, max) : undefined;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

export async function runRecipeLane(deps: RecipeLaneDeps): Promise<void> {
  const at = deps.controller ?? { url: process.env.RESEARCH_CONTROLLER_URL?.trim() || "http://127.0.0.1:8765",
    token: process.env.RESEARCH_CONTROLLER_TOKEN?.trim() };
  const pollMs = deps.pollMs ?? 5_000;
  const heartbeatMs = deps.heartbeatMs ?? 5_000;
  const { log, stopping } = deps;
  if (!loopbackOnly(at.url)) {
    log("recipes not taken: RESEARCH_CONTROLLER_URL is not this computer's own address", { url: at.url });
    return;
  }
  const ctl = <T>(p: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}) => controller<T>(p, init, at);
  let catalog: { trees?: unknown[]; resourceProfiles?: Record<string, number> } | null = null;
  let catalogAt = 0;
  let sentHash = "";
  let sentAt = 0;
  let serviceDown = false;

  while (!stopping.aborted) {
    try {
      // This computer's own Research service: recipes are asked for only while it answers.
      if (!catalog || Date.now() - catalogAt > CATALOG_EVERY_MS / 2) {
        catalog = await ctl("/api/catalog", { timeoutMs: 30_000 });
        catalogAt = Date.now();
      } else {
        await ctl("/health");
      }
      if (serviceDown) { log("Research service on this computer answers again: taking recipes"); serviceDown = false; }
    } catch (e) {
      if (!serviceDown) log("no Research service answers on this computer: recipes are not taken", { error: (e as Error).message });
      serviceDown = true;
      catalog = null;
      await sleep(pollMs * 3, stopping);
      continue;
    }
    const cat = catalog;
    if (!cat) continue;
    try {
      const forPlatform = catalogForPlatform(cat);
      const hash = createHash("sha256").update(JSON.stringify(forPlatform)).digest("hex");
      const send = hash !== sentHash || Date.now() - sentAt > CATALOG_EVERY_MS;
      const res = await deps.call("/api/compute/claim", { engine: deps.engine(), report: deps.report(), recipes: true,
        ...(send ? { recipeCatalog: forPlatform } : {}) }, 60_000);
      if (res.status === 200 && send) { sentHash = hash; sentAt = Date.now(); }
      // 409: the Platform refused this computer's engine — the backtest lanes say so and stop the runner.
      if (res.status !== 200) { await sleep(pollMs, stopping); continue; }
      const job = (res.json as { recipe?: RecipeJob | null } | null)?.recipe ?? null;
      if (!job) { await sleep(pollMs, stopping); continue; }
      await follow(job, cat);
    } catch (e) {
      if (deps.isFatal(e)) throw e;
      await sleep(pollMs, stopping);
    }
  }

  /** Create (or reattach to) the run on this computer's Research service, follow it, and send what it wrote. */
  async function follow(job: RecipeJob, cat: NonNullable<typeof catalog>): Promise<void> {
    const request = localRequest(job, resolveWorkers(job.request?.workers, cat));
    if (!request) {
      // Not a job this runner takes: nothing is sent to the Research service. With a well-formed id it ends in words
      // (recheck LOW); with a malformed id nothing can be addressed, and its lease returns it.
      log("recipe refused by this runner: malformed run id or request", { runId: String(job.id).slice(0, 60) });
      if (typeof job.id === "string" && RUN_ID.test(job.id)) {
        await upload({ kind: "error", message: "This computer's runner refused the recipe: its request was not one a recipe may make." });
      }
      return;
    }
    log("recipe claimed", { runId: job.id, attemptId: job.attemptId, kind: job.kind, tree: job.treeId });
    let stopAsked = false;
    let stopTries = 0;
    let lastProgress: Record<string, unknown> | null = null;
    /**
     * One beat with the service's progress. Its answer: null (go on), "cancelled"
     * (Stop on the site), "reattached" (this computer follows it under a newer
     * attempt: let go, never stop it), or a reason the run is no longer this
     * computer's (stop it here). Unreachable Platform: null (the lease decides).
     */
    const beatOnce = async (progress: Record<string, unknown> | null): Promise<string | null> => {
      try {
        const res = await deps.call(`/api/compute/recipes/${job.id}/heartbeat`,
          { attemptId: job.attemptId, report: deps.report(), progress }, 15_000);
        return res.status === 404 ? "not_found" : res.status === 409 ? (res.json as { stop?: string } | null)?.stop ?? "finished" : null;
      } catch (e) {
        if (deps.isFatal(e)) throw e;
        return null;
      }
    };
    const fail = (message: string) => upload({ kind: "error", message });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untrusted JSON; every field is checked at runtime before use
    let manifest: Record<string, any>;
    try {
      let status: { state: string } | null = null;
      try { status = await ctl(`/api/runs/${job.id}/status`); } catch (e) { if (!(e instanceof ControllerRefused && e.status === 404)) throw e; }
      if (status === null) {
        type Preflight = { ok: boolean; errors?: string[]; preview?: { provenance?: { engine?: { fileHashes?: unknown } } } };
        const pre = await ctl<Preflight>("/api/preflight", { method: "POST", body: request, timeoutMs: 60_000 })
          .catch((e: Error): Preflight => {
            if (e instanceof ControllerRefused) return { ok: false, errors: [e.message] };
            throw e;
          });
        if (!pre.ok) return await fail(`This computer's Research service refused the recipe: ${(pre.errors ?? []).join("; ").slice(0, 400)}`);
        const differ = engineFilesDiffer(pre.preview?.provenance?.engine?.fileHashes);
        if (differ.length > 0) return await engineDiffers(differ);
        await ctl("/api/runs", { method: "POST", body: request, timeoutMs: 60_000 });
        await startHere(job.id);
        log("recipe created on this computer's Research service", { runId: job.id });
      } else {
        log("recipe already on this computer's Research service: reattached", { runId: job.id, state: status.state });
      }
      manifest = await ctl(`/api/runs/${job.id}/manifest`, { timeoutMs: 15_000 });
      // An existing run under this id must be the one asked for (never another run's results).
      if (manifest.tree?.id !== job.treeId || manifest.effectiveConfiguration?.output?.scope !== "run") {
        return await fail("This computer's Research service has a different run under this run's id, so nothing was taken from it.");
      }
      const differ = engineFilesDiffer(manifest.provenance?.engine?.fileHashes);
      if (differ.length > 0) return await engineDiffers(differ);
      if (status?.state === "created") await startHere(job.id);
    } catch (e) {
      if (e instanceof Unavailable) { await handBack(job); return; }
      return await fail(`This computer's Research service could not create the recipe: ${(e as Error).message.slice(0, 300)}`);
    }
    const silentLimit = deps.serviceSilentMs ?? RESEARCH_SILENT_LIMIT_MS;
    let silentSince: number | null = null;
    for (;;) {
      if (stopping.aborted) { await handBack(job); return; }
      let st: { state: string; progress?: { completed?: number | null; total?: number | null }; current?: { symbol?: string | null; fold?: string | null } } | null = null;
      try { st = await ctl(`/api/runs/${job.id}/status`); } catch { st = null; } // the service may be restarting; its recovery decides
      // Review MEDIUM-4: a service that stays silent past the limit ends the run in words (no more beats for it).
      if (st) silentSince = null;
      else if (silentSince === null) silentSince = Date.now();
      else if (Date.now() - silentSince > silentLimit) {
        log("Research service stopped answering: ending the recipe in words", { runId: job.id, silentMs: Date.now() - silentSince });
        await upload({ kind: "error", message: researchSilentMessage(Date.now() - silentSince) });
        return;
      }
      if (st && FINAL.has(st.state)) break;
      let stop: string | null;
      try {
        if (st) lastProgress = { state: st.state, completed: st.progress?.completed ?? null, total: st.progress?.total ?? null,
          symbol: st.current?.symbol ?? null, fold: st.current?.fold ?? null };
        stop = await beatOnce(st ? lastProgress : null);
      } catch (e) { await stopHere(job.id); throw e; }
      if (stop === "cancelled") {
        // Review LOW-2: asked again on later beats until the Research service accepts it (bounded).
        if (!stopAsked && stopTries < STOP_TRIES) {
          stopTries += 1;
          if (stopTries === 1) log("Stop asked on the site: stopping the recipe here; what it wrote is kept", { runId: job.id });
          stopAsked = await ctl(`/api/runs/${job.id}/stop`, { method: "POST", body: { reason: "stopped-from-platform" }, timeoutMs: 15_000 })
            .then(() => true, () => false);
        }
      } else if (stop === "reattached") {
        // Review HIGH-1: this computer took the run again under a newer attempt, which follows it: let go, never stop it.
        log("recipe followed under a newer attempt of this computer: letting go here", { runId: job.id });
        return;
      } else if (stop) {
        log("recipe no longer this computer's: stopping it here", { runId: job.id, why: stop });
        await stopHere(job.id);
        return;
      }
      await sleep(heartbeatMs, stopping);
    }
    // The run ended here: what it wrote, read through the service's own path-checked routes.
    // Review MEDIUM-2: the lease is kept by a beat on a timer until the upload is answered.
    const keepLease = setInterval(() => { void beatOnce(lastProgress).catch(() => undefined); }, heartbeatMs);
    try {
      await finish();
    } finally {
      clearInterval(keepLease);
    }

    async function finish(): Promise<void> {
    let outcome: Record<string, unknown>;
    try {
      const final = await ctl<{ state: string }>(`/api/runs/${job.id}/status`);
      const { artifacts } = await ctl<{ artifacts: ArtifactRecord[] }>(`/api/runs/${job.id}/artifacts`, { timeoutMs: 30_000 });
      const all = allResultFiles(job.kind, Array.isArray(artifacts) ? artifacts : []);
      const files: string[] = [];
      const previews: Record<string, ArtifactPreview> = {};
      let bytes = 0;
      for (const p of all.slice(0, MAX_RESULT_FILES)) {
        const preview = await ctl<ArtifactPreview>(`/api/runs/${job.id}/artifact?scope=run&path=${encodeURIComponent(p)}`,
          { timeoutMs: 30_000 }).catch(() => null);
        const size = preview ? JSON.stringify(preview).length : 0;
        if (bytes + size > UPLOAD_BUDGET) break;
        files.push(p);
        if (preview) { previews[p] = preview; bytes += size; }
      }
      const prov = manifest.provenance ?? {};
      outcome = { kind: "ok", state: final.state, files, totalFiles: all.length, previews, research: {
        research: { commit: prov.research?.commit ?? null, dirty: prov.research?.dirty ?? null },
        platform: { commit: prov.platform?.commit ?? null, dirty: prov.platform?.dirty ?? null },
        engineFingerprint: prov.engine?.fingerprint ?? null, controllerFingerprint: prov.controller?.fingerprint ?? null,
        engineFilesMatchRunner: true,
      } };
    } catch (e) {
      if (e instanceof Unavailable) { await handBack(job); return; }
      outcome = { kind: "error", message: `The recipe ended, but its results could not be read here: ${(e as Error).message.slice(0, 300)}` };
    }
    await upload(outcome);
    }

    async function engineDiffers(differ: string[]): Promise<void> {
      await upload({ kind: "error", engineChanged: true,
        message: `This computer's Research service runs different Trading Scene engine files (${differ.join(", ")}) than this computer's runner.` });
    }
    async function upload(o: Record<string, unknown>): Promise<void> {
      const deadline = Date.now() + (deps.uploadPatienceMs ?? 10 * 60_000);
      for (;;) {
        try {
          const res = await deps.call(`/api/compute/recipes/${job.id}/result`,
            { attemptId: job.attemptId, requestSha256: job.requestSha256, outcome: o, engine: deps.engine(), node: process.versions.node.split(".")[0] }, 5 * 60_000);
          if (res.status < 500) {
            const a = res.json as { outcome?: string; reason?: string; state?: string } | null;
            log("recipe results answered", { runId: job.id, status: res.status, outcome: a?.outcome ?? null, reason: a?.reason ?? null, state: a?.state ?? null });
            return;
          }
        } catch (e) { if (deps.isFatal(e)) throw e; }
        if (Date.now() > deadline || stopping.aborted) { log("recipe results not sent: the Platform stayed unreachable", { runId: job.id }); return; }
        await sleep(Math.min(5_000, pollMs), stopping);
      }
    }
  }

  /** Start a created run; when another run holds this computer's Research service, it joins its queue. */
  async function startHere(id: string): Promise<void> {
    try {
      await ctl(`/api/runs/${id}/start`, { method: "POST", body: {}, timeoutMs: 60_000 });
    } catch (e) {
      if (!(e instanceof ControllerRefused) || !/already owned by run/.test(e.message)) throw e;
      await ctl(`/api/runs/${id}/queue`, { method: "POST", body: {}, timeoutMs: 15_000 }).catch(() => undefined);
    }
  }
  async function stopHere(id: string): Promise<void> {
    try {
      const { state } = await ctl<{ state: string }>(`/api/runs/${id}/status`);
      if (state === "created") await ctl(`/api/runs/${id}/dequeue`, { method: "POST", body: {} });
      else if (!FINAL.has(state)) await ctl(`/api/runs/${id}/stop`, { method: "POST", body: { reason: "no-longer-this-computers" } });
    } catch { /* best effort: the service's own records keep it */ }
  }
  async function handBack(job: RecipeJob): Promise<void> {
    try {
      const res = await deps.call(`/api/compute/recipes/${job.id}/release`, { attemptId: job.attemptId }, 10_000);
      log("recipe handed back; it keeps running in this computer's Research service", { runId: job.id, status: res.status });
    } catch (e) {
      log("recipe not handed back; its lease will return it", { runId: job.id, error: (e as Error).message });
    }
  }
}
