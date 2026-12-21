"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ResultsFileError, ShariahImportError, UNIVERSE_FILTERS,
  UNIVERSE_FILTER_EMPTY, describeShariahSync, downloadSnapshot, filterUniverse, normalizeShariahMode, parseResultsFile,
  canAdoptLegacy, countLabel, evidenceCitedLabel, publicationSourceLabel, shariahApi,
  SHARIAH_SIGN_IN_HREF, assetsNeedingAttention, identityRefusal, sessionEnded,
  type ShariahAssetDetail, type ShariahAssetState, type ShariahClassification, type ShariahImportIssue,
  type ShariahImportPreview, type ShariahImportPreviewResult, type ShariahMode, type ShariahModeChange, type ShariahModeState, type ShariahSnapshotMeta, type ShariahSyncLevel, type ShariahUniverse, type ShariahUniverseFilter,
} from "@/lib/shariah";
import {
  Button, Card, CardHeader, Chip, Disclosure, Dropdown, Empty, Field, Notice, PageShell, Select,
  TextInput, Textarea, PageHeader, PAGE_TAB,
} from "@/components/ui";
import { fmtUtcStamp } from "@/lib/format";
import { PreviewRow, StatusPill } from "@/components/shariah/PreviewRow";
import { ResearchWorkflow } from "@/components/shariah/ResearchWorkflow";
import { DecisionExchange } from "@/components/shariah/DecisionExchange";
import { CrossVenueReuse } from "@/components/shariah/CrossVenueReuse";
import { EquityMethodology } from "@/components/shariah/EquityMethodology";
import { RestingBuys } from "@/components/shariah/RestingBuys";
import { StrictCompliance } from "@/components/shariah/StrictCompliance";
import { failureReason, ownRefusal } from "@/lib/errorCopy";
import { refreshSession, useSessionRole } from "@/lib/session";

/**
 * The private Shariah review console.
 *
 * `SH-2`: an asset could only leave UNSCREENED/STALE through a deliberate,
 * evidence-backed publication, and there was no way to perform one except by
 * curl. This is the smallest surface that makes the real workflow possible —
 * inspect the asset and its evidence, record a fact, publish a decision — and
 * nothing more. It is not a compliance dashboard.
 *
 * Two things this page deliberately does NOT do:
 *
 * - It does not classify. There is no suggestion, no score, no default
 *   selection: the reviewer picks the classification and writes the reason.
 * - It does not decide what is publishable. The backend refuses an incomplete
 *   review and this page shows that refusal verbatim, so the rule has exactly
 *   one home.
 */

const LIFECYCLE_NOTE: Record<string, string> = {
  UNSCREENED: "Never screened. Effective status is REVIEW.",
  STALE: "Previously screened, then invalidated (ticker reuse or delisting). "
    + "Effective status is REVIEW and a full fresh review is required — the old "
    + "classification cannot be reconfirmed.",
  SCREENED: "Screened under a published decision.",
};

/*
 * An UNSCREENED asset has no decision, so it has no age: this read "Research
 * age: unknown days. No advisory reminder due." — a non-answer followed by
 * reassurance about a decision that does not exist.
 */
function researchAgeLine(asset: ShariahAssetState): string {
  const age = asset.decisionAgeDays == null ? null
    : `Research age: ${countLabel(asset.decisionAgeDays, "day", "days")}.`;
  if (asset.lifecycle === "STALE") {
    return [age, "STALE: requires fresh screening; new BUY exposure is blocked when Mode is ON."]
      .filter(Boolean).join(" ");
  }
  if (age === null && asset.lifecycle === "UNSCREENED") return "Never researched.";
  const reminder = asset.dueForReReview
    ? "Due for re-review — advisory; the decision still stands." : "No advisory reminder due.";
  return `${age ?? "Research age not recorded."} ${reminder}`;
}

/*
 * Whether a new BUY of this asset is permitted right now, said where the
 * decision is read. It restates what the page already shows — the server's
 * mode and the server's effectiveStatus, under the rule the enforcement banner
 * states ("refused unless the asset is ELIGIBLE") — and decides nothing: the
 * backend gate is still the only thing that refuses an order.
 */
function buyPermissionLine(mode: ShariahMode | null, baseAsset: string,
  status: ShariahClassification, hasDecision = true): string {
  const symbol = `${baseAsset}USDT`;
  const head = mode === "enforce"
    ? (status === "ELIGIBLE"
      ? `Mode ON: a new BUY of ${symbol} is allowed (status ELIGIBLE).`
      : `Mode ON: a new BUY of ${symbol} is refused (status ${status}).`)
    : mode === "off"
      // With nothing published there is no decision to call "recorded".
      ? (hasDecision ? "Mode OFF: BUYs are not screened; this decision is recorded but not enforced."
        : "Mode OFF: BUYs are not screened.")
      // Unread is unknown, never off — the same rule the Bot floor panel keeps.
      : `Mode unknown: whether a new BUY of ${symbol} is allowed cannot be stated.`;
  return `${head} Selling or reducing a position is never blocked.`;
}

/**
 * How the four Platform/Bot enforcement states look.
 *
 * Each carries a SHAPE as well as a colour, because "is the executing side
 * armed" is exactly the kind of state that must not be told by a shade of
 * green: an operator who cannot separate these two greens would read an
 * unknown Bot floor as a confirmed one. Drawn rather than typed, so the mark
 * is one size at one weight whatever font the platform substitutes.
 */
const SYNC_STYLE: Record<ShariahSyncLevel, { box: string; mark: ReactNode }> = {
  confirmed: {
    box: "border-up/30 bg-up/10 text-up",
    mark: <path d="M3 8.5l3.5 3.5L13 4" />,
  },
  drift: {
    box: "border-down/30 bg-down/10 text-down",
    mark: <><path d="M4 4l8 8M12 4l-8 8" /></>,
  },
  unknown: {
    box: "border-warn/30 bg-warn/10 text-warn",
    mark: <><path d="M5.6 5.6a2.4 2.4 0 113.2 2.3c-.6.3-1 .8-1 1.5v.3" /><path d="M8 12.4h.01" /></>,
  },
  off: {
    box: "border-border bg-surface-2 text-ink-muted",
    mark: <path d="M4 8h8" />,
  },
};

/**
 * Whether the execution Bot is enforcing, stated rather than assumed.
 *
 * ── Why this panel exists ──────────────────────────────────────────────────
 *
 * "Shariah Mode: ON" describes THIS PLATFORM's stored setting. The Bot also
 * accepts signals the Platform never sees, on its own webhook, and only the
 * Bot's own floor gates those. The backend already reports the Bot's answer
 * (`botMode`, `inSync`, and `botFloorPushed` on a change) precisely so that an
 * operator is never shown a green ON over an executing side that is not armed
 * — this renders it. `describeShariahSync` owns the rules; nothing is decided
 * here.
 *
 * Read once, when the page loads and after a mode change. There is no poll:
 * the answer only moves when someone changes it, and a background loop
 * hammering a Bot control channel would be a cost with no reader.
 */
function BotFloorPanel({ state, unreadable, onResend, busy = false }: {
  state: ShariahModeState | null;
  /**
   * R25 shariah-fixes review F2: re-send this account's current Mode to the
   * Bot (a same-mode PUT re-pushes it). Offered only while the two sides are
   * not confirmed to agree, i.e. drift or unknown, never for "no channel".
   */
  onResend?: () => void;
  busy?: boolean;
  /*
   * The mode read came back and did not produce a state.
   *
   * `describeShariahSync(null)` says "Bot floor: checking", which is true for
   * the first second and a lie thereafter — after a failure this panel sat on
   * "checking" indefinitely, on the one card that answers whether real-money
   * enforcement is armed. "Checking" is a claim that an answer is coming.
   */
  unreadable: boolean;
}) {
  const view = describeShariahSync(state);
  const style = SYNC_STYLE[view.level];
  if (!state && unreadable) {
    return (
      <div role="alert" className={`rounded-md border px-3 py-2 text-xs ${SYNC_STYLE.unknown.box}`}>
        <span className="block font-semibold">Bot floor: could not be read</span>
        <span className="mt-0.5 block leading-snug opacity-90">
          This Platform could not read the enforcement state, so it cannot tell you whether the
          execution Bot&apos;s floor is armed. Treat it as unknown, not as off.
        </span>
      </div>
    );
  }
  return (
    <div
      role={view.level === "drift" ? "alert" : "status"}
      className={`flex items-start gap-2.5 rounded-md border px-3 py-2 text-xs ${style.box}`}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
        className="mt-px shrink-0" aria-hidden="true">
        {style.mark}
      </svg>
      <span className="min-w-0">
        <span className="block font-semibold">{view.label}</span>
        <span className="mt-0.5 block leading-snug opacity-90">{view.detail}</span>
        {onResend && state && canResendToBot(state, view.level) && (
          <span className="mt-1.5 block">
            <Button onClick={onResend} disabled={busy}>Re-send to Bot</Button>
          </span>
        )}
      </span>
    </div>
  );
}

/** Drift, or a Bot floor that could not be read while a control channel exists. Never for "no channel". */
function canResendToBot(state: ShariahModeState, level: ShariahSyncLevel): boolean {
  if (state.botFloorApplies === false || state.botControlChannel === false || state.botFloorPushed === false) return false;
  return level === "drift" || level === "unknown";
}

/** ISO date-time for the reviewed_at field, defaulted to now but always editable. */
function nowIso(): string {
  return new Date().toISOString();
}

