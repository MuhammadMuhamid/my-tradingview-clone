/*
 * R25 D (owner 07:13): the emoji picker's catalogue, search and recents.
 * Standard Unicode only, every glyph named (search needs no download), filed
 * once; search matches word prefixes; recents are newest-first, bounded and
 * ignore anything the picker does not offer.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  EMOJI_CATEGORIES, ICON_GLYPHS, OUTLINE_CATEGORIES, RECENT_GLYPHS_KEY, RECENT_GLYPHS_MAX,
  glyphName, readRecentGlyphs, rememberRecentGlyph, searchGlyphs,
} from "../lib/drawings";

test("every offered glyph has a search name and is plain Unicode text (no image asset)", () => {
  for (const glyph of ICON_GLYPHS) {
    assert.ok(glyphName(glyph).length > 0, `no name for ${glyph} (U+${glyph.codePointAt(0)!.toString(16)})`);
    assert.ok(glyph.length <= 4, `${glyph} is not a single emoji/flag`);
  }
  const labels = EMOJI_CATEGORIES.map((c) => c.label);
  for (const want of ["Markets", "Smileys & emotion", "People & gestures", "Animals & nature", "Food & drink",
    "Travel & places", "Activities", "Objects", "Symbols", "Flags"]) {
    assert.ok(labels.includes(want), `no ${want} category`);
  }
});

test("search matches word prefixes across categories, all terms required", () => {
  assert.ok(searchGlyphs(EMOJI_CATEGORIES, "rocket").includes("\u{1F680}"));
  assert.ok(searchGlyphs(EMOJI_CATEGORIES, "bull").includes("\u{1F402}"), "trading word on the ox");
  assert.ok(searchGlyphs(EMOJI_CATEGORIES, "bull").includes("\u{1F4C8}"), "trading word on the chart");
  assert.deepEqual(searchGlyphs(EMOJI_CATEGORIES, "flag japan"), ["\u{1F1EF}\u{1F1F5}"]);
  assert.ok(searchGlyphs(EMOJI_CATEGORIES, "red ci").includes("\u{1F534}"), "large red circle");
  assert.ok(searchGlyphs(EMOJI_CATEGORIES, "SMILING").length > 10, "case-insensitive");
  assert.deepEqual(searchGlyphs(EMOJI_CATEGORIES, "zzqx"), []);
  assert.deepEqual(searchGlyphs(EMOJI_CATEGORIES, "   "), []);
  assert.ok(searchGlyphs(OUTLINE_CATEGORIES, "arrow").includes("\u2192"), "the Icons tab searches too");
});

test("recents: newest first, de-duplicated, bounded, unknown glyphs dropped", () => {
  const store = new Map<string, string>();
  const ls = {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(), key: () => null, length: 0,
  };
  const g = globalThis as unknown as { window?: unknown; localStorage?: unknown };
  const had = { window: g.window, localStorage: g.localStorage };
  g.window = { localStorage: ls };
  g.localStorage = ls;
  try {
    assert.deepEqual(readRecentGlyphs(), []);
    rememberRecentGlyph("\u{1F680}");
    rememberRecentGlyph("\u{1F4C8}");
    assert.deepEqual(rememberRecentGlyph("\u{1F680}"), ["\u{1F680}", "\u{1F4C8}"]);
    for (const glyph of ICON_GLYPHS.slice(0, 40)) rememberRecentGlyph(glyph);
    assert.equal(readRecentGlyphs().length, RECENT_GLYPHS_MAX);
    store.set(RECENT_GLYPHS_KEY, JSON.stringify(["<img src=x>", 5, "\u{1F680}"]));
    assert.deepEqual(readRecentGlyphs(), ["\u{1F680}"], "only glyphs the picker offers survive a reload");
  } finally {
    g.window = had.window;
    g.localStorage = had.localStorage;
  }
});
