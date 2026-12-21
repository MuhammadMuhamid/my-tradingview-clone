/**
 * R26-B2: ONE switch for analysis data sources whose published terms permit only private, non-commercial use
 * (Coin Metrics Community: CC BY-NC 4.0) or are silent about API use (mempool.space). It mirrors the news lane's
 * NEWS_PERSONAL_USE (owner-approved 2026-12-21, READ_FIRST §3) but is a separate flag so the two scopes never
 * silently widen each other. Unset (the code default) = those sources are not read and the panels say why.
 * Set `ANALYSIS_PERSONAL_USE=1` only on the owner's own private workstation, never on a public/commercial deployment.
 */
export function analysisPersonalUse(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.ANALYSIS_PERSONAL_USE ?? "").trim());
}

export const PERSONAL_USE_OFF_REASON =
  "this source's terms allow private non-commercial use only, so it is read only when ANALYSIS_PERSONAL_USE=1 is set on the owner's own workstation";
