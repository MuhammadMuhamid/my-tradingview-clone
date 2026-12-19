/** Item 9 (review L3): the operator's release command against a real database. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_release_email`;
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

test("an unverified registration's summary names what it holds; a verified one is refused", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  after(() => closePool());
  await migrate();
  const { activityOf, releaseRefusal } = await import("../src/scripts/releaseUnverifiedEmail");
  const { getUserByEmail } = await import("../src/repositories/users");

  const { rows } = await query<{ id: string }>(
    "INSERT INTO users (email, display_name, role) VALUES ('squat@example.test', 'S', 'user') RETURNING id");
  const id = rows[0]!.id;
  await query("INSERT INTO watchlists (user_id, name, symbols) VALUES ($1, 'w', '{}')", [id]);
  const squat = (await getUserByEmail(" Squat@Example.test "))!;
  assert.equal(squat.id, id, "the address is matched exactly (trimmed, case-insensitive), not fuzzily");
  assert.equal(releaseRefusal(squat), null);
  const summary = await activityOf(id);
  assert.match(summary, /last sign-in never; watchlists 1, scripts 0, backtests 0, alerts 0/);

  await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [id]);
  assert.match(releaseRefusal((await getUserByEmail("squat@example.test"))!)!, /verified/);
});
