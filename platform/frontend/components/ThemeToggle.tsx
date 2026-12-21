"use client";

import { useEffect, useState } from "react";

export type ThemeName = "light" | "dark";
export const THEME_KEY = "trading-scene-theme";

function currentTheme(): ThemeName {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/**
 * Switch the whole product to `next`: the root's `data-theme` and
 * `color-scheme`, the stored choice, the browser chrome's `theme-color`, and
 * the `trading-scene-theme` event every canvas and menu listens to.
 *
 * R23 S1: the ONE implementation. `ProductMenu`'s switch row and this button
 * each carried a copy, both with the ground typed as a literal; the
 * `theme-color` is now read from `--ts-bg` after the switch, so the browser
 * chrome follows the token instead of a third copy of it.
 */
export function applyTheme(next: ThemeName): void {
  const root = document.documentElement;
  root.dataset.theme = next;
  root.style.colorScheme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch { /* storage can be disabled */ }
  const ground = getComputedStyle(root).getPropertyValue("--ts-bg").trim();
  if (ground) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", ground);
  window.dispatchEvent(new CustomEvent("trading-scene-theme", { detail: next }));
}

/**
 * The theme control, wherever the shell keeps its other controls.
 *
 * It used to be `position: fixed` in the bottom-right corner of every page —
 * blurred, drop-shadowed, 10px radius — which is to say a Material FAB parked
 * on top of the price axis. No workstation floats a chrome control over its
 * own canvas, and 10px was a fourth radius in a product whose contract says 6.
 * It was the first non-chart pixel the eye landed on, and on a phone it sat
 * squarely on the "Automate" tab until a `:has()` rule was written to lift it.
 *
 * There is nowhere it needs to float: the chart has `ProductMenu` and every
 * other page has `Nav`'s right-hand cluster, and both already hold controls of
 * exactly this kind.
 */
export function ThemeToggle({ className = "", role, withLabel = false, glyphSize = 18, glyphStroke = 1.8 }: {
  className?: string;
  /** The glyph's box and stroke: the page bar draws it on the toolbar's 28px canvas at a hairline. */
  glyphSize?: number;
  glyphStroke?: number;
  role?: string;
  /** Menu rows say what they do in words; an icon button does not. */
  withLabel?: boolean;
} = {}) {
  const [theme, setTheme] = useState<ThemeName>("dark");
  useEffect(() => setTheme(currentTheme()), []);
  const toggle = () => {
    const next: ThemeName = currentTheme() === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  };
  const next = theme === "dark" ? "Light" : "Dark";
  return (
    <button className={className} type="button" onClick={toggle}
      role={role}
      aria-label={`Use ${next} theme`} title={`Use ${next} theme`}>
      {withLabel && <span className="flex-1 text-left">{`Use ${next} theme`}</span>}
      {theme === "dark" ? (
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={glyphStroke} aria-hidden="true">
          <circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42"/>
        </svg>
      ) : (
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={glyphStroke} aria-hidden="true">
          <path d="M20.5 14.2A8 8 0 019.8 3.5 8.5 8.5 0 1020.5 14.2z"/>
        </svg>
      )}
    </button>
  );
}
