/**
 * The symbol a chart opens on in a browser that holds no workspace yet
 * (JOURNEYS-C).
 *
 * A new session (another browser, another device, a cleared profile) opened
 * on SOLUSDT, a Binance market, even on a server Binance refuses (HTTP 451):
 * the first thing a reader saw was "Price history could not be loaded".
 * Studies and drawings already followed the account; the symbol did not.
 *
 * In order:
 *   1. the symbol this account last opened, saved on the server;
 *   2. when Binance cannot be reached from this server, Coinbase BTC/USD, a
 *      market that answers here;
 *   3. otherwise nothing: the built-in default stays.
 *
 * Each read that fails falls through to the next; a failure never invents a
 * symbol. The workspace in this browser, when there is one, always wins and
 * this is not asked at all.
 */
export const WORKING_FIRST_RUN_SYMBOL = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";

export interface OpeningSymbolSources {
  /** `GET /api/chart-state/symbol`. */
  saved: () => Promise<{ symbol: string | null }>;
  /** `GET /api/optimizer/runs/data-source`: whether Binance answers this server. */
  binanceReach: () => Promise<{ state: string }>;
}

export async function openingSymbol(sources: OpeningSymbolSources): Promise<string | null> {
  try {
    const saved = (await sources.saved()).symbol;
    if (typeof saved === "string" && saved.trim().length > 0) return saved;
  } catch { /* fall through: the account's choice could not be read */ }
  try {
    const reach = await sources.binanceReach();
    if (reach.state === "refused_here" || reach.state === "unreachable") return WORKING_FIRST_RUN_SYMBOL;
  } catch { /* unknown reach: keep the built-in default rather than guess */ }
  return null;
}
