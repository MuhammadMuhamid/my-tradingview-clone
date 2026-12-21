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
  { category: "Buy", from: 0.1, to: 0.5, tone: "stroke-buy/60" },
  { category: "Strong Buy", from: 0.5, to: 1, tone: "stroke-buy" },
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

/** The rating word is set in the page's text colour, as the reference sets it — the dial carries the tone. */
export const CATEGORY_TEXT: Record<RatingCategory, string> = {
  "Strong Sell": "text-ink", Sell: "text-ink", Neutral: "text-ink", Buy: "text-ink", "Strong Buy": "text-ink",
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
  // R26 visual parity — the reference's proportions at 1920: side dials ~155px across, the Summary dial ~220px
  // and raised above them (bottoms aligned), a 16px title over the 20px (Summary 24px) rating word, and the
  // Sell · Neutral · Buy counts on one ~212px rounded chip-ground box under each dial.
  return (
    <section aria-label={`${title} rating`} data-rating-gauge={title}
      className="flex w-full min-w-0 flex-col items-center">
      <svg viewBox="0 0 200 108" role="img" className={main ? "w-[258px] max-w-full" : "w-[182px] max-w-full"}
        aria-label={score === null ? `${title}: ${withheldLabel}` : `${title}: ${label}, score ${score.toFixed(2)} on −1 to +1`}>
        {GAUGE_SEGMENTS.map((seg) => (
          <path key={seg.category} d={arc(seg.from, seg.to, 1.6)} fill="none" strokeLinecap="round"
            strokeWidth={main ? 6 : 6.5}
            className={`${seg.tone} transition-opacity ${active === null ? "opacity-25" : active === seg.category ? "opacity-100" : "opacity-80"}`} />
        ))}
        {needle && (
          <g data-gauge-needle="">
            <line x1={CX} y1={CY} x2={needle[0]} y2={needle[1]} className="stroke-ink-muted" strokeWidth={main ? 3.2 : 3.6} strokeLinecap="round" />
            <circle cx={CX} cy={CY} r={main ? 3.4 : 3.8} className="fill-ink-muted" />
          </g>
        )}
      </svg>
      <h3 className="mt-2 text-[16px] font-medium leading-6 text-ink-muted">{title}</h3>
      <p data-testid={testId} className={`font-semibold leading-8 ${main ? "text-[24px]" : "text-[20px]"} ${
        category ? CATEGORY_TEXT[category] : "text-ink-faint"}`}>
        {label}
      </p>
      <dl className="mt-[18px] grid w-full max-w-[212px] grid-cols-3 rounded-lg py-1.5 text-center tabular-nums"
        style={{ backgroundColor: "var(--ts-analysis-chip)" }}>
        {(["sell", "neutral", "buy"] as const).map((k) => (
          <div key={k} className="min-w-0">
            <dt className="text-[16px] capitalize leading-6 text-ink-muted">{k}</dt>
            <dd className={`text-[18px] font-medium leading-6 ${counts[k] === 0 ? "text-ink-faint" : "text-ink"}`}>{counts[k]}</dd>
          </div>
        ))}
      </dl>
      {counts.missing > 0 && (
        <p className="mt-2 text-[14px] text-ink-faint">{counts.missing} without a value yet — not counted as neutral</p>
      )}
    </section>
  );
}
