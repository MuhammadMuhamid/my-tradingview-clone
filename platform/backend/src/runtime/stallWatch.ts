/**
 * R25 reliability — say so when the API thread stops answering.
 *
 * The preview backend once logged nothing at all for 207 s (07:24:05–07:27:33
 * UTC, 2026-12-21) and then completed every request at once: the event loop
 * was blocked, and nothing recorded by what. This records it the next time:
 *
 *  - a timer that should fire every TICK_MS notes how late it was; a lag over
 *    STALL_MS is logged once the loop is free again, with the requests that
 *    were in flight across it (method, path without the query, age), memory,
 *    and the garbage-collection time spent during the stall;
 *  - a single garbage collection over GC_LOG_MS is logged on its own.
 *
 * It only observes: no request is changed, delayed or refused. Paths are
 * logged without query strings (they can carry ids, never secrets).
 */
import { PerformanceObserver, constants as perfConstants } from "node:perf_hooks";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";

const TICK_MS = 500;
export const STALL_MS = Number(process.env.STALL_LOG_MS ?? 2_000);
const GC_LOG_MS = 1_000;
/** Requests that stay open by design (server-sent streams, live long-polls). */
const LONG_LIVED = /^\/api\/market\/v1\/(stream|live)\/|\/events\/stream$|\/stream$/;

interface InFlight { method: string; path: string; startedAt: number; endedAt?: number }

export function watchStalls(app: FastifyInstance, log: Pick<FastifyBaseLogger, "warn">): () => void {
  const inFlight = new Map<string, InFlight>();
  app.addHook("onRequest", async (req) => {
    inFlight.set(req.id, { method: req.method, path: req.url.split("?")[0] ?? "", startedAt: Date.now() });
  });
  // A request the stall itself held up usually finishes inside it, before this
  // thread can look: the last few seconds of finished requests are kept too.
  const recent: InFlight[] = [];
  const done = async (req: { id: string }): Promise<void> => {
    const r = inFlight.get(req.id);
    inFlight.delete(req.id);
    if (!r) return;
    const now = Date.now();
    recent.push({ ...r, endedAt: now });
    while (recent.length > 0 && (recent.length > 500 || recent[0]!.endedAt! < now - 10_000 - STALL_MS)) recent.shift();
  };
  app.addHook("onResponse", done);
  app.addHook("onRequestAbort", done);

  let gcMs = 0;
  const gcKinds: Record<number, string> = {
    [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: "major", [perfConstants.NODE_PERFORMANCE_GC_MINOR]: "minor",
    [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental", [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: "weakcb",
  };
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcMs += entry.duration;
      if (entry.duration >= GC_LOG_MS) {
        const kind = ((entry as unknown as { detail?: { kind?: number } }).detail)?.kind;
        log.warn({ gcMs: Math.round(entry.duration), kind: kind !== undefined ? gcKinds[kind] ?? kind : null,
          heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576) }, "long garbage collection on the API thread");
      }
    }
  });
  gc.observe({ entryTypes: ["gc"] });

  let expected = Date.now() + TICK_MS;
  let gcAtTick = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - expected;
    if (lag >= STALL_MS) {
      const mem = process.memoryUsage();
      const stalledSince = now - lag - TICK_MS;
      log.warn({
        stalledMs: lag,
        gcMsDuringStall: Math.round(gcMs - gcAtTick),
        heapUsedMb: Math.round(mem.heapUsed / 1048576), rssMb: Math.round(mem.rss / 1048576),
        // Requests that were running when the stall began (still running, or finished inside it).
        // Newest first (the one that started the stall began just before it), without the long-lived
        // streams, which are always open and would push it out of the list (perf review minor).
        inFlight: [...inFlight.values(), ...recent.filter((r) => r.endedAt! >= stalledSince)]
          .filter((r) => r.startedAt <= stalledSince + TICK_MS && !LONG_LIVED.test(r.path))
          .sort((a, b) => b.startedAt - a.startedAt).slice(0, 30)
          .map((r) => `${r.method} ${r.path} (${Math.round(((r.endedAt ?? now) - r.startedAt) / 1000)} s${r.endedAt ? ", done" : ""})`),
      }, "the API thread was blocked");
    }
    gcAtTick = gcMs;
    expected = now + TICK_MS;
  }, TICK_MS);
  timer.unref();
  return () => { clearInterval(timer); gc.disconnect(); };
}
