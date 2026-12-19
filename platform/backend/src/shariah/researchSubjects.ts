/**
 * R20-07: research subjects — one investigation per confirmed underlying asset.
 *
 * Identity rule (cheap, trusted, already in the registry): a research batch is
 * exported from ONE venue, and on one venue the venue's own asset code names
 * one asset. So the exact spot listings of one venue that share a base asset
 * code (XRP/USD, XRP/EUR, XRP/USDT on Coinbase) are the SAME underlying asset,
 * differing only in quote currency: they form one research subject, researched
 * once. Nothing else is grouped:
 *
 * - another venue's listing with the same ticker is never joined to it — the
 *   catalogue holds no contract, network or issuer identifier that could
 *   confirm two venues mean the same project (a ticker alone is not identity);
 * - a different base code is a different subject, however similar — WBTC is
 *   not BTC, BTCUP is not BTC. Such a code that looks like a wrapped, bridged,
 *   liquid-staking or leveraged form of another listed asset carries an
 *   identity CHECK note: research that token's own structure. The note is a
 *   prompt for targeted investigation, never a classification.
 *
 * A subject's result reaches each mapped listing only through the account's
 * explicit approval of the returned file (researchBatch.ts); each listing keeps
 * its own decision, publication and history, and can be rejected on its own.
 */
import type { ImportedResult, ParsedReviewResults } from "./reviewImport";

const WRAPPED_PREFIXES = ["WST", "CB", "ST", "W"] as const;
const LEVERAGED_SUFFIXES = ["DOWN", "BULL", "BEAR", "UP", "2L", "2S", "3L", "3S", "5L", "5S"] as const;

/**
 * Identity checks for one base code against the other base codes the venue
 * lists. Only a code whose remainder is itself a listed asset (of at least
 * three characters) is flagged, so "WIF", "STX" or "SYRUP" are not.
 */
export function identityChecks(base: string, listedBases: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const prefix of WRAPPED_PREFIXES) {
    const rest = base.slice(prefix.length);
    if (base.startsWith(prefix) && rest.length >= 3 && rest !== base && listedBases.has(rest)) {
      out.push(`${base} may be a wrapped, bridged or liquid-staking form of ${rest}. It is researched on its own, ` +
        `not grouped with ${rest}: establish what ${base} itself is and represents.`);
      break;
    }
  }
  for (const suffix of LEVERAGED_SUFFIXES) {
    const rest = base.slice(0, base.length - suffix.length);
    if (base.endsWith(suffix) && rest.length >= 3 && listedBases.has(rest)) {
      out.push(`${base} may be a leveraged or derivative token on ${rest}. It is researched on its own, ` +
        `not grouped with ${rest}: establish whether holding it is spot ownership or a leveraged/derivative exposure.`);
      break;
    }
  }
  return out;
}

export interface ResearchSubject<T> {
  /** The registry asset id the returned result is keyed by: the subject's first listing. */
  key: string;
  baseAsset: string;
  members: T[];
}

/**
 * Groups listings of ONE venue by base asset code. Input order is kept
 * (callers pass `orderForBatch` order, so the first member has the lowest
 * asset id and the same selection always yields the same subjects).
 */
export function groupResearchSubjects<T extends { assetId: string; baseAsset: string }>(
  listings: readonly T[]
): ResearchSubject<T>[] {
  const byBase = new Map<string, ResearchSubject<T>>();
  for (const l of listings) {
    const subject = byBase.get(l.baseAsset);
    if (subject) subject.members.push(l);
    else byBase.set(l.baseAsset, { key: String(l.assetId), baseAsset: l.baseAsset, members: [l] });
  }
  return [...byBase.values()];
}

/** Subject key → its listing asset ids, in export order. Empty: a legacy (per-listing) batch. */
export type SubjectMembers = ReadonlyMap<string, readonly string[]>;

/**
 * One subject result becomes one result per mapped listing — the same
 * answers, evidence and classification, under each listing's own asset id —
 * so every later step (registry checks, STALE evidence, "changed since
 * export", approval, rejection, history) runs per exact listing, unchanged.
 * A result whose asset id is not a subject key is kept as it is (the caller
 * has already reported it). Raw entries and parsed results expand in step.
 */
export function expandSubjectResults<R>(
  raw: readonly R[], parsed: readonly ImportedResult[], members: SubjectMembers
): { raw: R[]; parsed: ImportedResult[]; sourceIndex: number[] } {
  const out = { raw: [] as R[], parsed: [] as ImportedResult[], sourceIndex: [] as number[] };
  parsed.forEach((result, i) => {
    const ids = members.get(result.assetId) ?? [result.assetId];
    for (const id of ids) {
      const entry = raw[i];
      out.raw.push(typeof entry === "object" && entry !== null && !Array.isArray(entry)
        ? { ...(entry as Record<string, unknown>), assetId: id } as R : entry as R);
      out.parsed.push({ ...result, assetId: id });
      out.sourceIndex.push(i);
    }
  });
  return out;
}

/** The parsed document with its results expanded per listing (see `expandSubjectResults`). */
export function expandParsed(parsed: ParsedReviewResults, members: SubjectMembers): ParsedReviewResults {
  if (members.size === 0) return parsed;
  return { ...parsed, results: expandSubjectResults(parsed.results, parsed.results, members).parsed };
}
