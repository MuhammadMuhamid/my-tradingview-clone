import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { applyFilters, EMPTY_FILTERS } from "../components/scanner/FilterPanel";
import { COLUMNS } from "../lib/scanner/columns";
import type { ScreenerRow } from "../lib/scanner/types";

const ROOT = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

function row(symbol: string, state: ScreenerRow["state"], bull: number | null): ScreenerRow {
  return {
    symbol, state, market: {
      exchange: "binance", market_type: "spot", contract_type: null,
      linear: false, spot: true, config_symbol: symbol,
      native_symbol: state === "unresolved" ? null : symbol,
    }, price: state === "unresolved" ? null : 100, change_24h_pct: 1,
    indicators: {}, series: {}, errors: state === "partial" ? { rsi: "missing" } : {},
    score: null, empirical: null, strategy: bull === null ? null : {
      bull: { side: "bull", timeframes: {}, passed: 1, total: 2, pct: bull, aligned: false },
      bear: { side: "bear", timeframes: {}, passed: 1, total: 2, pct: 100 - bull, aligned: false },
      bullish_pct: bull, bearish_pct: 100 - bull, bias: "bull", setup: null,
      note: "condition share, not probability", timeframes_used: {}, series: {},
    }, mtf: {}, note: state === "unresolved" ? "not resolved on Binance Spot" : null,
  };
}

test("Market Screener preserves Spot identity while exposing separate categories", () => {
  const page = read("app/screener/page.tsx");
  const nav = read("lib/navigation.ts");
  assert.match(page, /Market Screener/);
  assert.match(page, /snapshot\?\.market\.spot/);
  // OWNER17 SH-01C supersedes the literal /Binance Spot/ (it matched comments and the sentence
  // "Shariah decisions exist for Binance Spot listings only", no longer true). The intent — the
  // market is labelled by its venue AND as Spot — is the label template itself:
  assert.match(page, /\$\{snapshot\.market\.label \?\? \(snapshot\.market\.exchange === "binance" \? "Binance" : snapshot\.market\.exchange\)\} Spot`/);
  for (const category of ["crypto_spot", "crypto_derivatives", "stocks", "etfs", "fx", "futures", "indices"])
    assert.match(read("lib/workstation.ts"), new RegExp(category));
  assert.match(page, /does not reuse Spot fields/);
  assert.ok(nav.indexOf('href: "/chart"') < nav.indexOf('href: "/screener"'));
  assert.ok(nav.indexOf('href: "/screener"') < nav.indexOf('href: "/alerts"'));
});

test("browser Scanner client is same-origin and exposes no service URL", () => {
  const api = read("lib/scanner/api.ts");
  assert.match(api, /"\/api\/scanner"/);
  assert.doesNotMatch(api, /8000|NEXT_PUBLIC|SCANNER_SERVICE_URL|https?:\/\//);
  assert.doesNotMatch(read("app/screener/page.tsx"), /8000|NEXT_PUBLIC|https?:\/\//);
});

test("normal, partial and unresolved rows survive core Scanner filtering and sorting", () => {
  const rows = [row("BTC/USDT", "ok", 75), row("ETH/USDT", "partial", 40),
    row("UNKNOWN/USDT", "unresolved", null)];
  assert.deepEqual(applyFilters(rows, COLUMNS, EMPTY_FILTERS, (spec, item) => spec.accessor(item)), rows);
  const filtered = applyFilters(rows, COLUMNS, {
    numeric: { mtf_bull_pct: { min: "50", max: "" } }, categorical: {},
  }, (spec, item) => spec.accessor(item));
  assert.deepEqual(filtered.map((item) => item.symbol), ["BTC/USDT"]);
  const bull = COLUMNS.find((column) => column.id === "mtf_bull_pct")!;
  assert.deepEqual(rows.slice(0, 2).sort((a, b) => Number(bull.accessor(b)) - Number(bull.accessor(a)))
    .map((item) => item.symbol), ["BTC/USDT", "ETH/USDT"]);
});

test("expanded details retain both checklists, score disclaimer, provenance, and truthful calibration", () => {
  const detail = read("components/scanner/RowDetail.tsx");
  const strategy = read("components/scanner/StrategyPanel.tsx");
  const calibration = read("components/scanner/CalibrationPanel.tsx");
  assert.match(detail, /ScoreBreakdown/);
  assert.match(detail, /Data provenance/);
  assert.match(strategy, /bull\.rules/);
  assert.match(strategy, /ruleOf\(bear\.rules/);
  assert.match(strategy, /\(optional\)/);
  assert.match(calibration, /Current calibration/);
  assert.match(calibration, /Stale calibration/);
  assert.match(calibration, /withheld unless current and usable/);
  assert.match(calibration, /fingerprint/i);
  assert.match(calibration, /data\.current && data\.available \? d\.display : `withheld/);
});

