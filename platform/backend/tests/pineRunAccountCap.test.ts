/**
 * OWNER17:CMP-06 review M2 — interactive Pine runs stay on this server (an
 * owner decision), but one account holds at most `PINE_MAX_RUNS_PER_ACCOUNT`
 * of the shared pool's places at once; another account is not held by it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_RUNS_PER_ACCOUNT, withRunSlot } from "../src/api/routes/pine";

type Reply = { code: (n: number) => Reply; header: (k: string, v: string) => Reply; send: (b: unknown) => Reply;
  sent: { status: number; body: unknown; headers: Record<string, string> } | null };
const reply = (): Reply => {
  const r: Reply = {
    sent: null,
    code(n) { r.sent = { ...(r.sent ?? { body: null, headers: {} }), status: n }; return r; },
    header(k, v) { r.sent = { ...(r.sent ?? { status: 200, body: null, headers: {} }), headers: { ...(r.sent?.headers ?? {}), [k]: v } }; return r; },
    send(b) { r.sent = { ...(r.sent ?? { status: 200, headers: {} }), body: b } as Reply["sent"]; return r; },
  };
  return r;
};
const as = (id: string) => ({ user: { id, role: "user", sessionVersion: 1 } }) as never;

test("one account's interactive script runs are capped; another account's are not held by them", async () => {
  assert.ok(MAX_RUNS_PER_ACCOUNT >= 1);
  const release: (() => void)[] = [];
  const held = Array.from({ length: MAX_RUNS_PER_ACCOUNT }, () =>
    withRunSlot(as("ada"), reply() as never, () => new Promise<string>((done) => release.push(() => done("ran")))));
  const over = reply();
  let ran = false;
  await withRunSlot(as("ada"), over as never, async () => { ran = true; });
  assert.equal(ran, false, "the extra run did not start");
  assert.equal(over.sent?.status, 429);
  assert.equal(over.sent?.headers["retry-after"], "1", "the chart waits on retry-after and asks again");
  assert.equal((over.sent?.body as { code: string }).code, "pine_busy");
  assert.equal(await withRunSlot(as("bob"), reply() as never, async () => "bob ran"), "bob ran", "another account is not held");
  for (const go of release) go();
  assert.deepStrictEqual(await Promise.all(held), Array(MAX_RUNS_PER_ACCOUNT).fill("ran"));
  assert.equal(await withRunSlot(as("ada"), reply() as never, async () => "again"), "again", "places are given back");
  // A run that throws gives its place back too.
  await assert.rejects(withRunSlot(as("ada"), reply() as never, async () => { throw new Error("boom"); }), /boom/);
  const fill = Array.from({ length: MAX_RUNS_PER_ACCOUNT }, () => withRunSlot(as("ada"), reply() as never, async () => "ok"));
  assert.deepStrictEqual(await Promise.all(fill), Array(MAX_RUNS_PER_ACCOUNT).fill("ok"));
});
