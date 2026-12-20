"use client";
/**
 * Small SVG charts for the analysis workspace (R23 §4). Drawn at the
 * container's real pixel width (no stretched text), one y-axis, recessive
 * grid, 2px lines, a crosshair + tooltip on hover/touch, and an accessible
 * name. Series colours come from `--ts-viz-*` (validated slots); text stays in
 * the text inks.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

export function useWidth<T extends HTMLElement>(fallback = 640): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => { const w = el.getBoundingClientRect().width; if (w > 0) setWidth(Math.round(w)); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** `935.32 B` — compact magnitude with a separating space. */
export function compact(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const units: Array<[number, string]> = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  const unit = units.find(([floor]) => abs >= floor);
  if (!unit) return value.toLocaleString(undefined, { maximumFractionDigits: digits });
  return `${(value / unit[0]).toLocaleString(undefined, { maximumFractionDigits: digits })} ${unit[1]}`;
}

/** Up to `count` round tick values covering [min, max]. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

const PAD = { left: 56, right: 12, top: 10, bottom: 22 };

/** One time series (epoch ms, value) as a line, with its own y-axis on the left. */
export function MiniLineChart({ points, label, format, height = 180, color = "var(--ts-viz-1)" }: {
  points: readonly [number, number][];
  label: string;
  format: (value: number) => string;
  height?: number;
  color?: string;
}): ReactNode {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  if (points.length < 2) return null;
  const t0 = points[0]![0], t1 = points[points.length - 1]![0];
  const values = points.map((p) => p[1]);
  const lo = Math.min(...values), hi = Math.max(...values);
  const span = hi - lo || Math.abs(hi) || 1;
  const yMin = lo - span * 0.05, yMax = hi + span * 0.05;
  const w = Math.max(160, width), plotW = w - PAD.left - PAD.right, plotH = height - PAD.top - PAD.bottom;
  const x = (t: number) => PAD.left + ((t - t0) / (t1 - t0 || 1)) * plotW;
  const y = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  const path = points.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
  const ticks = niceTicks(yMin, yMax, 3);
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const pick = (clientX: number, box: DOMRect) => {
    const t = t0 + ((clientX - box.left - PAD.left) / plotW) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i]![0] - t) < Math.abs(points[best]![0] - t)) best = i;
    setHover(best);
  };
  const h = hover !== null ? points[hover] : null;
  return (
    <div ref={ref} className="relative w-full" data-mini-chart>
      <svg width={w} height={height} role="img" aria-label={`${label}, ${day(t0)} to ${day(t1)}, from ${format(points[0]![1])} to ${format(points[points.length - 1]![1])}`}
        onPointerMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
        onPointerLeave={() => setHover(null)} className="block touch-pan-y">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={w - PAD.right} y1={y(v)} y2={y(v)} stroke="var(--ts-chart-grid)" strokeWidth={1} />
            <text x={PAD.left - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill="var(--ts-ink-faint)">{format(v)}</text>
          </g>
        ))}
        <text x={PAD.left} y={height - 6} fontSize={10} fill="var(--ts-ink-faint)">{day(t0)}</text>
        <text x={w - PAD.right} y={height - 6} textAnchor="end" fontSize={10} fill="var(--ts-ink-faint)">{day(t1)}</text>
        <path d={path} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
        {h && (
          <g>
            <line x1={x(h[0])} x2={x(h[0])} y1={PAD.top} y2={PAD.top + plotH} stroke="var(--ts-chart-crosshair)" strokeDasharray="3 3" />
            <circle cx={x(h[0])} cy={y(h[1])} r={4} fill={color} stroke="var(--ts-surface)" strokeWidth={2} />
          </g>
        )}
      </svg>
      {h && (
        <div role="status" className="pointer-events-none absolute top-1 rounded border border-border bg-surface px-2 py-1 text-[11px] text-ink shadow"
          style={{ left: Math.min(Math.max(0, x(h[0]) - 60), w - 140) }}>
          <span className="text-ink-muted">{day(h[0])}</span> <b className="tabular font-medium">{format(h[1])}</b>
        </div>
      )}
    </div>
  );
}
