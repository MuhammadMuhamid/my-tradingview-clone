/**
 * R25: chart history reads over the caps WAIT for a slot (bounded) instead of a 429.
 * The caps on work running are unchanged; waiting is bounded per account, in all, and in time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHistoryAdmission } from "../src/api/historyAdmission";

const req = (id: string) => ({ user: { id } }) as never;
function reply() {
  const raw = Object.assign(new EventEmitter(), { writableFinished: false });
  const r = { status: 0, body: undefined as unknown, raw,
    code(n: number) { r.status = n; return r; }, header() { return r; }, send(b: unknown) { r.body = b; return r; } };
  return r;
}
const HEAVY = 50_000;

test("a third chart read of one account waits for a slot, then runs — no 429", async () => {
  const admit = createHistoryAdmission({ perAccount: 2, server: 4 });
  const a = admit(req("u"), reply() as never, HEAVY), b = admit(req("u"), reply() as never, HEAVY);
  assert.ok(a.ok && b.ok);
  const r3 = reply();
  const third = admit.waiting(req("u"), r3 as never, HEAVY);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(admit.queued(), 1, "waiting, not refused");
  assert.equal(r3.status, 0);
  if (a.ok) a.release();
  const got = await third;
  assert.ok(got.ok, "admitted when a slot freed");
  assert.equal(r3.status, 0, "no 429 was sent");
  assert.equal(admit.queued(), 0);
  // The running cap still holds: with the waiter admitted, the account is at 2 again.
  assert.equal(admit(req("u"), reply() as never, HEAVY).ok, false);
});

test("waiting is bounded per account and refused past it with the same 429", async () => {
  const admit = createHistoryAdmission({ perAccount: 1, server: 4, perAccountWaiting: 2, maxWaitMs: 5_000 });
  const held = admit(req("u"), reply() as never, HEAVY);
  const w1 = admit.waiting(req("u"), reply() as never, HEAVY), w2 = admit.waiting(req("u"), reply() as never, HEAVY);
  const r = reply();
  const over = await admit.waiting(req("u"), r as never, HEAVY);
  assert.equal(over.ok, false);
  assert.equal(r.status, 429);
  // Another account is not affected by u's queue.
  const other = await admit.waiting(req("v"), reply() as never, HEAVY);
  assert.ok(other.ok);
  if (held.ok) held.release();
  const first = await w1;
  assert.ok(first.ok, "first in, first admitted");
  if (first.ok) first.release();
  const second = await w2;
  assert.ok(second.ok);
  if (second.ok) second.release();
  if (other.ok) other.release();
});

test("a wait longer than the bound ends in the same 429; a client that leaves takes no slot", async () => {
  const admit = createHistoryAdmission({ perAccount: 1, server: 4, maxWaitMs: 60 });
  const held = admit(req("u"), reply() as never, HEAVY);
  const r = reply();
  const late = await admit.waiting(req("u"), r as never, HEAVY);
  assert.equal(late.ok, false);
  assert.equal(r.status, 429);
  const gone = reply();
  const leaving = admit.waiting(req("u"), gone as never, HEAVY);
  await new Promise((r2) => setTimeout(r2, 10));
  gone.raw.emit("close");
  assert.equal((await leaving).ok, false);
  assert.equal(gone.status, 0, "nothing is sent to a client that has gone");
  assert.equal(admit.queued(), 0);
  if (held.ok) held.release();
  const again = admit(req("u"), reply() as never, HEAVY);
  assert.ok(again.ok, "the slot came back: the leaver took none");
});

test("light reads never wait or take a slot", async () => {
  const admit = createHistoryAdmission({ perAccount: 0, server: 0 });
  assert.ok((await admit.waiting(req("u"), reply() as never, 1_000)).ok);
});

test("R26-C7: a few accounts cannot fill the whole server queue; others still get to wait", async () => {
  const admit = createHistoryAdmission({ perAccount: 1, server: 64, perAccountWaiting: 8, serverWaiting: 32, maxWaitMs: 300 });
  const held: { ok: true; release: () => void }[] = [];
  const pending: Promise<unknown>[] = [];
  // Four flooding accounts: each runs one read and tries to queue its 8.
  for (const u of ["a", "b", "c", "d"]) {
    const h = admit(req(u), reply() as never, HEAVY);
    if (h.ok) held.push(h);
    for (let i = 0; i < 8; i++) pending.push(admit.waiting(req(u), reply() as never, HEAVY));
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(admit.queued() < 32, `the flood left room in the queue (${admit.queued()} waiting)`);
  // A fifth account, already at its running cap, can still wait instead of getting a 429.
  const e = admit(req("e"), reply() as never, HEAVY);
  const r = reply();
  const waitE = admit.waiting(req("e"), r as never, HEAVY);
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(r.status, 0, "not refused");
  if (e.ok) e.release();
  assert.ok((await waitE as { ok: boolean }).ok);
  for (const h of held) h.release();
  const results = await Promise.all(pending) as { ok: boolean; release?: () => void }[];
  for (const x of results) if (x.ok) x.release?.();
});
