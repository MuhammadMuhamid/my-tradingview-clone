"use client";
/**
 * R25 §3D: a Technical Ratings gauge — Trading Scene's own drawing.
 *
 * A half-dial whose five arcs are the five documented categories, each arc
 * exactly as wide as its score range (Strong Sell −1…−0.5, Sell −0.5…−0.1,
 * Neutral −0.1…+0.1, Buy +0.1…+0.5, Strong Buy +0.5…+1) — so the needle
 * honestly sits inside the category the word names. The arc the score falls
 * in is drawn at full strength, the rest recede; the colours are the
 * product's gain/loss tokens, never a separate palette. A withheld rating
 * (an input without a value) draws no needle at all.
 */
import type { ReactNode } from "react";
import type { RatingCategory } from "@/lib/technicals/ratings";
import { categoryOf } from "@/lib/technicals/ratings";

export const GAUGE_SEGMENTS: readonly { category: RatingCategory; from: number; to: number; tone: string }[] = [
  { category: "Strong Sell", from: -1, to: -0.5, tone: "stroke-down" },
  { category: "Sell", from: -0.5, to: -0.1, tone: "stroke-down/60" },
  { category: "Neutral", from: -0.1, to: 0.1, tone: "stroke-ink-faint" },
  { category: "Buy", from: 0.1, to: 0.5, tone: "stroke-up/60" },
  { category: "Strong Buy", from: 0.5, to: 1, tone: "stroke-up" },
];

/** Degrees on the dial for a score in [−1, 1]: 180° at −1 (left), 0° at +1 (right). */
export function gaugeAngle(score: number): number {
  const s = Math.max(-1, Math.min(1, score));
  return 90 - s * 90;
}

const CX = 100, CY = 96, R = 80;

function point(deg: number, r = R): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [CX + r * Math.cos(a), CY - r * Math.sin(a)];
}

function arc(fromScore: number, toScore: number, gapDeg: number): string {
  const a0 = gaugeAngle(fromScore) - gapDeg, a1 = gaugeAngle(toScore) + gapDeg;
  const [x0, y0] = point(a0), [x1, y1] = point(a1);
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${R} ${R} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

export const CATEGORY_TEXT: Record<RatingCategory, string> = {
  "Strong Sell": "text-down", Sell: "text-down", Neutral: "text-ink", Buy: "text-up", "Strong Buy": "text-up",
};

export function RatingGauge({ title, score, category, counts, size = "side", withheldLabel = "Withheld", testId }: {
  title: string;
  score: number | null;
  category: RatingCategory | null;
  counts: { sell: number; neutral: number; buy: number; missing: number };
  size?: "main" | "side";
  withheldLabel?: string;
  testId?: string;
}): ReactNode {
  const main = size === "main";
  const active = score === null ? null : categoryOf(score);
  const needle = score === null ? null : point(gaugeAngle(score), R - 22);
  const label = category ?? withheldLabel;
  return (
    <section aria-label={`${title} rating`} data-rating-gauge={title}
      className={`flex min-w-0 flex-col items-center ${main ? "w-full max-w-[300px]" : "w-full max-w-[240px]"}`}>
      <svg viewBox="0 0 200 108" role="img" className="w-full"
        aria-label={score === null ? `${title}: ${withheldLabel}` : `${title}: ${label}, score ${score.toFixed(2)} on −1 to +1`}>
        {GAUGE_SEGMENTS.map((seg) => (
          <path key={seg.category} d={arc(seg.from, seg.to, 1.6)} fill="none" strokeLinecap="round"
            strokeWidth={main ? 9 : 8}
            className={`${seg.tone} transition-opacity ${active === null ? "opacity-25" : active === seg.category ? "opacity-100" : "opacity-30"}`} />
        ))}
        {/* boundary ticks inside the dial */}
        {[-0.5, -0.1, 0.1, 0.5].map((b) => {
          const [x0, y0] = point(gaugeAngle(b), R - 11), [x1, y1] = point(gaugeAngle(b), R - 15);
          return <line key={b} x1={x0} y1={y0} x2={x1} y2={y1} className="stroke-ink-faint/60" strokeWidth={1} />;
        })}
        {needle && (
          <g data-gauge-needle="">
            <line x1={CX} y1={CY} x2={needle[0]} y2={needle[1]} className="stroke-ink" strokeWidth={main ? 3 : 2.5} strokeLinecap="round" />
            <circle cx={CX} cy={CY} r={main ? 5.5 : 4.5} className="fill-ink" />
            <circle cx={CX} cy={CY} r={main ? 2 : 1.6} className="fill-surface" />
          </g>
        )}
      </svg>
      <h3 className={`-mt-1 text-ink-muted ${main ? "text-[15px]" : "text-[14px]"}`}>{title}</h3>
      <p data-testid={testId} className={`font-semibold tracking-tight ${main ? "text-[26px] leading-8" : "text-[20px] leading-7"} ${
        category ? CATEGORY_TEXT[category] : "text-ink-faint"}`}>
        {label}
      </p>
      <dl className={`mt-3 grid w-full grid-cols-3 rounded-lg bg-surface-2 py-2 text-center tabular-nums ${main ? "max-w-[260px]" : "max-w-[220px]"}`}>
        {(["sell", "neutral", "buy"] as const).map((k) => (
          <div key={k} className="min-w-0">
            <dt className="text-[12px] capitalize text-ink-faint">{k}</dt>
            <dd className={`text-[18px] font-medium leading-6 ${counts[k] === 0 ? "text-ink-faint" : "text-ink"}`}>{counts[k]}</dd>
          </div>
        ))}
      </dl>
      {counts.missing > 0 && (
        <p className="mt-1.5 text-[12px] text-ink-faint">{counts.missing} without a value yet — not counted as neutral</p>
      )}
    </section>
  );
}
