/**
 * R23 S1 / A1 — ONE role-based token set, shared by the chrome, the internal
 * pages and the chart canvas.
 *
 * What these protect (contract §2):
 *   - every role in the table at the top of `app/globals.css` is declared in
 *     BOTH theme blocks (or in the theme-independent block, on purpose) and
 *     has a Tailwind name, so a component never needs a literal;
 *   - the canvas's literals are only FALLBACKS and equal the dark tokens, so
 *     they cannot become a second palette; the default candle pair IS the
 *     `--ts-candle-*` token pair;
 *   - the A1 measured direction: the plot is the darkest surface, utility
 *     icons rest quieter than text, the default bull is more restrained than
 *     the #22ab94 the colour audit measured too bright;
 *   - text roles clear WCAG AA on the surfaces they sit on, in both themes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  CHART_ACCENT, CHART_BLACK_GRID, CHART_BLACK_GROUND, CHART_BORDER, CHART_CROSSHAIR, CHART_DOWN, CHART_GRID,
  CHART_LABEL_BG, CHART_MUTED, CHART_SURFACE, CHART_TEXT, CHART_TEXT_STRONG, CHART_UP, contrast,
  FIB_BAND_FILL_ALPHA, MEASURE_FILL_ALPHA,
} from "../lib/chartTheme";
import { CANDLE_DOWN, CANDLE_UP, DEFAULT_CHART_SETTINGS } from "../lib/chartSettings";

const ROOT = path.join(__dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");
const css = read("app/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** `{ token: value }` for the dark block, the light block and the theme-independent block. */
function blocks(): { dark: Record<string, string>; light: Record<string, string>; shared: Record<string, string> } {
  const parse = (block: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const m of block.matchAll(/(--ts-[a-z0-9-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
    return out;
  };
  const darkStart = css.indexOf(":root {");
  const lightStart = css.indexOf(':root[data-theme="light"] {');
  const lightEnd = css.indexOf("\n}", lightStart);
  const sharedStart = css.indexOf(":root {", lightEnd);
  const sharedEnd = css.indexOf("\n}", sharedStart);
  assert.ok(darkStart >= 0 && lightStart > darkStart && sharedStart > lightEnd, "the three token blocks");
  return {
    dark: parse(css.slice(darkStart, lightStart)),
    light: parse(css.slice(lightStart, lightEnd)),
    shared: parse(css.slice(sharedStart, sharedEnd)),
  };
}

const THEMED_ROLES = [
  "--ts-plot", "--ts-bg", "--ts-surface", "--ts-surface-2", "--ts-surface-3", "--ts-popover", "--ts-popover-glass",
  "--ts-line", "--ts-line-strong", "--ts-control-border", "--ts-ink", "--ts-ink-muted", "--ts-ink-faint", "--ts-icon",
  "--ts-accent", "--ts-positive", "--ts-negative", "--ts-caution", "--ts-state-hover", "--ts-state-active",
  "--ts-chart-grid", "--ts-chart-black-grid", "--ts-chart-crosshair", "--ts-chart-label", "--ts-sell",
];
const SHARED_ROLES = ["--ts-candle-up", "--ts-candle-down", "--ts-buy", "--ts-disabled-opacity"];

test("every role is declared in both themes, or once on purpose for both", () => {
  const { dark, light, shared } = blocks();
  for (const role of THEMED_ROLES) {
    assert.ok(dark[role], `dark declares ${role}`);
    assert.ok(light[role], `light declares ${role}`);
  }
  for (const role of SHARED_ROLES) {
    assert.ok(shared[role], `the theme-independent block declares ${role}`);
    assert.ok(!(role in dark) && !(role in light), `${role} is stated once, not per theme`);
  }
  // The focus ring is the action colour, and the canvas's plot is the plot role.
  assert.equal(dark["--ts-focus"], "var(--ts-accent)");
  assert.match(css, /:focus-visible\s*\{\s*outline: 2px solid var\(--ts-focus\);/);
  assert.equal(dark["--ts-chart-black-ground"], "var(--ts-plot)");
  assert.equal(light["--ts-chart-black-ground"], "var(--ts-plot)");
});

test("each role has a Tailwind name, so no component types a literal for it", () => {
  const config = read("tailwind.config.ts");
  for (const [name, token] of [["plot", "plot"], ["bg", "bg"], ["surface", "surface"], ["icon", "icon"],
    ["accent", "accent"], ["buy", "buy"], ["sell", "sell"], ["up", "positive"], ["down", "negative"], ["warn", "caution"]]) {
    assert.match(config, new RegExp(`\\b${name}: token\\("${token}"\\)`), `${name} → --ts-${token}`);
    const { dark, light, shared } = blocks();
    assert.ok(dark[`--ts-${token}-rgb`] ?? shared[`--ts-${token}-rgb`], `--ts-${token}-rgb exists for the opacity utilities`);
    assert.ok(light[`--ts-${token}-rgb`] ?? shared[`--ts-${token}-rgb`], `--ts-${token}-rgb exists in light`);
  }
});

test("the canvas literals are only fallbacks: each equals its dark token", () => {
  const { dark, shared } = blocks();
  const pairs: [string, string][] = [
    [CHART_SURFACE, dark["--ts-surface"]!], [CHART_GRID, dark["--ts-chart-grid"]!], [CHART_BORDER, dark["--ts-line"]!],
    [CHART_TEXT, dark["--ts-ink-muted"]!], [CHART_TEXT_STRONG, dark["--ts-ink"]!], [CHART_ACCENT, dark["--ts-accent"]!],
    [CHART_CROSSHAIR, dark["--ts-chart-crosshair"]!], [CHART_LABEL_BG, dark["--ts-chart-label"]!],
    [CHART_MUTED, dark["--ts-chart-muted"]!], [CHART_BLACK_GROUND, dark["--ts-plot"]!],
    // R25: one grid — the near-black alias resolves to `--ts-chart-grid`, never a second value.
    [CHART_BLACK_GRID, dark["--ts-chart-grid"]!],
    [CHART_UP, shared["--ts-candle-up"]!], [CHART_DOWN, shared["--ts-candle-down"]!],
  ];
  for (const [literal, token] of pairs) assert.equal(literal.toLowerCase(), token.toLowerCase());
  assert.equal(dark["--ts-chart-black-grid"], "var(--ts-chart-grid)", "R25: the near-black grid is an alias, not a second grid");
});

test("the default candle pair IS the token pair; a chart starts with it and nothing else", () => {
  const { shared } = blocks();
  assert.equal(CANDLE_UP, shared["--ts-candle-up"]);
  assert.equal(CANDLE_DOWN, shared["--ts-candle-down"]);
  for (const key of ["upColor", "borderUpColor", "wickUpColor"] as const) assert.equal(DEFAULT_CHART_SETTINGS[key], CANDLE_UP);
  for (const key of ["downColor", "borderDownColor", "wickDownColor"] as const) assert.equal(DEFAULT_CHART_SETTINGS[key], CANDLE_DOWN);
});

const luma = (hex: string): number => {
  const n = parseInt(hex.replace("#", ""), 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
};

test("A1: the plot is the deepest surface, icons rest quieter than text, the bull is restrained", () => {
  const { dark, light } = blocks();
  // R24 (owner, round 2, measured on TradingView): dark chrome IS the plot — toolbar, rails and
  // page are the same pure black; only raised fills and overlays step up from it.
  assert.equal(dark["--ts-plot"], "#000000");
  assert.equal(dark["--ts-bg"], "#000000");
  assert.equal(dark["--ts-surface"], "#000000");
  assert.ok(luma(dark["--ts-surface-2"]!) > luma(dark["--ts-surface"]!), "a raised fill steps up from the chrome");
  assert.ok(luma(dark["--ts-popover"]!) > luma(dark["--ts-surface"]!), "an overlay sits above the surface it opens from");
  assert.ok(luma(dark["--ts-plot"]!) < 0.04, "the dark plot is genuinely near-black");
  assert.ok(luma(dark["--ts-bg"]!) < 0.06, "no grey ground showing as seams between panels");
  // Light: an off-white ground under white sheets, not an inverted dark ramp.
  assert.ok(luma(light["--ts-surface"]!) > 0.99 && luma(light["--ts-bg"]!) < 1 && luma(light["--ts-bg"]!) > 0.9);
  // Icons: the colour audit read ours at 219 against the reference's 184.
  const icon = parseInt(dark["--ts-icon"]!.slice(1, 3), 16);
  assert.ok(icon >= 170 && icon <= 195, `a resting utility glyph is ~184, not ${icon}`);
  assert.ok(luma(dark["--ts-icon"]!) < luma(dark["--ts-ink"]!));
  assert.ok(luma(light["--ts-icon"]!) > luma(light["--ts-ink"]!), "on light a resting glyph is lighter than the text");
  // R24 (owner, round 2): the default candles are TradingView's own pair, measured on its captures.
  assert.equal(CANDLE_UP, "#089981");
  assert.equal(CANDLE_DOWN, "#f23645");
  assert.ok(contrast(CANDLE_UP, dark["--ts-plot"]!) >= 3 && contrast(CANDLE_DOWN, dark["--ts-plot"]!) >= 3,
    "both candles still read against the plot");
  // Measurement fills composite at ~20% like the audit's ruler and Fibonacci regions.
  assert.ok(MEASURE_FILL_ALPHA >= 0.18 && MEASURE_FILL_ALPHA <= 0.22);
  assert.ok(FIB_BAND_FILL_ALPHA.every((a) => a > 0.05 && a <= 0.2));
});

test("text roles clear AA on the surfaces they sit on, in both themes", () => {
  const { dark, light, shared } = blocks();
  for (const [name, t] of [["dark", dark], ["light", light]] as const) {
    for (const ground of ["--ts-surface", "--ts-bg", "--ts-popover"]) {
      for (const ink of ["--ts-ink", "--ts-ink-muted", "--ts-ink-faint"]) {
        const ratio = contrast(t[ink]!, t[ground]!);
        assert.ok(ratio >= 4.5, `${name}: ${ink} on ${ground} is ${ratio.toFixed(2)}:1`);
      }
    }
    for (const ink of ["--ts-positive", "--ts-negative", "--ts-accent"]) {
      const ratio = contrast(t[ink]!, t["--ts-surface"]!);
      assert.ok(ratio >= 4.5, `${name}: ${ink} text on the surface is ${ratio.toFixed(2)}:1`);
    }
  }
  // R24 (owner round 2): buy/sell are TradingView's action colours, used as quote TEXT and outlines
  // (no white-on-fill use remains) — so the contract is text contrast on each theme's ground.
  for (const [name, t] of [["dark", { ...shared, ...dark }], ["light", { ...shared, ...light }]] as const) {
    for (const ink of ["--ts-buy", "--ts-sell"]) {
      const ratio = contrast(t[ink]!, t["--ts-plot"] ?? t["--ts-surface"]!);
      // Recorded deviation (owner: "use the same values as TradingView"): TradingView's blue #2962FF is
      // 4.29:1 on black — kept for the SEMIBOLD quote text; every other text role keeps 4.5:1.
      assert.ok(ratio >= 4.2, `${name}: ${ink} text is ${ratio.toFixed(2)}:1`);
    }
  }
});

test("one theme switch: the browser chrome colour is read from --ts-bg, never typed per theme", () => {
  const toggle = read("components/ThemeToggle.tsx");
  assert.match(toggle, /export function applyTheme\(next: ThemeName\)/);
  assert.match(toggle, /getPropertyValue\("--ts-bg"\)/);
  for (const file of ["components/ThemeToggle.tsx", "components/tv/ProductMenu.tsx"]) {
    assert.doesNotMatch(read(file).replace(/\/\*[\s\S]*?\*\//g, ""), /"content",\s*next === "dark"/,
      `${file} carries its own theme-colour literals`);
  }
  assert.match(read("components/tv/ProductMenu.tsx"), /applyTheme\(next\)/);
});

test("no global 'Live data' chip in the page header (a market feed is not the page's state)", () => {
  const nav = read("components/Nav.tsx");
  assert.doesNotMatch(nav, /LiveDataChip|useStreamSummary/);
});
