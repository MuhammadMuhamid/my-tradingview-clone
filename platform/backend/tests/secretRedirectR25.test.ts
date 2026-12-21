/**
 * R25 security audit: every Platform → Bot request whose BODY carries a
 * deployment's webhook secret refuses redirects, as `deliver` already does.
 *
 * `fetch` follows 307/308 by default and re-sends the same method AND body to
 * the new location, so a receiver (or anything in front of it) answering with
 * a redirect would hand the decrypted secret to whatever host it names — past
 * `validateWebhookUrl`, which only checked the first URL.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readWebhookBotStatus } from "../src/operations/botStatus";
import { readStrategyExecutionEvidence } from "../src/timeline/botEvidenceClient";

const secret = "s".repeat(40);
const dep = { delivery: "custom" as const, webhookUrl: "https://bot.alphawebstudioz.com/api/webhooks/signal_bots",
  secret, symbol: "BTCUSDT" };

function capture(): { fetchImpl: typeof fetch; seen: RequestInit[] } {
  const seen: RequestInit[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(init ?? {});
    return new Response("{}", { status: 503 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

test("Bot operational status read refuses redirects (its body carries the webhook secret)", async () => {
  const { fetchImpl, seen } = capture();
  await readWebhookBotStatus([dep], fetchImpl);
  assert.equal(seen.length, 1, "the status endpoint was asked once");
  assert.match(String(seen[0]!.body), /"secret"/);
  assert.equal(seen[0]!.redirect, "error");
});

test("strategy execution evidence read refuses redirects (its body carries the webhook secret)", async () => {
  const { fetchImpl, seen } = capture();
  await readStrategyExecutionEvidence(dep, { action: "buy", dedupeKey: "L-1788264000000" }, fetchImpl);
  assert.equal(seen.length, 1);
  assert.match(String(seen[0]!.body), /"secret"/);
  assert.equal(seen[0]!.redirect, "error");
});

test("live runner's receiver position sync refuses redirects (source check: it uses the global fetch)", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "engine", "liveRunner.ts"), "utf8");
  const at = src.indexOf("await fetch(group.url");
  assert.ok(at > 0, "the position sync request is where this test expects it");
  const call = src.slice(at, src.indexOf("});", at));
  assert.match(call, /secret: group\.secret/);
  assert.match(call, /redirect: "error"/);
});
