/**
 * RES-01 — can this server download the prices a backtest or a settings
 * search needs, right now?
 *
 * The native engine reads Binance Spot klines through `binanceRest.ts`, from
 * the origin in `BINANCE_MARKET_DATA_BASE_URL` (default `api.binance.com`).
 * From some regions — the United States among them — that host answers every
 * request with HTTP 451, so a Quick backtest on the default market failed
 * only after it had been queued and run, with Binance's legal text as the
 * reason. The forms ask this first and say so up front instead.
 *
 * It does not switch hosts on its own: the origin is a deployment decision
 * (`data/providerProfile.ts`), and Binance stays selectable for a server that
 * can reach it. One cheap public call (`/api/v3/ping`, weight 1), cached.
 */
import { config } from "../config";

export type MarketDataReachState = "reachable" | "refused_here" | "unreachable";

export interface MarketDataReach {
  provider: "binance-spot";
  label: string;
  /** The host this server downloads prices from. */
  host: string;
  state: MarketDataReachState;
  /** The reader's sentence when it is not reachable; null when it is. */
  sentence: string | null;
  /** For the tooltip / operator: what was answered, and what an operator can change. */
  detail: string | null;
  checkedAt: string;
}

export const REFUSED_HERE_SENTENCE =
  "Binance refuses market-data requests from this server's location, so Binance prices cannot be downloaded here. "
  + "A backtest or search over dates this server has not already stored will fail.";
export const UNREACHABLE_SENTENCE =
  "Binance market data could not be reached from this server just now, so a backtest or search over dates "
  + "this server has not already stored may fail.";

const OK_TTL_MS = 5 * 60_000;
const FAIL_TTL_MS = 60_000;
const TIMEOUT_MS = 4_000;

type FetchLike = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) =>
  Promise<{ status: number }>;

/** One probe of `baseUrl`. Pure apart from the call it makes; `fetchImpl` is injectable. */
export async function probeMarketData(
  baseUrl: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, nowMs = Date.now(),
): Promise<MarketDataReach> {
  const host = new URL(baseUrl).host;
  const base = { provider: "binance-spot" as const, label: "Binance Spot", host, checkedAt: new Date(nowMs).toISOString() };
  const mirrorHint = host === "data-api.binance.vision" ? ""
    : " An operator can set BINANCE_MARKET_DATA_BASE_URL=https://data-api.binance.vision (Binance's public market-data mirror).";
  try {
    const res = await fetchImpl(`${baseUrl}/api/v3/ping`, {
      signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" },
    });
    if (res.status === 451 || res.status === 403) {
      return { ...base, state: "refused_here", sentence: REFUSED_HERE_SENTENCE,
        detail: `${host} answered HTTP ${res.status} (restricted location).${mirrorHint}` };
    }
    // 2xx, and also a rate limit (429/418): the host is there and answers this location.
    if (res.status < 500) return { ...base, state: "reachable", sentence: null, detail: null };
    return { ...base, state: "unreachable", sentence: UNREACHABLE_SENTENCE, detail: `${host} answered HTTP ${res.status}.` };
  } catch (error) {
    return { ...base, state: "unreachable", sentence: UNREACHABLE_SENTENCE,
      detail: `${host}: ${(error as Error).message || "no answer"}.` };
  }
}

let cached: { baseUrl: string; until: number; value: Promise<MarketDataReach> } | null = null;
/** The last answer that arrived, for readers that must not wait on a probe. */
let settled: MarketDataReach | null = null;

/**
 * OWNER17 AL-01 review F6: the last state a probe answered, or null before
 * any has — never waits and never probes. The alert list reads this so a
 * Binance-refused host can say why a Binance Spot alert will not fire;
 * `index.ts` keeps the probe warm while the alert evaluator runs.
 */
export function knownMarketDataReach(): MarketDataReach | null {
  return settled;
}

/** Test hook: what `knownMarketDataReach` answers (null forgets). */
export function setKnownMarketDataReach(value: MarketDataReach | null): void {
  settled = value;
}

/** The configured origin's state, cached (5 minutes when reachable, 1 minute otherwise). */
export function marketDataReach(nowMs = Date.now()): Promise<MarketDataReach> {
  const baseUrl = config.binanceMarketDataBaseUrl;
  if (cached && cached.baseUrl === baseUrl && cached.until > nowMs) return cached.value;
  const value = probeMarketData(baseUrl, undefined, nowMs);
  cached = { baseUrl, until: nowMs + FAIL_TTL_MS, value };
  void value.then((v) => {
    settled = v;
    if (cached?.value === value && v.state === "reachable") cached.until = nowMs + OK_TTL_MS;
  });
  return value;
}
