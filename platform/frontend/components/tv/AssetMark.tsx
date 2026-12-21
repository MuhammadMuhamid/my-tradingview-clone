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
export function AssetMark({ asset, size, className = "", title, identity }: {
  asset: string; size: number; className?: string; title?: string;
  /** The instrument's canonical id when known — keys the mark on the instrument, not the ticker text. */
  identity?: string | null;
}) {
  const mark = assetMark(asset, size, identity);
  const sign = mark.kind === "sign";
  return (
    <span
      aria-hidden="true"
      data-asset-mark={mark.kind}
      title={title}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold leading-none ${className}`}
      style={{
        width: size, height: size,
        // R25 (theme-3 #4): never below 9px for two letters / 8px for three — 7px on an 18px chip was unreadable.
        fontSize: sign ? Math.round(size * 0.58)
          : mark.initial.length > 2 ? Math.max(8, Math.round(size * 0.34))
            : mark.initial.length > 1 ? Math.max(9, Math.round(size * 0.48)) : Math.max(9, Math.round(size * 0.52)),
        letterSpacing: mark.initial.length > 2 ? "-0.02em" : undefined,
        background: mark.background, color: mark.ink,
      }}
    >
      {mark.initial}
    </span>
  );
}
