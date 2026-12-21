"use client";
import { AccountPage } from "@/components/AccountPage";
import { PersonalControlsCard } from "@/components/bot/PersonalControlsCard";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ApiError, api, researchApi, type BotCredential, type OpsStatus, type OpsStatusBotControl, type UnresolvedIntents } from "@/lib/api";
import { BotStatusStrip } from "@/components/bot/BotStatusStrip";
import { StepUpDialog } from "@/components/bot/StepUpDialog";
import type { DialogResult } from "@/components/bot/commandRunner";
import { BOT_HALT_BLOCKS, HALT_SCOPE_TEXT, PLATFORM_HALT_BLOCKS } from "@/components/bot/botCopy";
import { api as scannerApi } from "@/lib/scanner/api";
import { describeAction, said, shortReason, type FailureCopy } from "@/lib/errorCopy";
import {
  FEATURE_SUPPORT_NOTE, buildOperationsOverview, featureSupport, formatDuration, type HealthTone, type ProviderEvidence,
  type ResearchEvidence, type ScannerEvidence,
} from "@/lib/operationsHealth";
import { Button, Card, CardHeader, Empty, ErrorNotice, Field, Loading, TextInput, PageShell, PageHeader, Notice, Section } from "@/components/ui";

/**
 * The operator console.
 *
 * `BE-11`: there was no kill switch, no exposure cap, no daily-loss limit and
 * no way to see whether a feed was live. The controls were added to the API in
 * Phase 2; until now there was no way to reach them except by curl, which means
 * that in the situation they exist for — something is wrong and it is 3am —
 * they did not exist.
 *
 * Every number here is read from `/api/ops/status`. Nothing is computed in the
 * browser, so the screen cannot disagree with the process that enforces it.
 */

const MODE_STYLE: Record<OpsStatus["mode"], { badge: string; note: string }> = {
  LIVE: {
    badge: "bg-up/15 text-up border-up/30",
    note: "This process holds the emitter lease and will send real buy and sell signals.",
  },
  STANDBY: {
    badge: "bg-accent/15 text-accent border-accent/30",
    note: "The live runner is enabled but another process holds the emitter lease. This one will not emit.",
  },
  HALTED: {
    badge: "bg-down/15 text-down border-down/30",
    /*
     * "Entries and exits alike" is true of the AUTOMATION and became false of
     * the product when the halt was extended to the paths that reach the
     * market by hand. Those refuse a new position and deliberately leave
     * closing, cancelling and tightening protection open — that is the whole
     * reason to halt rather than stop the runner, and saying otherwise sends
     * an operator to the exchange for something this product now does.
     */
    note: "Every automated emission is refused until trading is resumed. Closing, "
      + "cancelling and adjusting protection by hand stay available.",
  },
  DISABLED: {
    badge: "bg-ink-faint/15 text-ink-muted border-border",
    note: "LIVE_RUNNER_ENABLED is not \"true\", so this process emits nothing. That is the default (X-06).",
  },
};

const FEED_STYLE: Record<string, string> = {
  live: "text-up",
  delayed: "text-warn",
  reconnecting: "text-warn",
  gap: "text-down",
  error: "text-down",
  unknown: "text-ink-faint",
};

const DELIVERY_STYLE: Record<string, string> = {
  healthy: "text-up",
  idle: "text-ink-muted",
  degraded: "text-warn",
  failing: "text-down",
  stalled: "text-down",
};

const HEALTH_STYLE: Record<HealthTone, string> = {
  positive: "border-up/30 bg-up/10 text-up",
  neutral: "border-border bg-surface-2 text-ink-muted",
  warning: "border-warn/30 bg-warn/10 text-warn",
  critical: "border-down/30 bg-down/10 text-down",
  halted: "border-accent/30 bg-accent/10 text-accent",
};

function HealthBadge({ tone, children }: { tone: HealthTone; children: string }) {
  return (
    <span className={`inline-flex h-6 shrink-0 items-center rounded-full border px-2.5 text-[12.5px] font-semibold ${HEALTH_STYLE[tone]}`}>
      {children}
    </span>
  );
}

/**
 * Who owns the numbers in a section.
 *
 * The distinction this page exists to preserve is that the PLATFORM knows what
 * it emitted and the BOT knows what actually happened on the exchange. It was
 * carried only by the section titles and the prose beneath them, which is the
 * first thing that stops being read at 3am. A two-letter eyebrow on every card
 * makes it impossible to read a platform-local number as an exchange fact.
 */
function Owner({ of }: { of: "platform" | "bot" }) {
  return (
    <span
      className={`relative mr-2 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
        of === "bot"
          ? "bg-up/15 text-up"
          : "bg-surface-2 text-ink-faint"
      }`}
      title={of === "bot"
        ? "Read from the execution bot. Authoritative for fills, exposure and realized P/L."
        : "Known to this platform only. It says what was emitted, never what the exchange did."}
    >
      {of === "bot" ? "Bot" : "Platform"}
      {/* R23 D3: the tag and the title were one run of text ("PlatformSignal controls") to a screen
          reader, a copy or a text search. The separator is heard and copied, not seen. */}
      <span className="sr-only">: </span>
    </span>
  );
}

