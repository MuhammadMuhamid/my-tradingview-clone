import type { FastifyReply, FastifyRequest } from "fastify";
import { userIdOf } from "../security/requestUser";

/**
 * The most SOURCE bars one history request may cover, for every account (ACCT-A)
 * (backfill/ensure in `routes/data.ts`, the market candles GET in
 * `routes/marketCatalog.ts`); a longer request is clamped to the newest bars,
 * not refused.
 *
 * The chart's default depth backfills ceil(10,000 * 1.1) = 11,000 bars of a
 * native resolution, but a derived resolution multiplies that by its factor
 * (5s is 55,000 one-second bars; 25m is 55,000 five-minute bars). The ceiling
 * is therefore the same 200,000 source rows the candles GET will serve
 * (`MAX_SOURCE_ROWS` in `data/resolvedCandles`): a window the chart could never
 * draw is refused; everything it can draw is allowed. 200,000 bars is ~30 MB
 * held for one request, bounded further by the in-flight limits below. Without
 * a ceiling any signed-in account could make the API process (which also hosts
 * LiveRunner) hold years of 1m bars in memory at once. OWNER17:ACCT-A: one
 * bound for every account; the administrator's uncapped (streamed) backfill is
 * gone with the account tiers.
 */
export const MAX_HISTORY_BARS = 200_000;

/**
 * Source bars from which an account's request counts as heavy.
 *
 * Below this it takes no slot: a chart's default depth (11,000 native bars) and
 * its tail repairs (a handful of bars) hold about 3 MB at most, and gating them
 * made a layout with more panes than slots fail to load or silently keep stale
 * candles. A derived resolution's deep window (55,000 source bars) is heavy.
 */
export const HEAVY_HISTORY_BARS = 20_000;

/** Heavy history requests one account may have running at once. */
export const ACCOUNT_MAX_HISTORY_IN_FLIGHT = 2;

/**
 * Heavy history requests ALL accounts together may have running at
 * once, across every route. A per-account cap alone does not bound memory, and
 * this process also hosts LiveRunner on a 916 MB t3.micro by default: at ~30 MB
 * each this holds the worst case near 120 MB however many accounts sign up.
 */
export const SERVER_MAX_HISTORY_IN_FLIGHT = 4;

/** What a refused request is told; `lib/api.ts` waits this long and asks again. */
const RETRY_AFTER_SECONDS = 2;

export type HistoryAdmission = ((
  req: FastifyRequest, reply: FastifyReply,
  /** Source bars the request covers; omitted means the caller already judged it heavy. */
  sourceBars?: number,
) => { ok: false } | { ok: true; release: () => void }) & {
  /**
   * R25: the same admission, but a request over the caps WAITS for a slot (in
   * arrival order) instead of being refused at once — a chart grid opening
   * four panes no longer gets two 429s and a 2 s retry loop. The caps on work
   * RUNNING are unchanged; only waiting is added, and it is bounded: at most
   * `perAccountWaiting` per account and `serverWaiting` in all wait, each for
   * at most `maxWaitMs`; past either, the same 429 as before. A waiting request
   * holds no data, and one whose client goes away leaves the queue.
   */
  waiting: (req: FastifyRequest, reply: FastifyReply, sourceBars?: number) =>
    Promise<{ ok: false } | { ok: true; release: () => void }>;
  /** Requests waiting now (tests, diagnostics). */
  queued: () => number;
};

const NOTHING_HELD = { ok: true as const, release: () => {} };

export const ACCOUNT_MAX_HISTORY_WAITING = 8;
export const SERVER_MAX_HISTORY_WAITING = 32;
export const HISTORY_MAX_WAIT_MS = 30_000;
/** Past half the server queue, how many an account may still have waiting. */
const FAIR_SHARE_WAITING = 2;

/*
 * The caps on heavy history work running at once (the span itself is clamped by
 * each route), the same for every account. `ok: false` means it has
 * replied 429.
 */
