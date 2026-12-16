/** REVIEW-TA-09 L1: pattern labels pick the text colour that reads on their fill. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { labelInk } from "@/lib/native/batches/ta09Studies";
import { AMBER, DOWN, UP } from "@/lib/native/shared";

function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const ch = (i: number) => { const c = parseInt(hex.slice(1 + i, 3 + i), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(0) + 0.7152 * ch(2) + 0.0722 * ch(4);
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

test("each default pattern fill gets the better of white and chart ink, and never below 3:1", () => {
  for (const fill of [UP, DOWN, AMBER]) {
    const ink = labelInk(fill);
    const other = ink === "#ffffff" ? "#131722" : "#ffffff";
    assert.ok(contrast(fill, ink) >= contrast(fill, other), `${fill}: ${ink} is the better ink`);
    assert.ok(contrast(fill, ink) >= 3, `${fill}: ${ink} reads at ${contrast(fill, ink).toFixed(2)}:1`);
  }
  assert.equal(labelInk("#ffd600"), "#131722", "dark ink on yellow");
  assert.equal(labelInk("#1e2a78"), "#ffffff", "white on navy");
  assert.equal(labelInk("rgba(1,2,3,0.5)"), "#ffffff", "unparsed colours keep white");
});
