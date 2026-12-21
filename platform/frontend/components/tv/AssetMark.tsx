"use client";
import { assetMark } from "@/lib/instrument";

/**
 * R25 (3B): the ONE asset disc — status line, watchlist, symbol dialog.
 *
 * `lib/instrument`'s `assetMark` decides what it says and how it is painted
 * (a currency sign on the asset's colour for recognised assets, a derived
 * two-letter monogram otherwise); this only sizes it. The type scales with the
 * disc so a 16px watchlist chip and a 20px status-line disc read as the same
 * object. `aria-hidden`: the ticker beside it is the accessible name.
 */
export function AssetMark({ asset, size, className = "", title }: {
  asset: string; size: number; className?: string; title?: string;
}) {
  const mark = assetMark(asset, size);
  const sign = mark.kind === "sign";
  return (
    <span
      aria-hidden="true"
      data-asset-mark={mark.kind}
      title={title}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold leading-none ${className}`}
      style={{
        width: size, height: size,
        fontSize: Math.round(size * (sign ? 0.58 : mark.initial.length > 2 ? 0.32 : mark.initial.length > 1 ? 0.4 : 0.5)),
        letterSpacing: mark.initial.length > 2 ? "-0.02em" : undefined,
        background: mark.background, color: mark.ink,
      }}
    >
      {mark.initial}
    </span>
  );
}
