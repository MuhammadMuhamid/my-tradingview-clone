import type { Calibration, PersonalScreener, ScreenerPreferences, Snapshot } from "./types";
import type { PatternAnalysis, PatternCatalog } from "../candleOverlay";
import type { Candle } from "../types";
import type { ClassicalAnalysis, ClassicalCatalog } from "../classicalPatterns";
import type { WorkstationCategory } from "../workstation";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init.body !== null;
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch { /* retain safe status */ }
    // The HTTP status travels with the message: 503 is how the backend says the
    // Scanner service is not configured or not reachable, which a caller may
    // need to tell apart from a refused or malformed request.
    throw Object.assign(new Error(message), { status: response.status });
  }
  return response.json() as Promise<T>;
}

/**
 * The pattern detectors' provenance for a request symbol: `VENUE:PAIR`
 * (`COINBASE:BTCUSD`, from `patternSource` in lib/patternLibrary) or a bare
 * Binance Spot pair (`BTCUSDT`), which is how the boundary was first defined,
 * or `VENUE:SYMBOL:type` for another compatible market type (R20-01). The
 * backend and the Scanner refuse any market type outside their list.
 */
export function patternProvenance(symbol: string): { venue: string; market_type: string; symbol: string } {
  // R20-01: `VENUE:SYMBOL:type` for a non-spot compatible chart (`patternSource`).
  const match = /^([A-Z][A-Z0-9_]{1,23}):([^:]+?)(?::([a-z_]{3,20}))?$/.exec(symbol);
  return match ? { venue: match[1]!, market_type: match[3] ?? "spot", symbol: match[2]! }
    : { venue: "BINANCE", market_type: "spot", symbol };
}

function symbolPath(symbol: string): string {
  return symbol.split("/").map((asset) => encodeURIComponent(asset)).join("/");
}

/**
 * R22-04: the longest the Screener page waits for an own list's scan. The
 * server ends its reads by 55 s and its scoring 45 s later, so this is the
 * backstop for a connection that never answers: the page then says so and
 * offers Try again — never an endless "Scoring…". (An object so a test can
 * shorten it.)
 */
export const MINE_LIMITS = { timeoutMs: 120_000 };

/** R22: the shared table's first build after a restart is still running (started `since`, server clock `now`). */
export interface ScreenerWarming { warming: { since: number; now: number; retry_after_ms: number } }
export const isWarming = (body: unknown): body is ScreenerWarming =>
  Boolean(body && typeof body === "object" && "warming" in body && (body as ScreenerWarming).warming
    && typeof (body as ScreenerWarming).warming.since === "number");

export const api = {
  screenerSchema: (category: WorkstationCategory) => request<{ category: WorkstationCategory; fields: Array<{
    id: string; label: string; semantic: string }>; note: string }>(
    `/api/market/v1/screener/schema?category=${encodeURIComponent(category)}`),
  /** R22: right after a restart the service may answer `warming` while it builds its first table. */
  screener: () => request<Snapshot | ScreenerWarming>("/api/scanner"),
  /** R20-02: this account's own Screener list and view. */
  preferences: () => request<ScreenerPreferences>("/api/scanner/preferences"),
  setPreferences: (change: Partial<ScreenerPreferences>) => request<ScreenerPreferences>("/api/scanner/preferences", {
    method: "PUT", body: JSON.stringify(change),
  }),
  /** R22-04: abortable — the page cancels it on leaving the list and bounds how long it waits. */
  mine: (refresh = false, signal?: AbortSignal) => request<PersonalScreener>(`/api/scanner/mine${refresh ? "?refresh=1" : ""}`,
    signal ? { signal } : undefined),
  health: () => request<Record<string, unknown>>("/api/scanner/health"),
  patternCatalog: () => request<PatternCatalog>("/api/scanner/patterns/catalog"),
  analyzePatterns: (input: {
    symbol: string; timeframe: string; asOf: number; candles: readonly Candle[];
    settings?: Record<string, unknown>;
  }) => request<PatternAnalysis>("/api/scanner/patterns/analyze", {
    method: "POST",
    body: JSON.stringify({
      ...patternProvenance(input.symbol),
      timeframe: input.timeframe, as_of: input.asOf,
      candles: input.candles.slice(-2_000).map((bar) => ({
        open_time: bar.openTime, open: bar.open, high: bar.high, low: bar.low,
        close: bar.close, close_time: bar.closeTime,
      })),
      ...(input.settings ? { settings: input.settings } : {}),
    }),
  }),
  classicalCatalog: () => request<ClassicalCatalog>("/api/scanner/classical-patterns/catalog"),
  analyzeClassical: (input: {
    symbol: string; timeframe: string; asOf: number; candles: readonly Candle[];
    settings?: Record<string, unknown>;
  }) => request<ClassicalAnalysis>("/api/scanner/classical-patterns/analyze", {
    method: "POST",
    body: JSON.stringify({
      ...patternProvenance(input.symbol),
      timeframe: input.timeframe, as_of: input.asOf,
      candles: input.candles.slice(-600).map((bar) => ({
        open_time: bar.openTime, open: bar.open, high: bar.high, low: bar.low,
        close: bar.close, close_time: bar.closeTime,
      })),
      ...(input.settings ? { settings: input.settings } : {}),
    }),
  }),
  patchConfig: (patch: unknown) => request<{ config: unknown; refresh: unknown }>(
    "/api/scanner/config", { method: "PATCH", body: JSON.stringify(patch) }),
  refresh: (force = false) => request<Record<string, unknown>>(
    `/api/scanner/refresh?force=${force}`, { method: "POST" }),
  addSymbol: (symbol: string) => request<{ symbol: string }>("/api/scanner/symbols", {
    method: "POST", body: JSON.stringify({ symbol }),
  }),
  removeSymbol: (symbol: string) => request<{ symbol: string }>(
    `/api/scanner/symbols/${symbolPath(symbol)}`, { method: "DELETE" }),
  calibrate: (symbol: string) => request<Calibration>(
    `/api/scanner/calibrate/${symbolPath(symbol)}`, { method: "POST" }),
  calibration: (symbol: string) => request<Calibration>(`/api/scanner/calibration/${symbolPath(symbol)}`),
  presets: () => request<{ presets: Record<string, unknown> }>("/api/scanner/presets"),
  savePreset: (name: string) => request<{ name: string }>("/api/scanner/presets", {
    method: "POST", body: JSON.stringify({ name }),
  }),
  loadPreset: (name: string) => request<{ name: string }>(
    `/api/scanner/presets/${encodeURIComponent(name)}/load`, { method: "POST" }),
  deletePreset: (name: string) => request<{ name: string }>(
    `/api/scanner/presets/${encodeURIComponent(name)}`, { method: "DELETE" }),
};
