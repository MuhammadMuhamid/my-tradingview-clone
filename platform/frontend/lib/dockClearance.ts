"use client";
/**
 * R20-10: where a pane's top-right dock (the pattern panels) may start so it
 * covers nothing permanent at the top of the plot.
 *
 * The dock was pinned at `top-2 right-2`, which is where the series legend's
 * OHLC readout ends on a wide pane and where the relay's `Market closed` chip
 * sits: the close and the change were painted over ("C337.98 +9.30" half
 * hidden under `Candle patterns · 965`). Neither may be hidden, so the dock is
 * moved DOWN, just below the lowest thing it would otherwise cover, and never
 * shrunk or dropped. A legend row that ends left of the dock does not move it,
 * so on a wide pane it stays at the top-right.
 *
 * Measured, because what it has to clear is the legend's own width — which
 * depends on the instrument, the readout under the crosshair and the pane —
 * and no class can know that.
 */
import { useLayoutEffect, useState, type RefObject } from "react";

export interface Box { left: number; right: number; top: number; bottom: number }

/** The top band the dock's collapsed summaries occupy (two 44px rows at most). */
const DOCK_BAND = 44;

/**
 * The dock's top, in its container's coordinates: `start`, pushed below every
 * obstacle that would overlap the dock's horizontal span within the band the
 * dock would occupy there. Obstacles further down (a chip moved to the foot of
 * a phone pane) never qualify.
 */
export function dockTop(
  obstacles: readonly Box[], dock: { left: number; right: number }, start = 8, gap = 4,
): number {
  let top = start;
  for (const box of [...obstacles].sort((a, b) => a.top - b.top)) {
    if (box.right <= box.left || box.bottom <= box.top) continue; // not laid out
    const overlapsX = box.right > dock.left - gap && box.left < dock.right + gap;
    const inBand = box.top < top + DOCK_BAND;
    if (overlapsX && inBand && box.bottom + gap > top) top = Math.ceil(box.bottom + gap);
  }
  return top;
}

/** What the dock must not cover: the legend column's rows and the top-right chips. */
export const DOCK_OBSTACLES = "[data-legend-column] > *, [data-pane-top-chip]";

/**
 * The live `top` for a dock rendered inside `container`. Re-measured whenever
 * the legend column, the chips or the container change size.
 */
export function useDockClearance(
  containerRef: RefObject<HTMLElement | null>, dockRef: RefObject<HTMLElement | null>, active: boolean,
  /** The dock's right edge's distance from the container's (see `useAxisInset`). */
  rightInset = 8,
): number {
  const [top, setTop] = useState(8);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!active || !container || typeof ResizeObserver === "undefined") return;
    const measure = (): void => {
      const dock = dockRef.current;
      if (!dock) return;
      const frame = container.getBoundingClientRect();
      const width = dock.getBoundingClientRect().width;
      const obstacles = [...container.querySelectorAll<HTMLElement>(DOCK_OBSTACLES)]
        .filter((el) => !dock.contains(el))
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left - frame.left, right: r.right - frame.left,
            top: r.top - frame.top, bottom: r.bottom - frame.top };
        });
      const right = frame.width - rightInset;
      const next = dockTop(obstacles, { left: right - width, right });
      setTop((previous) => (previous === next ? previous : next));
    };
    const observer = new ResizeObserver(measure);
    const watched = new Set<Element>();
    const watch = (): void => {
      const now = new Set<Element>([container, ...container.querySelectorAll(DOCK_OBSTACLES)]);
      if (dockRef.current) now.add(dockRef.current);
      for (const el of watched) if (!now.has(el)) { observer.unobserve(el); watched.delete(el); }
      for (const el of now) if (!watched.has(el)) { observer.observe(el); watched.add(el); }
      measure();
    };
    // Legend rows come and go (a study added, the legend collapsed): re-watch,
    // once per frame however many nodes changed.
    let raf = 0;
    const mutations = new MutationObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; watch(); });
    });
    mutations.observe(container, { childList: true, subtree: true });
    watch();
    return () => { if (raf) cancelAnimationFrame(raf); observer.disconnect(); mutations.disconnect(); };
  }, [containerRef, dockRef, active, rightInset]);
  return top;
}

/**
 * Room the hover "+" (add an alert or order at the crosshair's price) takes
 * at the plot's right edge, just left of the price scale.
 */
export const AXIS_PLUS_ALLOWANCE_PX = 24;

/**
 * R25 (P-17): how far from the pane's right edge the dock must end so it
 * covers neither the price scale nor the hover "+" beside it.
 *
 * The dock was `right-2` of the PANE, and the pane includes the price scale:
 * an open Chart patterns panel sat over the axis labels and the last price,
 * and the axis "+" appeared on top of the panel's controls. The scale's width
 * is measured from the cell the library paints it in (the pane table's last
 * cell), because it changes with the instrument's price width.
 */
export function useAxisInset(containerRef: RefObject<HTMLElement | null>, active: boolean): number {
  const [inset, setInset] = useState(8);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!active || !container || typeof ResizeObserver === "undefined") return;
    const measure = (): void => {
      const row = container.querySelector("table")?.rows[0];
      const axis = row && row.cells.length > 1 ? row.cells[row.cells.length - 1] : null;
      const width = axis ? axis.getBoundingClientRect().width : 0;
      const next = Math.round(width > 0 ? width + AXIS_PLUS_ALLOWANCE_PX : 8);
      setInset((previous) => (previous === next ? previous : next));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    const axisCell = container.querySelector("table")?.rows[0]?.cells;
    if (axisCell && axisCell.length > 1) observer.observe(axisCell[axisCell.length - 1]!);
    measure();
    return () => observer.disconnect();
  }, [containerRef, active]);
  return inset;
}
