"use client";
/**
 * R25 reviews T-5 / A2-6 / A2-7: a sideways-scrolling table fades its right edge ONLY while more of it
 * lies to the right — never when it fits (a fade there would dim real values), and not once scrolled
 * to the end.
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";

const FADE = "linear-gradient(to right, #000 calc(100% - 24px), transparent)";

export function useEdgeFade<T extends HTMLElement>(): [(el: T | null) => void, CSSProperties | undefined, () => void, boolean] {
  const [el, setEl] = useState<T | null>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    if (el) setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, [el]);
  useEffect(() => {
    if (!el) return;
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => ro?.disconnect();
  }, [el, measure]);
  return [setEl, more ? { maskImage: FADE, WebkitMaskImage: FADE } : undefined, measure, more];
}
