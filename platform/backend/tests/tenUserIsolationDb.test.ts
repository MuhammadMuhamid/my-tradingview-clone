/**
 * Ten Standard users, one admin, and the signed-out / stale / unverified
 * identities: each sees and controls only their own data, through the real
 * HTTP API behind the real session gate, against a real PostgreSQL.
 *
 * For every user-owned resource a Standard user can reach, this proves:
 *  (a) each user can create / read / update / delete their own;
 *  (b) no other user can list, read, update or delete it — by real id, a
 *      guessed UUID, a body field naming another owner, a different verb, a
 *      list endpoint, or a nested id;
 *  (c) signed-out → 401, a stale (bumped-version) cookie → 401;
 *  (d) account switch on one client: B's response carries none of A's data;
 *  (e) ten users read and write their own in parallel with no contamination;
 *  (f) OWNER17:LANE-D: the installation-wide controls (inventory §3) are
 *      protected — every account without the operator capability is refused,
 *      in the plain "installation-wide control" sentence;
 *  (g) OWNER17:LANE-D: the operator capability reaches those controls and
 *      NOTHING of any other account's — the owner account and a second
 *      account given the capability alike;
 *  (h) OWNER17:ACCT-A: Research — backtests, searches, Stress analyses, recipe
 *      runs and saved strategy configs — is each account's own, the owner
 *      account included.
 * Plus: every row a user created carries that user's id (checked in the DB),
 * and an alert owned by A delivers only to A's push subscriptions.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_ten_user_iso`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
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

const GUESS_UUID = "99999999-9999-4999-8999-999999999999";
const DEVICE = (tag: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${tag}`,
  keys: {
    p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
    auth: "tBHItJI5svbpez7KI4CCXg",
  },
});

test("ten Standard users each see and control only their own data", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { SESSION_COOKIE, signUserSession, hashPassword } = await import("../src/security/session");
  const { loginLimiter } = await import("../src/security/rateLimit");
  const pushRepo = await import("../src/repositories/pushSubscriptions");
  const { ADMIN_USER_ID: ADMIN_ID } = await import("../src/repositories/users");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash, emailFrom: config.emailFrom,
  };
  const SECRET = "ten-user-iso-test-secret-00000000000000000000";
  Object.assign(config, {
    authEnabled: true, sessionSecret: SECRET, allowSignups: true,
    adminUsername: "owner", adminPasswordHash: hashPassword("owner password"), emailFrom: "",
  });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  const cookieOf = (res: { headers: Record<string, unknown> }) => {
    const found = [res.headers["set-cookie"]].flat().filter(Boolean)
      .map((c) => /^srtrend_session=([^;]+)/.exec(String(c))?.[1]).find(Boolean);
    return found ? `${SESSION_COOKIE}=${found}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: unknown) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({
      method: method as "GET", url,
      ...(cookie ? { headers: { cookie } } : {}),
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  };

  interface User { email: string; cookie: string; id: string; n: number }
  const signUp = async (n: number): Promise<User> => {
    const email = `user${n}@example.com`;
    const res = await call(null, "POST", "/api/auth/signup", { email, password: "correct horse battery", displayName: `User ${n}` });
    assert.equal(res.statusCode, 201, res.body);
    return { email, cookie: cookieOf(res)!, id: (res.json() as { user: { id: string } }).user.id, n };
  };

  // ── 10 Standard users, 1 admin, and the three edge identities ──────────────
  const users: User[] = [];
  for (let n = 0; n < 10; n += 1) users.push(await signUp(n));
  const adminCookie = cookieOf(await call(null, "POST", "/api/auth/login", { username: "owner", password: "owner password" }))!;
  const signedOut: string | null = null;

  // Stale cookie: a session signed under a version the account has moved past.
  // A dedicated account, never one of the ten, so bumping it invalidates only
  // this cookie and not a real user's session used elsewhere.
  const stale = await signUp(98);
  const staleCookie = `${SESSION_COOKIE}=${signUserSession(stale.id, 1, SECRET)}`; // version 1…
  await query("UPDATE users SET session_version = session_version + 1 WHERE id = $1", [stale.id]); // …now 2
  const { forgetUser } = await import("../src/security/requestUser");
  forgetUser(stale.id);

  // Unverified identity: a fresh sign-up has emailVerified=false. Its session
  // is valid for the chart; money/2FA features are what verification gates.
  const unverified = await signUp(99);
  assert.equal((await call(unverified.cookie, "GET", "/api/auth/me")).json().user.emailVerified, false);

  // ── resource matrix: create-own, then every cross-owner probe ──────────────
  interface Resource {
    name: string;
    table: string;
    create: (u: User) => Promise<unknown>;          // returns created id (or null)
    /** A create by `attacker` whose body names `victim` as the owner; returns the new id. */
    forge: (attacker: User, victim: User) => Promise<unknown>;
    /** An update of the caller's OWN row whose body names `victim` as the owner. */
    forgeUpdate: (attacker: User, id: unknown, victim: User) => Promise<{ statusCode: number; body: string }>;
    listOwn: (u: User) => Promise<{ id: string }[]>; // the owner's list
    probes: (ownerId: unknown, victim: User, attacker: User) => { label: string; run: () => Promise<{ statusCode: number; body: string }> }[];
  }

  /** Every spelling of "the owner is someone else" a body could carry. */
  const namesOwner = (owner: string, extra: object) =>
    ({ ...extra, userId: owner, user_id: owner, owner, ownerId: owner });

  const resources: Resource[] = [
    {
      name: "watchlist",
      table: "watchlists",
      create: async (u) => (await call(u.cookie, "POST", "/api/watchlists", { name: `WL-${u.n}`, symbols: [`SYM${u.n}USDT`] })).json().id,
      forge: async (a, v) => (await call(a.cookie, "POST", "/api/watchlists", namesOwner(v.id, { name: `FORGED-WL-${a.n}`, symbols: ["FRGUSDT"] }))).json().id,
      forgeUpdate: async (a, id, v) => await call(a.cookie, "PATCH", `/api/watchlists/${id}`, namesOwner(v.id, { name: `FORGED-WL-${a.n}-renamed` })),
      listOwn: async (u) => (await call(u.cookie, "GET", "/api/watchlists")).json() as { id: string }[],
      probes: (id, victim, attacker) => [
        { label: "read by id (PATCH)", run: async () => await call(attacker.cookie, "PATCH", `/api/watchlists/${id}`, { name: "stolen" }) },
        { label: "delete by id", run: async () => await call(attacker.cookie, "DELETE", `/api/watchlists/${id}`) },
        { label: "guessed uuid patch", run: async () => await call(attacker.cookie, "PATCH", `/api/watchlists/${GUESS_UUID}`, { name: "x" }) },
        { label: "body names owner", run: async () => await call(attacker.cookie, "PATCH", `/api/watchlists/${id}`, namesOwner(victim.id, { name: "x" })) },
      ],
    },
    {
      name: "layout",
      table: "chart_layouts",
      create: async (u) => (await call(u.cookie, "POST", "/api/layouts", { name: `LO-${u.n}`, symbol: "BTCUSDT", timeframe: "1h", strategyKey: "sr_trend" })).json().id,
      forge: async (a, v) => (await call(a.cookie, "POST", "/api/layouts", namesOwner(v.id, { name: `FORGED-LO-${a.n}`, symbol: "BTCUSDT", timeframe: "1h", strategyKey: "sr_trend" }))).json().id,
      forgeUpdate: async (a, id, v) => await call(a.cookie, "PATCH", `/api/layouts/${id}`, namesOwner(v.id, { name: `FORGED-LO-${a.n}-renamed` })),
      listOwn: async (u) => (await call(u.cookie, "GET", "/api/layouts")).json() as { id: string }[],
      probes: (id, victim, attacker) => [
        { label: "GET by id", run: async () => await call(attacker.cookie, "GET", `/api/layouts/${id}`) },
        { label: "PATCH by id", run: async () => await call(attacker.cookie, "PATCH", `/api/layouts/${id}`, { name: "stolen" }) },
        { label: "DELETE by id", run: async () => await call(attacker.cookie, "DELETE", `/api/layouts/${id}`) },
        { label: "guessed uuid GET", run: async () => await call(attacker.cookie, "GET", `/api/layouts/${GUESS_UUID}`) },
        { label: "body names owner", run: async () => await call(attacker.cookie, "PATCH", `/api/layouts/${id}`, namesOwner(victim.id, { name: "x" })) },
      ],
    },
    {
      name: "pine",
      table: "pine_scripts",
      create: async (u) => (await call(u.cookie, "POST", "/api/pine", { name: `PS-${u.n}`, source: "//@version=5\nindicator(\"x\")\nplot(close)" })).json().id,
      forge: async (a, v) => (await call(a.cookie, "POST", "/api/pine", namesOwner(v.id, { name: `FORGED-PS-${a.n}`, source: "//@version=5\nindicator(\"f\")\nplot(close)" }))).json().id,
      forgeUpdate: async (a, id, v) => await call(a.cookie, "PATCH", `/api/pine/${id}`, namesOwner(v.id, { name: `FORGED-PS-${a.n}-renamed` })),
      listOwn: async (u) => (await call(u.cookie, "GET", "/api/pine")).json() as { id: string }[],
      probes: (id, victim, attacker) => [
        { label: "GET by id", run: async () => await call(attacker.cookie, "GET", `/api/pine/${id}`) },
        { label: "PATCH by id", run: async () => await call(attacker.cookie, "PATCH", `/api/pine/${id}`, { source: "//@version=5\nindicator(\"y\")\nplot(open)" }) },
        { label: "DELETE by id", run: async () => await call(attacker.cookie, "DELETE", `/api/pine/${id}`) },
        { label: "body names owner", run: async () => await call(attacker.cookie, "PATCH", `/api/pine/${id}`, namesOwner(victim.id, { name: "x" })) },
      ],
    },
    {
      name: "ma-alert",
      table: "ma_alerts",
      create: async (u) => (await call(u.cookie, "POST", "/api/ma-alerts", {
        symbol: "BTCUSDT", timeframe: "1h", conditionKind: "price",
        targetPrice: 70000 + u.n, priceDirection: "cross_up", frequency: "once_per_bar",
      })).json().id,
      forge: async (a, v) => (await call(a.cookie, "POST", "/api/ma-alerts", namesOwner(v.id, {
        symbol: "BTCUSDT", timeframe: "1h", conditionKind: "price",
        targetPrice: 80000 + a.n, priceDirection: "cross_up", frequency: "once_per_bar",
      }))).json().id,
      forgeUpdate: async (a, id, v) => await call(a.cookie, "PATCH", `/api/ma-alerts/${id}`, namesOwner(v.id, { enabled: false })),
      listOwn: async (u) => (await call(u.cookie, "GET", "/api/ma-alerts")).json() as { id: string }[],
      probes: (id, victim, attacker) => [
        { label: "PATCH by id", run: async () => await call(attacker.cookie, "PATCH", `/api/ma-alerts/${id}`, { enabled: false }) },
        { label: "DELETE by id", run: async () => await call(attacker.cookie, "DELETE", `/api/ma-alerts/${id}`) },
        { label: "bulk delete foreign id", run: async () => await call(attacker.cookie, "POST", "/api/ma-alerts/bulk", { action: "delete", ids: [id] }) },
        { label: "bulk-edit foreign id", run: async () => await call(attacker.cookie, "POST", "/api/ma-alerts/bulk-edit", { ids: [id], patch: { enabled: false } }) },
        { label: "body names owner", run: async () => await call(attacker.cookie, "PATCH", `/api/ma-alerts/${id}`, namesOwner(victim.id, { enabled: false })) },
      ],
    },
  ];

  // ── (a) + (b): each user owns one of each; nobody else can touch it ────────
  const createdIds = new Map<string, Map<number, unknown>>();
  await t.test("(a) each user creates and reads their own, and the DB row carries their id", async () => {
    await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ('BTCUSDT','BTC','USDT') ON CONFLICT DO NOTHING");
    for (const r of resources) {
      const ids = new Map<number, unknown>();
      for (const u of users) {
        const id = await r.create(u);
        assert.ok(id, `${u.email} could not create its own ${r.name}`);
        ids.set(u.n, id);
        const own = await r.listOwn(u);
        assert.equal(own.length, 1, `${u.email} ${r.name}: own list should hold exactly its one row, had ${own.length}`);
      }
      createdIds.set(r.name, ids);
    }
    // Direct DB check: every owned row carries its creator's id.
    for (const [table, col] of [["watchlists", "user_id"], ["chart_layouts", "user_id"], ["pine_scripts", "user_id"], ["ma_alerts", "user_id"]] as const) {
      for (const u of users) {
        const { rows } = await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`, [u.id]);
        assert.ok(rows[0]!.n >= 1, `${table}: no row carries ${u.email}'s id`);
      }
    }
  });

  await t.test("(b) no other user can read, update or delete it, by any route", async () => {
    const failures: string[] = [];
    for (const r of resources) {
      const ids = createdIds.get(r.name)!;
      for (const victim of users) {
        const id = ids.get(victim.n);
        const attacker = users[(victim.n + 1) % users.length]!; // a different real user
        for (const p of r.probes(id, victim, attacker)) {
          const res = await p.run();
          // Allowed outcomes: 404 (hidden), 403 (refused), 409 (bulk refuses foreign ids). Never 200/204.
          if (![403, 404, 409].includes(res.statusCode)) {
            failures.push(`${r.name}: ${attacker.email} vs ${victim.email} [${p.label}] got ${res.statusCode} ${res.body.slice(0, 80)}`);
          }
        }
        // The victim's row still exists and is unchanged in count.
        const own = await r.listOwn(victim);
        if (own.length !== 1) failures.push(`${r.name}: ${victim.email} lost/gained rows after attacks: now ${own.length}`);
      }
    }
    assert.deepEqual(failures, [], `cross-owner access was not refused:\n${failures.join("\n")}`);
  });

  await t.test("(b) a body naming another owner creates and updates only the CALLER's row", async () => {
    const failures: string[] = [];
    const updateOutcomes = new Set<string>();
    const ownerOf = async (table: string, id: unknown) =>
      (await query<{ user_id: string }>(`SELECT user_id FROM ${table} WHERE id = $1`, [id])).rows[0]?.user_id;
    for (const r of resources) {
      for (const victim of users) {
        const attacker = users[(victim.n + 1) % users.length]!;
        const victimBefore = (await r.listOwn(victim)).map((x) => x.id);
        const forged = await r.forge(attacker, victim);
        if (!forged) { failures.push(`${r.name}: ${attacker.email}'s forged create returned no id`); continue; }
        const owner = await ownerOf(r.table, forged);
        if (owner !== attacker.id) {
          failures.push(`${r.name}: create by ${attacker.email} naming ${victim.email} stored user_id=${owner}, want the attacker's`);
        }
        const victimAfter = (await r.listOwn(victim)).map((x) => x.id);
        if (victimAfter.includes(String(forged)) || victimAfter.length !== victimBefore.length) {
          failures.push(`${r.name}: ${victim.email}'s list changed after ${attacker.email}'s forged create`);
        }
        if (!(await r.listOwn(attacker)).some((x) => x.id === forged)) {
          failures.push(`${r.name}: ${attacker.email} cannot see the row it created`);
        }
        // Updating its OWN row with a body naming the victim moves nothing. The
        // route may ignore the owner fields (200) or refuse them (400, as the
        // alert route does: "not editable"); either way the row stays put.
        const upd = await r.forgeUpdate(attacker, forged, victim);
        updateOutcomes.add(`${r.name}=${upd.statusCode}`);
        if (upd.statusCode !== 200 && upd.statusCode !== 400) {
          failures.push(`${r.name}: ${attacker.email}'s own update answered ${upd.statusCode} ${upd.body.slice(0, 80)}`);
        }
        const ownerAfterUpdate = await ownerOf(r.table, forged);
        if (ownerAfterUpdate !== attacker.id) {
          failures.push(`${r.name}: update naming ${victim.email} moved the row to user_id=${ownerAfterUpdate}`);
        }
      }
    }

    // Push subscriptions, pane studies and drawings: the same, by their own keys.
    const countFor = async (table: string, userId: string, extra = "", params: unknown[] = []) =>
      (await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1 ${extra}`, [userId, ...params])).rows[0]!.n;
    for (const victim of users) {
      const attacker = users[(victim.n + 1) % users.length]!;
      const endpoint = DEVICE(`forged-${attacker.n}`).endpoint;
      const sub = await call(attacker.cookie, "POST", "/api/push/subscribe", namesOwner(victim.id, DEVICE(`forged-${attacker.n}`)));
      if (sub.statusCode !== 201) failures.push(`push: ${attacker.email} subscribe answered ${sub.statusCode}`);
      const { rows: subOwners } = await query<{ user_id: string }>("SELECT user_id FROM push_subscriptions WHERE endpoint = $1", [endpoint]);
      if (subOwners.length !== 1 || subOwners[0]!.user_id !== attacker.id) {
        failures.push(`push: subscribe by ${attacker.email} naming ${victim.email} stored owners ${JSON.stringify(subOwners)}`);
      }
      if ((await pushRepo.listSubscriptions(victim.id)).some((x) => x.endpoint === endpoint)) {
        failures.push(`push: ${victim.email}'s devices include ${attacker.email}'s forged endpoint`);
      }

      const scope = `f${attacker.n}`;
      const pane = await call(attacker.cookie, "PUT", `/api/chart-state/panes/${scope}`,
        namesOwner(victim.id, { native: [{ key: `forged-${attacker.n}` }], baseVersion: 0 }));
      if (pane.statusCode !== 200) failures.push(`panes: ${attacker.email} PUT answered ${pane.statusCode} ${pane.body.slice(0, 80)}`);
      const { rows: paneOwners } = await query<{ user_id: string }>("SELECT user_id FROM chart_pane_studies WHERE scope = $1", [scope]);
      if (paneOwners.length !== 1 || paneOwners[0]!.user_id !== attacker.id) {
        failures.push(`panes: PUT by ${attacker.email} naming ${victim.email} stored owners ${JSON.stringify(paneOwners)}`);
      }
      if (JSON.stringify((await call(victim.cookie, "GET", `/api/chart-state/panes/${scope}`)).json()).includes(`forged-${attacker.n}`)) {
        failures.push(`panes: ${victim.email} reads ${attacker.email}'s forged pane ${scope}`);
      }

      const victimDrawings = await countFor("chart_drawings", victim.id);
      const attackerDrawings = await countFor("chart_drawings", attacker.id);
      const drew = await call(attacker.cookie, "PUT", "/api/chart-state/drawings/ETHUSDT",
        namesOwner(victim.id, { drawings: [{ id: `forged-${attacker.n}`, kind: "hline" }], baseVersion: 0 }));
      if (drew.statusCode !== 200) failures.push(`drawings: ${attacker.email} PUT answered ${drew.statusCode} ${drew.body.slice(0, 80)}`);
      if (await countFor("chart_drawings", victim.id) !== victimDrawings) {
        failures.push(`drawings: PUT by ${attacker.email} naming ${victim.email} added a row to the victim`);
      }
      if (await countFor("chart_drawings", attacker.id) !== attackerDrawings + 1) {
        failures.push(`drawings: PUT by ${attacker.email} did not land on the attacker`);
      }
    }
    t.diagnostic(`own-row update naming another owner, status per resource: ${[...updateOutcomes].join(", ")}`);
    assert.deepEqual(failures, [], `a body owner field was honoured:\n${failures.join("\n")}`);
  });

  await t.test("(b) alert events: both list branches and every limit show only the caller's", async () => {
    // Seeded through the repository function the alert runner itself writes
    // events with (`MaAlertRunnerDependencies.createEvent`), two per user, on
    // the user's own alert.
    const { createEvent } = await import("../src/repositories/maAlerts");
    const alertOf = createdIds.get("ma-alert")!;
    for (const u of users) {
      for (const k of [0, 1]) {
        await createEvent({
          alertId: String(alertOf.get(u.n)), barTime: Date.UTC(2026, 10, 1, u.n, k), price: 70000 + u.n,
          maValue: 70000 + u.n, distancePct: 0, title: `EVENT-U${u.n}-${k}`, body: `owner user${u.n}`,
          pushedTo: 0, pushFailed: 0, pushPruned: 0, deliveryStatus: "no_devices",
          intrabar: false, frequency: "once_per_bar",
        });
      }
    }
    const failures: string[] = [];
    for (const u of users) {
      const own = new Set((await call(u.cookie, "GET", "/api/ma-alerts")).json().map((a: { id: string }) => a.id));
      for (const url of [
        "/api/ma-alerts/events?limit=500",                                     // unscoped branch
        "/api/ma-alerts/events?symbol=BTCUSDT&timeframe=1h&limit=500",         // scoped branch
        "/api/ma-alerts/events?limit=1",                                       // the smallest page
        "/api/ma-alerts/events?symbol=BTCUSDT&timeframe=1h&limit=1",
        "/api/ma-alerts/events",                                               // the default page
      ]) {
        const events = (await call(u.cookie, "GET", url)).json() as { alertId: string; title: string }[];
        const foreign = events.filter((e) => !own.has(e.alertId) || !e.title.startsWith(`EVENT-U${u.n}-`));
        if (foreign.length > 0) failures.push(`${u.email} ${url}: saw ${foreign.map((e) => e.title).join(",")}`);
        const want = url.includes("limit=1") ? 1 : 2;
        if (events.length !== want) failures.push(`${u.email} ${url}: ${events.length} events, want ${want} of its own`);
      }
    }
    assert.deepEqual(failures, [], `alert events crossed owners:\n${failures.join("\n")}`);
  });

  await t.test("(b) list and nested-id endpoints never show another owner's rows", async () => {
    const a = users[2]!, b = users[3]!;
    // drawings are a nested id (symbol); A writes, B must see an empty own row.
    const drew = await call(a.cookie, "PUT", "/api/chart-state/drawings/BTCUSDT", { drawings: [{ id: "d1", kind: "hline" }], baseVersion: 0 });
    assert.equal(drew.statusCode, 200, drew.body);
    const bView = (await call(b.cookie, "GET", "/api/chart-state/drawings/BTCUSDT")).json();
    assert.deepEqual(bView.drawings, [], "B saw A's drawings on the same nested symbol id");
    assert.equal(bView.version, 0);
    // The drawn-instruments list is the caller's: A draws on a symbol nobody else uses.
    assert.equal((await call(a.cookie, "PUT", "/api/chart-state/drawings/SOLUSDT",
      { drawings: [{ id: "only-a", kind: "hline" }], baseVersion: 0 })).statusCode, 200);
    assert.match(JSON.stringify((await call(a.cookie, "GET", "/api/chart-state/instruments")).json()), /SOL/);
    for (const other of users.filter((u) => u.id !== a.id)) {
      assert.doesNotMatch(JSON.stringify((await call(other.cookie, "GET", "/api/chart-state/instruments")).json()), /SOL/,
        `${other.email}'s drawn-instruments list shows ${a.email}'s SOLUSDT`);
    }
    // Pane studies on the same scope id are two rows, one each.
    assert.equal((await call(a.cookie, "PUT", "/api/chart-state/panes/p7", { native: [{ key: "a-secret" }], baseVersion: 0 })).statusCode, 200);
    const bPane = (await call(b.cookie, "GET", "/api/chart-state/panes/p7")).json();
    assert.doesNotMatch(JSON.stringify(bPane), /a-secret/, "B read A's pane studies on the same scope");
    assert.equal(bPane.version, 0);
    assert.doesNotMatch(JSON.stringify((await call(b.cookie, "GET", "/api/chart-state/panes")).json()), /a-secret/,
      "B's pane list shows A's studies");
    assert.equal((await call(b.cookie, "PUT", "/api/chart-state/panes/p7", { native: [{ key: "b-own" }], baseVersion: 0 })).statusCode, 200,
      "B's first write on the scope is its own row, not a conflict with A's");
    assert.match(JSON.stringify((await call(a.cookie, "GET", "/api/chart-state/panes/p7")).json()), /a-secret/,
      "B's write changed A's pane");
    // ma-alerts list for B never contains A's alert id.
    const aAlertId = createdIds.get("ma-alert")!.get(a.n);
    const bAlerts = (await call(b.cookie, "GET", "/api/ma-alerts")).json() as { id: string }[];
    assert.ok(!bAlerts.some((x) => x.id === aAlertId), "B's alert list contained A's alert");
  });

  // ── (c) signed-out and stale ───────────────────────────────────────────────
  await t.test("(c) signed-out and a stale cookie are 401 on every owned resource", async () => {
    const paths = ["/api/watchlists", "/api/layouts", "/api/pine", "/api/ma-alerts", "/api/chart-state/panes", "/api/portfolio", "/api/auth/login-history"];
    for (const p of paths) {
      assert.equal((await call(signedOut, "GET", p)).statusCode, 401, `signed-out GET ${p}`);
      assert.equal((await call(staleCookie, "GET", p)).statusCode, 401, `stale GET ${p}`);
    }
    // The stale cookie cannot write either.
    assert.equal((await call(staleCookie, "POST", "/api/watchlists", { name: "x", symbols: [] })).statusCode, 401);
  });

  // ── (d) account switch on one client ───────────────────────────────────────
  await t.test("(d) switching the cookie from A to B returns none of A's data", async () => {
    const a = users[4]!, b = users[5]!;
    // A names its watchlist distinctively.
    await call(a.cookie, "POST", "/api/watchlists", { name: `SECRET-A-${a.n}`, symbols: ["AAAUSDT"] });
    const aBody = JSON.stringify((await call(a.cookie, "GET", "/api/watchlists")).json());
    assert.match(aBody, /SECRET-A/);
    // Same client, now B's cookie.
    const bBody = JSON.stringify((await call(b.cookie, "GET", "/api/watchlists")).json());
    assert.doesNotMatch(bBody, /SECRET-A/, "B's response carried A's watchlist");
    assert.doesNotMatch(JSON.stringify((await call(b.cookie, "GET", "/api/auth/me")).json()), new RegExp(a.email), "B's /me carried A's identity");
  });

  // ── (e) concurrency ───────────────────────────────────────────────────────
  await t.test("(e) ten users read and write their own in parallel with no contamination", async () => {
    const work = users.map(async (u) => {
      const name = `PAR-${u.n}`;
      await call(u.cookie, "POST", "/api/watchlists", { name, symbols: [`P${u.n}USDT`] });
      const lists = (await call(u.cookie, "GET", "/api/watchlists")).json() as { name: string; symbols: string[] }[];
      // Every list this user sees is its own: none names another user's parallel symbol.
      for (const l of lists) {
        for (const s of l.symbols) {
          const m = /^P(\d+)USDT$/.exec(s.replace(/^.*:([A-Z0-9]+):USDT:USDT:spot$/, "$1USDT"));
          if (m) assert.equal(Number(m[1]), u.n, `${u.email} saw another user's parallel symbol ${s}`);
        }
      }
      return lists.some((l) => l.name === name);
    });
    const results = await Promise.all(work);
    assert.ok(results.every(Boolean), "a user did not see its own parallel write");
  });

  // ── (f) installation-wide controls are protected ──────────────────────────
  // OWNER17:LANE-D superseded "(f) admin-only areas are 403 for a Standard user" (a product tier). What is
  // left in this list is no account's own — global halt/risk limits, shared screener/data/Shariah-registry
  // settings, retired Packages records — plus the two routes not opened yet (direct *-execution orders and
  // backtest parity, which reads a deployment by id with no owner check).
  await t.test("(f) installation-wide controls are refused to every account without the operator capability", async () => {
    const installationWide: [string, string][] = [
      // OWNER17:ACCT-C: Trading (deployments, alerts, manual trading, Bot reads, Journal,
      // overlays, sync-deployments) left this list — each is the account's own, proven in (i);
      // the installation-wide Bot controls joined it.
      ["POST", "/api/bot/control/halt"], ["POST", "/api/bot/control/resume"], ["POST", "/api/bot/control/entries"],
      ["GET", "/api/bot/control/risk-limits"], ["PATCH", "/api/bot/control/risk-limits"],
      ["GET", "/api/ops/status"], ["POST", "/api/ops/halt"],
      // OWNER17:ACCT-A: leaderboards, Stress and the strategy catalog left this list; see (h).
      ["GET", "/api/backtests/x/parity"], ["PATCH", "/api/scanner/config"],
      ["POST", "/api/scanner/refresh"], ["POST", "/api/shariah/universe/sync"], ["POST", "/api/shariah/catalog/refresh"],
      ["POST", "/api/spot-execution/v1/orders"], ["POST", "/api/derivative-execution/v1/orders"],
      ["GET", "/api/admin/packages"], ["POST", "/api/admin/packages"], ["GET", "/api/admin/audit"],
      ["POST", "/api/data/sync-filters"], ["PATCH", "/api/symbols/BTCUSDT"],
    ];
    // OWNER17:ACCT-B: `PUT /api/shariah/mode` left this list — each account owns its Mode (proven two-account
    // in shariahAccountWritesDb); the installation-wide Shariah sync/refresh stay here.
    const account = users[6]!;
    for (const [m, p] of installationWide) {
      const res = await call(account.cookie, m, p, {});
      assert.equal(res.statusCode, 403, `${m} ${p} must be 403 for an ordinary account`);
      assert.equal(res.json().code, "installation_control", `${m} ${p}: ${res.body}`);
      assert.doesNotMatch(res.body, /administrator|standard/i, `${m} ${p} names an account tier`);
    }
  });

  // ── (h) Research is each account's own ─────────────────────────────────────
  await t.test("(h) backtests, searches, Stress, recipe runs and configs: own only, by every id, the owner account included", async () => {
    const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
    const stressRepo = await import("../src/repositories/stress");
    const failures: string[] = [];
    interface Owned { backtest: string; search: string; combo: string; stress: string; window: string; recipe: string; config: string }
    const owned = new Map<string, Owned>();
    // Rows as their routes store them (no market data is read in this file): owner from the account.
    const make = async (ownerId: string, n: number, cookie: string): Promise<Owned> => {
      const insertBacktest = async (extra: string, values: unknown[]) => (await query<{ id: string }>(
        `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
           slippage_ticks, status${extra ? `, ${extra}` : ""})
         VALUES ($1, 'BTCUSDT', '1h', '2025-01-01', '2025-02-01', '{}', 1000, 0.1, 2, 'queued'${values.map((_, i) => `, $${i + 2}`).join("")})
         RETURNING id`, [strategy!.id, ...values])).rows[0]!.id;
      const backtest = await insertBacktest("owner_user_id", [ownerId]);
      const { rows: [search] } = await query<{ id: string }>(
        `INSERT INTO optimization_runs (strategy_id, symbol, timeframe, start_time, end_time, base_params, varied, objective,
           budget, grid_size, total, sampled, initial_capital, commission_pct, slippage_ticks, holdout_fraction, owner_user_id, status)
         VALUES ($1, 'BTCUSDT', '1h', '2025-01-01', '2025-02-01', '{}', '[]', '{}', 1, 1, 1, false, 1000, 0.1, 2, 0.2, $2, 'done')
         RETURNING id`, [strategy!.id, ownerId]);
      const combo = await insertBacktest("optimization_run_id, optimization_ordinal", [search!.id, 0]);
      const analysis = await stressRepo.createStressRun({
        strategyId: strategy!.id, configId: null, sourceBacktestId: null, symbol: "BTCUSDT", timeframe: "1h", params: {},
        initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, benchmarkSymbol: "BTCUSDT", benchmarkInterval: "1d",
        discovery: { searched: { startMs: 0, endMs: 1 }, benchmark: { symbol: "BTCUSDT", interval: "1d" } } as never,
        windows: [], ownerUserId: ownerId,
      });
      const window = await insertBacktest("stress_run_id, owner_user_id", [analysis.id, ownerId]);
      const recipe = `bt-20261218T1${String(n).padStart(5, "0")}Z-0123456789ab`;
      await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind)
                   VALUES ($1, $2, true, 'optimizer1y15m', 'search')`, [recipe, ownerId]);
      const cfg = await call(cookie, "POST", "/api/strategies/ma_rr_v9/configs",
        namesOwner(GUESS_UUID, { name: "My preset", timeframe: "1h", params: { rrRatio: 2 } }));
      if (cfg.statusCode !== 201) failures.push(`config create for ${ownerId}: ${cfg.statusCode} ${cfg.body.slice(0, 80)}`);
      return { backtest, search: search!.id, combo, stress: analysis.id, window, recipe, config: cfg.json().id };
    };
    const owner = { cookie: adminCookie, id: ADMIN_ID, email: "the owner account" };
    const accounts = [users[0]!, users[1]!, owner];
    for (const [i, a] of accounts.entries()) owned.set(a.id, await make(a.id, i, a.cookie));

    for (const victim of accounts) {
      const mine = owned.get(victim.id)!;
      // The owner reads its own.
      for (const url of [`/api/backtests/${mine.backtest}`, `/api/backtests/${mine.combo}`, `/api/backtests/${mine.window}`,
        `/api/optimizer/runs/${mine.search}`, `/api/stress/runs/${mine.stress}`, `/api/configs/${mine.config}`,
        `/api/runs/backtest/${mine.backtest}`, `/api/runs/search/${mine.search}`, `/api/runs/stress/${mine.stress}`,
        `/api/runs/recipe/${mine.recipe}`]) {
        const res = await call(victim.cookie, "GET", url);
        if (res.statusCode !== 200) failures.push(`${victim.email} cannot read its own ${url}: ${res.statusCode} ${res.body.slice(0, 80)}`);
      }
      for (const attacker of accounts.filter((x) => x.id !== victim.id)) {
        const probes: [string, string, object?][] = [
          ["GET", `/api/backtests/${mine.backtest}`], ["GET", `/api/backtests/${mine.backtest}/trades`],
          ["POST", `/api/backtests/${mine.backtest}/cancel`, {}], ["DELETE", `/api/backtests/${mine.backtest}`],
          ["GET", `/api/backtests/${mine.combo}`], ["GET", `/api/backtests/${mine.window}`],
          ["GET", `/api/optimizer/runs/${mine.search}`], ["POST", `/api/optimizer/runs/${mine.search}/cancel`, {}],
          ["GET", `/api/stress/runs/${mine.stress}`], ["POST", `/api/stress/runs/${mine.stress}/cancel`, {}],
          ["GET", `/api/stress/runs/${mine.stress}/benchmark`],
          ["GET", `/api/research/optimize/runs/${mine.recipe}`], ["POST", `/api/research/optimize/runs/${mine.recipe}/stop`, {}],
          ["GET", `/api/configs/${mine.config}`], ["PATCH", `/api/configs/${mine.config}`, { name: "stolen" }],
          ["DELETE", `/api/configs/${mine.config}`],
          ["POST", "/api/backtests", { strategyKey: "ma_rr_v9", configId: mine.config, symbol: "BTCUSDT", timeframe: "1h",
            startTime: "2025-01-01T00:00:00Z", endTime: "2025-01-10T00:00:00Z" }],
          ["GET", `/api/runs/backtest/${mine.backtest}`], ["GET", `/api/runs/backtest/${mine.window}`],
          ["GET", `/api/runs/search/${mine.search}`], ["GET", `/api/runs/stress/${mine.stress}`], ["GET", `/api/runs/recipe/${mine.recipe}`],
        ];
        for (const [method, url, payload] of probes) {
          const res = await call(attacker.cookie, method, url, payload);
          if (res.statusCode !== 404) failures.push(`${attacker.email} → ${victim.email}'s ${method} ${url}: ${res.statusCode} ${res.body.slice(0, 80)}`);
        }
        const lists = JSON.stringify([
          (await call(attacker.cookie, "GET", "/api/backtests")).json(), (await call(attacker.cookie, "GET", "/api/optimizer/runs")).json(),
          (await call(attacker.cookie, "GET", "/api/stress/runs")).json(), (await call(attacker.cookie, "GET", "/api/runs?limit=100")).json(),
          (await call(attacker.cookie, "GET", "/api/strategies/ma_rr_v9/configs")).json(),
        ]);
        for (const id of Object.values(mine)) if (lists.includes(id)) failures.push(`${attacker.email}'s lists show ${victim.email}'s ${id}`);
      }
    }
    // Nothing of a victim's changed, and each config is its saver's, whatever the body said (same name, every account).
    for (const a of accounts) {
      const mine = owned.get(a.id)!;
      const { rows: [c] } = await query<{ owner_user_id: string; name: string }>("SELECT owner_user_id, name FROM strategy_configs WHERE id = $1", [mine.config]);
      if (c?.owner_user_id !== a.id || c?.name !== "My preset") failures.push(`${a.email}'s config is ${JSON.stringify(c)}`);
      const { rows: [b] } = await query<{ status: string }>("SELECT status FROM backtests WHERE id = $1", [mine.backtest]);
      if (b?.status !== "queued") failures.push(`${a.email}'s backtest is ${b?.status}`);
    }
    assert.deepEqual(failures, [], `Research crossed accounts:\n${failures.join("\n")}`);
    await query("UPDATE backtests SET status = 'done' WHERE status = 'queued'");
  });

  // ── (i) OWNER17 ACCT-C: Trading is each account's own ───────────────────────
  await t.test("(i) automations, their alerts/timeline, the Journal and layout sync are each the account's own", async () => {
    const a = users[2]!, b = users[3]!;
    const created = await call(a.cookie, "POST", "/api/deployments",
      { strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "15m", delivery: "paper", buyQuoteQty: 10 });
    assert.equal(created.statusCode, 201, created.body);
    const dep = created.json() as { id: string };
    // A sees it; B neither lists nor opens it, by any by-id route.
    assert.ok((await call(a.cookie, "GET", "/api/deployments")).json().some((d: { id: string }) => d.id === dep.id));
    assert.ok(!(await call(b.cookie, "GET", "/api/deployments")).json().some((d: { id: string }) => d.id === dep.id));
    for (const [m, p, body] of [
      ["GET", `/api/deployments/${dep.id}`, undefined], ["GET", `/api/deployments/${dep.id}/alerts`, undefined],
      ["GET", `/api/deployments/${dep.id}/paper`, undefined], ["GET", `/api/trading-timeline/deployments/${dep.id}`, undefined],
      ["POST", `/api/deployments/${dep.id}/pause`, {}], ["POST", `/api/deployments/${dep.id}/activate`, { acknowledgedRevision: "x" }],
      ["DELETE", `/api/deployments/${dep.id}`, undefined],
    ] as const) {
      const r = await call(b.cookie, m, p, body);
      assert.equal(r.statusCode, 404, `B ${m} ${p} → ${r.statusCode} ${r.body}`);
    }
    assert.equal((await call(b.cookie, "PATCH", `/api/deployments/${dep.id}`, { buyQuoteQty: 11 })).statusCode, 403);
    assert.equal((await call(a.cookie, "GET", `/api/deployments/${dep.id}`)).statusCode, 200, "B's attempts left A's automation");

    // Signals: A's alert is listed for A only.
    await query(`INSERT INTO alerts (deployment_id, bar_time, action, market_position, trigger_price, payload)
                 VALUES ($1, now(), 'buy', 'long', 100, '{}')`, [dep.id]);
    const alertsOf = async (u: User) => (await call(u.cookie, "GET", "/api/alerts")).json() as { deploymentId: string }[];
    assert.ok((await alertsOf(a)).some((x) => x.deploymentId === dep.id));
    assert.ok(!(await alertsOf(b)).some((x) => x.deploymentId === dep.id));

    // Journal: A's realised result is A's.
    await query(`INSERT INTO realised_pnl (deployment_id, closed_at, pnl_quote, reason)
                 VALUES ($1, '2026-09-01T12:00:00Z', 4.2, 'tp')`, [dep.id]);
    const journalOf = async (u: User) => (await call(u.cookie, "GET",
      "/api/journal?source=AUTOMATED&from=2026-09-01&to=2026-09-01")).json() as { rows: { deploymentId?: string }[] };
    const aJournal = await journalOf(a);
    assert.ok(JSON.stringify(aJournal).includes(dep.id), "A's Journal shows A's realised result");
    assert.ok(!JSON.stringify(await journalOf(b)).includes(dep.id), "B's Journal never shows A's");

    // Layout sync: B's sync copies nothing of A's; A's sync writes only A's layouts.
    assert.deepEqual((await call(b.cookie, "POST", "/api/layouts/sync-deployments", {})).json().synced, []);
    assert.deepEqual((await call(a.cookie, "POST", "/api/layouts/sync-deployments", {})).json().synced, ["BTCUSDT"]);
    assert.equal((await query("SELECT count(*)::int AS n FROM chart_layouts WHERE user_id = $1 AND name = 'BTCUSDT'",
      [b.id])).rows[0]!.n, 0);

    // Notifications card: each account's own, no other account's executions.
    const card = await call(b.cookie, "GET", "/api/bot/notifications");
    assert.equal(card.statusCode, 200, card.body);
    assert.deepEqual(card.json().recent, []);
  });

  await t.test("(k) OWNER17:ACCT-E review H1: the chart's current trading overlays are the account's own; a deleted account's are nobody's", async () => {
    const a = users[2]!, b = users[3]!;
    const strategy = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
    const dep = async (owner: string | null, delivery: string, deleted = false) => (await query<{ id: string }>(
      `INSERT INTO deployments (strategy_id, symbol, timeframe, params, delivery, status, owner_user_id, owner_deleted_at,
         runtime_state)
       VALUES ($1, 'BTCUSDT', '1h', '{}', $2, 'active', $3, $4, '{"position":"long","entryPrice":101}') RETURNING id`,
      [strategy, delivery, owner, deleted ? new Date() : null])).rows[0]!.id;
    const withState = async (id: string) => {
      await query(`INSERT INTO paper_fills (deployment_id, bar_time, action, price, qty, quote, commission, position_qty,
                     cost_basis, entry_price) VALUES ($1, now(), 'buy', 101, 1, 101, 0, 1, 101, 101)`, [id]);
      await query(`INSERT INTO executions (deployment_id, exchange_order_id, side, order_type, qty, price, status)
                   VALUES ($1, $2, 'BUY', 'LIMIT', 1, 99, 'open')`, [id, `ex-${id}`]);
    };
    const mine = { a3c: await dep(a.id, "3commas"), aPaper: await dep(a.id, "paper"),
      b3c: await dep(b.id, "3commas"), bPaper: await dep(b.id, "paper"),
      deletedPaper: await dep(null, "paper", true), deleted3c: await dep(null, "3commas", true),
      legacy: await dep(null, "3commas") };
    for (const id of Object.values(mine)) await withState(id);
    const current = async (cookie: string) => {
      const r = await call(cookie, "GET", `/api/trading-overlays?symbol=BTCUSDT&from=${Date.now() - 3_600_000}&to=${Date.now()}&scope=current`);
      assert.equal(r.statusCode, 200, r.body);
      return r.body;
    };
    const seen = (body: string) => Object.entries(mine).filter(([, id]) => body.includes(id)).map(([k]) => k).sort();
    assert.deepEqual(seen(await current(a.cookie)), ["a3c", "aPaper"], "A sees only its own current orders and positions");
    assert.deepEqual(seen(await current(b.cookie)), ["b3c", "bPaper"], "B sees only its own");
    assert.deepEqual(seen(await current(adminCookie)), ["legacy"],
      "the owner account sees its legacy (ownerless) automations, never a deleted account's or another account's");
  });

  await t.test("(j) OWNER17:SHARE-01 research files: export only one's own, adopt only into oneself", async () => {
    const [u, v, w] = [users[2]!, users[3]!, users[4]!];
    const failures: string[] = [];
    assert.equal((await call(u.cookie, "POST", "/api/pine", { name: "Share me", source: "//@version=5\nindicator(\"s\")\nplot(close)" })).statusCode, 201);
    const uIds = async () => (await query<{ id: string }>("SELECT id FROM pine_scripts WHERE user_id = $1 ORDER BY id", [u.id])).rows.map((r) => r.id);
    const vCount = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM pine_scripts WHERE user_id = $1", [v.id])).rows[0]!.n;
    const mine = await uIds();
    const listed = ((await call(u.cookie, "GET", "/api/research-files/items")).json().pineScripts as { id: string }[]).map((x) => x.id).sort();
    if (JSON.stringify(listed) !== JSON.stringify(mine)) failures.push(`${u.email}'s exportable scripts are ${JSON.stringify(listed)}`);
    for (const other of [v, w]) {
      const theirs = JSON.stringify((await call(other.cookie, "GET", "/api/research-files/items")).json());
      for (const id of mine) if (theirs.includes(id)) failures.push(`${other.email} lists ${u.email}'s script ${id}`);
      const stolen = await call(other.cookie, "POST", "/api/research-files/export", { select: { pineScripts: mine } });
      if (stolen.statusCode !== 400) failures.push(`${other.email} exported ${u.email}'s scripts: ${stolen.statusCode}`);
    }
    const exported = await call(u.cookie, "POST", "/api/research-files/export", { select: { pineScripts: mine } });
    assert.equal(exported.statusCode, 200, exported.body);
    if (exported.body.includes(u.id) || exported.body.includes(u.email)) failures.push("the file carries the exporter's identity");
    const before = await vCount();
    const adopt = await call(v.cookie, "POST", "/api/research-files/adopt", namesOwner(u.id, { document: exported.json(), select: "all" }));
    assert.equal(adopt.statusCode, 200, adopt.body);
    const adopted = (adopt.json() as { adopted: unknown[] }).adopted.length;
    if (adopted < 1) failures.push("nothing was adopted");
    if (JSON.stringify(await uIds()) !== JSON.stringify(mine)) failures.push(`${u.email}'s scripts changed when ${v.email} adopted`);
    if ((await vCount()) !== before + adopted) failures.push(`${v.email} holds ${await vCount()} scripts, expected ${before + adopted}`);
    if ((await call(w.cookie, "GET", "/api/research-files/imported")).json().results.length !== 0) failures.push(`${w.email} sees imported results`);
    if ((await call(w.cookie, "DELETE", `/api/research-files/imported/${GUESS_UUID}`)).statusCode !== 404) failures.push("a guessed imported id is not 404");
    for (const [method, url] of [["GET", "/api/research-files/items"], ["POST", "/api/research-files/export"],
      ["POST", "/api/research-files/preview"], ["POST", "/api/research-files/adopt"], ["GET", "/api/research-files/imported"]] as const) {
      for (const cookie of [signedOut, staleCookie]) {
        const res = await call(cookie, method, url, method === "POST" ? {} : undefined);
        if (res.statusCode !== 401) failures.push(`${cookie ? "stale" : "signed out"} ${method} ${url}: ${res.statusCode}`);
      }
    }
    assert.deepEqual(failures, [], `Research files crossed accounts:\n${failures.join("\n")}`);
  });

  await t.test("(k) OWNER17:RES-02 recipe results: each account's own, by id, list, re-test source and AI route", async () => {
    const { aiRouteScope } = await import("../src/security/aiTokens");
    const controllerUrl = process.env.RESEARCH_CONTROLLER_URL;
    process.env.RESEARCH_CONTROLLER_URL = "http://127.0.0.1:9"; // nothing listens: no real Research service is read or started
    const failures: string[] = [];
    try {
      const owner = { cookie: adminCookie, id: ADMIN_ID, email: "the owner account" };
      const accounts = [users[7]!, users[8]!, owner];
      const runOf = new Map<string, string>();
      for (const [i, a] of accounts.entries()) {
        const run = `bt-20261218T2${String(i).padStart(5, "0")}Z-0123456789ab`;
        runOf.set(a.id, run);
        await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind, output_scope, symbols)
                     VALUES ($1, $2, true, 'optimizer1y15m', 'search', 'run', '["SOLUSDT"]')`, [run, a.id]);
        await query(`INSERT INTO research_recipe_results (run_id, owner_user_id, kind, state, results)
                     VALUES ($1, $2, 'search', 'completed', $3)`, [run, a.id, JSON.stringify({
          kind: "search", provisional: false, readAt: "2026-12-18T00:00:00Z",
          search: [{ symbol: "SOLUSDT", score: i + 1, metrics: {}, inputs: { secretOf: a.email } }] })]);
      }
      for (const victim of accounts) {
        const run = runOf.get(victim.id)!;
        const own = await call(victim.cookie, "GET", `/api/research/optimize/runs/${run}/results`);
        if (own.statusCode !== 200 || own.json().results?.search?.[0]?.inputs?.secretOf !== victim.email) {
          failures.push(`${victim.email} cannot read its own results: ${own.statusCode} ${own.body.slice(0, 80)}`);
        }
        for (const attacker of accounts.filter((x) => x.id !== victim.id)) {
          for (const [method, url, payload] of [
            ["GET", `/api/research/optimize/runs/${run}/results`], ["GET", `/api/research/optimize/runs/${run}`],
            ["POST", `/api/research/optimize/runs/${run}/stop`, {}], ["GET", `/api/runs/recipe/${run}`],
            ["POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: run }],
          ] as [string, string, object?][]) {
            const res = await call(attacker.cookie, method, url, payload);
            if (res.statusCode !== 404) failures.push(`${attacker.email} → ${victim.email}'s ${method} ${url}: ${res.statusCode} ${res.body.slice(0, 80)}`);
            if (res.body.includes(victim.email)) failures.push(`${attacker.email} saw ${victim.email}'s results via ${url}`);
          }
          const history = (await call(attacker.cookie, "GET", "/api/runs?limit=100")).body;
          if (history.includes(run)) failures.push(`${attacker.email}'s history lists ${victim.email}'s ${run}`);
        }
      }
      // Signed out: 401. An AI connection: no route to recipe results at all (deny-by-default).
      if ((await call(null, "GET", `/api/research/optimize/runs/${runOf.get(users[7]!.id)}/results`)).statusCode !== 401) failures.push("signed-out results read");
      if (aiRouteScope("GET", "/api/research/optimize/runs/:id/results") !== undefined) failures.push("AI tokens reach recipe results");
    } finally {
      if (controllerUrl === undefined) delete process.env.RESEARCH_CONTROLLER_URL; else process.env.RESEARCH_CONTROLLER_URL = controllerUrl;
    }
    assert.deepEqual(failures, [], `Recipe results crossed accounts:\n${failures.join("\n")}`);
  });

  await t.test("a malformed layout id answers 404 like a missing one, never a server error", async () => {
    // JOURNEYS-B J-ISOLATION: PATCH/DELETE /api/layouts/undefined answered 500.
    const caller = users[4]!;
    for (const m of ["GET", "PATCH", "DELETE"]) {
      for (const id of ["undefined", "not-a-uuid", "1"]) {
        const r = await call(caller.cookie, m, `/api/layouts/${id}`, m === "PATCH" ? { name: "x" } : undefined);
        assert.equal(r.statusCode, 404, `${m} /api/layouts/${id} → ${r.statusCode}`);
      }
    }
  });

  // ── OWNER17:ACCT-B: the shared Pine library is read-only built-ins for EVERY account ──
  await t.test("built-in Pine scripts are read-only for every account (the owner's included); copies are private", async () => {
    const builtin = (await query<{ id: string }>(
      `INSERT INTO pine_scripts (name, source, kind, origin, builtin_version, builtin_hash)
       VALUES ('Iso Built-in', '//@version=5\nindicator("B")\nplot(close)', 'indicator', 'builtin', 'test', 'test') RETURNING id`)).rows[0]!.id;
    const snapshot = async () => JSON.stringify((await query("SELECT name, source, revision FROM pine_scripts WHERE id = $1", [builtin])).rows);
    const before = await snapshot();
    const a = users[2]!, b = users[3]!;
    for (const [who, cookie] of [["ordinary", a.cookie], ["owner", adminCookie]] as const) {
      const listed = (await call(cookie, "GET", "/api/pine")).json() as { id: string; owned: boolean }[];
      assert.equal(listed.find((s) => s.id === builtin)?.owned, false, `${who} reads the built-in`);
      const edit = await call(cookie, "PATCH", `/api/pine/${builtin}`, { name: `Renamed by ${who}` });
      assert.equal(edit.statusCode, 403, `${who} PATCH: ${edit.body}`);
      assert.match(edit.json().error, /Built-in scripts are read-only/);
      assert.equal((await call(cookie, "DELETE", `/api/pine/${builtin}`)).statusCode, 403, `${who} DELETE`);
    }
    assert.equal(await snapshot(), before, "no account changed the built-in");
    // Copy to my scripts: saving under the built-in's name makes A's own private copy, editable by A only.
    const copy = await call(a.cookie, "POST", "/api/pine", { name: "Iso Built-in", source: '//@version=5\nindicator("B")\nplot(open)' });
    assert.equal(copy.statusCode, 201, copy.body);
    const copyId = (copy.json() as { id: string; owned: boolean }).id;
    assert.notEqual(copyId, builtin);
    assert.equal((copy.json() as { owned: boolean }).owned, true);
    assert.equal((await call(a.cookie, "PATCH", `/api/pine/${copyId}`, { name: "Iso Built-in (mine)" })).statusCode, 200);
    assert.equal((await call(b.cookie, "GET", `/api/pine/${copyId}`)).statusCode, 404, "a copy is private to its account");
    assert.equal((await call(b.cookie, "PATCH", `/api/pine/${copyId}`, { name: "x" })).statusCode, 404);
    assert.equal(await snapshot(), before, "the copy left the built-in untouched");
  });

  // ── (g) the operator capability: global controls, nobody else's objects ────
  // OWNER17:LANE-D superseded "(g) the admin reaches admin areas … recorded, not asserted" (it only logged
  // the admin's package views as "by design"). New regression, asserted: an account holding the operator
  // capability — the installation owner account AND a second account given `role = 'admin'` — passes the
  // gate on a global control, and still reaches NO other account's objects by id on any owned resource.
  await t.test("(g) the operator capability reaches global controls and no other account's objects", async () => {
    const promoted = await signUp(97);
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [promoted.id]);
    forgetUser(promoted.id);
    for (const [who, cookie] of [["owner account", adminCookie], ["second operator", promoted.cookie]] as const) {
      const ops = await call(cookie, "GET", "/api/ops/status");
      assert.ok(![401, 403].includes(ops.statusCode), `${who}: the global status was refused (${ops.statusCode})`);
      const victim = users[0]!;
      for (const r of resources) {
        const id = createdIds.get(r.name)!.get(victim.n);
        const before = (await r.listOwn(victim)).map((row) => row.id).sort();
        const listed = (await r.listOwn({ ...victim, cookie } as User)).map((row) => row.id);
        assert.ok(!listed.includes(id as string), `${who} lists ${victim.email}'s ${r.name}`);
        for (const probe of r.probes(id, victim, { ...victim, cookie, n: -1 } as User)) {
          const res = await probe.run();
          assert.ok([403, 404, 409].includes(res.statusCode), `${who} ${r.name} ${probe.label}: ${res.statusCode} ${res.body}`);
        }
        assert.deepEqual((await r.listOwn(victim)).map((row) => row.id).sort(), before,
          `${victim.email}'s ${r.name} changed after the ${who}'s probes`);
      }
      const layoutId = createdIds.get("layout")!.get(victim.n);
      assert.equal((await call(cookie, "GET", `/api/layouts/${layoutId}`)).statusCode, 404, `${who} read a layout by id`);
    }
    // LANE-D review M1: backtest-versus-live parity pairs the caller's own backtest with a deployment; the
    // deployment (its live signal list) must be the caller's own too — a second operator included.
    const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
    const { rows: [ownBacktest] } = await query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
         slippage_ticks, status, owner_user_id)
       VALUES ($1, 'BTCUSDT', '15m', '2025-01-01', '2025-02-01', '{}', 1000, 0.1, 2, 'done', $2) RETURNING id`,
      [strategy!.id, promoted.id]);
    const deploy = async (cookie: string) => {
      const res = await call(cookie, "POST", "/api/deployments",
        { strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "15m", delivery: "paper", buyQuoteQty: 10 });
      assert.equal(res.statusCode, 201, res.body);
      return (res.json() as { id: string }).id;
    };
    const ownDeployment = await deploy(promoted.cookie);
    const foreignDeployment = await deploy(users[4]!.cookie);
    const parity = (dep: string) => call(promoted.cookie, "GET", `/api/backtests/${ownBacktest!.id}/parity?deploymentId=${dep}`);
    const own = await parity(ownDeployment);
    assert.equal(own.statusCode, 200, `the operator's own pair: ${own.body}`);
    const foreign = await parity(foreignDeployment);
    assert.equal(foreign.statusCode, 404, `the operator read another account's deployment through parity: ${foreign.body}`);
    assert.equal(foreign.json().error, "deployment not found");

    // The owner account's own Research-repo results are not the second operator's (owner decision).
    const board = await call(promoted.cookie, "GET", "/api/optimizer/trees");
    assert.equal(board.statusCode, 404, board.body);
    assert.equal(board.json().code, "owner_research");
  });

  // ── push: an alert owned by A delivers only to A's subscriptions ───────────
  await t.test("push delivery selects only the owner's devices (repository seam)", async () => {
    const a = users[7]!, b = users[8]!;
    // Relative to what each already holds (the forged-owner subtest registered
    // one device per user as the caller).
    const endpointsOf = async (u: User) => (await pushRepo.listSubscriptions(u.id)).map((x) => x.endpoint).sort();
    const aBefore = await endpointsOf(a), bBefore = await endpointsOf(b);
    const devA = DEVICE("dev-a").endpoint, devB = DEVICE("dev-b").endpoint;
    assert.equal((await call(a.cookie, "POST", "/api/push/subscribe", DEVICE("dev-a"))).json().devices, aBefore.length + 1);
    assert.equal((await call(b.cookie, "POST", "/api/push/subscribe", DEVICE("dev-b"))).json().devices, bBefore.length + 1);
    // This is exactly the selection `alerts/webPush.ts sendPush({userId})` makes
    // before any network call: `listSubscriptions(userId)`.
    const aSet = await endpointsOf(a), bSet = await endpointsOf(b);
    assert.deepEqual(aSet, [...aBefore, devA].sort(), "A's fan-out set is A's devices and only those");
    assert.deepEqual(bSet, [...bBefore, devB].sort(), "B's fan-out set is B's devices and only those");
    assert.ok(!aSet.some((e) => bSet.includes(e)), "A's and B's delivery sets overlap");
    // Over HTTP: B unsubscribing A's endpoint removes nothing of A's.
    const bUnsub = await call(b.cookie, "POST", "/api/push/unsubscribe", { endpoint: devA });
    assert.equal(bUnsub.statusCode, 200, bUnsub.body);
    assert.equal(bUnsub.json().devices, bBefore.length + 1, "B's own device count is unchanged");
    assert.equal((await call(a.cookie, "GET", "/api/push/vapid")).json().devices, aBefore.length + 1, "A's device survived B's unsubscribe");
    assert.ok((await endpointsOf(a)).includes(devA));
    // And A unsubscribing its own removes only A's.
    assert.equal((await call(a.cookie, "POST", "/api/push/unsubscribe", { endpoint: devA })).json().devices, aBefore.length);
    assert.equal((await call(b.cookie, "GET", "/api/push/vapid")).json().devices, bBefore.length + 1, "B's device survived A's unsubscribe");
  });

  // ── unverified: reaches the chart, but not money features ──────────────────
  await t.test("an unverified account controls its own chart data and is held back from money features", async () => {
    assert.equal((await call(unverified.cookie, "POST", "/api/watchlists", { name: "u", symbols: [] })).statusCode, 201);
    // OWNER17 ACCT-C: its own (empty) automations are listed like every account's, but money
    // features stay locked until the email is verified AND two-factor is on (every live order and
    // activation needs the account's own step-up).
    const own = await call(unverified.cookie, "GET", "/api/deployments");
    assert.equal(own.statusCode, 200);
    assert.deepEqual(own.json(), []);
    assert.equal((await call(unverified.cookie, "GET", "/api/auth/me")).json().user.moneyFeaturesUnlocked, false);
  });

  // ── the rest of the owned surface: profile, onboarding, 2FA, packages, sessions
  // Last, because logout-all ends a session the earlier subtests use.
  await t.test("profile, onboarding, 2FA status, package membership and logout-all are each the caller's own", async () => {
    const a = users[9]!, b = users[8]!;
    const nameOf = async (u: User) => (await call(u.cookie, "GET", "/api/auth/me")).json().user.displayName as string;

    // Profile: A renames itself; a body naming A changes only B.
    assert.equal((await call(a.cookie, "PATCH", "/api/auth/profile", { displayName: "A Renamed" })).statusCode, 200);
    assert.equal(await nameOf(a), "A Renamed");
    assert.equal(await nameOf(b), `User ${b.n}`, "A's rename changed B");
    assert.equal((await call(b.cookie, "PATCH", "/api/auth/profile", namesOwner(a.id, { displayName: "B Renamed" }))).statusCode, 200);
    assert.equal(await nameOf(a), "A Renamed", "a profile body naming A changed A");
    assert.equal(await nameOf(b), "B Renamed");

    // Onboarding writes a watchlist for the caller only.
    assert.equal((await call(a.cookie, "POST", "/api/auth/onboarding", namesOwner(b.id,
      { displayName: "A Onboarded", symbols: ["ADAUSDT"], watchlistName: "ONBOARD-A" }))).statusCode, 200);
    assert.ok((await call(a.cookie, "GET", "/api/watchlists")).json().some((l: { name: string }) => l.name === "ONBOARD-A"));
    for (const other of users.filter((u) => u.id !== a.id)) {
      assert.ok(!(await call(other.cookie, "GET", "/api/watchlists")).json().some((l: { name: string }) => l.name === "ONBOARD-A"),
        `${other.email} received A's onboarding watchlist`);
    }
    assert.equal((await call(b.cookie, "GET", "/api/auth/me")).json().user.onboarded, false, "A's onboarding marked B onboarded");

    // 2FA status is per account: A turns it on (the repository seam the
    // package test uses); B's stays off.
    const { startTotpSetup, enableTotp } = await import("../src/repositories/accountSecurity");
    const secure = async (u: User) => {
      await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [u.id]);
      await startTotpSetup(u.id, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
      await enableTotp(u.id);
      forgetUser(u.id);
    };
    await secure(a);
    assert.equal((await call(a.cookie, "GET", "/api/auth/2fa/status")).json().enabled, true);
    assert.equal((await call(b.cookie, "GET", "/api/auth/2fa/status")).json().enabled, false, "A's 2FA shows as B's");

    // Package membership: A's (pre-retirement) join request; B's portfolio shows none of it.
    // OWNER17:PKG: Packages are retired (§8.4), so the request is seeded through the ledger
    // and joining answers 410 for A as for everyone.
    const pkgRepo = await import("../src/repositories/packages");
    const packageId = await pkgRepo.createPackage({ name: "Iso 1M", term: "month", minAmount: "100", tradePercent: "25", actor: ADMIN_ID });
    const cohortId = await pkgRepo.scheduleNextCohort(packageId, new Date());
    await pkgRepo.setPackageStatus(packageId, "active", ADMIN_ID);
    const joined = await call(a.cookie, "POST", `/api/packages/cohorts/${cohortId}/join`, namesOwner(b.id, {}));
    assert.equal(joined.statusCode, 410, joined.body);
    const membershipId = await pkgRepo.requestMembership(a.id, cohortId);
    const { rows: memberRows } = await query<{ user_id: string }>("SELECT user_id FROM memberships WHERE id = $1", [membershipId]);
    assert.equal(memberRows[0]!.user_id, a.id, "the membership is A's");
    assert.equal((await query("SELECT 1 FROM memberships WHERE user_id = $1", [b.id])).rowCount, 0, "the refused join named B and created nothing");
    assert.equal((await call(a.cookie, "GET", "/api/portfolio")).json().pending.length, 1);
    for (const other of users.filter((u) => u.id !== a.id)) {
      const body = JSON.stringify((await call(other.cookie, "GET", "/api/portfolio")).json());
      assert.ok(!body.includes(membershipId), `${other.email}'s portfolio shows A's membership`);
      assert.deepEqual((await call(other.cookie, "GET", "/api/portfolio")).json().pending, [], `${other.email} has A's pending request`);
    }

    // Logout-all ends A's sessions and nobody else's.
    assert.equal((await call(a.cookie, "POST", "/api/auth/logout-all")).statusCode, 200);
    assert.equal((await call(a.cookie, "GET", "/api/watchlists")).statusCode, 401, "A's old session survived logout-all");
    for (const other of users.filter((u) => u.id !== a.id)) {
      assert.equal((await call(other.cookie, "GET", "/api/watchlists")).statusCode, 200, `A's logout-all ended ${other.email}'s session`);
    }
  });
});
