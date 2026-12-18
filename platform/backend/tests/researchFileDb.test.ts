/**
 * OWNER17:SHARE-01 against real PostgreSQL: account A exports its own Pine
 * scripts, saved configs, a finished backtest (with trades and equity) and a
 * finished settings search; account B previews the file and deliberately
 * adopts it into B only. C is a third account that proves the copies are B's.
 *
 * The contract proven here:
 *   - The file carries the work and its assumptions (market, timeframe, dates,
 *     fees, sizing, engine, provenance) — and no account id, email, device,
 *     installation row id or credential-named setting; a script that appears
 *     to hold a secret value is refused for export.
 *   - Preview writes nothing and sorts every item: new, identical, conflict,
 *     incompatible here, invalid (edited, forged, candles, credentials).
 *   - Adoption is explicit: "all" never takes a conflict; a conflict is added
 *     only as a renamed copy when chosen. Copies are B's own; A's records are
 *     unchanged; nothing is queued or run; imported results stay marked as the
 *     source's, not reproduced here. Re-adopting adopts nothing.
 *   - Per-account caps and whole-file limits are refused in words.
 *
 * FIXTURES ONLY: every figure below is a labelled test fixture, not a result.
 * Runs in its OWN database (suffix `_research_file`), dropped and recreated.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_research_file`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) return "This fixture only resets a loopback test database.";
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
    return null;
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
}

const A = "00000000-0000-4000-8000-000000000001";
const B = "77777777-7777-4777-8777-777777777777";
const C = "88888888-8888-4888-8888-888888888888";
const SCRIPT_V1 = "//@version=5\nstrategy(\"Fixture trend\")\nlen = input.int(9, \"Length\")\nif ta.crossover(close, ta.sma(close, len))\n    strategy.entry(\"L\", strategy.long)\n";
const SCRIPT_V2 = SCRIPT_V1.replace("input.int(9", "input.int(21");
const SECRET_SCRIPT = "//@version=5\nindicator(\"Hook\")\nstring ALERT_SECRET = input.string(\"q7Hk2Lm9Pz4Rt8Vw1Xy5Bn3Cd6Fg0Js2\", \"secret\")\nplot(close)\n";

test("research files: A exports its own work, B previews and adopts into B only", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { researchFileRoutes } = await import("../src/api/routes/researchFiles");
  const rf = await import("../src/research/researchFile");
  after(() => closePool());
  await migrate();

  await query(`INSERT INTO users (id, email, display_name, role) VALUES ($1, 'b@example.test', 'Bee', 'user'), ($2, 'c@example.test', 'Cee', 'user')
               ON CONFLICT (id) DO NOTHING`, [B, C]);
  const roles: Record<string, { id: string; role: "admin" | "user"; sessionVersion: number }> = {
    a: { id: A, role: "admin", sessionVersion: 1 }, b: { id: B, role: "user", sessionVersion: 1 }, c: { id: C, role: "user", sessionVersion: 1 },
  };
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-test-user"];
    (req as unknown as { user: unknown }).user = typeof who === "string" ? roles[who] ?? null : null;
  });
  await app.register(researchFileRoutes);
  t.after(() => app.close());
  const call = (who: string, method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { "x-test-user": who }, ...(payload !== undefined ? { payload: payload as object } : {}) });

  // ── A's own records (fixtures) ─────────────────────────────────────────
  const scriptId = (await query<{ id: string }>(
    "INSERT INTO pine_scripts (user_id, name, source, kind) VALUES ($1, 'Fixture trend', $2, 'strategy') RETURNING id", [A, SCRIPT_V1])).rows[0]!.id;
  const secretId = (await query<{ id: string }>(
    "INSERT INTO pine_scripts (user_id, name, source, kind) VALUES ($1, 'Hook', $2, 'indicator') RETURNING id", [A, SECRET_SCRIPT])).rows[0]!.id;
  const configId = (await query<{ id: string }>(
    `INSERT INTO strategy_configs (strategy_id, name, symbol, timeframe, params, owner_user_id)
     SELECT id, 'A preset', 'BTCUSDT', '1h', '{"atrLen": 14, "ALERT_SECRET": "do-not-leak-zzzzzzzzzzzz", "riskPct": 1.5}', $1
       FROM strategies WHERE key = 'ma_rr_v9' RETURNING id`, [A])).rows[0]!.id;
  const provenance = {
    schemaVersion: "backtest-provenance.v1", engineVersion: "native-fixture", engineFingerprint: "fp-fixture",
    canonicalInstrument: "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", accountCurrency: "USDT",
    sizing: { unit: "coins", entryQtyStep: 0 }, providerId: "binance-spot",
    dataSource: { venueId: "BINANCE", venueLabel: "Binance", providerId: "binance-spot", providerLabel: "Binance Spot", providerSymbol: "BTCUSDT" },
    costs: { commissionPct: 0.1, slippageTicks: 2 }, sessionMode: "continuous-24x7", adjustmentMode: "not_applicable",
    computedOn: { where: "device", deviceId: "11111111-1111-4111-8111-111111111111", deviceName: "Alice's laptop" },
  };
  const backtestId = (await query<{ id: string }>(
    `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct, slippage_ticks,
       status, metrics, equity_curve, engine_fingerprint, result_provenance, segments, execution_truth, finished_at, owner_user_id)
     SELECT id, 'BTCUSDT', '1h', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', '{"atrLen": 14}', 1000, 0.1, 2, 'done',
       '{"netProfitPct": 12.5, "totalTrades": 2, "maxDrawdownPct": 4.2}',
       '[{"t": 1767225600000, "equity": 1000, "drawdownPct": 0}, {"t": 1780272000000, "equity": 1125, "drawdownPct": 0}]',
       'fp-fixture', $2, '{"available": true}', '{"barsProcessed": 3600, "fillTiming": "next_bar_open"}', now(), $1
       FROM strategies WHERE key = 'ma_rr_v9' RETURNING id`, [A, JSON.stringify(provenance)])).rows[0]!.id;
  await query(`INSERT INTO backtest_trades (backtest_id, trade_no, direction, entry_time, entry_price, exit_time, exit_price, qty, pnl)
               VALUES ($1, 1, 'long', '2026-02-01T00:00:00Z', 100, '2026-02-02T00:00:00Z', 110, 1, 10),
                      ($1, 2, 'long', '2026-03-01T00:00:00Z', 110, '2026-03-02T00:00:00Z', 115, 1, 5)`, [backtestId]);
  const searchId = (await query<{ id: string }>(
    `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied, objective, budget,
       grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks, holdout_fraction, status, finished_at, owner_user_id)
     SELECT id, 'BTCUSDT', '1h', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', '{"atrLen": 14, "ALERT_SECRET": "zzzzzzzzzzzzzzzzzzzz"}',
       '[{"key": "atrLen", "values": [10, 20]}]', '{"metric": "netPct", "minTrades": 1, "ddWeight": 1}', 2, 2, 2, false,
       1000, 0.1, 2, 0.2, 'done', now(), $1 FROM strategies WHERE key = 'ma_rr_v9' RETURNING id`, [A])).rows[0]!.id;
  for (const [n, len, net] of [[1, 10, 5], [2, 20, 9]] as const) {
    await query(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct, slippage_ticks,
         status, metrics, segments, optimization_run_id, optimization_ordinal)
       SELECT id, 'BTCUSDT', '1h', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', $1, 1000, 0.1, 2, 'done', '{"netProfitPct": 1}', $2, $3, $4
         FROM strategies WHERE key = 'ma_rr_v9'`,
      [JSON.stringify({ atrLen: len }), JSON.stringify({ available: true,
        inSample: { netProfitPct: net, totalTrades: 5, maxDrawdownPct: 2, profitFactor: 1.5 },
        outOfSample: { netProfitPct: 1, totalTrades: 2 }, holdout: { netProfitPct: 0.5, totalTrades: 1 } }), searchId, n]);
  }
  const snapshotA = async () => JSON.stringify((await query(
    `SELECT (SELECT json_agg(p ORDER BY p.id) FROM pine_scripts p WHERE user_id = $1) AS pine,
            (SELECT json_agg(c ORDER BY c.id) FROM strategy_configs c WHERE owner_user_id = $1) AS configs,
            (SELECT json_agg(b ORDER BY b.id) FROM backtests b WHERE owner_user_id = $1) AS backtests,
            (SELECT json_agg(r ORDER BY r.id) FROM optimization_runs r WHERE owner_user_id = $1) AS runs`, [A])).rows[0]);
  const workCount = async () => (await query<{ n: number }>(
    "SELECT ((SELECT count(*) FROM backtests) + (SELECT count(*) FROM optimization_runs) + (SELECT count(*) FROM stress_runs))::int AS n")).rows[0]!.n;

  let file: Record<string, unknown> & { items: Record<string, unknown>[] };

  await t.test("A lists only its own records; B sees none of A's", async () => {
    const mine = (await call("a", "GET", "/api/research-files/items")).json();
    assert.equal(mine.pineScripts.length, 2);
    assert.deepEqual(mine.configs.map((c: { id: string }) => c.id), [configId]);
    assert.deepEqual(mine.backtests.map((c: { id: string }) => c.id), [backtestId]);
    assert.deepEqual(mine.searches.map((c: { id: string }) => c.id), [searchId]);
    const theirs = (await call("b", "GET", "/api/research-files/items")).json();
    for (const k of ["pineScripts", "configs", "backtests", "searches", "imported"]) assert.deepEqual(theirs[k], [], k);
  });

  await t.test("a script that appears to hold a secret is refused for export, by name", async () => {
    const all = await call("a", "POST", "/api/research-files/export", { select: "all" });
    assert.equal(all.statusCode, 400);
    assert.match(all.json().error, /"Hook" appears to hold a secret value \(line 3\)/);
    assert.deepEqual(rf.secretLikeLines(SECRET_SCRIPT), [3]);
    assert.deepEqual(rf.secretLikeLines('string ALERT_SECRET = input.string("REPLACE_ME", "secret")'), []);
    assert.deepEqual(rf.secretLikeLines("// copy webhook + JSON \"secret\" + \"bot_uuid\""), []);
  });

  await t.test("B cannot export A's records by id", async () => {
    for (const select of [{ pineScripts: [scriptId] }, { configs: [configId] }, { backtests: [backtestId] }, { searches: [searchId] }]) {
      const res = await call("b", "POST", "/api/research-files/export", { select });
      assert.equal(res.statusCode, 400, JSON.stringify(select));
      assert.match(res.json().error, /Not yours to export/);
    }
  });

  await t.test("the export carries the work and its assumptions, and no identity, device, row id or secret", async () => {
    const res = await call("a", "POST", "/api/research-files/export", {
      select: { pineScripts: [scriptId], configs: [configId], backtests: [backtestId], searches: [searchId] },
      includeOutput: true, label: "Alice research" });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers["content-disposition"]), /attachment; filename="research-/);
    assert.match(decodeURIComponent(String(res.headers["x-research-file-notes"])), /named like a credential were left out/);
    file = res.json();
    assert.equal(file.format, "TS_RESEARCH_FILE_V1");
    assert.equal(file.itemCount, 4);
    const text = res.body;
    for (const leak of [A, B, "a@example.test", scriptId, configId, backtestId, searchId, "Alice's laptop",
      "11111111-1111-4111-8111-111111111111", "ALERT_SECRET", "do-not-leak", "deviceId", "owner_user_id", "userId"]) {
      assert.equal(text.includes(leak), false, `the file must not carry ${leak}`);
    }
    const bt = file.items.find((i) => i.kind === "backtest_result")!;
    const s = bt.summary as Record<string, any>;
    assert.equal(s.market.symbol, "BTCUSDT");
    assert.equal(s.market.canonicalInstrument, "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot");
    assert.equal(s.timeframe, "1h");
    assert.equal(s.startTime, "2026-01-01T00:00:00.000Z");
    assert.deepEqual([s.assumptions.initialCapital, s.assumptions.commissionPct, s.assumptions.slippageTicks], [1000, 0.1, 2]);
    assert.equal(s.engine.engineFingerprint, "fp-fixture");
    assert.equal(s.engine.strategyKey, "ma_rr_v9");
    assert.equal(s.resultProvenance.computedOn.where, "device");
    assert.equal(s.output.trades.length, 2);
    assert.equal(s.output.equityCurve.length, 2);
    const search = file.items.find((i) => i.kind === "search_result")!.summary as Record<string, any>;
    assert.deepEqual(search.varied, [{ key: "atrLen", values: [10, 20] }]);
    assert.deepEqual(search.best.map((r: { settings: { atrLen: number } }) => r.settings.atrLen), [20, 10]);
    assert.equal(search.holdout.netPct, 0.5);
    const cfg = file.items.find((i) => i.kind === "strategy_config")!;
    assert.deepEqual(cfg.params, { atrLen: 14, riskPct: 1.5 });
    for (const item of file.items) assert.equal(item.digest, rf.researchItemDigest(item));
  });

  await t.test("B's preview sorts every item and writes nothing", async () => {
    const before = await workCount();
    const res = await call("b", "POST", "/api/research-files/preview", file);
    assert.equal(res.statusCode, 200, res.body);
    const p = res.json();
    assert.deepEqual(p.counts, { new: 4, identical: 0, conflict: 0, incompatible: 0, invalid: 0 });
    assert.equal(p.sourceLabel, "Alice research");
    assert.equal((await query("SELECT 1 FROM pine_scripts WHERE user_id = $1", [B])).rowCount, 0);
    assert.equal((await query("SELECT 1 FROM imported_research_results")).rowCount, 0);
    assert.equal(await workCount(), before);
  });

  await t.test("B adopts all into B only; A is unchanged; nothing runs; results stay the source's", async () => {
    const aBefore = await snapshotA();
    const before = await workCount();
    // A body naming another account changes nothing: the owner is the session's.
    const res = await call("b", "POST", "/api/research-files/adopt", { document: file, select: "all", copy: [], userId: A, owner: A });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().adopted.length, 4);
    assert.equal(await snapshotA(), aBefore, "A's own records are unchanged");
    assert.equal(await workCount(), before, "nothing was queued or run");
    const script = (await query<{ name: string; kind: string; source: string; import_source: Record<string, unknown> }>(
      "SELECT name, kind, source, import_source FROM pine_scripts WHERE user_id = $1", [B])).rows;
    assert.equal(script.length, 1);
    assert.equal(script[0]!.name, "Fixture trend");
    assert.equal(script[0]!.kind, "strategy", "the kind comes from this installation's compiler");
    assert.equal(script[0]!.import_source.sourceLabel, "Alice research");
    const cfg = (await query<{ params: unknown; symbol: string }>("SELECT params, symbol FROM strategy_configs WHERE owner_user_id = $1", [B])).rows;
    assert.deepEqual(cfg.map((c) => [c.symbol, c.params]), [["BTCUSDT", { atrLen: 14, riskPct: 1.5 }]]);
    const imported = (await call("b", "GET", "/api/research-files/imported")).json().results;
    assert.equal(imported.length, 2);
    for (const r of imported) {
      assert.equal(r.reproducedHere, false);
      assert.equal(r.source.label, "Alice research");
    }
    assert.equal((await call("c", "GET", "/api/research-files/imported")).json().results.length, 0);
    assert.equal((await query("SELECT 1 FROM imported_research_results WHERE owner_user_id <> $1", [B])).rowCount, 0);
  });

  await t.test("re-previewing shows identical; re-adopting adopts nothing", async () => {
    const p = (await call("b", "POST", "/api/research-files/preview", file)).json();
    assert.deepEqual(p.counts, { new: 0, identical: 4, conflict: 0, incompatible: 0, invalid: 0 });
    const again = (await call("b", "POST", "/api/research-files/adopt", { document: file, select: "all" })).json();
    assert.equal(again.adopted.length, 0);
  });

  await t.test("a changed script is a conflict: kept by Adopt all, added as a renamed copy only when chosen", async () => {
    await query("UPDATE pine_scripts SET source = $2, revision = revision + 1 WHERE id = $1", [scriptId, SCRIPT_V2]);
    const v2 = (await call("a", "POST", "/api/research-files/export", { select: { pineScripts: [scriptId] } })).json();
    const p = (await call("b", "POST", "/api/research-files/preview", v2)).json();
    assert.equal(p.items[0].category, "conflict");
    assert.equal(p.items[0].adoptAs, "Fixture trend (imported)");
    assert.equal(p.items[0].inBulk, false);
    const all = (await call("b", "POST", "/api/research-files/adopt", { document: v2, select: "all" })).json();
    assert.equal(all.adopted.length, 0);
    assert.equal(all.skipped[0].reason, "Yours was kept.");
    const copy = (await call("b", "POST", "/api/research-files/adopt", { document: v2, select: [], copy: [p.items[0].digest] })).json();
    assert.deepEqual(copy.adopted.map((x: { name: string }) => x.name), ["Fixture trend (imported)"]);
    const rows = (await query<{ name: string; source: string }>("SELECT name, source FROM pine_scripts WHERE user_id = $1 ORDER BY name", [B])).rows;
    assert.deepEqual(rows.map((r) => [r.name, r.source === SCRIPT_V1 ? "v1" : "v2"]), [["Fixture trend", "v1"], ["Fixture trend (imported)", "v2"]]);
  });

  await t.test("edited, forged and foreign items are invalid; incompatible items are named", async () => {
    const items = structuredClone(file.items);
    const tampered = { ...items[0]!, name: "Renamed after export" };                     // digest no longer matches
    const sign = (item: Record<string, unknown>) => ({ ...item, digest: rf.researchItemDigest(item) });
    const credential = sign({ ...items[1]!, params: { atrLen: 1, apiKey: "x" } });
    const candles = sign({ ...items[2]!, summary: { ...(items[2]!.summary as object), output: { trades: [], omitted: null,
      equityCurve: [{ t: 1, open: 1, high: 2, low: 0.5, close: 1.5 }] } } });
    const identity = sign({ ...items[2]!, summary: { ...(items[2]!.summary as object), ownerUserId: A } });
    const email = sign({ ...items[1]!, provenance: { exportedBy: "alice@example.test", origin: "created", originalSource: null } });
    const secretScript = sign({ ...items[0]!, name: "Hooked", source: SECRET_SCRIPT,
      sourceSha256: (await import("node:crypto")).createHash("sha256").update(SECRET_SCRIPT).digest("hex") });
    const unknownStrategy = sign({ ...items[1]!, name: "Elsewhere", strategy: { key: "not_here", name: "Not here" } });
    const unknownMarket = sign({ ...items[1]!, name: "Untracked", market: "ZZZUSDT" });
    const forged = { ...file, exportId: "4b0f8f7e-1d0c-4c55-9d6e-0f6b9d5c0a11",
      items: [tampered, credential, candles, identity, email, secretScript, unknownStrategy, unknownMarket] };
    const res = await call("b", "POST", "/api/research-files/preview", forged);
    assert.equal(res.statusCode, 200, res.body);
    const cats = res.json().items.map((i: { category: string; reasons: string[] }) => [i.category, i.reasons[0]]);
    assert.match(cats[0][1], /changed after it was exported/);
    assert.match(cats[1][1], /named like a credential/);
    assert.match(cats[2][1], /not candles/);
    assert.match(cats[3][1], /account or installation id/);
    assert.match(cats[4][1], /email/);
    assert.match(cats[5][1], /secret value/);
    assert.deepEqual(cats.slice(0, 6).map((c: string[]) => c[0]), Array(6).fill("invalid"));
    assert.deepEqual(cats.slice(6).map((c: string[]) => c[0]), ["incompatible", "incompatible"]);
    const adopted = (await call("b", "POST", "/api/research-files/adopt", { document: forged, select: "all" })).json();
    assert.equal(adopted.adopted.length, 0);
  });

  await t.test("whole-file refusals: foreign format, too many items, oversize body", async () => {
    const foreign = await call("b", "POST", "/api/research-files/preview", { ...file, format: "TS_SHARIAH_DECISIONS_EXPORT_V1" });
    assert.equal(foreign.statusCode, 400);
    assert.match(foreign.json().error, /not a research file/);
    const many = await call("b", "POST", "/api/research-files/preview", { ...file, items: Array(rf.MAX_ITEMS + 1).fill(file.items[1]) });
    assert.equal(many.statusCode, 400);
    assert.match(many.json().error, /more than the 300/);
    const huge = await call("b", "POST", "/api/research-files/preview", { ...file, notice: "x".repeat(rf.MAX_FILE_BYTES) });
    assert.equal(huge.statusCode, 413);
    const extra = await call("b", "POST", "/api/research-files/preview", { ...file, ownerUserId: A });
    assert.equal(extra.statusCode, 400);
  });

  await t.test("per-account caps are refused in words, before anything is written", async () => {
    await query(`INSERT INTO imported_research_results (owner_user_id, kind, title, summary, import_source, export_id, item_digest)
                 SELECT $1, 'backtest', 'filler', '{}', '{}', gen_random_uuid(), md5(g::text) || md5((g + 1)::text)
                   FROM generate_series(1, $2::int) g`, [C, rf.MAX_IMPORTED_RESULTS_PER_ACCOUNT - 1]);
    const res = await call("c", "POST", "/api/research-files/adopt", { document: file, select: "all" });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /2001 imported results; an account holds at most 2000\./);
    assert.equal((await query("SELECT 1 FROM pine_scripts WHERE user_id = $1", [C])).rowCount, 0, "nothing was written");
  });

  await t.test("an imported result is deleted only by its owner", async () => {
    const id = (await call("b", "GET", "/api/research-files/imported")).json().results[0].id;
    assert.equal((await call("c", "DELETE", `/api/research-files/imported/${id}`)).statusCode, 404);
    assert.equal((await call("a", "DELETE", `/api/research-files/imported/${id}`)).statusCode, 404);
    assert.equal((await call("b", "DELETE", `/api/research-files/imported/${id}`)).statusCode, 204);
    assert.equal((await call("b", "GET", "/api/research-files/imported")).json().results.length, 1);
  });

  await t.test("B re-shares an imported result with its first source kept", async () => {
    const own = (await call("b", "GET", "/api/research-files/items")).json();
    const res = await call("b", "POST", "/api/research-files/export", { select: { imported: own.imported.map((i: { id: string }) => i.id) }, label: "Bee" });
    assert.equal(res.statusCode, 200, res.body);
    const prov = res.json().items[0].provenance;
    assert.equal(prov.origin, "imported");
    assert.equal(prov.originalSource.label, "Alice research");
    assert.equal(res.body.includes(B), false);
  });

  void secretId;
});
