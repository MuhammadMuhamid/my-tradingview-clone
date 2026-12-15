"use client";
/**
 * Positions and orders under the chart — the trader-state area.
 *
 * ── What this is and is not ─────────────────────────────────────────────────
 *
 * The same data the order ticket reads (`/api/manual-trading/state`, polled by
 * the chart page), laid out where a trader glances after ordering instead of
 * inside the ticket's Orders tab. It is read-only: every action — cancel,
 * protection, a new order — stays in the ticket, which is the one place that
 * stages, confirms and submits. There is no second execution authority here.
 *
 * Nothing is derived. Entry, quantity, P&L and fill figures are the Bot's own
 * numbers as the Platform received them; a figure the Bot did not report is
 * shown as `—`, never estimated from the chart. The Journal remains the record
 * of what accumulated, and links out for history.
 *
 * ── Five states, told apart ─────────────────────────────────────────────────
 *
 * loading (no read answered yet) · unavailable (no read has ever succeeded,
 * and the reason) · current (the latest read succeeded, stamped with its
 * time) · empty (current, with nothing open) · stale (a read succeeded once,
 * the latest failed: the retained positions and orders are shown under a
 * warning that names the failure and the time they were read, with the P&L
 * colour withdrawn). Retained state is never passed off as now.
 */
import Link from "next/link";
import { useState } from "react";
import { StatusBadge } from "@/components/ui";
import { positionProtection, protectionContextFor, ProtectionBadge } from "@/components/tv/positionProtection";
import {
  EXECUTION_ENVIRONMENT_LABEL, EXECUTION_ENVIRONMENT_TONE, WARN_TONE,
  type ExecutionEnvironmentWord,
} from "@/lib/executionEnvironment";
import type { ManualOrder, ManualPosition, ManualTradingState } from "@/lib/api";
import { fmtPrice } from "@/lib/format";
import { REFUSAL_TONE, toTradeEvent } from "@/lib/tradeEvents";

export type TradingStripTab = "positions" | "orders";

/**
 * The statuses the ticket calls "Working" — the same list as its filter, so
 * the strip and the ticket cannot disagree about what is still open.
 */
export const WORKING_STATUSES: readonly string[] = ["requested", "submitted", "open", "partially_filled"];