/**
 * A backend failure, said the way a reader needs it.
 *
 * The raw cause is kept — it is the tooltip, and it is what a support request
 * needs — but it is not the headline. A route path, a stack frame or a status
 * code as the most prominent line on a page tells the reader nothing they can
 * do and everything about our plumbing.
 */
function shortReason(raw: string): string {
  // SH-01 B2 recheck R1: the server's own adopt sentences (they carry counts, e.g. "512 decisions were adopted
  // before this", which must not read as a 401/403/404/5xx) are shown as written.
  if (/^(Adopting stopped part-way|Some chosen items are not in this file)/.test(raw)) return raw;
  if (/\b401\b|not authenticated|unauthor/i.test(raw)) {
    return "Your session has ended — sign in again (you will return here).";
  }
  if (/\b403\b|forbidden|administrator only|operator can use it/i.test(raw)) return "This account cannot do this here.";
  if (/\b(404|no route)/i.test(raw)) return "This environment does not serve it.";
  if (/\b(5\d\d|timeout|fetch failed|network)/i.test(raw)) return "The service did not answer. Try again shortly.";
  if (/reason|evidence|classification|categor|reviewed|retrieved|fresh|timestamp|must |required|invalid/i.test(raw) && !/\b(src|stack|SELECT|INSERT|UPDATE)\b/i.test(raw)) return raw;
  return "Open the reported detail or retry after checking the service.";
}

/**
 * The page's one error slot: what did not happen, and the cause verbatim.
 *
 * C-03: the slot used to hold only the cause and always said "The Shariah
 * universe could not be read" in front of it, so a failed mode change, a
 * failed pack download or a pasted file that was not JSON all claimed the
 * universe was unreadable. Each failure now says what it was; a problem with
 * the pasted results is not here at all, but under the paste box.
 */
interface PageFailure { headline: string; cause: string; sessionEnded?: boolean }

const failed = (headline: string, e: unknown): PageFailure =>
  ({ headline, cause: e instanceof Error ? e.message : String(e), sessionEnded: sessionEnded(e) });

/*
 * The way back after a session ends: the login page's own `next`, pointed at
 * this tab. Plain navigation, offered — never automatic, because leaving the
 * page discards anything pasted into it and the reader decides when.
 */
function SignInAgainLink() {
  return <a className="ml-1 font-medium underline" href={SHARIAH_SIGN_IN_HREF}>Sign in again</a>;
}

