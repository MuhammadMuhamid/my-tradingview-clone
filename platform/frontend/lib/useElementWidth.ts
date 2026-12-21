"use client";
import { useEffect, useState, type RefObject } from "react";

/**
 * R25: an element's rendered width, kept current with a ResizeObserver — for a
 * panel (the chart's dock) whose room is not the viewport's, so a viewport
 * breakpoint cannot decide its layout. 0 until measured (and where the
 * browser has no ResizeObserver).
 */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number") setWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}