const when = (iso: string | null): string =>
  iso === null ? "—" : new Date(iso).toLocaleString();

/**
 * The execution Bot, each fact under its own name (U1, contract §7).
 *
 * This card used to lead with one word — CONNECTED, NOT CONFIGURED — read
 * only from a custom webhook deployment, so a Platform with a working signed
 * channel and no such deployment said NOT CONFIGURED, and CONNECTED read as
 * "ready" for a Bot that was halted or simulated. The separate statuses come
 * from `/api/ops/status` `botControl`; the figures below them from `bot`.
 */
function BotPanel({ status }: { status: OpsStatus }) {
  const panel = (status as OpsStatus & OpsStatusBotControl).botControl;
  const bot = status.bot;
  const halted = panel?.facts?.halt.halted ?? (bot.state === "CONNECTED" ? bot.status.execution.halted : null);
  return (
    <Card>
      <CardHeader
        title={<><Owner of="bot" />Execution bot — authoritative</>}
        right={<Link href="/bot" className="inline-flex min-h-11 items-center text-xs text-ink-muted underline hover:text-ink sm:min-h-0">Open the Bot page</Link>}
      />
      <div className="space-y-3 px-4 pb-4">
        {panel ? <BotStatusStrip panel={panel} /> : (
          <p role={bot.state === "UNAVAILABLE" ? "alert" : undefined} className="text-sm text-ink-muted">
            {bot.state === "CONNECTED" ? "The execution bot answered; its separate statuses are not available from this server."
              : bot.state === "NOT_CONFIGURED"
                ? "No signed control channel and no custom execution-bot webhook are configured."
                : bot.reason === "authentication_rejected"
                  ? "The execution bot rejected this Platform's credential."
                  : bot.reason === "invalid_response"
                    ? "The execution bot returned an unsupported status contract."
                    : "The execution bot status endpoint is currently unreachable."}
          </p>
        )}
        {halted && (
          <Notice tone="error">
            The Bot is halted{panel?.facts?.halt.haltedReason ? ` (${panel.facts.halt.haltedReason})` : ""}. TP/SL protection is NOT being checked.
          </Notice>
        )}
        {/* X-12: the Bot halt's own scope sentence (botCopy.ts), the same words /bot shows beside its button. */}
        <p className="text-xs text-ink-faint" data-halt-scope="bot">
          <strong className="font-medium text-ink-muted">Bot halt:</strong> {BOT_HALT_BLOCKS} {HALT_SCOPE_TEXT} The Bot
          halt is a separate switch from the Platform halt above; change it on the{" "}
          <Link href="/bot" className="underline hover:text-ink">Bot page</Link>.
        </p>
        {bot.state === "CONNECTED" && (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-ink-muted md:grid-cols-4">
            <dt>Realized today (UTC)</dt>
            <dd className={`text-right font-medium ${bot.status.realisedPnl.today < 0 ? "text-down" : bot.status.realisedPnl.today > 0 ? "text-up" : "text-ink"}`}>
              {bot.status.realisedPnl.today.toLocaleString(undefined, { maximumFractionDigits: 2 })} USDT
            </dd>
            <dt>Open trades</dt>
            <dd className="text-right font-medium text-ink">
              {bot.status.openTrades.count} · {bot.status.openTrades.exposureQuote.toLocaleString(undefined, { maximumFractionDigits: 2 })} USDT
            </dd>
            <dt>Service version</dt>
            <dd className="text-right font-mono text-ink">{bot.status.service.version ?? "unavailable"}</dd>
            <dt>Bot read</dt>
            <dd className="text-right text-ink">{when(bot.status.time)}</dd>
          </dl>
        )}
      </div>
    </Card>
  );
}

/** A limit and what is currently used against it, as one readable line. */
/**
 * The two limits an operator can actually set, and the one they cannot.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 *
 * `PATCH /api/ops/risk-limits` and its client have been complete for some
 * time; nothing called the client. These are the platform's only exposure and
 * concurrency controls, so "configurable" meant a curl command or a row in the
 * database. A control that can only be reached that way is not a control the
 * product has.
 *
 * ── Why daily loss is not here ────────────────────────────────────────────
 *
 * The platform does not see realised fills — the execution bot does — so a
 * platform-side daily-loss cap would be a number that looks like a limit and
 * enforces nothing. The route refuses any non-null value for it with a 409,
 * and the card above says so in words. Offering the field and letting the
 * server refuse it would be a worse version of the same lie.
 *
 * Empty means OFF, and says so, because "no limit" and "a limit of zero" are
 * opposite instructions and an empty box must not be read as the second.
 */