export default function ShariahPage() {
  /*
   * The page opens on the research workflow (SHARIAH-01): the owner's job here
   * is choosing assets and getting decisions researched; status and
   * restrictions stay one tab away.
   */
  const [view, setView] = useState<"research" | "status" | "screening">("research");
  const [universe, setUniverse] = useState<ShariahUniverse | null>(null);
  const [snapshots, setSnapshots] = useState<ShariahSnapshotMeta[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ShariahAssetDetail | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ShariahUniverseFilter>("needs-review");
  const [error, setError] = useState<PageFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * The whole enforcement answer, not just this Platform's stored setting.
   *
   * It used to be `ShariahMode | null` — one field of the four the backend
   * reports — so the console could say ON while the execution Bot's floor was
   * unknown, out of sync, or never armed at all.
   */
  const [modeState, setModeState] = useState<ShariahModeState | null>(null);
  /*
   * The mode history and the re-review horizon were added to the API and to
   * nothing else — `GET /api/shariah/mode/history` and
   * `PUT /api/shariah/review-policy` were curl-only, which is precisely the
   * defect the universe-sync button had just been added to fix, one commit
   * earlier. A control that exists only in an HTTP client does not exist.
   */
  const [modeHistory, setModeHistory] = useState<ShariahModeChange[] | null>(null);
  // R26 M-3: re-read the resting BUYs after Mode is turned on.
  const [restingBuysKey, setRestingBuysKey] = useState(0);
  /** False until the first universe/mode read has come back, either way. */
  const [loaded, setLoaded] = useState(false);
  const mode: ShariahMode | null = modeState?.mode ?? null;
  /*
   * OWNER17:ACCT-B: every signed-in account manages its OWN Shariah work —
   * research, evidence, decisions, adoption, review policy and Mode — and the
   * server scopes each write to that account. While the session is still
   * being read, or could not be read, no write control is drawn (they never
   * flash) and the copy is neutral; the backend is still what decides.
   */
  const role = useSessionRole();
  const canManage = role === "admin" || role === "user";
  /** Neither known yet, nor known to be signed in: the neutral, read-only view. */
  const roleUnknown = !canManage;
  /*
   * Refreshing the shared listings catalogue is installation-wide (every
   * account reads the same list), so it stays the installation operator's
   * (inventory §3) — it is not one account's own Shariah work.
   */
  const canRefreshSharedList = role === "admin";
  /*
   * Turning enforcement ON asks first. One click used to refuse every BUY on
   * the Platform — on a fresh install with nothing ELIGIBLE that is a total
   * BUY stop — and the consequence was printed only after it had happened.
   * Turning it OFF loosens nothing that protects a position, so it stays one
   * click.
   */
  const [confirmingOn, setConfirmingOn] = useState(false);

  const loadUniverse = useCallback(async () => {
    try {
      const [u, s, m, h] = await Promise.all([
        shariahApi.universe(), shariahApi.snapshots(), shariahApi.mode(),
        shariahApi.modeHistory().catch(() => ({ changes: [] as ShariahModeChange[] })),
      ]);
      setUniverse(u);
      setSnapshots(s.snapshots);
      setModeState(normalizeShariahMode(m));
      setModeHistory(h.changes);
    } catch (e) {
      /*
       * `loaded` is what separates "not answered yet" from "answered, and the
       * answer is nothing". Without it every placeholder on this page was a
       * permanent one: the mode badge sat on "…", the review count sat on "…",
       * the Bot floor sat on "checking", and the two lists claimed "Nothing to
       * review" / "No snapshot has been created yet" — a confident empty state
       * for a question that failed. On the page that says whether the product
       * is enforcing Shariah, that is the worst place in the product to guess.
       */
      setError(failed("The Shariah universe could not be read.", e));
    } finally {
      setLoaded(true);
    }
  }, []);

  /**
   * Re-read the mode after a change, success or failure.
   *
   * A PUT answers with `botFloorPushed` but not with the Bot's own current
   * floor, and a REFUSED change leaves this page holding whatever it had
   * before — which is the exact moment drift becomes possible. One extra read,
   * triggered by an operator action. Not a poll, and not a loop.
   */
  const rereadMode = useCallback(async (fallback: ShariahModeState | null) => {
    try {
      const fresh = normalizeShariahMode(await shariahApi.mode());
      // The PUT's `botFloorPushed` is the only place that field is ever
      // reported, so it is carried onto the fresh read rather than dropped:
      // "no control channel is configured" stays true until it is not.
      setModeState({ ...fresh, botFloorPushed: fallback?.botFloorPushed ?? fresh.botFloorPushed });
    } catch {
      // The mode endpoint is unreachable. Keep what the mutation itself said
      // rather than inventing a state; it is the more recent of the two.
      if (fallback) setModeState(fallback);
    }
  }, []);

  const loadDetail = useCallback(async (assetId: string) => {
    try {
      setDetail(await shariahApi.asset(assetId));
    } catch (e) {
      setError(failed("This asset's record could not be read.", e));
    }
  }, []);

  useEffect(() => { void loadUniverse(); }, [loadUniverse]);
  useEffect(() => { if (selected) void loadDetail(selected); else setDetail(null); }, [selected, loadDetail]);

  const assets = useMemo(() => filterUniverse(universe?.assets ?? [], filter).filter((a) =>
    `${a.baseAsset} ${a.projectName ?? ""}`.toLowerCase().includes(search.trim().toLowerCase())), [universe, filter, search]);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (query.get("view") === "screening" || query.has("asset") || query.has("symbol")) setView("screening");
    else if (query.get("view") === "status") setView("status");
    if (query.has("asset")) { setSelected(query.get("asset")); setFilter("all"); }
    else if (query.has("symbol") && universe) {
      const ticker = query.get("symbol")!.toUpperCase().replace(/USDT$/, "");
      const found = universe.assets.find((a) => a.baseAsset === ticker);
      if (found) { setSelected(found.assetId); setFilter("all"); }
    }
  }, [universe]);

  /**
   * A snapshot, as the file Research cites.
   *
   * `GET /api/shariah/snapshots/:id` is the Research-facing contract and had
   * no caller in the product: the list showed an id and a hash, and getting
   * the membership those describe meant curl.
   */
  const downloadSnapshotJson = async (snapshotId: string) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const snapshot = await shariahApi.snapshot(snapshotId);
      downloadSnapshot(snapshot);
      setNotice(`Downloaded snapshot ${snapshot.snapshotId} — ${snapshot.entries.length} assets, `
        + `content hash ${snapshot.contentHash.slice(0, 12)}…`);
    } catch (e) {
      setError(failed("The snapshot could not be downloaded.", e));
    } finally {
      setBusy(false);
    }
  };

  /**
   * The toggle writes to the server and then renders what the server reports
   * back. The browser never holds the authoritative value — the gate that
   * actually refuses a BUY runs in the backend and reads the same setting.
   */
  const toggleMode = async () => {
    const next: ShariahMode = mode === "enforce" ? "off" : "enforce";
    setConfirmingOn(false);
    setBusy(true); setError(null); setNotice(null);
    try {
      const response = await shariahApi.setMode(next);
      const saved = normalizeShariahMode(response);
      setModeState(saved);
      // OWNER17 SH-01 B1: the Mode is this account's; another account's trades are unaffected.
      setNotice(saved.mode === "enforce"
        ? "Your Shariah Mode is ON. Your new exposure (BUY) is allowed only for assets your account has "
          + "decided ELIGIBLE. Selling or reducing a position is always allowed, and no position was changed."
        : "Your Shariah Mode is OFF. Your trades are not screened; other accounts keep their own Mode.");
      // R25 audit M-2: ON is stored even when the Bot could not be armed yet; say so, never hide it.
      if (response.botSync === "pending" && response.warning) {
        setError({ headline: "Shariah Mode is ON. The execution Bot is not armed yet.", cause: response.warning });
      }
      // R26 M-3: turning Mode on offers (never performs) cancelling resting BUYs it now refuses.
      if (saved.mode === "enforce") setRestingBuysKey((k) => k + 1);
      // The PUT does not report the Bot's own floor, so ask for it once.
      await rereadMode(saved);
    } catch (e) {
      setError(failed("The Shariah Mode change did not complete.", e));
      // A refusal is exactly when the two sides can disagree — the 502 and the
      // 500 drift error both mean "one side moved and the other did not". Show
      // what the server says now rather than the stale value this page held.
      // A failed change: the last PUT's botFloorPushed is stale, so it must not settle the Bot's state.
      await rereadMode(modeState && { ...modeState, botFloorPushed: null });
    } finally {
      setBusy(false);
    }
  };

  /**
   * R25 shariah-fixes review F2: send the Mode this account already has to the
   * Bot again. The backend treats a same-mode PUT as a re-push (no audit row,
   * since nothing changed here), so an OFF the Bot missed, or an ON it was
   * never armed with, can be converged without flipping the Mode twice.
   */
  const resendModeToBot = async () => {
    if (mode === null) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const response = await shariahApi.setMode(mode);
      const saved = normalizeShariahMode(response);
      if (response.botSync === "pending" && response.warning) {
        setError({ headline: "The execution Bot could not be reached again.", cause: response.warning });
      } else {
        setNotice(`Sent your Shariah Mode (${mode === "enforce" ? "ON" : "OFF"}) to the execution Bot again.`);
      }
      await rereadMode(saved);
    } catch (e) {
      setError(failed("The execution Bot could not be told.", e));
      // A failed change: the last PUT's botFloorPushed is stale, so it must not settle the Bot's state.
      await rereadMode(modeState && { ...modeState, botFloorPushed: null });
    } finally {
      setBusy(false);
    }
  };

  const createSnapshot = async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const snapshot = await shariahApi.createSnapshot();
      setNotice(`Snapshot ${snapshot.snapshotId} created — ${snapshot.entryCount} assets, `
        + `content hash ${snapshot.contentHash.slice(0, 12)}…`);
      await loadUniverse();
    } catch (e) {
      setError(failed("The universe snapshot was not created.", e));
    } finally {
      setBusy(false);
    }
  };

  /*
   * Three tabs on one route. RESEARCH (the default) is the workflow: choose
   * assets, export research files, import results, approve. SCREENED ASSETS
   * is the universe list with evidence, publication and history per asset.
   * STATUS is the everyday question — is enforcement on, what does the Bot
   * floor say, how many assets are in each state. The methodology and the fail-closed behaviour are untouched;
   * only what a visitor sees first has changed.
   */
  const screeningView = view === "screening";

  return (
    <PageShell>
      {/*
        R24 F: one header band — the account's Mode as the title's state chip,
        Turn on/off as the page action, the Mode's meaning as the one visible
        sentence (it is what the switch does, so it stays in view), and the
        status glossary one click away. The view tabs sit under the band as the
        page's own strip.
      */}
      <PageHeader
        title="Shariah screening"
        meta={<>
          {/*
            This chip is about THIS PLATFORM only, and says so. It used to be the
            page's single answer to "are we enforcing", which is a question one
            installation cannot answer alone — the Bot floor panel below carries
            the other half.
          */}
          <Chip tone={mode === "enforce" ? "up" : "neutral"}>
            Your Shariah Mode: {mode !== null ? (mode === "enforce" ? "ON" : "OFF")
              : loaded ? "unknown" : "…"}
          </Chip>
          <Chip>Policy {universe?.policyVersion ?? "TS_SHARIAH_V1"}</Chip>
        </>}
        description={<>
          {canManage ? "You publish evidence-backed screening decisions for your own account"
            : "Screening decisions are evidence-backed"}; Trading Scene does not issue religious rulings. Mode ON permits new BUY exposure only for ELIGIBLE assets. Mode OFF removes this screening gate. SELL remains available and existing positions are never automatically liquidated.
        </>}
        about={<>
          <p>{canManage
            ? `Policy ${universe?.policyVersion ?? "TS_SHARIAH_V1"} · every classification is published deliberately by you, for your account. Nothing here is decided automatically.`
            : `Policy ${universe?.policyVersion ?? "TS_SHARIAH_V1"} · Screening decisions are published deliberately; nothing here is decided automatically.`}</p>
          <p>ELIGIBLE: approved under a published decision. REVIEW: evidence needs further review. EXCLUDED: excluded under the published policy. UNSCREENED: no decision yet. UNKNOWN: registry identity cannot be established. STALE: a prior decision was invalidated and fresh review is required. UNSCREENED and STALE are lifecycle states, not classifications; both count as REVIEW for enforcement. All except ELIGIBLE block new BUY when Mode is ON.</p>
          <p>Due for re-review is an advisory reminder: the existing decision still stands. It is different from STALE.</p>
          <a className="text-accent underline" href="/getting-started">Read the screening workflow in the Manual</a>
        </>}
        aboutLabel="Understand screening statuses"
        actions={canManage && (
          <Button onClick={() => (mode === "enforce" ? void toggleMode() : setConfirmingOn(true))}
            disabled={busy || mode === null}>
            {mode === "enforce" ? "Turn off" : "Turn on"}
          </Button>
        )}
        tabs={
      <div role="tablist" aria-label="Shariah views" className="no-scrollbar flex gap-6 overflow-x-auto border-b border-border">
        {/* A reader who cannot publish is shown what is there, not offered a workflow. */}
        {([["research", "Research"], ["screening", "Screened assets"], ["status", "Status"]] as const).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={view === id}
            onClick={() => setView(id)}
            /* `PAGE_TAB` reads `aria-selected`, so the underline and the announced state are the same fact. */
            className={PAGE_TAB}
          >
            {label}
          </button>
        ))}
      </div>
        }
      />

      {canManage && confirmingOn && mode !== "enforce" && (
        <div className="mb-3">
          <Notice tone="warn" role="alert">
            <span className="block font-semibold">Turn on Shariah enforcement?</span>
            <span className="block">
              {universe ? countLabel(universe.counts.eligible, "ELIGIBLE asset", "ELIGIBLE assets")
                : "An unknown number of ELIGIBLE assets"} decided by your account right now; every
              other BUY from your account will be refused until you publish (or adopt) ELIGIBLE
              decisions. Other accounts keep their own Mode. SELL is never blocked. Nothing you hold is sold.
            </span>
            <span className="mt-2 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void toggleMode()} disabled={busy}>
                Turn on enforcement
              </Button>
              <Button onClick={() => setConfirmingOn(false)} disabled={busy}>Cancel</Button>
            </span>
          </Notice>
        </div>
      )}

      <BotFloorPanel state={modeState} unreadable={loaded} busy={busy}
        onResend={canManage && mode !== null ? () => void resendModeToBot() : undefined} />

      <RestingBuys modeOn={canManage && mode === "enforce"} reloadKey={restingBuysKey} />

      {role === "unreadable" && (
        <Notice tone="warn" role="alert">
          <span className="mr-2">Your account could not be checked — the server did not answer. The screen stays
            read-only until it can be read; nothing here is refused.</span>
          <Button onClick={() => void refreshSession()}>Retry</Button>
        </Notice>
      )}

      {/*
        The append-only record of who changed enforcement, when, and whether
        the Bot's floor moved with it. `app_settings` held this switch as one
        mutable row with a single `updated_at`, so "someone turned it off at
        some point" was the only recoverable fact about the control that
        governs religious compliance for the whole installation.
      */}
      {/* R25 (pages review F4): the enforcement record belongs to Status; on Research and Screened assets it pushed the work ~340–780px down. */}
      {view === "status" && modeHistory !== null && modeHistory.length > 0 && (
        <Disclosure summary={<>Enforcement history — {modeHistory.length} change{modeHistory.length === 1 ? "" : "s"}</>}>
          <ul className="text-xs text-ink-muted">
            {modeHistory.slice(0, 20).map((change) => (
              <li key={change.id} className="flex flex-wrap items-center gap-x-3 py-0.5">
                <span className="tabular text-ink-faint">
                  {new Date(change.changedAt).toISOString().replace("T", " ").slice(0, 19)}Z
                </span>
                <span className="text-ink">
                  {change.fromMode === "enforce" ? "ON" : "OFF"} &rarr;{" "}
                  {change.toMode === "enforce" ? "ON" : "OFF"}
                </span>
                <span>by {change.changedBy}</span>
                {change.scope === "legacy" && (
                  <span className="text-ink-faint">installation-wide, before each account had its own Mode</span>
                )}
                {/* ACCT-B review H1: an account whose Mode the Bot floor does not follow has no floor to move. */}
                {(change.scope === "legacy" || modeState?.botFloorApplies !== false) && (
                  <span className={change.botFloorPushed ? "text-ink-faint" : "text-warn"}>
                    {change.botFloorPushed
                      ? "Bot floor moved"
                      : "Bot floor NOT moved at the change — no control channel, or the Bot could not be reached"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}

      {mode === "enforce" && (
        <div className="mb-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-xs text-ink-muted">
          Enforcement is on. A BUY is refused unless the asset is ELIGIBLE; UNSCREENED and STALE
          count as REVIEW and are refused. SELL, reduce and exit are never blocked, and turning
          this on never sells anything you already hold.
        </div>
      )}

      {/*
        The sentence a reader can act on; the provider's own words in the
        tooltip. This printed the raw cause straight across the page — on the
        QA fixture, literally "fixture server has no route for GET
        /api/shariah/universe" as the page's most prominent line.
      */}
      {error && (
        <Notice tone="error" role="alert">
          <span title={error.cause}>{error.headline} {shortReason(error.cause)}</span>
          {error.sessionEnded && <SignInAgainLink />}
        </Notice>
      )}
      {notice && <Notice tone="success" role="status">{notice}</Notice>}

      {view === "research" && (
        <ResearchWorkflow canManage={canManage} canRefreshSharedList={canRefreshSharedList} mode={mode}
          onRegistryChanged={loadUniverse} />
      )}

      {view === "status" && (
        <Card>
          <CardHeader title="Universe at a glance" right={
            <Button onClick={() => setView("screening")}>Open screened assets</Button>
          } />
          {universe ? (
            <div className="grid grid-cols-5 gap-px border-b border-border bg-border text-center">
              {([["Active", universe.counts.active], ["Eligible", universe.counts.eligible],
                ["Review", universe.counts.review], ["Excluded", universe.counts.excluded],
                /*
                 * Advisory, and labelled as such in the note below. An aged
                 * decision still stands and is still enforced; what it has lost
                 * is only the claim to be current, and the operator decides
                 * what to do about that. Nothing demotes it, and the exposure
                 * gate never reads this number.
                 */
                ["Due for re-review", universe.counts.dueForReReview]] as const)
                .map(([label, value]) => (
                  <div key={label} className="bg-surface px-2 py-2">
                    <div className="text-sm font-semibold text-ink">{value}</div>
                    <div className="text-xs text-ink-faint">{label}</div>
                  </div>
                ))}
            </div>
          ) : (
            <Empty>{loaded
              ? "The screening universe could not be read, so this is not a statement that it is empty."
              : "Loading the screening universe…"}</Empty>
          )}
          {/* R22-05: the next actions sit with the counts they act on (one summary, then its actions). */}
          {universe && (() => {
            /*
             * "Needs attention" and the control that acts on it count the same
             * assets. The button used to select re-review-DUE decisions only, so on
             * a freshly synced install it sat disabled beside "4 unscreened".
             */
            const attention = assetsNeedingAttention(universe.assets);
            const unscreened = universe.assets.filter((a) => a.lifecycle === "UNSCREENED").length;
            const stale = universe.assets.filter((a) => a.lifecycle === "STALE").length;
            return (
              <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2 text-xs text-ink-muted" data-shariah-attention>
                <span>Needs attention: {unscreened} unscreened · {stale} stale · {universe.counts.dueForReReview} due for re-review</span>
                {canManage && (
                  <Button disabled={attention.length === 0} onClick={() => setView("research")}>
                    {`Research the ${countLabel(attention.length, "asset", "assets")} needing review`}
                  </Button>
                )}
                <Button onClick={() => { setView("screening"); setFilter("needs-review"); }}>{canManage ? "Review unresolved assets" : "Show unresolved"}</Button>
                <Button onClick={() => { setView("screening"); setFilter("due"); }}>{canManage ? "Review today" : "Show due today"} — {universe.counts.dueForReReview} advisory reminders</Button>
              </div>
            );
          })()}
          {universe && universe.counts.active === 0 && (
            <div className="border-b border-border bg-warn/10 px-4 py-2 text-sm leading-5 text-warn">
              {/* The legend's word for an asset with no decision, so the two never disagree. */}
              {canRefreshSharedList ? (<>
                This registry is empty, so every asset counts as REVIEW (UNSCREENED) until a decision
                is published, and turning enforcement on would refuse every BUY.{" "}
                Open <span className="font-medium">Research</span> and select{" "}
                <span className="font-medium">Refresh available assets</span> to load the Binance list; it
                classifies nothing.
              </>) : (
                // The shared list is refreshed by whoever runs this server; this account has no such control.
                "This registry is empty, so every asset counts as REVIEW (UNSCREENED) until a decision "
                + "is published and, with enforcement on, every BUY is refused. Selecting assets under "
                + "Research brings them into it; the shared list of available assets is refreshed by "
                + "whoever runs this server."
              )}
            </div>
          )}
          {universe && (universe.counts.legacyAdoptable ?? 0) > 0 && (
            <LegacyAdoptionNotice count={universe.counts.legacyAdoptable ?? 0} canManage={canManage}
              adoptable={universe.assets.filter(canAdoptLegacy)}
              onAdopted={async (message) => { setNotice(message); await loadUniverse(); }}
              onError={(e) => setError(failed("The legacy decisions were not adopted.", e))} />
          )}
          {universe && universe.counts.dueForReReview > 0 && (
            <div className="border-b border-border px-4 py-2 text-xs leading-5 text-ink-muted">
              {universe.counts.dueForReReview} settled decision(s) were researched more than{" "}
              {universe.reviewPolicy.reviewMaxAgeDays} days ago. They still stand and are still
              enforced — age withdraws nothing — but they join after unresolved assets in the next review pack
              so a project that has changed since gets looked at again.
            </div>
          )}
          {universe && (
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs text-ink-muted">
              <span>Re-review a settled decision after</span>
              {/* Read-only only while the session is unknown; each account sets its own horizon. */}
              {!canManage && (
                <span className="text-ink">{universe.reviewPolicy.reviewMaxAgeDays
                  ? `${universe.reviewPolicy.reviewMaxAgeDays} days` : "never (off)"}</span>
              )}
              {canManage && <Select
                aria-label="Days after which a settled decision is surfaced as due for re-review"
                disabled={busy}
                value={universe.reviewPolicy.reviewMaxAgeDays ?? 0}
                onChange={(e) => {
                  const days = Number(e.target.value);
                  setBusy(true); setError(null); setNotice(null);
                  void shariahApi.setReviewPolicy(days === 0 ? null : days)
                    .then(() => loadUniverse())
                    .then(() => setNotice(days === 0
                      ? "Time-based re-review is off. Decisions are surfaced only when a delisted ticker reappears."
                      : `Settled decisions older than ${days} days are now surfaced as due. Nothing is demoted by age.`))
                    .catch((e) => setError(failed("The re-review horizon was not changed.", e)))
                    .finally(() => setBusy(false));
                }}
              >
                <option value={180}>180 days</option>
                <option value={365}>365 days</option>
                <option value={730}>730 days</option>
                <option value={0}>never (off)</option>
              </Select>}
              <span className="text-ink-faint">
                Advisory only — an aged decision still stands and is still enforced.
              </span>
            </div>
          )}
          {universe?.compliancePolicy && (
            <StrictCompliance policy={universe.compliancePolicy} held={universe.counts.strictHeld ?? 0}
              canManage={canManage}
              onDone={async (message) => { await loadUniverse(); setNotice(message); }}
              onError={(headline, e) => setError(failed(headline, e))} />
          )}
          <p className="px-4 py-2 text-xs leading-5 text-ink-faint">
            With enforcement on, only ELIGIBLE assets can be bought; REVIEW, UNSCREENED and STALE are refused.
            {canManage
              ? " Choosing, researching and approving — the work that moves an asset between these states — is under Research; each asset's decision and evidence are under Screened assets."
              : " Each asset's published decision and its evidence are under Screened assets."}
          </p>
        </Card>
      )}

      {/*
        OWNER17 SH-01 B2 / ACCT-B: every signed-in account exports, previews and
        adopts — into its own account only; the server enforces the same.
      */}
      {view === "status" && !roleUnknown && (
        <DecisionExchange
          onDone={async (message) => { setNotice(message); await loadUniverse(); }}
          onChanged={loadUniverse}
          onError={(headline, e) => setError(failed(headline, e))} />
      )}
      {/* R21 item 4: research reuse across venues, only for assets the curated mapping verifies. */}
      {view === "status" && !roleUnknown && (
        <CrossVenueReuse canManage={canManage}
          onDone={async (message) => { setNotice(message); await loadUniverse(); }}
          onError={(headline, e) => setError(failed(headline, e))} />
      )}
      {/* R20-08: this account's stock screening methodology (AAOIFI SS 21) and its own stock facts. */}
      {view === "status" && !roleUnknown && (
        <EquityMethodology canManage={canManage}
          onDone={(message) => setNotice(message)}
          onError={(headline, e) => setError(failed(headline, e))} />
      )}

      {screeningView && (
      <div className="grid gap-3 lg:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3">
          <Card>
            <CardHeader
              title="Universe"
              right={
                <Dropdown label="Filter the screening universe" width={180}
                  value={filter} options={UNIVERSE_FILTERS}
                  onChange={(next) => setFilter(next as ShariahUniverseFilter)} />
              }
            />
            {universe && (
              <div className="grid grid-cols-4 gap-px border-b border-border bg-border text-center">
                {([["Active", universe.counts.active], ["Eligible", universe.counts.eligible],
                  ["Review", universe.counts.review], ["Excluded", universe.counts.excluded]] as const)
                  .map(([label, value]) => (
                    <div key={label} className="bg-surface px-2 py-2">
                      <div className="text-sm font-semibold text-ink">{value}</div>
                      <div className="text-[11px] text-ink-faint">{label}</div>
                    </div>
                  ))}
              </div>
            )}
            <div className="px-3 py-2"><Field label="Find an asset"><TextInput value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Ticker or project name" /></Field></div>
            <div className="max-h-[520px] overflow-y-auto">
              {assets.length === 0 && (universe
                ? <Empty>{UNIVERSE_FILTER_EMPTY[filter]}</Empty>
                : <Empty>{loaded
                    ? "The screening universe could not be read, so this is not a statement that it is empty."
                    : "Loading the screening universe…"}</Empty>)}
              {assets.map((asset) => (
                /* Choosing assets to research lives in Research › ① Choose assets. */
                <div key={asset.assetId} data-universe-asset={asset.baseAsset}
                  className={`flex items-center gap-2 border-b border-border pl-3 ${
                    selected === asset.assetId ? "bg-state-active" : "hover:bg-state-hover"
                  }`}>
                  <button
                    onClick={() => setSelected(asset.assetId)}
                    aria-current={selected === asset.assetId ? "true" : undefined}
                    /*
                     * Selected and hover used to be the same value —
                     * `bg-surface-2` both — so running the pointer down this
                     * list made every row look like the chosen one. They are now
                     * the product's two state neutrals, one step apart, on the
                     * row that holds both controls.
                     */
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 py-2 pr-3 text-left text-sm text-ink"
                  >
                    <span className="min-w-0">
                      <span className="font-medium text-ink">{asset.baseAsset}</span>
                      <p className="mt-1">{researchAgeLine(asset)}</p>
          {!asset.binanceAvailable && (
                        <span className="ml-2 text-[11px] text-ink-faint">delisted</span>
                      )}
                      <span className="block text-[11px] text-ink-faint">
                        {asset.lifecycle}{asset.dueForReReview ? " · due for re-review" : ""}
                      </span>
                    </span>
                    <StatusPill status={asset.effectiveStatus} />
                  </button>
                </div>
              ))}
            </div>
          </Card>

          <Card>
            <CardHeader title="Snapshots" right={canManage ? (
              <Button onClick={createSnapshot} disabled={busy}>Create universe snapshot</Button>
            ) : undefined} />
            {canManage && (
              <p className="border-b border-border px-3 py-2 text-xs text-ink-muted">
                Optional: freezes the current universe list with a content hash for Research runs.
                Not required to publish.
              </p>
            )}
            {snapshots.length === 0 && (universe
              ? <Empty>No snapshot has been created yet.</Empty>
              : <Empty>{loaded
                  ? "Snapshots could not be read, so this is not a statement that there are none."
                  : "Loading snapshots…"}</Empty>)}
            {snapshots.slice(0, 8).map((s) => (
              <div key={s.snapshotId} className="border-b border-border px-3 py-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink">#{s.snapshotId}</span>
                  <span className="flex items-center gap-2">
                    <span className="text-ink-faint">{s.entryCount} assets</span>
                    <Button variant="ghost" className="h-7 px-2 text-xs" disabled={busy}
                      onClick={() => void downloadSnapshotJson(s.snapshotId)}
                      label={`Download snapshot ${s.snapshotId} as JSON`}
                      title="The frozen membership with its content hash — the file a Research run cites.">
                      Download JSON
                    </Button>
                  </span>
                </div>
                <div className="truncate font-mono text-[11px] text-ink-muted" title={s.contentHash}>
                  {s.contentHash}
                </div>
                <div className="text-[11px] text-ink-faint">{fmtUtcStamp(s.createdAt)}</div>
              </div>
            ))}
            <p className="px-3 py-2 text-[11px] text-ink-faint">
              A snapshot is immutable. Later publications and ticker changes never rewrite one.
            </p>
          </Card>
        </div>

        {detail
          ? <ReviewPanel
              key={detail.asset.assetId}
              detail={detail}
              categories={universe?.prohibitedCategories ?? []}
              mode={mode}
              canManage={canManage}
              onChanged={async () => { await loadDetail(detail.asset.assetId); await loadUniverse(); }}
              onError={setError}
              onNotice={setNotice}
            />
          : <Card><Empty>{canManage ? "Select an asset to review." : "Select an asset to see its published decision."}</Empty></Card>}
      </div>
      )}
      {/*
        Every step of the batch review ends in a write to this account's own decisions. R22-05: the legacy
        single-file importer follows the asset list and its decision (Research is where files are normally imported).
      */}
      {screeningView && canManage && (
      <BatchReviewCard
        currentAssets={universe?.assets ?? []}
        categoryOptions={universe?.prohibitedCategories ?? []}
        needsReview={universe ? universe.counts.review : null}
        universeLoaded={loaded}
        onError={setError}
        onNotice={setNotice}
        onImported={loadUniverse}
      />
      )}
    </PageShell>
  );
}

/**
 * The single-file results import: paste or load ONE results file, check it,
 * and publish it. Exporting moved to Research › ② Export research files
 * (stable batches, any split); this card remains for a results file that came
 * from an older pack, or one an administrator assembled by hand.
 *
 * The whole point of this card is that the research step costs nothing. Trading
 * Scene calls no model API, no paid search API and no crawler; the operator
 * hands the pack to an external reviewer — a ChatGPT session they already pay
 * for, or a person — and brings the results JSON back. Nothing here cares who
 * filled the file; the backend validates its shape and never issues a ruling.
 *
 * The final confirmation is the approval. One deliberate confirmation publishes
 * the whole researched batch after Check results and summary review. The preview
 * is the last look
 * before a batch of real, immutable publications. So it shows each decision
 * whole (reason, answers, evidence, open questions) one expandable row per
 * asset, and an ELIGIBLE that lists unresolved uncertainties must be
 * acknowledged row by row before the button will publish — a rule the backend
 * enforces too, so this card collects the acknowledgement and decides nothing.
 */
function BatchReviewCard({
  currentAssets, categoryOptions, needsReview, universeLoaded, onError, onNotice, onImported,
}: {
  currentAssets: ShariahUniverse["assets"];
  categoryOptions: string[];
  needsReview: number | null;
  /** The universe read has come back — so a null count is unknown, not pending. */
  universeLoaded: boolean;
  onError: (failure: PageFailure | null) => void;
  onNotice: (message: string | null) => void;
  onImported: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [resultsText, setResultsText] = useState("");
  const [checked, setChecked] = useState<{ preview: ShariahImportPreview; document: unknown } | null>(null);
  const preview = checked?.preview ?? null;
  const checkGeneration = useRef(0);
  const [issues, setIssues] = useState<ShariahImportIssue[]>([]);
  /** A check/import failure that is not a per-row issue; said under the paste box. */
  const [fileProblem, setFileProblem] = useState<
    { text: string; title?: string; service: boolean; signIn?: boolean } | null>(null);
  /* The OS-drawn file control is hidden; this opens it from a product Button. */
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [correction, setCorrection] = useState<ShariahImportPreviewResult | null>(null);
  const [correctionReason, setCorrectionReason] = useState("");
  const [correctionStatus, setCorrectionStatus] = useState<ShariahClassification>("REVIEW");
  const [correctionCategories, setCorrectionCategories] = useState("");
  /** Per-asset acknowledgements of ELIGIBLE-with-uncertainties rows. Never bulk-set. */
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(() => new Set());

  /** Any edit invalidates a checked preview: you cannot approve text you did not check. */
  const editResults = (text: string) => {
    checkGeneration.current++;
    setResultsText(text);
    setConfirming(false);
    setCorrection(null);
    setChecked(null);
    setIssues([]);
    setFileProblem(null);
    setAcknowledged(new Set());
  };

  const chooseFile = async (file: File | undefined) => {
    if (!file) return;
    editResults(await file.text());
  };

  /*
   * C-03: a check or an import that fails is said HERE, under the paste box,
   * and never in the page's slot. Pasting text that was not JSON used to put
   * "The Shariah universe could not be read" across the top of the page — the
   * universe was fine; the paste was not.
   *
   *   - the text is not a results file at all: the parser's finding;
   *   - the backend refused the FILE (4xx): its per-row issues, or its own
   *     sentence when it sent no rows;
   *   - the service failed (5xx, network): what that means, with the cause
   *     verbatim in the tooltip, never as the row's words.
   */
  const reportFileFailure = (e: unknown, action: string) => {
    if (e instanceof ResultsFileError) { setFileProblem({ text: e.message, service: false }); return; }
    /*
     * WHO is asking, said apart from what is wrong with the file: an ended
     * session is not "You may need to sign in again" (said even when the
     * session was valid), it is a fact with a way back to this tab.
     */
    const identity = identityRefusal(e);
    if (identity) {
      setFileProblem({ text: identity, title: e instanceof Error ? e.message : String(e),
        service: true, signIn: sessionEnded(e) });
      return;
    }
    if (e instanceof ShariahImportError && e.status !== null && e.status >= 400 && e.status < 500) {
      setIssues(e.issues);
      if (e.issues.length === 0) {
        const own = ownRefusal({ status: e.status, detail: e.message });
        setFileProblem({
          text: own ?? `The results could not be ${action}. ${failureReason(e)}`,
          title: e.message, service: own === null,
        });
      }
      return;
    }
    setFileProblem({
      text: `The results could not be ${action}. ${failureReason(e)}`,
      title: e instanceof Error ? e.message : String(e), service: true,
    });
  };

  const check = async () => {
    const generation = ++checkGeneration.current;
    setConfirming(false); setBusy(true); onError(null); onNotice(null); setChecked(null); setIssues([]); setFileProblem(null);
    setAcknowledged(new Set());
    try {
      const document = parseResultsFile(resultsText);
      const preview = await shariahApi.previewResults(document);
      if (generation === checkGeneration.current) setChecked({ preview, document });
    } catch (e) {
      if (generation === checkGeneration.current) reportFileFailure(e, "checked");
    } finally {
      setBusy(false);
    }
  };

  const needingAck = preview ? preview.results.filter((r) => r.requiresAcknowledgement) : [];
  const unacknowledged = needingAck.filter((r) => !acknowledged.has(r.assetId));

  const publish = async () => {
    if (!checked || !confirming) return;
    setBusy(true); onError(null); onNotice(null); setIssues([]); setFileProblem(null);
    try {
      // Only the rows that need one, so a stale tick from an earlier preview
      // can never ride along — the backend refuses a surplus acknowledgement.
      const acks = needingAck.map((r) => r.assetId).filter((id) => acknowledged.has(id));
      const summary = await shariahApi.importResults(checked.document, checked.preview.reviewReceipt, acks);
      onNotice(`Published ${summary.importedCount} decision${summary.importedCount === 1 ? "" : "s"} `
        + `— ${summary.counts.ELIGIBLE} ELIGIBLE, ${summary.counts.EXCLUDED} EXCLUDED, `
        + `${summary.counts.REVIEW} REVIEW. Each one is an immutable publication with its own evidence. `
        + "Optional: create a universe snapshot (Snapshots card) for Research runs.");
      editResults("");
      await onImported();
    } catch (e) {
      reportFileFailure(e, "imported");
    } finally {
      setBusy(false);
    }
  };


  return (
    <Card className="mb-3">
      <CardHeader
        title="Import one results file directly"
        right={
          <span className="text-xs text-ink-muted">
            Needs review: <span className="font-semibold text-ink">{needsReview ?? (universeLoaded ? "unknown" : "…")}</span>
          </span>
        }
      />
      <div className="px-3 py-3">
        <p className="mb-2 text-xs text-ink-muted">To research assets, use the Research tab: choose assets, export research
          files, import the returned files and approve them there. Use this box only for a single results file
          from an older review pack. Research happens outside Trading Scene; this app only validates the file and
          never issues a ruling. Verify external sources: an AI assertion alone is not evidence.</p>

        <div className="mb-3">
          {/*
            The OS-drawn "Choose File" was a ~22px system control beside 34px
            product buttons. The input stays in the document — named, so it is
            still a labelled file control for assistive technology and tests —
            and a product Button opens it.
          */}
          <input
            ref={fileInput}
            id="shariah-results-file"
            type="file"
            accept="application/json,.json"
            aria-label="Load a results JSON file"
            tabIndex={-1}
            onChange={(e) => { void chooseFile(e.target.files?.[0]); e.target.value = ""; }}
            className="sr-only"
          />
          <Button disabled={busy} onClick={() => fileInput.current?.click()}>Load a results JSON file</Button>
        </div>

        <Field label="Review results (TS_SHARIAH_REVIEW_RESULTS_V1)"
          help="Paste only the JSON document — no markdown fence, no commentary. Check results, review the summary, then confirm publication.">
          <Textarea
            value={resultsText}
            onChange={(e) => editResults(e.target.value)}
            rows={6}
            spellCheck={false}
            placeholder='{ "format": "TS_SHARIAH_REVIEW_RESULTS_V1", ... }'
            className="font-mono text-xs"
          />
        </Field>

        {preview && (
          <div className="mt-3 rounded-md border border-border bg-surface-2 px-3 py-2">
            <div className="mb-1 text-xs text-ink-muted">
              {preview.assetCount} asset{preview.assetCount === 1 ? "" : "s"} · researched{" "}
              {fmtUtcStamp(preview.researchCompletedAt)}
            </div>
            <div className="flex flex-wrap gap-3 text-sm">
              <span className="text-up">{preview.counts.ELIGIBLE} ELIGIBLE</span>
              <span className="text-down">{preview.counts.EXCLUDED} EXCLUDED</span>
              <span className="text-warn">{preview.counts.REVIEW} REVIEW</span>
            </div>

            {needingAck.length > 0 && (
              <p role="status" className="mt-1 text-[11px] text-warn">
                {needingAck.length} ELIGIBLE result{needingAck.length === 1 ? " lists" : "s list"} unresolved
                uncertainties. TS_SHARIAH_V1 resolves unclear materiality to REVIEW, so each one must be
                read and acknowledged below before this batch can publish.
              </p>
            )}

            <ul aria-label="Researched decisions" className="mt-2 max-h-[420px] overflow-y-auto text-[11px] text-ink-muted">
              {preview.results.map((r) => (
                <PreviewRow key={r.assetId} result={r}
                  notInLastPack={false}
                  acknowledged={acknowledged.has(r.assetId)}
                  onCorrect={() => { setCorrection(r); setCorrectionStatus(r.classification); setCorrectionReason(""); setCorrectionCategories(r.prohibitedCategories.join(", ")); setConfirming(false); }}
                  onAcknowledge={(on) => setAcknowledged((prev) => {
                    const next = new Set(prev);
                    if (on) next.add(r.assetId); else next.delete(r.assetId);
                    return next;
                  })}
                  disabled={busy}
                />
              ))}
            </ul>
          </div>
        )}

        {(issues.length > 0 || fileProblem) && (
          <div className="mt-3 rounded-md border border-down/30 bg-down/10 px-3 py-2">
            <div className="mb-1 text-xs font-semibold text-down">
              {fileProblem?.service
                ? "Nothing was published."
                : "Nothing was published. Fix the file and check again."}
            </div>
            <ul aria-label="Problems with the pasted results" className="max-h-40 overflow-y-auto text-[11px] text-down">
              {fileProblem && (
                <li className="border-t border-down/20 py-1" title={fileProblem.title}>
                  {fileProblem.text}{fileProblem.signIn && <SignInAgainLink />}
                </li>
              )}
              {issues.map((issue, i) => (
                <li key={i} className="border-t border-down/20 py-1">
                  {issue.baseAsset ? `${issue.baseAsset}: ` : issue.index !== null ? `results[${issue.index}]: ` : ""}
                  {issue.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {correction && <section className="mt-3 rounded-md border border-border p-3" aria-label="Correct draft decision">
          <p className="mb-2 text-xs font-medium">Correct {correction.baseAsset} — original research remains recorded in the reason</p>
          <Field label="Your classification"><Select value={correctionStatus} onChange={(e) => setCorrectionStatus(e.target.value as ShariahClassification)}><option>ELIGIBLE</option><option>REVIEW</option><option>EXCLUDED</option></Select></Field>
          <Field label="Correction reason" help="Explain your explicit change. The original classification and researcher reason are preserved."><textarea className="w-full rounded-md border border-border bg-surface-2 p-2 text-xs" value={correctionReason} onChange={(e) => setCorrectionReason(e.target.value)} /></Field>
          <Field label="Prohibited categories" help="EXCLUDED requires at least one. Validation checks the policy categories."><div className="flex flex-wrap gap-3">{categoryOptions.map((c) => <label className="flex gap-1 text-xs" key={c}><input type="checkbox" checked={correctionCategories.split(", ").includes(c)} onChange={(e) => { const next = new Set(correctionCategories.split(", ").filter(Boolean)); if (e.target.checked) next.add(c); else next.delete(c); setCorrectionCategories([...next].join(", ")); }} />{c.replaceAll("_", " ").toLowerCase()}</label>)}</div></Field>
          <div className="mt-2 flex gap-2"><Button disabled={busy || !correctionReason.trim()} onClick={() => {
            const doc = parseResultsFile(resultsText) as { results: Array<Record<string, unknown>> };
            const updated = { ...doc, results: doc.results.map((r) => r.assetId !== correction.assetId ? r : { ...r,
              classification: correctionStatus,
              prohibitedCategories: correctionStatus === "ELIGIBLE" ? [] : correctionCategories.split(",").map((v) => v.trim()).filter(Boolean),
              reason: `Operator correction (${new Date().toISOString()}): ${correctionReason.trim()}\nOriginal researcher classification: ${r.classification}\nOriginal researcher reason: ${r.reason}`,
            }) };
            editResults(JSON.stringify(updated, null, 2));
          }}>Apply correction — then Check results again</Button><Button onClick={() => setCorrection(null)}>Cancel correction</Button></div>
        </section>}
        {confirming && preview && <section className="mt-3 rounded-md border border-warn/30 bg-warn/10 p-3 text-xs" aria-label="Final publication summary">
          <p className="font-semibold">Final review: {preview.assetCount} decisions — {preview.counts.ELIGIBLE} ELIGIBLE · {preview.counts.REVIEW} REVIEW · {preview.counts.EXCLUDED} EXCLUDED</p>
          <p>Append-only publication. When Mode is ON, only ELIGIBLE permits new exposure. Exits remain possible.</p>
          <ul className="mt-2 max-h-48 overflow-auto">{preview.results.map((r) => {
            const prior = currentAssets.find((a) => a.assetId === r.assetId);
            // An UNSCREENED asset's REVIEW is a default, not a decision; and "1 citations" read as a typo.
            const before = prior && prior.lifecycle !== "UNSCREENED" ? prior.effectiveStatus : "no prior decision";
            return <li key={r.assetId}>{r.baseAsset}: {before} → {r.classification} · {countLabel(r.evidenceCount, "citation", "citations")} · {countLabel(r.unresolvedUncertainties.length, "uncertainty", "uncertainties")}{prior?.lifecycle === "STALE" ? " · fresh review required" : ""}</li>;
          })}</ul>
          <p className="mt-2">Validation passed. {needingAck.length} uncertain ELIGIBLE decision(s) require individual acknowledgement; {unacknowledged.length} remain unacknowledged. Read the sources and grounds before publishing.</p>
          <Button variant="primary" disabled={busy || unacknowledged.length > 0} onClick={publish}>Confirm publication of {preview.assetCount} decisions</Button> <Button onClick={() => setConfirming(false)}>Back to review</Button>
        </section>}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button onClick={check} disabled={busy || resultsText.trim().length === 0}>
            Check results
          </Button>
          <Button variant="primary" onClick={() => setConfirming(true)}
            disabled={busy || preview === null || unacknowledged.length > 0}
            title={unacknowledged.length > 0
              ? `Acknowledge the open questions on ${unacknowledged.map((r) => r.baseAsset).join(", ")} first.`
              : undefined}>
            Review publication summary {preview ? `${preview.assetCount} decisions` : ""}
          </Button>
          <span className="text-[11px] text-ink-faint">
            Review the summary, then confirm publication for the whole batch. A STALE asset always needs a full
            fresh screening — its old classification can never be reconfirmed.
          </span>
        </div>
      </div>
    </Card>
  );
}

/**
 * OWNER17 SH-01 B1: decisions from before each account owned its own are a
 * reference, never this account's status. Adopting them is deliberate, and
 * each adoption is recorded as this account's decision naming its source.
 */
function LegacyAdoptionNotice({ count, canManage, adoptable, onAdopted, onError }: {
  count: number;
  canManage: boolean;
  /** The adoptable assets this page has (for the confirmation's summary). */
  adoptable: ShariahAssetState[];
  onAdopted: (message: string) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const byClass = (["ELIGIBLE", "REVIEW", "EXCLUDED"] as const)
    .map((c) => [c, adoptable.filter((a) => a.legacyReference?.classification === c).length] as const)
    .filter(([, n]) => n > 0);
  const oldest = adoptable.map((a) => a.legacyReference?.publishedAt).filter((v): v is string => !!v).sort()[0] ?? null;
  const adoptAll = async () => {
    setConfirming(false);
    setBusy(true);
    try {
      const result = await shariahApi.adoptLegacy({ all: true });
      await onAdopted(`Adopted ${countLabel(result.adopted.length, "legacy decision", "legacy decisions")} as your own`
        + (result.skipped.length > 0 ? `; ${result.skipped.length} kept as they were (your own decision or out of date).` : "."));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs leading-5 text-ink-muted" data-legacy-adoption>
      <span>
        {countLabel(count, "legacy installation decision", "legacy installation decisions")} from before each account
        owned its decisions {count === 1 ? "is" : "are"} shown as a reference. {count === 1 ? "It does" : "They do"} not
        apply to your account until you adopt {count === 1 ? "it" : "them"}; your own decisions are never replaced.
      </span>
      {canManage && !confirming && <Button disabled={busy} onClick={() => setConfirming(true)}>Adopt all as my decisions</Button>}
      {canManage && confirming && (
        <div className="basis-full rounded-md border border-warn/30 bg-warn/10 px-3 py-2" role="alert" data-legacy-adoption-confirm>
          <p className="text-ink">
            Adopt {countLabel(count, "legacy decision", "legacy decisions")} as your own
            {byClass.length > 0 && <> ({byClass.map(([c, n]) => `${n} ${c}`).join(", ")})</>}?
            {oldest && <> The oldest was published {fmtUtcStamp(oldest)}.</>} Each becomes your decision and takes
            effect for your BUYs at once when your Shariah Mode is on; the original stays recorded as its source.
          </p>
          <span className="mt-2 flex flex-wrap gap-2">
            <Button variant="primary" disabled={busy} onClick={() => void adoptAll()}>Adopt {count}</Button>
            <Button disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
          </span>
        </div>
      )}
    </div>
  );
}

function ReviewPanel({ detail, categories, mode, canManage, onChanged, onError, onNotice }: {
  detail: ShariahAssetDetail;
  categories: string[];
  mode: ShariahMode | null;
  /** False for a known ordinary user: the decision and its evidence are read, never written. */
  canManage: boolean;
  onChanged: () => Promise<void>;
  onError: (failure: PageFailure | null) => void;
  onNotice: (message: string | null) => void;
}) {
  const { asset } = detail;
  const [classification, setClassification] = useState<ShariahClassification | "">("");
  const [reason, setReason] = useState("");
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedEvidence, setSelectedEvidence] = useState<string[]>([]);
  const [reviewedAt, setReviewedAt] = useState(nowIso());
  const [busy, setBusy] = useState(false);
  /*
   * What happened to the last "Publish", said under the button that sent it.
   *
   * A refusal used to go only to the page's error slot, which sits at the top
   * of the page — above the batch card and the universe list, far out of view
   * of a reader at this form. Measured: a 401 left the form filled, the
   * history at "Never published" and nothing visible anywhere near the
   * button, so publication failed silently.
   */
  const [publishResult, setPublishResult] = useState<
    { ok: true; text: string } | { ok: false; text: string; title: string; signIn: boolean } | null>(null);
  const [evidenceDraft, setEvidenceDraft] = useState({
    url: "", title: "", publisher: "", retrievedAt: "", excerpt: "",
  });

  const toggle = (list: string[], value: string): string[] =>
    list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

  const addEvidence = async () => {
    setBusy(true); onError(null); onNotice(null);
    try {
      await shariahApi.addEvidence(asset.assetId, {
        url: evidenceDraft.url || null,
        title: evidenceDraft.title || null,
        publisher: evidenceDraft.publisher || null,
        retrievedAt: evidenceDraft.retrievedAt || null,
        excerpt: evidenceDraft.excerpt || null,
      });
      setEvidenceDraft({ url: "", title: "", publisher: "", retrievedAt: "", excerpt: "" });
      await onChanged();
    } catch (e) {
      onError(failed("The evidence was not added.", e));
    } finally {
      setBusy(false);
    }
  };

  /** OWNER17 SH-01 B1: adopt this asset's legacy decision deliberately, as this account's own. */
  const adoptLegacy = async () => {
    setBusy(true); onError(null); onNotice(null);
    try {
      const result = await shariahApi.adoptLegacy({ assetIds: [asset.assetId] });
      onNotice(result.adopted.length > 0
        ? `Adopted the legacy decision for ${asset.baseAsset} as your own (decision #${result.adopted[0]!.publicationId}, `
          + `from legacy #${result.adopted[0]!.adoptedFromPublicationId}).`
        : result.skipped[0]?.reason ?? "Nothing was adopted.");
      await onChanged();
    } catch (e) {
      onError(failed("The legacy decision was not adopted.", e));
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    if (!classification) return;
    setBusy(true); onError(null); onNotice(null); setPublishResult(null);
    try {
      const published = await shariahApi.publish(asset.assetId, {
        classification, reason,
        prohibitedCategories: selectedCategories,
        evidenceIds: selectedEvidence,
        reviewedAt,
      });
      setPublishResult({ ok: true, text: `Published ${published.classification} for ${asset.baseAsset} `
        + `(decision #${published.publicationId}).` });
      setClassification(""); setReason(""); setSelectedCategories([]); setSelectedEvidence([]);
      await onChanged();
    } catch (e) {
      // The same sentence the batch path uses: who is asking first, then the
      // server's own refusal of the decision, then what a failure means.
      setPublishResult({
        ok: false,
        text: identityRefusal(e) ?? failureReason(e),
        title: e instanceof Error ? e.message : String(e),
        signIn: sessionEnded(e),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader
          title={<span className="flex items-center gap-2">{asset.baseAsset}
            <span className="text-xs font-normal text-ink-faint">asset #{asset.assetId}</span></span>}
          right={<StatusPill status={asset.effectiveStatus} />}
        />
        <div className="px-4 py-3 text-xs text-ink-muted">
          <p><span className="font-medium text-ink">{asset.lifecycle}</span> — {LIFECYCLE_NOTE[asset.lifecycle]}</p>
          <p className="mt-1 text-ink" data-buy-permission>{buyPermissionLine(mode, asset.baseAsset, asset.effectiveStatus,
            detail.publications.some((p) => p.scope !== "legacy"))}</p>
          {asset.reuseOutdated && (
            <p className="mt-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-ink" role="status" data-reuse-outdated>
              This decision reused your research on another venue, and that research has since changed: the finding this
              reused has changed; review again. It counts as REVIEW until you reuse the newer finding (Status → Same asset
              on other venues) or decide this listing yourself.
            </p>
          )}
          {asset.strictHold && (
            <p className="mt-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-ink" role="status" data-strict-hold>
              Published as {asset.classification}. {asset.strictHoldReason}
            </p>
          )}
          {asset.legacyReference && (
            <div className="mt-2 rounded-md border border-border bg-surface-2 px-3 py-2" data-legacy-reference>
              <p>
                Legacy installation decision (from before each account owned its decisions):{" "}
                <span className="font-medium text-ink">{asset.legacyReference.classification}</span>
                {asset.legacyReference.lifecycle !== "SCREENED" && <> · {asset.legacyReference.lifecycle}</>}
                {" "}· decision #{asset.legacyReference.publicationId}. It is a reference only: it does not
                apply to your account&apos;s trades unless you adopt it.
              </p>
              {canManage && canAdoptLegacy(asset) && (
                <Button className="mt-2" disabled={busy} onClick={() => void adoptLegacy()}>Adopt as my decision</Button>
              )}
              {!asset.legacyReference.adoptable && (
                <p className="mt-1 text-ink-faint">It is out of date (the listing changed since), so it cannot be adopted.</p>
              )}
            </div>
          )}
          {!canManage && detail.publications.length === 0 && (
            <p className="mt-1">No decision yet.</p>
          )}
          {/*
            An imported decision's reason is STRUCTURED text — the researcher's
            reason, then "TS_SHARIAH_V1 review answers:" and one line per
            answer (`composeReason` on the server). Rendered as an ordinary
            paragraph its line breaks collapsed and six answers ran together
            into one block; `pre-line` keeps the lines and still wraps them.
          */}
          {asset.reason && <p className="mt-1 whitespace-pre-line">Current reason: {asset.reason}</p>}
          {!asset.binanceAvailable && <p className="mt-1">Not currently a qualifying Binance Spot USDT base asset.</p>}
        </div>
      </Card>

      <Card>
        <CardHeader title={canManage ? "Evidence — select citations for the new decision" : "Evidence"} />
        {detail.evidence.length === 0 && <Empty>No evidence recorded.</Empty>}
        {detail.evidence.map((e) => (
          <label key={e.id} className="flex items-start gap-2 border-b border-border px-4 py-2 text-xs">
            {canManage && <input
              type="checkbox"
              className="mt-0.5"
              checked={selectedEvidence.includes(e.id)}
              onChange={() => setSelectedEvidence((prev) => toggle(prev, e.id))}
            />}
            <span className="min-w-0">
              <span className="font-medium text-ink">{e.title ?? e.url ?? `Evidence #${e.id}`}</span>
              {e.publisher && <span className="text-ink-faint"> · {e.publisher}</span>}
              {e.excerpt && <span className="block text-ink-muted">{e.excerpt}</span>}
              {/* accent-is-meaning: a source citation is a navigable link. */}
              {e.url && /^https?:\/\//i.test(e.url) && <a href={e.url} target="_blank" rel="noopener noreferrer nofollow" className="block break-all text-accent underline">{e.url}</a>}
              <span className="block text-ink-faint">Retrieved: {e.retrievedAt ? fmtUtcStamp(e.retrievedAt) : "Not recorded"}</span>
            </span>
          </label>
        ))}
        {canManage && <div className="grid gap-2 px-4 py-3 sm:grid-cols-2">
          <Field label="URL"><TextInput value={evidenceDraft.url}
            onChange={(ev) => setEvidenceDraft({ ...evidenceDraft, url: ev.target.value })} /></Field>
          <Field label="Title"><TextInput value={evidenceDraft.title}
            onChange={(ev) => setEvidenceDraft({ ...evidenceDraft, title: ev.target.value })} /></Field>
          <Field label="Publisher"><TextInput value={evidenceDraft.publisher}
            onChange={(ev) => setEvidenceDraft({ ...evidenceDraft, publisher: ev.target.value })} /></Field>
          <Field label="Retrieved at (ISO)"><TextInput value={evidenceDraft.retrievedAt}
            onChange={(ev) => setEvidenceDraft({ ...evidenceDraft, retrievedAt: ev.target.value })} /></Field>
          <div className="sm:col-span-2">
            <Field label="Factual excerpt / note"
              help="Source material only. This is a fact you recorded, not a verdict.">
              <textarea
                value={evidenceDraft.excerpt}
                onChange={(ev) => setEvidenceDraft({ ...evidenceDraft, excerpt: ev.target.value })}
                rows={2}
                className="rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Button onClick={addEvidence} disabled={busy}>Record evidence</Button>
          </div>
        </div>}
      </Card>

      {canManage && <Card>
        <CardHeader title="Publish a decision" />
        <div className="grid gap-2 px-4 py-3">
          <Field label="Classification"
            help="Nothing is preselected. ELIGIBLE and EXCLUDED both require cited evidence; a published REVIEW records that the evidence is insufficient, conflicting or ambiguous.">
            <Select value={classification}
              onChange={(e) => setClassification(e.target.value as ShariahClassification | "")}>
              <option value="">Choose…</option>
              <option value="ELIGIBLE">ELIGIBLE</option>
              <option value="REVIEW">REVIEW</option>
              <option value="EXCLUDED">EXCLUDED</option>
            </Select>
          </Field>
          <Field label="Reason" help="Required for every classification, REVIEW included.">
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              className="rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
            />
          </Field>
          {classification !== "ELIGIBLE" && (
            <Field label="Prohibited categories" help="At least one is required for EXCLUDED.">
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {categories.map((category) => (
                  <label key={category} className="flex items-center gap-1.5 text-xs text-ink-muted">
                    <input
                      type="checkbox"
                      checked={selectedCategories.includes(category)}
                      onChange={() => setSelectedCategories((prev) => toggle(prev, category))}
                    />
                    {category.replaceAll("_", " ").toLowerCase()}
                  </label>
                ))}
              </div>
            </Field>
          )}
          <Field label="Review completed at (ISO)">
            <TextInput value={reviewedAt} onChange={(e) => setReviewedAt(e.target.value)} />
          </Field>
          <div>
            <Button variant="primary" onClick={publish} disabled={busy || !classification}>
              Publish under TS_SHARIAH_V1
            </Button>
          </div>
          {publishResult && (publishResult.ok
            ? <Notice tone="success" role="status">{publishResult.text}</Notice>
            : (
              <Notice tone="error" role="alert">
                <span title={publishResult.title}>Nothing was published. {publishResult.text}</span>
                {publishResult.signIn && <SignInAgainLink />}
              </Notice>
            ))}
        </div>
      </Card>}

      <Card>
        <CardHeader title="Published decision history" />
        {detail.publications.length === 0 && <Empty>Never published.</Empty>}
        {detail.publications.map((p) => (
          <div key={p.publicationId} className="border-b border-border px-4 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill status={p.classification} />
              <span className="text-ink-faint">
                {fmtUtcStamp(p.publishedAt)} · {p.publishedBy} · {p.policyVersion}
              </span>
              {/*
                How the decision got here. The operator's name is on a typed
                decision and an imported one alike, and the backend recorded
                which was which on every publication — and nothing read it.
                A neutral chip: it is provenance, not a verdict.
              */}
              <span className="inline-flex items-center rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-ink-muted">
                {publicationSourceLabel(p.source)}
                {p.adoptedFromPublicationId ? ` #${p.adoptedFromPublicationId}` : ""}
                {p.importedFrom?.sourceLabel ? ` (${p.importedFrom.sourceLabel})` : ""}
              </span>
              {p.identityMapping && (
                <span className="text-ink-faint" data-identity-mapping>
                  {p.identityMapping.from.baseAsset} on {p.identityMapping.from.venueId} → {p.identityMapping.to.baseAsset} on{" "}
                  {p.identityMapping.to.venueId}: the same {p.identityMapping.entryName} ({p.identityMapping.version})
                </span>
              )}
              {p.scope === "legacy" && (
                <span className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-[11px] text-ink-faint" data-legacy-publication>
                  Legacy, installation-wide: reference only
                </span>
              )}
              {p.baseAssetAtPublication && p.baseAssetAtPublication !== asset.baseAsset && (
                <span className="text-warn">ticker then: {p.baseAssetAtPublication}</span>
              )}
            </div>
            <p className="mt-1 whitespace-pre-line text-ink-muted" data-publication-reason>{p.reason}</p>
            {p.prohibitedCategories.length > 0 && (
              <p className="text-ink-faint">Categories: {p.prohibitedCategories.map((c) => c.replaceAll("_", " ").toLowerCase()).join(", ")}</p>
            )}
            <p className="text-ink-faint">
              Research completed: {fmtUtcStamp(p.reviewedAt)} · {evidenceCitedLabel(p.evidenceIds)}
            </p>
            <details className="mt-1"><summary className="cursor-pointer">Citations for publication #{p.publicationId}</summary>
              {/* accent-is-meaning: publication citations are navigable links. */}
              {p.evidenceIds.map((id) => { const e = detail.evidence.find((v) => v.id === id) ?? detail.citedEvidence?.find((v) => String(v.id) === String(id)); return <p key={id} className="mt-1 break-all">{e ? <>{e.title ?? `Evidence #${id}`} · {e.publisher ?? "Publisher not recorded"} · retrieved {e.retrievedAt ? fmtUtcStamp(e.retrievedAt) : "not recorded"}{e.url && /^https?:\/\//i.test(e.url) && <> · <a className="text-accent underline" href={e.url} target="_blank" rel="noopener noreferrer nofollow">Open source</a></>}{e.excerpt && <span className="block">{e.excerpt}</span>}</> : `Evidence #${id} is not available in this response.`}</p>; })}
            </details>
          </div>
        ))}
        <p className="px-4 py-2 text-[11px] text-ink-faint">
          Published decisions are append-only. A later decision adds a row; it never rewrites one.
        </p>
      </Card>
    </div>
  );
}