/** Orders still in flight, newest first. Everything else is history. */
export function openOrders(orders: readonly ManualOrder[]): ManualOrder[] {
  return orders
    .filter((o) => WORKING_STATUSES.includes(o.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The most recent finished orders, newest first, for the Recent column. */
export function recentHistory(orders: readonly ManualOrder[], limit = 8): ManualOrder[] {
  return orders
    .filter((o) => !WORKING_STATUSES.includes(o.status))
    .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))
    .slice(0, limit);
}

export function activePositions(positions: readonly ManualPosition[]): ManualPosition[] {
  return positions.filter((p) => p.status === "active");
}

function signed(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(digits)}`;
}

function accountName(state: ManualTradingState, id: string): string {
  const account = state.accounts.find((a) => a.id === id);
  return account ? `${account.name}${account.mode === "testnet" ? " (testnet)" : ""}` : id;
}

export type TradingStateFreshness = "loading" | "unavailable" | "current" | "stale";

/**
 * What the strip knows about its data. `unavailable` beside a retained
 * `state` is a failed refresh, not a missing feature: that is `stale`.
 */
export function tradingStateFreshness(
  state: ManualTradingState | null, unavailable: string | null | undefined,
): TradingStateFreshness {
  if (state === null) return unavailable ? "unavailable" : "loading";
  return unavailable ? "stale" : "current";
}

/**
 * ── What the badge is allowed to assert ───────────────────────────────────
 *
 * This read `const paper = state.dryRun` and rendered PAPER or LIVE on that
 * one boolean. But when manual trading is disabled the Platform answers the
 * state route ITSELF, with a hard-coded `dryRun: true` and a comment saying
 * "no Bot is contacted" — so the chip asserted "the execution bot is in
 * dry-run: orders are simulated" about a bot nothing had spoken to. The value
 * it happened to assert was the safe one. What was wrong is that its source of
 * truth was a constant the Platform wrote for itself, and the component had no
 * way at all to tell "the bot says dry-run" from "there is no bot".
 *
 * `enabled` and `mixed` were both on the wire and read nowhere. They are the
 * missing distinctions: `enabled` separates a report from a placeholder, and
 * `mixed` is the case where the accounts do not agree with each other and a
 * single global chip is a lie whichever way it points.
 *
 * D3: "not dry-run" is not "real money". The chip said LIVE ("orders are real
 * Spot orders") whenever dry-run was off and the accounts agreed — including
 * when every account was TESTNET. It now names where orders go in the same
 * words the Journal and the chart overlay use: DRY RUN, TESTNET, REAL, and
 * UNKNOWN when no account's testnet flag says. (The dry-run chip used to read
 * PAPER, which is the Platform's own paper engine, a different thing.) This
 * chip is about the bot's CURRENT state — what an order placed now would do —
 * so current flags are the right source here, unlike for a past row.
 */
export type ExecutionMode = "disconnected" | "dry_run" | "testnet" | "real" | "unknown" | "mixed";

/** The environment word each connected mode is, so the chip shares the Journal's label and colour. */
const MODE_ENVIRONMENT: Partial<Record<ExecutionMode, ExecutionEnvironmentWord>> = {
  dry_run: "DRY_RUN", testnet: "TESTNET", real: "REAL", unknown: "UNKNOWN",
};

export interface ExecutionModeBadge {
  mode: ExecutionMode;
  label: string;
  title: string;
}

export function executionMode(state: ManualTradingState): ExecutionModeBadge {
  if (!state.enabled) {
    return {
      mode: "disconnected",
      label: "NOT CONNECTED",
      title: "Manual trading is switched off on this Platform, so no execution bot was "
        + "contacted. Nothing here is a report about a bot's mode — and nothing can reach "
        + "an exchange.",
    };
  }
  if (state.mixed) {
    return {
      mode: "mixed",
      label: "MIXED",
      title: "The execution bot reports accounts that do not agree: at least one is live "
        + "and at least one is not. There is no single answer for this installation, so "
        + "check the account each order will use before placing it.",
    };
  }
  if (state.dryRun) {
    return {
      mode: "dry_run",
      label: EXECUTION_ENVIRONMENT_LABEL.DRY_RUN,
      title: "The execution bot reports dry-run: orders are simulated and nothing reaches "
        + "the exchange.",
    };
  }
  const accounts = Array.isArray(state.accounts) ? state.accounts : [];
  if (accounts.length > 0 && accounts.every((account) => account.testnet === true)) {
    return {
      mode: "testnet",
      label: EXECUTION_ENVIRONMENT_LABEL.TESTNET,
      title: "The execution bot reports live on testnet accounts only: orders go to the "
        + "exchange's test network, not real funds.",
    };
  }
  if (accounts.length > 0 && accounts.every((account) => account.testnet === false)) {
    return {
      mode: "real",
      label: EXECUTION_ENVIRONMENT_LABEL.REAL,
      title: "The execution bot reports live on mainnet accounts: orders are real Spot orders "
        + "on the exchange.",
    };
  }
  return {
    mode: "unknown",
    label: EXECUTION_ENVIRONMENT_LABEL.UNKNOWN,
    title: "The execution bot reports live, but lists no account whose testnet flag says where "
      + "orders go, so whether they would be real money is unknown.",
  };
}

/**
 * The TP / SL cell. Levels are shown only when the bot is checking them, or
 * when there are none; a late fill, a halted or non-polling bot, an unchecked
 * mainnet account or an unrecognised protection state shows its warning
 * instead, so no level is implied that nothing is enforcing.
 */
function ProtectionCell({ position, state }: {
  position: ManualPosition;
  /** null after a failed read: the retained rows prove nothing about protection now. */
  state: ManualTradingState | null;
}) {
  const protection = positionProtection(position, protectionContextFor(state, position));
  if (protection.kind !== "protected" && protection.kind !== "none") {
    return <ProtectionBadge protection={protection} />;
  }
  return <>{position.manualTpPrice === null ? "—" : fmtPrice(position.manualTpPrice)} / {position.manualSlPrice === null ? "—" : fmtPrice(position.manualSlPrice)}</>;
}

/** A wall-clock time as HH:MM:SS in the viewer's zone — the "read at" stamp. */
export function clockLabel(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export function TradingStateStrip({ state, readAt = null, symbol, onOpenTicket, unavailable }: {
  /** The authoritative manual-trading state, or null while unread. */
  state: ManualTradingState | null;
  /** When `state` was last read successfully (ms since epoch); null until then. */
  readAt?: number | null;
  /** The focused chart's instrument; its rows are listed first. */
  symbol: string;
  onOpenTicket: () => void;
  /**
   * Why the latest read failed, when it did (manual trading disabled, Bot
   * unreachable). With no `state` it is the whole story; with one, it means
   * the state shown is retained from `readAt`, not current.
   */
  unavailable?: string | null;
}) {
  const [tab, setTab] = useState<TradingStripTab>("positions");
  const freshness = tradingStateFreshness(state, unavailable);

  if (!state) {
    return (
      <div role="status" className="flex h-[120px] items-center justify-center px-6 text-center text-xs text-ink-muted">
        {freshness === "unavailable"
          ? unavailable
          : "Reading positions and orders from the execution bot…"}
      </div>
    );
  }

  const stale = freshness === "stale";
  const positions = activePositions(state.positions)
    .sort((a, b) => Number(b.pair === symbol) - Number(a.pair === symbol));
  const open = openOrders(state.orders)
    .sort((a, b) => Number(b.symbol === symbol) - Number(a.symbol === symbol));
  const history = recentHistory(state.orders);
  const execution = executionMode(state);
  const executionEnvironment = MODE_ENVIRONMENT[execution.mode];
  /*
   * "No open position on any account" is a claim ABOUT accounts, and with no
   * bot contacted there are none to have made it about — the sentence turned a
   * question nobody asked into a negative answer. Hoisted out of the JSX so the
   * table below stays close to the container that lets it scroll.
   */
  const noPositions = execution.mode === "disconnected"
    ? "No execution bot is connected, so there are no accounts to report positions for."
    : "No open position on any account.";
  const readLabel = readAt === null ? null : clockLabel(readAt);
  const pnlTone = (value: number): string => stale ? "text-ink-muted" : value >= 0 ? "text-up" : "text-down";

  return (
    <div className="flex h-[180px] min-h-0 flex-col">
      <div className="flex items-center gap-3 border-b border-border/70 px-3 py-1" role="tablist" aria-label="Trading state">
        {([["positions", `Positions${positions.length ? ` ${positions.length}` : ""}`],
          ["orders", `Open orders${open.length ? ` ${open.length}` : ""}`]] as const).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`text-[11px] font-medium ${tab === id ? "text-ink" : "text-ink-muted hover:text-ink"}`}
          >
            {label}
          </button>
        ))}
        <span
          data-execution-mode={execution.mode}
          // The Journal's colours for the same words (lib/executionEnvironment):
          // REAL and UNKNOWN warn — an order placed now may be real money —
          // DRY RUN and TESTNET are neutral. MIXED warns too. NOT CONNECTED is
          // the ABSENCE of a report, drawn muted: dressing absence in a colour
          // is how this chip came to assert something nothing had told it.
          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
            executionEnvironment ? EXECUTION_ENVIRONMENT_TONE[executionEnvironment]
              : execution.mode === "disconnected" ? "border-border bg-surface-2 text-ink-muted"
                : WARN_TONE
          }`}
          title={execution.title}
        >
          {execution.label}
        </span>
        {readLabel && !stale && (
          <span className="text-[10px] text-ink-faint" title="When positions and orders were last read from the execution bot">
            read {readLabel}
          </span>
        )}
        <span className="ml-auto flex items-center gap-3 text-[11px]">
          {/* WS-01 (Flow 6): the destinations' own names — "History" and "ticket" were synonyms. */}
          <Link href="/journal" className="text-ink-muted underline-offset-2 hover:text-ink hover:underline">Journal</Link>
          <button onClick={onOpenTicket} className="text-ink-muted hover:text-ink">Manual order</button>
        </span>
      </div>
      {stale && (
        <div role="alert" className="flex items-start gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1 text-[11px] leading-4 text-warn">
          <span aria-hidden="true">⚠</span>
          <span>
            Could not refresh positions and orders{unavailable ? `: ${unavailable}` : ""}.{" "}
            {readLabel ? `Showing the state read at ${readLabel}` : "Showing the last state read"}; it may have changed since.
          </span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-auto">
        {tab === "positions" ? (
          positions.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-ink-faint">{noPositions}</p>
          ) : (
            <table className="w-full min-w-[640px] text-[11px] tabular">
              <thead className="sticky top-0 bg-surface text-ink-faint">
                <tr>
                  <th className="px-3 py-1 text-left font-medium">Symbol</th>
                  <th className="px-2 py-1 text-right font-medium">Qty</th>
                  <th className="px-2 py-1 text-right font-medium">Entry</th>
                  <th className="px-2 py-1 text-right font-medium">Last</th>
                  <th className="px-2 py-1 text-right font-medium">P&amp;L</th>
                  <th className="px-2 py-1 text-right font-medium">TP / SL</th>
                  <th className="px-3 py-1 text-left font-medium">Account</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((p) => (
                  <tr key={p.id} className={`border-t border-border/50 ${p.pair === symbol ? "bg-surface-2/40" : ""}`}>
                    <td className="px-3 py-1 font-medium text-ink">{p.pair}</td>
                    <td className="px-2 py-1 text-right text-ink">{p.quantity}</td>
                    <td className="px-2 py-1 text-right text-ink">{p.entryPrice === null ? "—" : fmtPrice(p.entryPrice)}</td>
                    <td className="px-2 py-1 text-right text-ink">{p.currentPrice === null ? "—" : fmtPrice(p.currentPrice)}</td>
                    <td className={`px-2 py-1 text-right ${pnlTone(p.pnlUsdt)}`}>
                      {signed(p.pnlUsdt)} USDT · {signed(p.pnlPct)}%
                    </td>
                    <td className="px-2 py-1 text-right text-ink-muted">
                      <ProtectionCell position={p} state={stale ? null : state} />
                    </td>
                    <td className="px-3 py-1 text-ink-faint">{accountName(state, p.exchangeAccountId)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : (
          <>
            {open.length === 0 ? (
              <p className="px-3 py-3 text-center text-xs text-ink-faint">No open orders.</p>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-[11px] tabular">
                <thead className="sticky top-0 bg-surface text-ink-faint">
                  <tr>
                    <th className="px-3 py-1 text-left font-medium">Order</th>
                    <th className="px-2 py-1 text-right font-medium">Size</th>
                    <th className="px-2 py-1 text-right font-medium">Limit</th>
                    <th className="px-2 py-1 text-right font-medium">Filled</th>
                    <th className="px-2 py-1 text-left font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {open.map((o) => <OrderRow key={o.id} order={o} focused={o.symbol === symbol} />)}
                </tbody>
              </table>
              </div>
            )}
            {history.length > 0 && (
              <>
                <div className="border-t border-border/70 px-3 py-1 text-[10px] uppercase tracking-wide text-ink-faint">
                  Recent · {history.length}
                </div>
                <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-[11px] tabular">
                  <tbody>
                    {history.map((o) => <OrderRow key={o.id} order={o} focused={o.symbol === symbol} />)}
                  </tbody>
                </table>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function OrderRow({ order: o, focused }: { order: ManualOrder; focused: boolean }) {
  const refusal = toTradeEvent(o).refusal;
  return (
    <tr className={`border-t border-border/50 ${focused ? "bg-surface-2/40" : ""}`}>
      <td className="px-3 py-1">
        <span className={o.side === "BUY" ? "text-up" : "text-down"}>{o.side}</span>{" "}
        <span className="text-ink">{o.orderType} · {o.symbol}</span>
        {refusal && (
          <span className={`ml-1.5 rounded border px-1 py-px text-[10px] font-medium ${REFUSAL_TONE[refusal.class]}`}
            title={refusal.detail}>
            {refusal.label}
          </span>
        )}
      </td>
      <td className="px-2 py-1 text-right text-ink">
        {o.quantityType === "quote" ? `${o.requestedQuoteQty ?? "—"} USDT` : `${o.requestedBaseQty ?? "—"} base`}
      </td>
      <td className="px-2 py-1 text-right text-ink">{o.limitPrice ? fmtPrice(o.limitPrice) : "—"}</td>
      <td className="px-2 py-1 text-right text-ink">
        {o.filledBaseQty}{o.averageFillPrice ? ` @ ${fmtPrice(o.averageFillPrice)}` : ""}
      </td>
      <td className="px-2 py-1"><StatusBadge status={o.status} /></td>
    </tr>
  );
}