export function createHistoryAdmission(
  limits: { perAccount: number; server: number; perAccountWaiting?: number; serverWaiting?: number; maxWaitMs?: number } = {
    perAccount: ACCOUNT_MAX_HISTORY_IN_FLIGHT, server: SERVER_MAX_HISTORY_IN_FLIGHT,
  },
): HistoryAdmission {
  const perAccountWaiting = limits.perAccountWaiting ?? ACCOUNT_MAX_HISTORY_WAITING;
  const serverWaiting = limits.serverWaiting ?? SERVER_MAX_HISTORY_WAITING;
  const maxWaitMs = limits.maxWaitMs ?? HISTORY_MAX_WAIT_MS;
  const inFlight = new Map<string, number>();
  let total = 0;
  interface Waiter { user: string; admit: () => void }
  const queue: Waiter[] = [];
  const waitingBy = new Map<string, number>();

  const canRun = (user: string): boolean => (inFlight.get(user) ?? 0) < limits.perAccount && total < limits.server;
  const refuse = (reply: FastifyReply, running: number): { ok: false } => {
    void reply.code(429).header("retry-after", String(RETRY_AFTER_SECONDS)).send({
      error: running >= limits.perAccount
        ? `This account already has ${running} history requests loading; ` +
          "wait for one to finish and try again."
        : "The server is busy loading history for other accounts; try again shortly.",
    });
    return { ok: false };
  };
  const leaveQueue = (w: Waiter): void => {
    const at = queue.indexOf(w);
    if (at < 0) return;
    queue.splice(at, 1);
    const left = (waitingBy.get(w.user) ?? 1) - 1;
    if (left <= 0) waitingBy.delete(w.user); else waitingBy.set(w.user, left);
  };
  /** Start every waiter that may run now, oldest first. */
  const pump = (): void => {
    for (let i = 0; i < queue.length && total < limits.server;) {
      const w = queue[i]!;
      if (canRun(w.user)) { leaveQueue(w); w.admit(); } else i += 1;
    }
  };
  const take = (user: string): { ok: true; release: () => void } => {
    inFlight.set(user, (inFlight.get(user) ?? 0) + 1);
    total += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        total -= 1;
        const left = (inFlight.get(user) ?? 1) - 1;
        if (left <= 0) inFlight.delete(user); else inFlight.set(user, left);
        pump();
      },
    };
  };

  const admit = ((req, reply, sourceBars = Infinity) => {
    if (sourceBars <= HEAVY_HISTORY_BARS) return NOTHING_HELD;
    const user = userIdOf(req);
    if (!canRun(user)) return refuse(reply, inFlight.get(user) ?? 0);
    return take(user);
  }) as HistoryAdmission;

  admit.waiting = async (req, reply, sourceBars = Infinity) => {
    if (sourceBars <= HEAVY_HISTORY_BARS) return NOTHING_HELD;
    const user = userIdOf(req);
    if (canRun(user) && !queue.some((w) => w.user === user)) return take(user);
    // R26-C7 fairness: once half the server queue is taken, an account that already has
    // FAIR_SHARE_WAITING waiting joins no more, so a few accounts cannot fill the whole queue
    // and turn every other account's chart read into a 429.
    const mine = waitingBy.get(user) ?? 0;
    if (mine >= perAccountWaiting || queue.length >= serverWaiting
        || (queue.length >= serverWaiting / 2 && mine >= FAIR_SHARE_WAITING)) {
      return refuse(reply, inFlight.get(user) ?? 0);
    }
    let held: { ok: true; release: () => void } | null = null;
    const outcome = await new Promise<"admitted" | "timeout" | "gone">((resolve) => {
      const onClose = (): void => { if (!reply.raw.writableFinished) finish("gone"); };
      const timer = setTimeout(() => finish("timeout"), maxWaitMs);
      const w: Waiter = { user, admit: () => { held = take(user); finish("admitted"); } };
      let done = false;
      function finish(why: "admitted" | "timeout" | "gone"): void {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reply.raw.off("close", onClose);
        leaveQueue(w);
        resolve(why);
      }
      queue.push(w);
      waitingBy.set(user, (waitingBy.get(user) ?? 0) + 1);
      reply.raw.once("close", onClose);
      pump();
    });
    if (outcome === "admitted" && held) return held;
    if (outcome === "gone") return { ok: false };
    return refuse(reply, inFlight.get(user) ?? 0);
  };
  admit.queued = () => queue.length;
  return admit;
}

/** The one set of slots every history route shares, so the server-wide cap means what it says. */
export const admitHistoryRequest = createHistoryAdmission();
