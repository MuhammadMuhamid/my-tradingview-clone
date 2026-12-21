/** R25 reliability: a blocked API thread is logged, with the requests in flight across the stall. */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { watchStalls } from "../src/runtime/stallWatch";

test("a blocked event loop is logged once it is free, naming the request in flight", async () => {
  const warnings: { obj: Record<string, unknown>; msg: string }[] = [];
  const app = Fastify({ logger: false });
  const stop = watchStalls(app, { warn: ((obj: Record<string, unknown>, msg: string) => warnings.push({ obj, msg })) as never });
  app.get("/block", async () => {
    const until = Date.now() + 3_000; // a synchronous stall, as a runaway computation on the API thread would be
    while (Date.now() < until) { /* busy */ }
    return { ok: true };
  });
  try {
    await new Promise((r) => setTimeout(r, 600)); // the watch has ticked at least once
    const res = await app.inject({ method: "GET", url: "/block?secret=not-logged" });
    assert.equal(res.statusCode, 200);
    await new Promise((r) => setTimeout(r, 700));
    const stall = warnings.find((w) => w.msg === "the API thread was blocked");
    assert.ok(stall, JSON.stringify(warnings));
    assert.ok((stall!.obj.stalledMs as number) >= 2_000);
    assert.ok((stall!.obj.inFlight as string[]).some((r) => r.startsWith("GET /block (")), JSON.stringify(stall!.obj.inFlight));
    assert.ok(!JSON.stringify(stall!.obj).includes("secret"), "no query string is logged");
  } finally {
    stop();
    await app.close();
  }
});

test("an ordinary request leaves nothing behind and logs nothing", async () => {
  const warnings: unknown[] = [];
  const app = Fastify({ logger: false });
  const stop = watchStalls(app, { warn: (() => warnings.push(1)) as never });
  app.get("/ok", async () => ({ ok: true }));
  try {
    assert.equal((await app.inject({ method: "GET", url: "/ok" })).statusCode, 200);
    await new Promise((r) => setTimeout(r, 1_200));
    assert.equal(warnings.length, 0);
  } finally {
    stop();
    await app.close();
  }
});