/** Refusals that belong inside the confirm dialog (OD-2): the operator can fix them there. */
const OPS_STEP_UP_CODES = new Set(["step_up_required", "step_up_failed", "step_up_rate_limited", "step_up_busy",
  "two_factor_required", "step_up_unavailable", "auth_disabled"]);

/**
 * Run one confirmed Operations command for the step-up dialog: a step-up
 * refusal keeps the dialog open with the server's words (and the credential it
 * names); anything else closes it and is reported on the page by `onFailure`.
 */
async function confirmedOps(run: () => Promise<unknown>, onFailure: (e: unknown) => void): Promise<DialogResult> {
  try {
    await run();
    return { close: true };
  } catch (e) {
    if (e instanceof ApiError && e.code !== null && OPS_STEP_UP_CODES.has(e.code)) {
      return { close: false, error: e.detail, ...(e.method ? { method: e.method } : {}) };
    }
    onFailure(e);
    return { close: true };
  }
}

function RiskLimitEditor(
  { risk, onSaved }:
  { risk: OpsStatus["risk"]; onSaved: (next: OpsStatus["risk"]) => void }
) {
  const [open, setOpen] = useState(false);
  const [exposure, setExposure] = useState("");
  const [positions, setPositions] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(null);
  /** OD-2: the validated patch waiting for its fresh credential. */
  const [pendingPatch, setPendingPatch] = useState<Record<string, number | null> | null>(null);

  // Refill from the live values each time it is opened, so a limit changed
  // elsewhere is what the operator edits rather than a stale draft.
  const start = () => {
    setExposure(risk.maxTotalExposureQuote === null ? "" : String(risk.maxTotalExposureQuote));
    setPositions(risk.maxConcurrentPositions === null ? "" : String(risk.maxConcurrentPositions));
    setErr(null);
    setOpen(true);
  };

  const save = async () => {
    const parse = (raw: string, whole: boolean): number | null | "bad" => {
      const t = raw.trim();
      if (t === "") return null; // empty is OFF, not zero
      const n = Number(t);
      if (!Number.isFinite(n) || n < 0) return "bad";
      if (whole && !Number.isInteger(n)) return "bad";
      return n;
    };
    const maxTotalExposureQuote = parse(exposure, false);
    const maxConcurrentPositions = parse(positions, true);
    if (maxTotalExposureQuote === "bad") {
      setErr(said("Exposure must be a non-negative number, or empty to turn the limit off."));
      return;
    }
    if (maxConcurrentPositions === "bad") {
      setErr(said(
        "Concurrent positions must be a whole non-negative number, or empty to turn the limit off."
      ));
      return;
    }
    setErr(null);
    // Changing a limit is fresh-tier step-up (OD-2): the dialog asks for a credential every time.
    setPendingPatch({ maxTotalExposureQuote, maxConcurrentPositions });
  };

  const confirmSave = (credential: BotCredential) => confirmedOps(async () => {
    setBusy(true);
    try {
      const next = await api.opsSetRiskLimits(pendingPatch ?? {}, credential);
      onSaved(next);
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }, (e) => setErr(describeAction(e, "save the risk limits")));

  if (!open) {
    return (
      <Button variant="ghost" onClick={start}>Edit limits</Button>
    );
  }

  return (
    <div className="space-y-3 rounded border border-border bg-surface-2/40 p-3">
      <Field label="Configured exposure cap (USDT)" help="Empty turns the limit off.">
        <TextInput
          type="number" min="0" step="any" value={exposure}
          aria-label="Maximum total exposure in USDT"
          placeholder="No limit"
          onChange={(e) => setExposure(e.target.value)}
          className="w-full"
        />
      </Field>
      <Field label="Concurrent positions cap" help="Empty turns the limit off.">
        <TextInput
          type="number" min="0" step="1" value={positions}
          aria-label="Maximum concurrent positions"
          placeholder="No limit"
          onChange={(e) => setPositions(e.target.value)}
          className="w-full"
        />
      </Field>
      <p className="text-xs text-ink-faint">
        These bound what deployments may be <em>configured</em> to spend and how
        many may run at once. Lowering a cap below what is already open does not
        close anything — it stops the next entry, and never blocks an exit.
      </p>
      {/*
        REV-UX-01: the headline is the prose; the thrown cause stays in the
        diagnostic channel, available without being quoted at the reader.
      */}
      {err && (
        <p role="alert" className="text-xs text-down" title={err.detail || undefined}>
          {err.headline}
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="primary" onClick={() => void save()} disabled={busy}>
          {busy ? "Saving…" : "Save limits"}
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
      </div>
      <StepUpDialog open={pendingPatch !== null} title="Change the Platform's risk limits" confirmLabel="Save limits"
        tier="fresh" autoSubmit onCancel={() => setPendingPatch(null)} onConfirm={confirmSave}
        intro={<p>Changing a risk limit is confirmed with the code from your authenticator app, every time.</p>} />
    </div>
  );
}

function LimitRow(
  { label, used, limit, unit }:
  { label: string; used: number; limit: number | null; unit: string }
) {
  const breached = limit !== null && used >= limit;
  const pct = limit === null || limit === 0 ? 0 : Math.min(100, (used / limit) * 100);
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-sm">
        <span className="text-ink-muted">{label}</span>
        <span className={breached ? "font-medium text-down" : "text-ink"}>
          {used.toLocaleString(undefined, { maximumFractionDigits: 2 })}{unit}
          <span className="text-ink-faint"> / {limit === null ? "off" : `${limit}${unit}`}</span>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded bg-surface-2" aria-hidden="true">
        {/* accent-is-meaning: the filled part of a usage bar is data — how much
            of the limit is spent — and turns to `down` when it is breached. */}
        <div
          className={`h-full ${breached ? "bg-down" : "bg-accent"}`}
          style={{ width: `${limit === null ? 0 : pct}%` }}
        />
      </div>
    </div>
  );
}

function OperationsView() {
  const [status, setStatus] = useState<OpsStatus | null>(null);
  const [intents, setIntents] = useState<UnresolvedIntents | null>(null);
  /** Why the intent read failed, when it did. Null is 'not failed', not 'none'. */
  const [intentsError, setIntentsError] = useState<string | null>(null);
  const [error, setError] = useState("");
  /*
   * An ACTION that failed, kept apart from the status read.
   *
   * Both used to write `error`, and the 10s poll clears `error` on every
   * successful read — so "could not halt trading" disappeared within ten
   * seconds of being shown, on this page, about that control. It is dismissed
   * by the operator or replaced by the next action, never by a timer.
   */
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [haltReason, setHaltReason] = useState("");
  const [confirmResume, setConfirmResume] = useState(false);
  /** OD-2: the Platform halt waiting for its step-up (grant tier; the password works while two-factor is off). */
  const [confirmHalt, setConfirmHalt] = useState(false);
  const [scanner, setScanner] = useState<ScannerEvidence>({ loading: true });
  const [providers, setProviders] = useState<ProviderEvidence>({ loading: true });
  const [researchHealth, setResearchHealth] = useState<ResearchEvidence>({ loading: true });

  const refresh = useCallback(() => {
    api.opsStatus()
      .then((s) => { setStatus(s); setError(""); })
      .catch((e: Error) => setError(e.message));
    /*
     * A failed read is not "none". This swallowed the failure to null, and the
     * card below rendered "None. Every order this system started has a recorded
     * outcome." — the strongest positive assertion in the product, on the one
     * card that exists for reconciling after a crash, for a question that was
     * never answered.
     */
    api.opsUnresolvedIntents()
      .then((v) => { setIntents(v); setIntentsError(null); })
      .catch((e: Error) => { setIntents(null); setIntentsError(e.message); });
    scannerApi.health()
      .then((value) => setScanner({ value }))
      .catch((e: Error) => setScanner({ error: e.message }));
    // JOURNEYS-C: the registry the charts read through, and Research's two dependencies.
    api.marketProviders()
      .then((value) => setProviders({ value: value.providers }))
      .catch((e: Error) => setProviders({ error: e.message }));
    void Promise.all([
      researchApi.recipeRuns().then((r) => ({ runs: r.runs.length }), (e: Error) => ({ error: e.message })),
      researchApi.marketDataSource().catch((e: Error) => ({ error: e.message })),
    ]).then(([service, prices]) => setResearchHealth({ service, prices }));
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 10_000);
    return () => clearInterval(timer);
  }, [refresh]);

  /** A confirmed Platform halt or resume, from its step-up dialog (OD-2). */
  const confirmed = (fn: () => Promise<unknown>, done: string) => confirmedOps(async () => {
    setBusy(true);
    setNotice("");
    setActionError("");
    try {
      await fn();
      setNotice(done);
      setHaltReason("");
      setConfirmResume(false);
      setConfirmHalt(false);
      refresh();
    } finally {
      setBusy(false);
    }
  }, (e) => setActionError((e as Error).message));


  // The heading belongs to the ROUTE, not to a successful load: a page that
  // renders only an error message has no heading for a screen reader to
  // announce as the page's subject, and the Phase 6 QA measures exactly that.
  if (!status) {
    return (
      <PageShell>
        <div>
          <PageHeader title="Operations" description="Platform emission, execution-bot truth, feed freshness and signal delivery." />
        </div>
        <Card>
          {/*
            TVP8: this was one `<Empty>` doing three jobs — the error, the
            error's raw cause, and the loading state. `Empty` means "there is
            nothing here", which is not what either of the other two says.
          */}
          {error
            ? <ErrorNotice error={error} what="operator status" />
            : <Loading>Reading operator status…</Loading>}
        </Card>
      </PageShell>
    );
  }

  /*
   * TVP8: an unknown mode must not take the page down.
   *
   * This was `MODE_STYLE[status.mode]`, and a value outside the four the
   * frontend knows made it `undefined` — then `mode.note` threw and the whole
   * route became "This page stopped working". Found when a fixture answered
   * with a mode this build had never heard of, which is exactly what a backend
   * that ships a new one ahead of the frontend looks like.
   *
   * Every other read in this file is total by design. This one is now too: an
   * unrecognised mode is shown AS the unrecognised string, with the neutral
   * treatment, which tells an operator more than a blank page does.
   */
  const mode = MODE_STYLE[status.mode] ?? {
    badge: "bg-ink-faint/15 text-ink-muted border-border",
    note: `This build does not recognise the mode “${String(status.mode)}”. `
      + "It is shown as reported.",
  };
  const risk = status.risk;
  const overview = buildOperationsOverview(status, scanner, { providers, research: researchHealth });

  return (
    <PageShell>
      <PageHeader
        title="Operations"
        description={`Platform state and bot-authoritative execution state. Refreshed every 10 seconds; last read ${when(status.time)}.`}
        actions={<HealthBadge tone={overview.tone}>{overview.status}</HealthBadge>}
      />

      {/* accent-is-meaning: an operator notice is the page speaking, which is
          categorically ours; nothing on this page is selected. */}
      {notice && (
        <p role="status" className="rounded border border-accent/30 bg-accent/10 px-3 py-2 text-sm text-ink">
          {notice}
        </p>
      )}
      {/*
        TVP8 round two: both of these were `text-ink` body copy on a red box —
        which `Notice`'s own docstring names as the hardest of the nine error
        treatments to scan — and the first carried a hand-rolled underlined
        "Dismiss" link where the primitive has a dismiss button.
      */}
      {actionError && (
        <Notice tone="error" role="alert" onDismiss={() => setActionError("")}>
          That control did not take effect: {actionError}
        </Notice>
      )}
      {error && (
        <Notice tone="error" role="alert">
          Operator status is not updating: {error}
        </Notice>
      )}

      {/* Dense first-glance health. Each claim names the evidence behind it. */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-ink">Operational health</h2>
            <p className="mt-0.5 text-xs text-ink-muted">{overview.summary}</p>
          </div>
        </div>
        <div className="divide-y divide-border/70">
          {overview.items.map((item) => (
            <div key={item.id} className="grid gap-2 px-4 py-2.5 md:grid-cols-[150px_minmax(0,1fr)_auto] md:items-start">
              <div className="flex items-center justify-between gap-2 md:block">
                <h3 className="text-sm font-medium text-ink">{item.name}</h3>
                <span className="md:hidden"><HealthBadge tone={item.tone}>{item.status}</HealthBadge></span>
              </div>
              <div className="min-w-0">
                <p className="text-sm text-ink">{item.summary}</p>
                {/* R22-05: the sentence and status first; the per-source diagnostics and their evidence one click away. */}
                <details className="mt-1 text-xs text-ink-faint" data-health-details={item.id}>
                  <summary className="w-fit cursor-pointer rounded text-ink-muted hover:text-ink">
                    {item.facts.length > 0 ? "Details and evidence source" : "Evidence source"}
                  </summary>
                  {item.facts.length > 0 && <p className="mt-1">{item.facts.join(" · ")}</p>}
                  <p className="mt-1">{item.source}</p>
                </details>
              </div>
              <span className="hidden md:block"><HealthBadge tone={item.tone}>{item.status}</HealthBadge></span>
            </div>
          ))}
        </div>
      </Card>

      <FeatureSupportCard providers={providers} scanner={scanner} />

      {/* ── The control ─────────────────────────────────────────────────── */}
      <Card>
        <CardHeader title={<><Owner of="platform" />Signal emission</>} right={<span className="text-xs text-ink-faint">{mode.note}</span>} />
        <div className="space-y-3 px-4 pb-4">
          {risk.tradingHalted ? (
            <>
              <Notice tone="error">
                <strong>Halted</strong>{risk.haltedBy ? ` by ${risk.haltedBy}` : ""}
                {risk.haltedAt ? ` at ${when(risk.haltedAt)}` : ""}.
                {risk.haltedReason ? ` Reason: ${risk.haltedReason}` : ""}
              </Notice>
              <Button variant="default" onClick={() => setConfirmResume(true)}>Resume trading…</Button>
              {/* OD-2: resuming re-arms real order flow, so it is confirmed (a recent code's grant suffices). */}
              <StepUpDialog open={confirmResume} title="Resume trading" confirmLabel="Yes, resume trading" danger
                tier="grant" autoSubmit onCancel={() => setConfirmResume(false)}
                onConfirm={(credential) => confirmed(() => api.opsResume(credential), "Trading resumed.")}
                intro={<p>Resuming re-arms real order flow. Is the reason for the halt gone?</p>} />
            </>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <Field
                label="Reason for halting"
                help="Required. Whoever finds the system halted needs to know why."
              >
                <TextInput
                  value={haltReason}
                  onChange={(e) => setHaltReason(e.target.value)}
                  placeholder="e.g. exchange outage, unexplained fills"
                  className="w-80"
                />
              </Field>
              <Button
                variant="danger"
                disabled={busy || haltReason.trim().length < 3}
                onClick={() => setConfirmHalt(true)}
              >
                Halt all trading
              </Button>
              {/* X-12: say beside the button what it does NOT reach (botCopy.ts, shared with /bot). */}
              <p className="basis-full text-xs text-ink-muted" data-halt-scope="platform">
                {PLATFORM_HALT_BLOCKS} To stop the Bot&apos;s own automation, use Halt Bot on the{" "}
                <Link href="/bot" className="underline hover:text-ink">Bot page</Link>.
              </p>
              {/* OD-2: confirmed like the Bot's halt: a code (or a recent code's grant), or the password while two-factor is off. */}
              <StepUpDialog open={confirmHalt} title="Halt all trading" confirmLabel="Halt all trading" danger
                tier="grant" allowsPassword autoSubmit onCancel={() => setConfirmHalt(false)}
                onConfirm={(credential) => confirmed(() => api.opsHalt(haltReason.trim(), credential), "Trading halted.")}
                intro={<><p>Halting refuses every automated emission, and any new exposure from the manual ticket and
                  the live test signal. Reason: {haltReason.trim()}</p><p className="text-ink-muted">{PLATFORM_HALT_BLOCKS}</p></>} />
            </div>
          )}
          <p className="text-xs text-ink-faint">
            Halting refuses every automated emission, and refuses any NEW exposure from the
            manual ticket and the live test signal. It does <strong>not</strong> close open
            positions by itself: the platform cannot flatten a position it does not hold, and
            inventing an exit price would put real money behind a guess. Closing, cancelling
            and tightening a stop stay available to you by hand — in the manual panel, in the
            bot, or on the exchange.
          </p>
        </div>
      </Card>

      {/* The execution bot owns fills, exchange routing and realized P/L. */}
      <BotPanel status={status} />

      <div className="grid gap-4 md:grid-cols-2">
        {/* ── Risk ─────────────────────────────────────────────────────── */}
        <Card>
          <CardHeader title={<><Owner of="platform" />Signal controls</>} />
          <div className="space-y-4 px-4 pb-4">
            <LimitRow
              label="Configured exposure"
              used={risk.snapshot.currentExposureQuote}
              limit={risk.maxTotalExposureQuote}
              unit=" USDT"
            />
            <LimitRow
              label="Concurrent positions"
              used={risk.snapshot.openPositions}
              limit={risk.maxConcurrentPositions}
              unit=""
            />
            <p className="text-xs text-ink-faint">{risk.summary}</p>
            <RiskLimitEditor
              risk={risk}
              onSaved={(next) => {
                setStatus((cur) => (cur ? { ...cur, risk: next } : cur));
                setNotice("Risk limits updated.");
              }}
            />
            {/*
              Worded as an ABSENCE. "Platform daily-loss control: disabled" beside
              two live limit bars reads as a third limit that happens to be off;
              this says there is no platform limit at all, and names the one that
              does exist.
            */}
            <p className="rounded border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-ink">
              <strong className="text-warn">No platform daily-loss limit.</strong>{" "}
              This platform does not cap losses — only the execution bot&apos;s own daily-loss
              protection, shown above, can. {risk.dailyLossControl.note}
            </p>
            <p className="text-xs text-ink-faint">
              Exposure is what the deployments are <em>configured</em> to spend, not a balance read
              from the exchange. The platform does not hold the credentials.
            </p>
          </div>
        </Card>

        {/* ── Delivery ─────────────────────────────────────────────────── */}
        <Card>
          <CardHeader
            title={<><Owner of="platform" />Webhook delivery</>}
            right={
              <span className={`text-xs font-medium uppercase ${DELIVERY_STYLE[status.delivery.state] ?? ""}`}>
                {status.delivery.state}
              </span>
            }
          />
          <div className="space-y-2 px-4 pb-4 text-sm">
            <p className="text-ink">{status.delivery.summary}</p>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-ink-muted">
              <dt>Delivered</dt><dd className="text-right text-ink">{status.delivery.counts.sent}</dd>
              <dt>Refused by the bot</dt><dd className="text-right text-ink">{status.delivery.counts.blocked}</dd>
              <dt>Failed</dt><dd className="text-right text-ink">{status.delivery.counts.failed}</dd>
              <dt>Skipped (duplicate)</dt><dd className="text-right text-ink">{status.delivery.counts.skipped}</dd>
              <dt>Needed a retry</dt><dd className="text-right text-ink">{status.delivery.retried}</dd>
              <dt>Last delivered</dt><dd className="text-right text-ink">{when(status.delivery.lastSentAt)}</dd>
              <dt>Last failure</dt><dd className="text-right text-ink">{when(status.delivery.lastFailureAt)}</dd>
            </dl>
          </div>
        </Card>
      </div>

      {/* ── Feeds ──────────────────────────────────────────────────────── */}
      <Card>
        <CardHeader
          title={<><Owner of="platform" />Market data</>}
          right={
            <span className={`text-xs font-medium uppercase ${FEED_STYLE[status.feeds.worst] ?? ""}`}>
              {overview.items.find((item) => item.id === "market-data")?.status}
            </span>
          }
        />
        {status.feeds.rows.length === 0 ? (
          <Empty>No live deployment watches a market, so no candle feed is checked for gaps here. An unassessed feed is never reported as live; each price source&apos;s state is under Operational health → Market data.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="ts-page-table w-full min-w-[760px] tabular">
              <thead>
                <tr className="border-b border-border text-xs text-ink-muted">
                  <th className="px-4 py-2 text-left">Symbol</th>
                  <th className="px-4 py-2 text-left">Timeframe</th>
                  <th className="px-4 py-2 text-left">Integrity</th>
                  <th className="px-4 py-2 text-left">Issue</th>
                  <th className="px-4 py-2 text-right">Latest completed</th>
                  <th className="px-4 py-2 text-right">Age</th>
                  <th className="px-4 py-2 text-right">Checked</th>
                </tr>
              </thead>
              <tbody>
                {status.feeds.rows.map((f) => (
                  <tr key={`${f.symbol}-${f.interval}`} className="border-b border-border/50">
                    <td className="px-4 py-2 font-medium">{f.symbol}</td>
                    <td className="px-4 py-2">{f.interval}</td>
                    <td className={`px-4 py-2 font-medium ${
                      f.integrity.state === "healthy" ? "text-up" :
                        f.integrity.state === "degraded" ? "text-warn" :
                          f.integrity.state === "invalid" ? "text-down" : "text-ink-faint"
                    }`}>{f.integrity.state ?? "unknown"}</td>
                    <td className="max-w-64 px-4 py-2 text-xs text-ink-muted">
                      {f.integrity.issueCodes.length === 0 ? "None recorded" : (
                        <details>
                          <summary className="cursor-pointer rounded text-ink">
                            {f.integrity.issueCodes[0]!.replaceAll("_", " ")}
                          </summary>
                          <dl className="mt-1 space-y-0.5 font-mono text-[11px]">
                            {f.integrity.issueCodes.map((code) => (
                              <div key={code} className="flex justify-between gap-3">
                                <dt>{code}</dt><dd>{f.integrity.issueCounts[code] ?? "—"}</dd>
                              </div>
                            ))}
                          </dl>
                        </details>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right text-ink-faint">{when(f.integrity.latestCompletedBarTime)}</td>
                    <td className="px-4 py-2 text-right text-ink-faint">
                      {f.integrity.latestCompletedBarAgeMs === null
                        ? "No evidence"
                        : formatDuration(f.integrity.latestCompletedBarAgeMs)}
                    </td>
                    <td className="px-4 py-2 text-right text-ink-faint">{when(f.integrity.lastCheckedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        {/* ── Live runner ──────────────────────────────────────────────── */}
        <Card>
          <CardHeader title={<><Owner of="platform" />Live runner</>} />
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 px-4 pb-4 text-xs text-ink-muted">
            <dt>This process</dt>
            <dd className="text-right font-mono text-ink">{status.emitter.thisProcess}</dd>
            <dt>Live runner enabled</dt>
            <dd className="text-right text-ink">{status.emitter.liveRunnerEnabled ? "yes" : "no"}</dd>
            <dt>Holds the lease</dt>
            <dd className="text-right text-ink">{status.emitter.holdsLease ? "yes" : "no"}</dd>
            <dt>Lease holder</dt>
            <dd className="text-right font-mono text-ink">{status.emitter.lease?.holder ?? "—"}</dd>
            <dt>Lease expires</dt>
            <dd className="text-right text-ink">{when(status.emitter.lease?.expiresAt ?? null)}</dd>
            <dt>Platform BINANCE_TESTNET hint</dt>
            <dd className="text-right text-ink">{status.exchange.testnetConfigured ? "yes" : "no"}</dd>
            <dt>Deployments</dt>
            <dd className="text-right text-ink">
              {status.deployments.active} active · {status.deployments.long} long ·{" "}
              {status.deployments.paused} paused
            </dd>
          </dl>
          <p className="px-4 pb-4 text-xs text-ink-faint">{status.exchange.note}</p>
        </Card>

        {/* ── Unresolved intents ───────────────────────────────────────── */}
        <Card>
          <CardHeader
            title={<><Owner of="platform" />Unresolved order intents</>}
            right={<span className="text-xs text-ink-faint">{intents?.count ?? 0}</span>}
          />
          {intentsError ? (
            <div role="alert" className="px-4 py-6 text-center text-sm text-down">
              The unresolved-intent list could not be read, so this is not a statement that
              there are none.
              <span className="mt-1 block text-xs text-ink-faint" title={intentsError}>
                {shortReason(intentsError)}
              </span>
            </div>
          ) : !intents ? (
            <div role="status" className="px-4 py-6 text-center text-sm text-ink-faint">
              Reading unresolved order intents…
            </div>
          ) : intents.count === 0 ? (
            <Empty>None. Every order this system started has a recorded outcome.</Empty>
          ) : (
            <div className="space-y-2 px-4 pb-4 text-sm">
              <p className="rounded border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-ink">
                These are orders whose outcome is unknown — the process died between sending and
                recording. The order may or may not have been placed. Reconcile each against the bot
                before resuming.
              </p>
              <ul className="space-y-1 text-xs">
                {intents.intents.slice(0, 10).map((i) => (
                  <li key={i.id} className="flex justify-between gap-2">
                    <span className="font-mono">{i.deploymentId.slice(0, 8)} {i.action}</span>
                    <span className="text-ink-faint">{i.state} · bar {when(i.barTime)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      </div>
    </PageShell>
  );
}

/**
 * OWNER17 ACCT-C: one Operations page. Every account sees its OWN trading status
 * and its own halt / entries pause; the installation's global halt, risk
 * limits, runner and feed health stay the operator's (mission §8.2, §3).
 */
const PERSONAL_OPERATIONS_DESCRIPTION =
  "Your trading status, your own halt and your own risk limits, and what works for which market here. The "
  + "installation's global halt, emergency risk limits and runner are set by the operator.";

/**
 * OWNER17 NAV-02: which feature works on which market, beside (not inside)
 * "sources answering". Every account sees it: it says what this server can do
 * for that account's charts, Screener, alerts, Shariah research and backtests.
 */
function FeatureSupportCard({ providers, scanner }: { providers: ProviderEvidence; scanner: ScannerEvidence }) {
  const rows = featureSupport(providers.value, scanner);
  return (
    /*
     * R25: capability at a glance — how many features work here, partly, or not at all — then one row per
     * feature with its status at the right edge and its live sources one click away. A Section on the page's
     * ground (no box); the evidence stays on demand.
     */
    <div data-feature-support>
      <Section title="What works for which market" flush
        description={FEATURE_SUPPORT_NOTE}
        actions={<div className="flex flex-wrap gap-1.5" aria-label="Features by status">
          {(["positive", "warning", "critical", "neutral"] as const).map((tone) => {
            const n = rows.filter((r) => r.tone === tone).length;
            return n > 0 ? <HealthBadge key={tone} tone={tone}>{`${n} ${tone === "positive" ? "work here" : tone === "warning" ? "partial" : tone === "critical" ? "unavailable" : "other"}`}</HealthBadge> : null;
          })}
        </div>}>
        {providers.error && (
          <p className="py-2 text-[13px] text-ink-faint">The market-data registry could not be read: {shortReason(providers.error)}</p>
        )}
        <div className="divide-y divide-border/70 border-b border-border/70">
          {rows.map((row) => (
            <div key={row.id} data-feature={row.id}
              className="grid gap-2 px-1 py-3 md:grid-cols-[180px_minmax(0,1fr)_auto] md:items-start">
              <div className="flex items-center justify-between gap-2 md:block">
                <h3 className="text-[14px] font-semibold text-ink">{row.feature}</h3>
                <span className="md:hidden"><HealthBadge tone={row.tone}>{row.status}</HealthBadge></span>
              </div>
              <div className="min-w-0">
                <p className="text-[14px] text-ink-muted">{row.supports}</p>
                {/* R23 D3: which sources answer right now is the drill-down, not a second paragraph per row. */}
                <details className="mt-1 text-[13px] text-ink-faint" data-feature-now={row.id}>
                  <summary className="w-fit cursor-pointer rounded text-ink-muted hover:text-ink">Sources right now</summary>
                  <p className="mt-1">{row.now}</p>
                </details>
              </div>
              <span className="hidden md:block"><HealthBadge tone={row.tone}>{row.status}</HealthBadge></span>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

function PersonalOperationsView() {
  // NAV-02: read once; the registry and the Screener's health are open to every account.
  const [scanner, setScanner] = useState<ScannerEvidence>({ loading: true });
  const [providers, setProviders] = useState<ProviderEvidence>({ loading: true });
  useEffect(() => {
    let live = true;
    scannerApi.health().then((value) => { if (live) setScanner({ value }); },
      (e: Error) => { if (live) setScanner({ error: e.message }); });
    api.marketProviders().then((value) => { if (live) setProviders({ value: value.providers }); },
      (e: Error) => { if (live) setProviders({ error: e.message }); });
    return () => { live = false; };
  }, []);
  return (
    <PageShell>
      <PageHeader title="Operations" description={PERSONAL_OPERATIONS_DESCRIPTION} />
      <PersonalControlsCard />
      <FeatureSupportCard providers={providers} scanner={scanner} />
    </PageShell>
  );
}

export default function OperationsPage() {
  return <AccountPage title="Operations" operator={<OperationsView />}><PersonalOperationsView /></AccountPage>;
}
