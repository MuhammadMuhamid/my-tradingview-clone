/**
 * R25: the analysis answers send a context price line once under `shared`
 * (backend analysis/panels.ts `foldShared`); each panel's copy names it.
 * This restores whole series before anything is drawn. Pure.
 */
import type { DailySeries, Panel } from "./types";

type Shared = Record<string, { t0: number; values: Array<number | null> }>;

export function hydratePanels<T extends { panels?: Panel[]; shared?: Shared }>(answer: T): T {
  const shared = answer.shared;
  if (!shared || !answer.panels) return answer;
  return { ...answer, panels: answer.panels.map((p) => ({ ...p, series: p.series.map((s: DailySeries & { shared?: string }) =>
    s.shared && shared[s.shared] ? { ...s, t0: shared[s.shared]!.t0, values: shared[s.shared]!.values } : s) })) };
}