test("Spot row actions use existing destinations and Backtest stays truthful", () => {
  const detail = read("components/scanner/RowDetail.tsx");
  assert.match(detail, /scannerActionHrefs\(row\)/);
  // PATTERNS-01: Open Chart is the same destination plus the timeframe the
  // patterns were computed on (`patternChartQuery`), never another target.
  // When the candle timeframe has no identical chart resolution, the classical
  // detector's own timeframe is carried instead (still only `patternChartQuery`).
  assert.match(detail, /const chartHref = actions\.chart\s+\? actions\.chart \+ \(patternChartQuery\(\{ timeframe: candleTf \}\)\s*\|\|\s*patternChartQuery\(\{ timeframe: classicalTf \}\)\)/);
  assert.match(detail, /<Link href=\{chartHref\}/);
  assert.match(detail, /<Link href=\{actions\.alert\}/);
  assert.match(detail, /<Link href=\{actions\.trade\}/);
  assert.match(detail, /Backtest · unavailable/);
  assert.match(detail, /calibration is not a backtest/);
  assert.match(detail, /neither action saves, arms, sizes, or submits anything/);
});

test("Scanner navigation prefills existing Spot workflows without direct mutations", () => {
  const chart = read("app/chart/page.tsx");
  const alerts = read("app/alerts/page.tsx");
  const links = read("lib/spotScene.ts");
  assert.match(chart, /parseScannerChartTarget\(window\.location\.search\)/);
  assert.match(chart, /target\.panel === "manual"/);
  // The ticket's instrument is the workspace's resolved trading target rather
  // than a raw `symbol`, now that a workspace can show sixteen of them. It is
  // still the focused chart's symbol whenever nothing is staged, which is the
  // case a scanner hand-off always lands in; `lib/tradingTarget` is what makes
  // the multi-pane case safe as well. The panel itself is mounted by the side
  // panel, so the binding is checked along the whole chain.
  assert.match(chart, /resolveTradingTarget\(/);
  assert.match(chart, /tradingSymbol=\{tradingSymbol\}/);
  assert.match(read("components/tv/ChartSidePanel.tsx"),
    /<ManualTradingPanel symbol=\{tradingIdentity/);
  assert.match(alerts, /parseScannerAlertTarget\(window\.location\.search\)/);
  assert.match(alerts, /setNewSymbol\(target\.symbol\)/);
  assert.match(alerts, /setLevelOpen\(true\)/);
  assert.doesNotMatch(links, /submitManualOrder|createMaAlert|fetch\(|api\./);
});

test("Scanner writes are explicit and polling pauses while the page is hidden", () => {
  const page = read("app/screener/page.tsx");
  for (const operation of ["refresh", "patchConfig", "addSymbol", "removeSymbol",
    "loadPreset", "savePreset", "deletePreset"]) {
    assert.match(page, new RegExp(`api\\.${operation}`));
  }
  assert.match(page, /document\.visibilityState === "visible"/);
  assert.match(page, /15_000/);
});
