/**
 * REVIEW-TA-09: the library renamed two entries (the Jurik approximations).
 * A database seeded under the old names must end with ONE copy under the new
 * name, not two, and nothing a user wrote or edited may be touched.
 *
 * Runs against a real PostgreSQL in its OWN database (`<test db>_libseed`),
 * dropped and recreated here, so it never touches the shared test database.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_libseed`;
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

test("renamed library entries: moved in place, retired if already installed, user work untouched, idempotent", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { seedIndicatorLibrary, sourceHash, RENAMED_LIBRARY_SCRIPTS, LIBRARY_VERSION } = await import("../src/pine/librarySeed");
  const { INDICATOR_LIBRARY } = await import("../src/pine/library");
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  after(() => closePool());
  await migrate();

  const renamed = Object.entries(RENAMED_LIBRARY_SCRIPTS);
  assert.equal(renamed.length, 2);
  const [jmaOld, jmaNew] = renamed[0]!;
  const [rsxOld, rsxNew] = renamed[1]!;
  for (const name of [jmaNew, rsxNew]) assert.ok(INDICATOR_LIBRARY.some((e) => e.name === name), `${name} ships`);
  const oldSource = (name: string) => `//@version=5\nindicator("${name}")\nplot(close)\n`;
  const builtin = (name: string, source: string, hash = sourceHash(source)) => query(
    `INSERT INTO pine_scripts (name, source, kind, origin, builtin_version, builtin_hash)
     VALUES ($1, $2, 'indicator', 'builtin', '3', $3) RETURNING id`, [name, source, hash]);
  const library = async () => (await query<{ id: string; name: string; source: string; origin: string; builtin_version: string }>(
    "SELECT id, name, source, origin, builtin_version FROM pine_scripts WHERE user_id IS NULL")).rows;

  // A TA-08 installation: JMA unedited under its old name, RSX edited by the admin.
  const jmaId = (await builtin(jmaOld!, oldSource(jmaOld!))).rows[0]!.id as string;
  await builtin(rsxOld!, oldSource(rsxOld!) + "// tuned\n", sourceHash(oldSource(rsxOld!)));
  // A user's own script under the old name.
  await query("INSERT INTO pine_scripts (user_id, name, source, kind) VALUES ($1, $2, $3, 'indicator')",
    [ADMIN_USER_ID, jmaOld, "// mine"]);

  const first = await seedIndicatorLibrary();
  assert.deepEqual(first.failed, []);
  let rows = await library();
  const byName = new Map(rows.map((r) => [r.name, r]));
  assert.equal(byName.has(jmaOld!), false, "the old JMA row is gone");
  assert.equal(byName.get(jmaNew!)?.id, jmaId, "renamed in place: same row, same id");
  assert.equal(byName.get(jmaNew!)?.source, INDICATOR_LIBRARY.find((e) => e.name === jmaNew)!.source);
  assert.equal(byName.get(jmaNew!)?.builtin_version, LIBRARY_VERSION);
  assert.ok(byName.get(rsxOld!)?.source.endsWith("// tuned\n"), "an edited copy is kept");
  assert.ok(byName.has(rsxNew!), "and the new entry installed beside it");
  assert.equal(rows.length, INDICATOR_LIBRARY.length + 1, "one row per entry, plus the kept edit");
  const mine = await query<{ source: string }>("SELECT source FROM pine_scripts WHERE user_id = $1 AND name = $2", [ADMIN_USER_ID, jmaOld]);
  assert.equal(mine.rows[0]?.source, "// mine", "a user's own script is never touched");

  // Second run: nothing to do.
  const second = await seedIndicatorLibrary();
  assert.equal(second.installed + second.updated, 0);
  assert.equal((await library()).length, rows.length);

  // A database that already holds both names (seeded by TA-09 before this fix): the stale copy goes.
  const staleId = (await builtin(jmaOld!, oldSource(jmaOld!))).rows[0]!.id as string;
  const third = await seedIndicatorLibrary();
  assert.ok(third.results.some((r) => r.name === jmaOld && r.outcome === "retired"));
  rows = await library();
  assert.equal(rows.some((r) => r.id === staleId), false);
  assert.equal(rows.filter((r) => r.name === jmaNew).length, 1);
});
