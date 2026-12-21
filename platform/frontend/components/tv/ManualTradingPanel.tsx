"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { Button, FIELD, StatusBadge } from "@/components/ui";
import { TradeOrderTimeline } from "@/components/TradeOrderTimeline";
import { ApiError, api, botControlApi, type BotCredential, type ManualAccount, type ManualAccountStateView,
  type ManualOrder, type ManualPosition, type ManualTradingState } from "@/lib/api";
import { StepUpDialog } from "@/components/bot/StepUpDialog";
import type { DialogResult } from "@/components/bot/commandRunner";
import { fmtPrice, fmtPriceDelta, fmtQty } from "@/lib/format";
import { shariahApi, type ShariahSymbolStatus } from "@/lib/shariah";
import { ShariahBuyNotice } from "@/components/shariah/ShariahBuyNotice";
import {
  floorToStep, maximumOrder, preSubmitProblem, quickFillAmount, QUICK_FILL_PERCENTS,
  relativePriceHint, sellDust, spreadOf,
} from "../../lib/manualSizing";
import { useBookQuote } from "../../lib/useBookQuote";
import { REFUSAL_TONE, toTradeEvent } from "../../lib/tradeEvents";
import {
  baseAssetOf, isTicketStaged, positionsForSymbol, resetForAccountChange,
  resetForSymbolChange, sameSymbol, sellPositionRequirement, sellTabPosition, ticketSubmitBlocker,
  entryStillWorkingFor, exitCancelLine, orderNote,
} from "../../lib/manualTicket";
import {
  manualTradingPollingAllowed, noteManualTradingFailure,
} from "@/lib/manualTradingPolling";
import { displayTicker } from "@/lib/instrument";
import type { TicketSideRequest } from "@/lib/chartQuote";
import { describeAction, said, type FailureCopy } from "@/lib/errorCopy";
import {
  positionProtection, protectionContextFor, ProtectionBadge, UNKNOWN_PROTECTION_CONTEXT,
} from "@/components/tv/positionProtection";
import { startVisiblePolling } from "@/lib/visiblePolling";

const newRequestId = (): string => window.crypto.randomUUID();

/** Refusals of a manual BUY that belong in the step-up dialog (OD-2/OD-7), not on the panel. */
const STEP_UP_REFUSALS = new Set(["step_up_required", "step_up_failed", "step_up_rate_limited", "step_up_busy",
  "two_factor_required", "step_up_unavailable", "auth_disabled"]);
const n = (raw: string): number | undefined => raw.trim() ? Number(raw) : undefined;

/** Order types this product actually supports. Nothing else is offered. */
const ORDER_TYPES = [
  { id: "MARKET", label: "Market" },
  { id: "LIMIT", label: "Limit" },
] as const;

/**
 * Status buckets for the order list.
 *
 * These are the statuses the manual-trading API already reports; the tabs
 * only filter what is on screen. A full list of 100 orders is unreadable as
 * one undifferentiated stack, and "is my limit still working?" is the question
 * this panel is opened to answer.
 */
const ORDER_FILTERS = [
  { id: "all", label: "All", match: () => true },
  { id: "working", label: "Working", match: (o: ManualOrder) => ["requested", "submitted", "open", "partially_filled"].includes(o.status) },
  { id: "filled", label: "Filled", match: (o: ManualOrder) => o.status === "filled" },
  { id: "cancelled", label: "Cancelled", match: (o: ManualOrder) => o.status === "canceled" },
  { id: "rejected", label: "Rejected", match: (o: ManualOrder) => o.status === "rejected" || o.status === "error" },
  /*
   * Refusals that are POLICY rather than fault. Kept as its own bucket because
   * "why did nothing happen" and "why did the exchange say no" are different
   * questions with different answers, and collapsing them invites an operator
   * to retry a Shariah refusal as though it were a transient failure.
   */
  { id: "blocked", label: "Blocked",
    match: (o: ManualOrder) => toTradeEvent(o).refusal?.class === "shariah" },
] as const;

type OrderFilter = (typeof ORDER_FILTERS)[number]["id"];

/** A labelled input with the unit printed inside it, as the reference does. */
function UnitField({
  label, unit, value, onChange, invalid = false, problem, id, placeholder,
}: {
  label: string;
  unit: string;
  value: string;
  onChange: (v: string) => void;
  invalid?: boolean;
  /*
   * REV-UX-01: named `error` until a tree-wide scan for causes-rendered-as-copy
   * could not tell it apart from this file's OWN `error` state twelve hundred
   * lines below — which DOES hold a thrown cause. This one never does: it is a
   * sentence about the value in the box beside it.
   */
  problem?: string | null;
  id: string;
  placeholder?: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[11px] font-medium text-ink-muted">{label}</label>
      {/*
        The message sits against the field it is about, not at the top of the
        panel. A rejected amount used to be explained six controls away from
        the amount box, above the account picker.
      */}
      {problem && (
        <p id={`${id}-error`} role="alert"
          className="mb-1 rounded border border-down/40 bg-down/10 px-2 py-1 text-[11px] leading-4 text-down">
          {problem}
        </p>
      )}
      <div className={`flex items-center rounded-md border bg-surface-2 transition-colors focus-within:border-accent ${
        invalid ? "border-down" : "border-border"
      }`}>
        <input
          id={id}
          inputMode="decimal"
          value={value}
          placeholder={placeholder}
          aria-invalid={invalid || undefined}
          aria-describedby={problem ? `${id}-error` : undefined}
          onChange={(e) => onChange(e.target.value)}
          className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-sm tabular text-ink outline-none"
        />
        <span aria-hidden="true" className="shrink-0 px-2.5 text-[11px] font-medium text-ink-faint">{unit}</span>
      </div>
    </div>
  );
}

export function ManualTradingPanel({
  symbol, lastPrice = null, targetNotice = null, onClose, onStateChange, onStagedChange,
  initialSell = null, onInitialSellUsed, requestedSide = null, onSideUsed,
}: {
  symbol: string;
  /** Latest close from the chart. Presentational context only — never submitted. */
  lastPrice?: number | null;
  /**
   * Why this ticket is on an instrument other than the focused chart's.
   *
   * The workspace holds the ticket on the symbol it was staged for when the
   * user focuses a different pane, rather than retargeting a live order
   * silently. That decision is made in `lib/tradingTarget`; this panel's job
   * is to say it out loud, because an order pointing somewhere other than the
   * chart in front of you must never be a surprise.
   */
  targetNotice?: string | null;
  onClose?: () => void;
  onStateChange: (state: ManualTradingState | null) => void;
  /**
   * Reports whether the ticket currently holds anything staged.
   *
   * The workspace needs this to decide whether the trading target may follow
   * the focused pane. It is derived from the same `isTicketStaged` rule the
   * disarm and the submit guard use, so all three can never disagree.
   */
  onStagedChange?: (staged: boolean) => void;
  /**
   * OD-7: the position a "Close from the Trade panel" link named. Applied once,
   * when the state read lists it: SELL tab, that account, that position, its
   * quantity. If it is not open the ticket says so and does nothing. Never submits.
   */
  initialSell?: { accountId: string | null; positionId: string } | null;
  onInitialSellUsed?: () => void;
  /**
   * R22-02: the chart status line's Buy/Sell. Each new request (`seq`) does
   * exactly what pressing that side's tab here does — including OD-7's SELL
   * position preselection — also when the panel is already open and on every
   * switch. It changes nothing the tab would not, never submits, and every
   * check below (account, Shariah, halt, step-up, sizing) still applies.
   */
  requestedSide?: TicketSideRequest | null;
  /** Called once the request is applied, so it is consumed and never replayed on a later open. */
  onSideUsed?: (seq: number) => void;
}) {
  const [state, setState] = useState<ManualTradingState | null>(null);
  const [accountId, setAccountId] = useState("");
  const [side, setSide] = useState<"BUY" | "SELL">("BUY");
  /**
   * The backend gate's own answer for this symbol, not a locally derived one.
   * It is refreshed whenever the symbol changes, and it is only ever used to
   * EXPLAIN and to disable — the backend refuses the order regardless, so a
   * stale badge here can mislead but can never permit.
   */
  const [shariah, setShariah] = useState<ShariahSymbolStatus | null>(null);
  /**
   * Whether the operator has halted trading.
   *
   * The backend refuses a halted BUY with a 409 and always did; this panel had
   * no idea, so it drew a live Buy button and the operator learned of the halt
   * only by pressing it. The same reasoning as the Shariah badge beside it:
   * ask, so the reader is told before they act rather than after.
   */
  const [halted, setHalted] = useState<{ reason: string | null } | null>(null);
  const [orderType, setOrderType] = useState<"MARKET" | "LIMIT">("MARKET");
  const [amount, setAmount] = useState("");
  const [limitPrice, setLimitPrice] = useState("");
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [positionId, setPositionId] = useState("");
  /** OD-7: the explicit opt-in to sell from the wallet, not tied to any position. Never a silent fallback. */
  const [walletSell, setWalletSell] = useState(false);
  /** OD-7: the amount is the whole selected position (chosen, or 100%), not a typed or partial figure. */
  const [wholePosition, setWholePosition] = useState(false);
  /** OD-7: a deep link's position that is not open any more. */
  const [sellTargetNotice, setSellTargetNotice] = useState<string | null>(null);
  /** What the Bot advertises (C0 `capabilities`); null = unread or an older Bot. */
  const [botCapabilities, setBotCapabilities] = useState<string[] | null>(null);
  /** A manual BUY the server asked to be confirmed (OD-2): the dialog is open for it. */
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [orderRequestId, setOrderRequestId] = useState<string | null>(null);
  const [actionRequestIds, setActionRequestIds] = useState<Record<string, string>>({});
  const [mainnetConfirmed, setMainnetConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<FailureCopy | null>(null);
  /**
   * Whether the LATEST state read failed. `error` is shared with order
   * actions, so it cannot say this. A retained state after a failed read proves
   * nothing about whether the bot is checking TP/SL now.
   */
  const [stateReadFailed, setStateReadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<"ticket" | "orders">("ticket");
  const [orderFilter, setOrderFilter] = useState<OrderFilter>("all");
  const [edit, setEdit] = useState<Record<string, { tp: string; sl: string }>>({});
  const [timelineOrderId, setTimelineOrderId] = useState<string | null>(null);
  /**
   * The instrument and account this ticket was actually prepared for.
   *
   * Null until something is staged. It is what the submit guard compares
   * against, so a stale ticket is caught even if the reset below is ever
   * broken — the two answer the same question from the same rules module.
   */
  /** Free/locked for this symbol's two assets, plus the exchange's own rules. */
  const [accountState, setAccountState] = useState<ManualAccountStateView | null>(null);
  const [armedSymbol, setArmedSymbol] = useState<string | null>(null);
  const [armedAccountId, setArmedAccountId] = useState<string | null>(null);
  /** Set for one render after a symbol change discarded a staged ticket. */
  const [disarmedFrom, setDisarmedFrom] = useState<string | null>(null);

  /*
   * Whether this panel has asked even once. The polling gate is install-wide
   * and module-scoped: the chart's own Positions & Orders read usually learns
   * "manual trading is disabled" before this panel is opened, and a gate that
   * also stopped the FIRST read left `state` null with no error — so the panel
   * said "Loading manual trading…" for ever, over an answer the server had
   * already given. The first read always runs; the gate only stops the poll.
   */
  const asked = useRef(false);

  const refresh = useCallback(async () => {
    if (asked.current && !manualTradingPollingAllowed()) return;
    asked.current = true;
    try {
      /*
       * Account-wide, not symbol-scoped.
       *
       * The order log answers "what has this account been doing", and an
       * operator chasing a rejection should not have to guess which chart to
       * open to find it. Every row names its own symbol, and the SELL position
       * picker scopes itself with `positionsForSymbol`, so nothing downstream
       * depends on the fetch having been filtered.
       */
      const next = await api.manualState();
      if (!next.enabled) noteManualTradingFailure("manual trading is disabled");
      setState(next); onStateChange(next); setError(null); setStateReadFailed(false);
      const firstSandbox = next.accounts.find((candidate) => candidate.testnet);
      // Functional update (closeout J8): a read that started before a deep link
      // chose another account must not put the first account back.
      if (firstSandbox) setAccountId((current) => current || firstSandbox.id);
    } catch (e) {
      const message = (e as Error).message;
      noteManualTradingFailure(message);
      setStateReadFailed(true);
      setError(describeAction(e, "read the trading state"));
    }
  }, [onStateChange]);

  useEffect(() => { void refresh(); return startVisiblePolling(() => void refresh(), 10_000); }, [refresh]);

  // Re-asked on every symbol change, and again after a successful order, so the
  // badge cannot go on claiming ELIGIBLE after a re-screening. A failure here
  // leaves it null: unknown, which shows nothing and blocks nothing, because
  // the authority is the backend.
  useEffect(() => {
    let cancelled = false;
    shariahApi.status(symbol)
      .then((status) => { if (!cancelled) setShariah(status); })
      .catch(() => { if (!cancelled) setShariah(null); });
    return () => { cancelled = true; };
  }, [symbol]);

  /*
   * Polled on the panel's own cadence. A failure leaves it null — unknown,
   * which says nothing and blocks nothing, because the authority is the
   * backend's 409 and not this badge.
   */
  useEffect(() => {
    let cancelled = false;
    const read = () => {
      api.opsStatus()
        .then((status) => {
          if (cancelled) return;
          setHalted(status.risk.tradingHalted
            ? { reason: status.risk.haltedReason ?? null }
            : null);
        })
        .catch(() => { if (!cancelled) setHalted(null); });
    };
    read();
    const stop = startVisiblePolling(read, 10_000);
    return () => { cancelled = true; stop(); };
  }, []);

  /*
   * The Bot's capabilities, read once (OD-7 `manualPositionFull.v1`). A failure
   * leaves null: the ticket then sends the floored quantity, today's shape.
   */
  useEffect(() => {
    let cancelled = false;
    botControlApi.status()
      .then((panel) => { if (!cancelled) setBotCapabilities(panel.facts?.capabilities ?? null); })
      .catch(() => { if (!cancelled) setBotCapabilities(null); });
    return () => { cancelled = true; };
  }, []);

  /**
   * Tell the workspace whether anything is staged.
   *
   * Same rule, same module as the disarm and the submit guard — a fourth
   * definition of "staged" is exactly how these three drift apart.
   */
  const ticketStaged = isTicketStaged({ amount, limitPrice, tp, sl, positionId,
    mainnetConfirmed, orderRequestId, confirming });
  useEffect(() => { onStagedChange?.(ticketStaged); }, [ticketStaged, onStagedChange]);
  useEffect(() => () => { onStagedChange?.(false); }, [onStagedChange]);

  /*
   * A symbol change disarms the ticket.
   *
   * This panel is NOT remounted when the chart symbol changes — it is the same
   * instance with a new prop — so without this every staged field, the chosen
   * position, the real-funds attestation and an open confirmation dialog all
   * carried over to an instrument they were never meant for. An amount typed
   * for one coin is a different amount of money in another.
   *
   * The order request id is dropped with them: it makes a RETRY idempotent for
   * one order, and reusing it across instruments would make the retry mean
   * something else.
   */
  useEffect(() => {
    setDisarmedFrom((previous) => {
      const staged = isTicketStaged({ amount, limitPrice, tp, sl, positionId,
        mainnetConfirmed, orderRequestId, confirming });
      return staged && armedSymbol !== null ? armedSymbol : previous;
    });
    const cleared = resetForSymbolChange();
    setAmount(cleared.amount); setLimitPrice(cleared.limitPrice);
    setTp(cleared.tp); setSl(cleared.sl); setPositionId(cleared.positionId);
    setWalletSell(false); setWholePosition(false);
    setMainnetConfirmed(cleared.mainnetConfirmed);
    setOrderRequestId(cleared.orderRequestId);
    setConfirming(cleared.confirming);
    setArmedSymbol(null); setArmedAccountId(null);
    setError(null); setNotice(null);
    // Deliberately keyed on the symbol alone: this must run for a symbol
    // change and for nothing else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  /*
   * Account context, re-read whenever the instrument or the account changes and
   * cleared first so a balance from the previous pair can never be read as this
   * one's. Advisory only: the Bot re-derives all of it at submission.
   */
  useEffect(() => {
    setAccountState(null);
    if (!accountId || !symbol) return;
    let cancelled = false;
    api.manualAccountState(symbol, accountId)
      .then((next) => { if (!cancelled && next.symbol === symbol) setAccountState(next); })
      .catch(() => { if (!cancelled) setAccountState(null); });
    return () => { cancelled = true; };
  }, [symbol, accountId]);

  /** Live best bid/ask. Null when there is no quote — never invented from OHLC. */
  const quote = useBookQuote(symbol);
  const spread = spreadOf(quote);

  const sandboxAccounts = useMemo(() => state?.accounts.filter((candidate) => candidate.testnet) ?? [], [state]);
  const account = sandboxAccounts.find((a) => a.id === accountId) ?? null;
  /*
   * Only positions this chart's symbol can actually exit.
   *
   * Without the symbol filter the picker listed every open position on the
   * account; choosing one filled the amount box with THAT instrument's
   * quantity while the submitted order still carried the CURRENT symbol.
   */
  const activePositions = useMemo(
    () => positionsForSymbol(state?.positions, { symbol, accountId }),
    [state, accountId, symbol]);
  const base = baseAssetOf(symbol);
  const amountUnit = side === "BUY" ? "USDT" : base;
  const amountLabel = side === "BUY" ? "Quote amount" : "Base quantity";
  const amountInvalid = amount.trim() !== "" && !(Number(amount) > 0);
  const priceInvalid = orderType === "LIMIT" && limitPrice.trim() !== "" && !(Number(limitPrice) > 0);
  /**
   * SELL is never gated — an asset that has just been re-screened EXCLUDED must
   * still be exitable, and this panel must never be the reason a position is
   * stuck. Only a BUY consults the gate, and only to stop a pointless round
   * trip to a backend that would refuse it anyway.
   */
  const shariahBlocksBuy = side === "BUY" && shariah !== null && !shariah.buyAllowed;
  /*
   * A halt refuses NEW exposure and leaves the exit open, which is the whole
   * reason to halt rather than stop the runner. So this blocks BUY and says
   * nothing about SELL — the same shape as the Shariah gate above.
   */
  const haltBlocksBuy = side === "BUY" && halted !== null;

  /** OD-7: the position this SELL is for, if one is chosen and still open here. */
  const selectedPosition = side === "SELL" && positionId
    ? activePositions.find((p) => p.id === positionId) ?? null : null;
  /** Why this SELL cannot go yet because of which coins it sells (no silent wallet fallback). */
  const sellRequirement = sellPositionRequirement({ side, positions: activePositions, positionId, walletSell });
  /** The largest order this account can place right now, on this side (a SELL: for the selected position). */
  const maximum = maximumOrder(accountState, side, selectedPosition);
  const dust = selectedPosition ? sellDust(accountState, selectedPosition) : null;
  /** OD-1: a partial SELL leaves this position's still-working entry order working. */
  const partialSellKeepsEntry = selectedPosition !== null && !wholePosition && Number(amount) > 0
    && entryStillWorkingFor(selectedPosition.id, state?.orders);
  /** The whole selected position as an amount: floored onto the lot step, capped by the free balance. */
  const wholeAmountOf = (p: ManualPosition): string => {
    const max = maximumOrder(accountState, "SELL", p);
    return max ? (max.amount > 0 ? String(max.amount) : "")
      : String(floorToStep(p.quantity, 0));
  };
  /*
   * A pre-submit reason the exchange would refuse, named with the actual
   * current maximum. Advisory: the Bot and Binance both re-check, and this can
   * only ever discourage an order, never enlarge one.
   */
  const sizingProblem = preSubmitProblem({ state: accountState, side, amount,
    referencePrice: quote?.bid ?? lastPrice, position: selectedPosition });
  const priceHint = relativePriceHint({ limitPrice, quote,
    tickSize: accountState?.rules.priceTick ?? 0 });

  /**
   * Record what this ticket is FOR, the moment anything is staged into it.
   *
   * `arm` wraps every setter that stages instrument-specific state, so the
   * submit guard always has an identity to compare against.
   */
  const arm = <T,>(set: (value: T) => void) => (value: T) => {
    setArmedSymbol(symbol); setArmedAccountId(accountId); setDisarmedFrom(null); set(value);
  };

  /*
   * OD-7: the SELL tab preselects instead of clearing. One open position
   * here: that one, its whole quantity. Several: none, and the operator
   * must choose. None: a wallet sell, as before.
   */
  const chooseSell = () => {
    setSide("SELL"); setWalletSell(false);
    const only = sellTabPosition(activePositions);
    if (only) { arm(setPositionId)(only.id); setAmount(wholeAmountOf(only)); setWholePosition(true); }
    else { setPositionId(""); setWholePosition(false); }
  };
  const chooseBuy = () => { setSide("BUY"); setPositionId(""); setWalletSell(false); setWholePosition(false); };

  /* R22-02: the chart's side, once per request; a SELL waits for the read that lists this account's positions. */
  const appliedSide = useRef<number | null>(null);
  useEffect(() => {
    if (!requestedSide || appliedSide.current === requestedSide.seq) return;
    if (requestedSide.side === "SELL" && !state) { setSide("SELL"); return; }
    appliedSide.current = requestedSide.seq;
    if (requestedSide.side === "SELL") chooseSell(); else chooseBuy();
    onSideUsed?.(requestedSide.seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedSide, state]);

  /**
   * The last gate, and deliberately not the only one.
   *
   * The reset effect above is what normally prevents a stale ticket; this
   * catches the same condition from the same rules module without depending on
   * an effect having fired.
   */
  const staleTicket = ticketSubmitBlocker({
    armedSymbol, currentSymbol: symbol, armedAccountId, currentAccountId: accountId,
    positionId, side, selectablePositions: activePositions,
  });

  const valid = !!account && account.testnet && Number(amount) > 0 &&
    (orderType === "MARKET" || Number(limitPrice) > 0)
    && !shariahBlocksBuy
    && !haltBlocksBuy
    && staleTicket === null
    && sizingProblem === null
    && sellRequirement === null;
  // The Bot's dry run is not the Platform's PAPER deployment mode; never call it PAPER.
  const mode = account ? (state?.dryRun ? "DRY RUN (simulated)" : "TESTNET SANDBOX") : "SANDBOX ONLY";
  const accountLabel = (id: string): string => {
    const found = state?.accounts.find((item) => item.id === id);
    return found ? ` · ${found.name} (${found.mode})` : "";
  };
  /**
   * The exact order the primary button will put up for confirmation, or null
   * while the ticket is still empty — a summary reading "— USDT SOLUSDT
   * MARKET" states nothing and only makes the disabled button taller.
   */
  const orderSummary = amount.trim() === "" ? null
    : `${amount} ${amountUnit} ${displayTicker(symbol)}${
      orderType === "LIMIT" ? ` @ ${limitPrice || "—"} LIMIT` : " MARKET"}`;

  /*
   * OD-7: the whole selected position goes as `positionFull: true` (the Bot
   * sells exactly what remains of it), but only to a Bot that advertises it;
   * otherwise the floored quantity, today's shape. A typed or partial amount
   * is always a quantity.
   */
  const sendPositionFull = side === "SELL" && selectedPosition !== null && wholePosition
    && (botCapabilities?.includes("manualPositionFull.v1") ?? false);
  const commandBody = (selected: ManualAccount, requestId: string, credential?: BotCredential) => ({ requestId, accountId: selected.id,
    symbol, side, orderType,
    ...(side === "BUY" ? { quoteQuantity: n(amount) } : sendPositionFull ? { positionFull: true } : { baseQuantity: n(amount) }),
    ...(orderType === "LIMIT" ? { limitPrice: n(limitPrice) } : {}),
    ...(side === "BUY" && n(tp) !== undefined ? { takeProfitPrice: n(tp) } : {}),
    ...(side === "BUY" && n(sl) !== undefined ? { stopLossPrice: n(sl) } : {}),
    ...(side === "SELL" && positionId ? { positionId } : {}),
    ...(credential ? { credential } : {}) });

  /*
   * One order, one request id (F7): the id is minted once per staged order and
   * reused for every attempt at it, including the retry after a step-up.
   */
  const placeOrder = async (credential?: BotCredential): Promise<"sent" | "step_up" | "failed"> => {
    if (!account) return "failed";
    // Also here, for the retry from the step-up dialog: never send a ticket staged for something else.
    if (staleTicket) { setError(said(staleTicket)); setConfirming(false); return "failed"; }
    const requestId = orderRequestId ?? newRequestId();
    if (!orderRequestId) setOrderRequestId(requestId);
    setPending(true); setError(null); setNotice(null);
    try { await api.submitManualOrder(commandBody(account, requestId, credential)); setConfirming(false); setOrderRequestId(null); setAmount("");
      setTp(""); setSl(""); setLimitPrice(""); setPositionId(""); setWalletSell(false); setWholePosition(false);
      setMainnetConfirmed(false); setArmedSymbol(null); setArmedAccountId(null);
      setNotice("Order accepted by the execution bot.");
      await refresh(); setTab("orders");
      return "sent"; }
    catch (e) {
      // A BUY the server wants confirmed: the step-up dialog asks (never a SELL).
      if (e instanceof ApiError && e.code !== null && STEP_UP_REFUSALS.has(e.code) && side === "BUY") {
        lastStepUpRefusal.current = e;
        return "step_up";
      }
      // B-OD7: the Bot refuses to sell more than the position holds.
      if (e instanceof ApiError && e.code === "sell_exceeds_position") {
        setError(said("That is more than this position still holds, so nothing was sold. Choose 100% to sell "
          + "what remains of it, or refresh: part of it may already have been sold."));
        return "failed";
      }
      setError(describeAction(e, "place the order"));
      return "failed";
    }
    finally { setPending(false); }
  };
  const lastStepUpRefusal = useRef<ApiError | null>(null);

  const submit = async () => {
    if (!account || pending) return;
    // Belt and braces: `valid` already covers this, but submit is the last
    // place an order can still be stopped, and it must not depend on the
    // button's disabled state having been recomputed.
    if (staleTicket) { setError(said(staleTicket)); setConfirming(false); return; }
    if (await placeOrder() === "step_up") { setConfirming(false); setStepUpOpen(true); }
  };

  /** The step-up dialog's confirm: the same order, the same id, with the credential. */
  const confirmWithCredential = async (credential: BotCredential): Promise<DialogResult> => {
    const outcome = await placeOrder(credential);
    if (outcome !== "step_up") return { close: true };
    const refusal = lastStepUpRefusal.current;
    return { close: false, error: refusal?.detail ?? "That could not be confirmed.",
      ...(refusal?.method ? { method: refusal.method } : {}) };
  };

  /*
   * OD-7 deep link: once the state read lists the named position on this
   * chart's symbol, preselect it on the SELL tab. If the read shows it is not
   * open (or not this symbol's), say so and do nothing else.
   */
  const appliedSell = useRef<string | null>(null);
  useEffect(() => {
    if (!initialSell || !state) return;
    const key = `${initialSell.accountId ?? ""}:${initialSell.positionId}`;
    if (appliedSell.current === key) return; // once per link, whatever the parent does with the prop
    const found = state.positions.find((p) => p.id === initialSell.positionId);
    if (found && found.status === "active" && !sameSymbol(found.pair, symbol)) return; // the chart is still switching
    appliedSell.current = key;
    onInitialSellUsed?.();
    const accountMatches = !initialSell.accountId || found?.exchangeAccountId === initialSell.accountId;
    const sandbox = state.accounts.find((a) => a.id === found?.exchangeAccountId)?.testnet === true;
    if (!found || found.status !== "active" || !accountMatches || !sandbox) {
      setSellTargetNotice("That position is no longer open. Nothing was selected.");
      return;
    }
    setSellTargetNotice(null);
    setAccountId(found.exchangeAccountId);
    setSide("SELL"); setWalletSell(false);
    setArmedSymbol(symbol); setArmedAccountId(found.exchangeAccountId); setDisarmedFrom(null);
    setPositionId(found.id); setAmount(String(found.quantity)); setWholePosition(true);
    // The amount is re-floored against the account's lot step once it is read (below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSell, state, symbol]);

  /* Re-floor a whole-position amount once the account's balance and lot step are known. */
  useEffect(() => {
    if (!wholePosition || !selectedPosition || !accountState) return;
    const whole = wholeAmountOf(selectedPosition);
    if (whole !== amount) setAmount(whole);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wholePosition, selectedPosition?.id, accountState]);

  const cancel = async (id: string) => {
    const order = state?.orders.find((o) => o.id === id);
    const selected = state?.accounts.find((a) => a.id === order?.exchangeAccountId);
    if (!selected || pending) return;
    if (!selected.testnet) { setError(said("Production order mutation is unavailable in this campaign.")); return; }
    const key = `cancel:${id}`; const requestId = actionRequestIds[key] ?? newRequestId();
    if (!actionRequestIds[key]) setActionRequestIds((old) => ({ ...old, [key]: requestId }));
    setPending(true); setError(null); setNotice(null);
    try { await api.cancelManualOrder(id, { requestId });
      setActionRequestIds((old) => { const next = { ...old }; delete next[key]; return next; });
      setNotice("Limit cancellation confirmed by the execution bot."); await refresh(); }
    catch (e) { setError(describeAction(e, "cancel the order")); } finally { setPending(false); }
  };

  const protection = async (position: ManualPosition, remove = false) => {
    const selected = state?.accounts.find((a) => a.id === position.exchangeAccountId);
    if (!selected || pending) return;
    if (!selected.testnet) { setError(said("Production order mutation is unavailable in this campaign.")); return; }
    const key = `protection:${position.id}:${remove ? "remove" : "edit"}`;
    const requestId = actionRequestIds[key] ?? newRequestId();
    if (!actionRequestIds[key]) setActionRequestIds((old) => ({ ...old, [key]: requestId }));
    const values = edit[position.id] ?? { tp: position.manualTpPrice?.toString() ?? "",
      sl: position.manualSlPrice?.toString() ?? "" };
    setPending(true); setError(null); setNotice(null);
    try { await api.updateManualProtection(position.id, { requestId,
      takeProfitPrice: remove ? null : n(values.tp) ?? null,
      stopLossPrice: remove ? null : n(values.sl) ?? null });
      setActionRequestIds((old) => { const next = { ...old }; delete next[key]; return next; });
      setNotice(remove ? "TP/SL removed on the server." : "TP/SL updated on the server."); await refresh(); }
    catch (e) { setError(describeAction(e, "change the protective order")); } finally { setPending(false); }
  };

  const orders = useMemo(() => {
    const safeAccountIds = new Set(sandboxAccounts.map((candidate) => candidate.id));
    return state?.orders.filter((order) => safeAccountIds.has(order.exchangeAccountId)) ?? [];
  }, [sandboxAccounts, state]);
  const counts = useMemo(() => Object.fromEntries(
    ORDER_FILTERS.map((f) => [f.id, orders.filter(f.match).length])
  ) as Record<OrderFilter, number>, [orders]);
  const shownOrders = orders.filter(
    ORDER_FILTERS.find((f) => f.id === orderFilter)?.match ?? (() => true));

  /**
   * Why this panel cannot be used right now, in the operator's terms.
   *
   * Three genuinely different situations reached the user as one undifferentiated
   * failure, two of them as raw transport text:
   *
   *   - the install does not offer manual trading at all (a deliberate
   *     configuration, not a fault, and nothing here will change it);
   *   - manual trading is on but the execution Bot did not answer (a fault,
   *     and one an operator can actually act on);
   *   - it answered, and said manual trading is off on ITS side.
   *
   * `raw` keeps the underlying message rather than hiding it — an operator
   * chasing this needs the string — but it is subordinate to a sentence that
   * names the situation and the next step.
   */
  const unavailable = useMemo((): { title: string; detail: string; raw?: string } | null => {
    if (state) {
      if (state.enabled) return null;
      return {
        title: "Manual trading is switched off",
        detail: "The execution bot reports manual order entry as disabled. Charts, alerts and "
          + "the Journal are unaffected.",
      };
    }
    if (!error) return null;
    if (/manual trading is disabled/i.test(error.detail || error.headline)) {
      return {
        title: "Manual trading is not enabled on this install",
        detail: "MANUAL_TRADING_ENABLED is off, so this Platform will not send orders. Nothing "
          + "is wrong with the chart, the alerts or the Journal — this panel is simply not "
          + "part of how this install is configured.",
      };
    }
    return {
      title: "The execution bot could not be reached",
      detail: "Nothing was sent and no order was placed. Check that the bot is running and that "
        + "this Platform points at it, then reopen this panel. Balances and orders shown "
        + "elsewhere may be behind until it answers.",
      raw: error.detail || error.headline,
    };
  }, [state, error]);

  return <aside className="flex h-full w-[90vw] max-w-[340px] shrink-0 flex-col border-l border-border bg-surface md:w-[340px]"
    aria-label="Paper and testnet Crypto Spot trading">
    {/*
      Instrument header. The panel used to open with no statement of which
      symbol it would trade — it follows the chart, but the chart's symbol is
      in a toolbar the panel covers on a narrow window — and with no way to
      close itself except the icon rail on the far side of the screen.
    */}
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
      <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-warn" />
      <span className="truncate text-sm font-semibold text-ink">{displayTicker(symbol)}</span>
      {lastPrice !== null && (
        <span className="tabular text-[11px] text-ink-muted">{fmtPrice(lastPrice)}</span>
      )}
      {onClose && (
        <button onClick={onClose} aria-label="Close the trading panel" title="Close"
          className="ml-auto flex h-6 w-6 items-center justify-center rounded text-ink-faint hover:bg-state-hover hover:text-ink">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M2 2l8 8M10 2l-8 8" />
          </svg>
        </button>
      )}
    </div>
    <div className="flex gap-1 border-b border-border p-2" role="tablist" aria-label="Manual trading">
      {(["ticket", "orders"] as const).map((id) => <button key={id} onClick={() => setTab(id)}
        role="tab" aria-selected={tab === id}
        className={`flex-1 rounded-md px-2 py-1.5 text-sm font-medium transition-colors ${
          tab === id ? "bg-surface-2 text-ink" : "text-ink-muted hover:text-ink"}`}>
        {id === "ticket" ? "Order" : `Orders${orders.length ? ` ${orders.length}` : ""}`}</button>)}
    </div>
    <div role="status" data-testid="sandbox-execution-banner"
      className="border-b border-warn/50 bg-warn/10 px-3 py-2 text-xs leading-4 text-warn">
      <span className="font-semibold">PAPER / TESTNET ONLY</span>
      <span className="block text-ink-muted">Crypto Spot simulation and official sandbox accounts. Production activation is unavailable.</span>
    </div>
    {/*
      An error about the ticket, not about the panel.

      When the panel has never loaded, `unavailable` below owns the whole body
      and says so once. This banner is for the case that matters while trading:
      state is on screen, and an action against it failed.
    */}
    {error && state && <div role="alert" title={error.detail || undefined}
      className="border-b border-down/30 bg-down/10 px-3 py-2 text-xs text-down">{error.headline}</div>}
    {notice && <div role="status" className="border-b border-up/30 bg-up/10 px-3 py-2 text-xs text-up">{notice}</div>}
    {/*
      The panel used to render its error banner AND `Loading manual trading…`
      at the same time, forever: `state` stays null on any failure, and the
      loading line was the else-branch of `state` alone. So a disabled install
      read "manual trading is disabled" over a spinner that never stopped, and
      an unreachable execution bot read "internal server error" over the same.
      Neither told an operator what to do, and both implied work in progress
      that was not happening.

      One state at a time now: loading, or a named unavailable reason, or the
      ticket.
    */}
    {unavailable ? <div className="space-y-1.5 p-4">
      <p role="alert" className="text-sm font-medium text-ink">{unavailable.title}</p>
      <p className="text-xs leading-5 text-ink-muted">{unavailable.detail}</p>
      {/*
        Only when it adds something. The backend now names this failure in the
        same words as the sentence above, so printing both just said it twice.
      */}
      {unavailable.raw && unavailable.raw.toLowerCase() !== unavailable.title.toLowerCase() && (
        <p className="pt-1 text-[11px] leading-4 text-ink-faint">{unavailable.raw}</p>
      )}
    </div>
    : !state ? <div role="status" className="p-4 text-sm text-ink-faint">Loading manual trading…</div>
    : tab === "ticket" ? <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      {/* The safe execution mode remains visible inside the scrollable ticket. */}
      <div className="flex items-center justify-between text-xs"><span className="text-ink-muted">Crypto Spot</span>
        <span className="rounded border border-warn/50 bg-warn/10 px-2 py-0.5 font-semibold text-warn">
          {mode}</span></div>
      {/*
        * The instrument this ticket will trade, stated once and unmissably.
        * The panel sits beside a chart whose symbol changes from several
        * places, so "which instrument am I about to buy" must never be a
        * question the operator answers by looking somewhere else.
        */}
      <div data-testid="manual-ticket-target"
        className="flex items-center justify-between rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1.5">
        <span className="text-[11px] uppercase tracking-wide text-ink-muted">Trading</span>
        <span className="text-sm font-semibold text-ink">{displayTicker(symbol)}</span>
      </div>
      {/*
        * Held on this instrument while another pane is focused.
        *
        * Clicking a different chart in a multi-pane workspace is not a
        * decision to trade a different instrument, so the ticket does not
        * follow focus while anything is staged. Saying so is the whole point:
        * the alternative is an order that quietly points somewhere else.
        */}
      {targetNotice && <p role="status" data-testid="manual-ticket-pinned"
        className="text-xs text-warn">{targetNotice}</p>}
      {disarmedFrom && <p role="status" className="text-xs text-warn">
        Ticket cleared: it was prepared for {disarmedFrom}, and the chart now shows {displayTicker(symbol)}.
      </p>}
      {staleTicket && <p role="alert" className="text-xs text-down">{staleTicket}</p>}
      {sandboxAccounts.length === 0 && <p role="alert" className="text-xs text-warn">
        No paper/testnet Crypto Spot account is available. Production accounts are intentionally hidden.</p>}
      <div>
        <label htmlFor="manual-account" className="mb-1 block text-[11px] font-medium text-ink-muted">Connected account</label>
        <select id="manual-account" value={accountId}
          onChange={(e) => {
            /*
             * The attestation names an account, and the account is what just
             * changed; a chosen position belongs to the old account's ledger.
             * The typed amounts stay — the instrument has not moved.
             */
            const kept = resetForAccountChange({ amount, limitPrice, tp, sl, positionId,
              mainnetConfirmed, orderRequestId, confirming });
            setAccountId(e.target.value);
            setMainnetConfirmed(kept.mainnetConfirmed);
            setPositionId(kept.positionId);
            setConfirming(kept.confirming);
            setArmedAccountId(null);
          }}
          className={`w-full ${FIELD}`}>
          {sandboxAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} · sandbox</option>)}
        </select>
      </div>
      {/*
        * Side selector and decision-time quote in one control.
        *
        * SELL hits the bid, BUY lifts the ask, and the cost of crossing sits
        * between them — so the two prices belong ON the two buttons rather
        * than somewhere else on the page. The numbers come from the live
        * `@bookTicker` stream; when there is no quote the buttons say so
        * instead of showing a price derived from a last trade, which would be
        * a spread that does not exist.
        */}
      <div className="grid grid-cols-[1fr_auto_1fr] gap-px overflow-hidden rounded-md border border-border bg-border"
        role="group" aria-label="Order side">
        <button onClick={chooseSell} aria-pressed={side === "SELL"}
          className={`flex flex-col items-center py-1.5 transition-colors ${side === "SELL"
            ? "bg-down/20 text-down" : "bg-surface text-ink-muted hover:bg-state-hover hover:text-ink"}`}>
          <span className="text-sm font-semibold">SELL</span>
          <span data-testid="manual-bid" className="text-[11px] tabular-nums">
            {quote ? fmtPrice(quote.bid) : "—"}</span>
        </button>
        <div className="flex flex-col items-center justify-center bg-surface px-2 text-ink-muted">
          <span className="text-[10px] uppercase tracking-wide">Spread</span>
          <span data-testid="manual-spread" className="text-[11px] tabular-nums">
            {spread && quote
              ? `${fmtPriceDelta(spread.absolute, quote.ask, false)} · ${spread.bps.toFixed(1)} bps`
              : "—"}</span>
        </div>
        <button onClick={chooseBuy}
          aria-pressed={side === "BUY"}
          className={`flex flex-col items-center py-1.5 transition-colors ${side === "BUY"
            ? "bg-up/20 text-up" : "bg-surface text-ink-muted hover:bg-state-hover hover:text-ink"}`}>
          <span className="text-sm font-semibold">BUY</span>
          <span data-testid="manual-ask" className="text-[11px] tabular-nums">
            {quote ? fmtPrice(quote.ask) : "—"}</span>
        </button>
      </div>
      {!quote && <p className="text-[11px] text-ink-muted">
        No live quote for {displayTicker(symbol)} right now. The last chart close is
        {lastPrice ? ` ${fmtPrice(lastPrice)}` : " unavailable"} — that is a last
        trade, not a bid or an ask.</p>}
      {/* Order type: a tab row on the workstation's own selected chip, over the two types
          this product supports. Nothing here offers an unsupported type. */}
      <div className="flex border-b border-border" role="tablist" aria-label="Order type">
        {ORDER_TYPES.map((t) => <button key={t.id} role="tab" aria-selected={orderType === t.id}
          onClick={() => setOrderType(t.id)}
          className={`tvc-control flex-1 rounded py-1 text-[13px] font-medium ${
            orderType === t.id ? "text-ink" : "text-ink-muted hover:text-ink"}`}>
          {t.label}</button>)}
      </div>
      {sellTargetNotice && <p role="status" data-testid="manual-sell-target-notice" className="text-xs text-warn">
        {sellTargetNotice}</p>}
      {side === "SELL" && activePositions.length > 0 && (
        <div className="space-y-1.5">
          <label htmlFor="manual-position" className="mb-1 block text-[11px] font-medium text-ink-muted">
            Position to sell on {displayTicker(symbol)}
          </label>
          <select id="manual-position" value={positionId} disabled={walletSell}
            onChange={(e) => {
              arm(setPositionId)(e.target.value);
              const p = activePositions.find((x) => x.id === e.target.value);
              if (p) { setAmount(wholeAmountOf(p)); setWholePosition(true); } else { setWholePosition(false); }
            }}
            className={`w-full ${FIELD}`}>
            {(activePositions.length > 1 || positionId === "") && <option value="">Choose a position…</option>}
            {activePositions.map((p) => <option key={p.id} value={p.id}>
              {p.quantity} {base} · entry {p.entryPrice ? fmtPrice(p.entryPrice) : "—"}</option>)}
          </select>
          <label className="flex items-start gap-2 text-[11px] text-ink-muted">
            <input type="checkbox" checked={walletSell} data-testid="manual-wallet-sell"
              onChange={(e) => {
                arm(setWalletSell)(e.target.checked);
                if (e.target.checked) { setPositionId(""); setWholePosition(false); setAmount(""); }
              }} className="mt-0.5" />
            <span>Sell from wallet (not tied to a position)</span>
          </label>
          {walletSell && <p className="text-[11px] text-warn">
            A wallet sell can sell coins that belong to another position or that the Bot does not track.</p>}
          {sellRequirement && <p role="status" data-testid="manual-sell-requirement" className="text-[11px] text-warn">
            {sellRequirement}</p>}
          {dust !== null && <p data-testid="manual-sell-dust" className="text-[11px] text-ink-muted">
            {fmtQty(dust)} {base} below the lot step cannot be sold and stays in the wallet.</p>}
          {partialSellKeepsEntry && <p role="status" data-testid="manual-partial-entry-note" className="text-[11px] text-warn">
            Partial sell: the entry order keeps working.</p>}
        </div>
      )}
      {orderType === "LIMIT" && (
        <div>
          <UnitField id="manual-limit" label="Limit price" unit="USDT" value={limitPrice} onChange={arm(setLimitPrice)}
            invalid={priceInvalid} problem={priceInvalid ? "Enter a limit price above zero." : null} />
          {/*
            * Explanatory only: where the typed price sits relative to the live
            * book, in this symbol's real tick size. It is derived FROM the
            * value the operator entered and never writes back to it, so it
            * cannot change what is submitted.
            */}
          {priceHint && <p data-testid="manual-price-hint" className="mt-1 text-[11px] text-ink-muted">
            {priceHint}</p>}
        </div>
      )}
      {/*
        * What the account actually holds for this pair. `Reserved` is shown
        * beside `Available` so a shortfall caused by a resting order is
        * explicable rather than mysterious.
        */}
      {accountState && <div data-testid="manual-balances"
        className="rounded-md border border-border bg-surface-2/50 px-2.5 py-2 text-[11px] leading-4">
        <div className="mb-1 flex items-center justify-between text-ink-muted">
          <span className="uppercase tracking-wide">Account balances</span>
          {accountState.simulated && <span className="text-warn">testnet</span>}
        </div>
        {[accountState.quote, accountState.base].map((b) => (
          <div key={b.asset} className="flex items-center justify-between tabular-nums text-ink-muted">
            <span className="text-ink">{b.asset}</span>
            <span>Available <span className="text-ink">{fmtQty(b.free)}</span>
              {" · "}Reserved <span className="text-ink">{fmtQty(b.locked)}</span></span>
          </div>
        ))}
        {maximum && maximum.amount > 0 && <p className="mt-1 text-ink-muted">
          Maximum order at current state:{" "}
          <span className="text-ink">{fmtQty(maximum.amount)} {maximum.asset}</span>
        </p>}
      </div>}
      <UnitField id="manual-amount" label={amountLabel} unit={amountUnit} value={amount}
        onChange={(value) => { setWholePosition(false); arm(setAmount)(value); }}
        invalid={amountInvalid} problem={amountInvalid ? `Enter an amount above zero in ${amountUnit}.` : null} />
      {/*
        * Quick fill, from the SAME balance the validation above uses. It only
        * types a number into the field — every check still runs on it, and the
        * value is floored onto the exchange's lot step so "100%" can never ask
        * for more than is free.
        */}
      {maximum && maximum.amount > 0 && sellRequirement === null && (
        <div>
          {side === "SELL" && <p data-testid="manual-quickfill-basis" className="mb-1 text-[11px] text-ink-muted">
            {selectedPosition ? "% of the selected position" : "% of free wallet balance"}</p>}
          <div className="grid grid-cols-7 gap-px overflow-hidden rounded-md border border-border bg-border"
            role="group" aria-label="Quick fill amount">
            {QUICK_FILL_PERCENTS.map((pct) => (
              <button key={pct} type="button" data-testid={`manual-quickfill-${pct}`}
                onClick={() => {
                  arm(setAmount)(quickFillAmount(accountState, side, pct, selectedPosition));
                  setWholePosition(selectedPosition !== null && pct === 100);
                }}
                className="bg-surface py-1 text-[11px] font-medium text-ink-muted transition-colors hover:bg-state-hover hover:text-ink">
                {pct}%
              </button>
            ))}
          </div>
        </div>
      )}
      {sizingProblem && <p role="alert" data-testid="manual-sizing-problem"
        className="text-xs text-down">{sizingProblem}</p>}
      {side === "BUY" && <div className="grid grid-cols-2 gap-2">
        <UnitField id="manual-tp" label="Take profit" unit="USDT" value={tp} onChange={arm(setTp)} placeholder="optional" />
        <UnitField id="manual-sl" label="Stop loss" unit="USDT" value={sl} onChange={arm(setSl)} placeholder="optional" />
      </div>}
      <p className="rounded-md border border-border bg-surface-2/50 px-2.5 py-2 text-[11px] leading-4 text-ink-muted">
        TP/SL here is <span className="text-ink">bot-managed</span>: it activates only after an entry
        fill and is <span className="text-ink">not resting on the exchange</span>. If the bot is
        down, nothing protects the position.</p>
      {/*
        The primary action names the order it is about to put up for review,
        the way the reference does. Nothing is sent from here — the review
        dialog is still the only place an order can be confirmed.
      */}
      {/* THIS Platform's halt: it refuses new exposure here and never reaches
          the bot, whose TP/SL checks carry on. Naming the bot's protection as
          stopped would give the wrong cause and understate real protection. */}
      {halted && (
        <p role="status" data-halt-notice="true"
          className="rounded-md border border-down/30 bg-down/10 px-3 py-2 text-xs text-down">
          Platform halted{halted.reason ? `: ${halted.reason}` : ""}. New exposure is refused
          here.{" "}<span className="text-ink-muted">Closing and cancelling still work. The bot&apos;s
          TP/SL checks continue unless the bot itself is halted (see Trading → Execution Bot).</span>
        </p>
      )}
      {/* The BOT's own report that its TP/SL poller is off (the bot is halted,
          or manual trading is disabled on the bot). Never imply protection
          that nothing enforces. */}
      {(state?.protection.polling === false || state?.tradingHalted === true) && (
        <p role="status" data-protection-notice="true"
          className="rounded-md border border-down/30 bg-down/10 px-3 py-2 text-xs text-down">
          The bot is NOT checking take-profit / stop-loss right now
          {state.tradingHalted ? " (the bot is halted)" : state.enabled === false ? " (manual trading is off on the bot)" : ""}.{" "}
          <span className="text-ink-muted">Levels you set are saved but not enforced.</span>
        </p>
      )}
      <ShariahBuyNotice status={shariah} href={`/shariah?view=screening&symbol=${encodeURIComponent(symbol)}`} />
      <button
        type="button"
        disabled={!valid || pending}
        onClick={() => { arm(setOrderRequestId)(newRequestId()); setConfirming(true); }}
        className={`w-full rounded-md px-3 py-2 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
          side === "BUY" ? "bg-up/20 text-up hover:bg-up/30" : "bg-down/20 text-down hover:bg-down/30"}`}
      >
        Review {side}
        {orderSummary && (
          <span className="mt-0.5 block text-[11px] font-normal tabular opacity-80">{orderSummary}</span>
        )}
      </button>
    </div> : <div className="min-h-0 flex-1 overflow-y-auto">
      {activePositions.map((p) => { const values = edit[p.id] ?? { tp: p.manualTpPrice?.toString() ?? "", sl: p.manualSlPrice?.toString() ?? "" };
        // The bot's protection state, read strictly: only a watched TP/SL is
        // protected; a late fill or an unrecognised state says so loudly.
        const protectionStatus = positionProtection(p, stateReadFailed
          ? UNKNOWN_PROTECTION_CONTEXT : protectionContextFor(state, p));
        return <div key={p.id} data-position-id={p.id} className="space-y-2 border-b border-border bg-surface-2/30 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <strong className="text-ink">{p.pair} · <span className="tabular">{p.quantity}</span></strong>
            <span className="flex flex-wrap items-center justify-end gap-1.5">
              <ProtectionBadge protection={protectionStatus} />
              <StatusBadge status={p.status} />
            </span>
          </div>
          <div className="tabular text-ink-faint">Entry {p.entryPrice ? fmtPrice(p.entryPrice) : "—"}</div>
          <div className="grid grid-cols-2 gap-2">
            <input aria-label="Take profit" placeholder="TP" value={values.tp} inputMode="decimal"
              onChange={(e) => setEdit((old) => ({ ...old, [p.id]: { ...values, tp: e.target.value } }))}
              className="min-w-0 rounded-md border border-control-border bg-transparent px-2 py-1 text-xs tabular text-ink outline-none focus:border-accent" />
            <input aria-label="Stop loss" placeholder="SL" value={values.sl} inputMode="decimal"
              onChange={(e) => setEdit((old) => ({ ...old, [p.id]: { ...values, sl: e.target.value } }))}
              className="min-w-0 rounded-md border border-control-border bg-transparent px-2 py-1 text-xs tabular text-ink outline-none focus:border-accent" />
          </div>
          <div className="flex gap-2"><Button disabled={pending} onClick={() => void protection(p)}>Save TP/SL</Button>
            <Button variant="ghost" disabled={pending} onClick={() => void protection(p, true)}>Remove</Button></div>
        </div>; })}
      {/* Status tabs over the existing order list — the reference's Orders /
          Order history split, over the statuses this product reports. */}
      <div className="sticky top-0 z-10 flex flex-wrap gap-1 border-b border-border bg-surface px-2 py-1.5"
        role="tablist" aria-label="Filter orders by status">
        {ORDER_FILTERS.map((f) => (
          <button key={f.id} role="tab" aria-selected={orderFilter === f.id}
            onClick={() => setOrderFilter(f.id)}
            className={`flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
              orderFilter === f.id ? "bg-surface-2 text-ink" : "text-ink-muted hover:bg-state-hover/60 hover:text-ink"}`}>
            {f.label}
            {counts[f.id] > 0 && <span className="tabular text-ink-faint">{counts[f.id]}</span>}
          </button>
        ))}
      </div>
      {shownOrders.length === 0 ? (
        <p className="px-3 py-8 text-center text-xs text-ink-faint">
          {orders.length === 0 ? "No manual orders yet." : "No orders in this state."}
        </p>
      ) : shownOrders.map((o) => <div key={o.id} className="border-b border-border/60">
        <div className="px-3 py-2 text-xs">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate font-medium text-ink">
              <span className={o.side === "BUY" ? "text-up" : "text-down"}>{o.side}</span>{" "}
              {o.orderType} · {o.symbol}
            </span>
            <StatusBadge status={o.status} />
          </div>
          <div className="mt-1 tabular text-ink-faint">{o.quantityType === "quote" ? `${o.requestedQuoteQty} USDT` : `${o.requestedBaseQty} base`}
            {o.limitPrice ? ` @ ${fmtPrice(o.limitPrice)}` : ""} · filled {o.filledBaseQty}
            {o.averageFillPrice ? ` @ ${fmtPrice(o.averageFillPrice)}` : ""}
            {accountLabel(o.exchangeAccountId)}</div>
          {(() => {
            const cancel = exitCancelLine(o);
            return cancel ? <div data-testid="manual-exit-cancel" className={`mt-1 font-medium ${cancel.danger ? "text-down" : "text-warn"}`}>
              {cancel.text}</div> : null;
          })()}
          {(() => {
            const refusal = toTradeEvent(o).refusal;
            const note = refusal ? null : orderNote(o.error);
            if (note) {
              return <div data-testid="manual-order-note" className={`mt-1 ${note.danger ? "text-down" : "text-warn"}`}>
                <span className="font-semibold">{note.label}</span>{note.detail ? `: ${note.detail}` : ""}</div>;
            }
            if (!refusal) return o.error ? <div className="mt-1 text-down">{o.error}</div> : null;
            return <div className="mt-1 flex flex-wrap items-baseline gap-1.5">
              <span data-testid="manual-refusal-class"
                className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${REFUSAL_TONE[refusal.class]}`}>
                {refusal.label}
              </span>
              <span className="text-down">{refusal.detail}</span>
            </div>;
          })()}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button onClick={() => setTimelineOrderId((current) => current === o.id ? null : o.id)}
              aria-expanded={timelineOrderId === o.id}>
              {timelineOrderId === o.id ? "Hide timeline" : "Timeline"}
            </Button>
            {o.orderType === "LIMIT" && ["requested", "submitted", "open", "partially_filled"].includes(o.status) &&
              <Button variant="danger" disabled={pending} onClick={() => void cancel(o.id)}>Cancel limit</Button>}
          </div>
        </div>
        {timelineOrderId === o.id && <TradeOrderTimeline kind="manual-order" id={o.id} />}
      </div>)}
    </div>}
    <Modal title="Confirm manual Spot order" open={confirming} onClose={() => !pending && setConfirming(false)} footer={<>
      <Button onClick={() => setConfirming(false)} disabled={pending}>Back</Button>
      <Button variant={side === "BUY" ? "primary" : "danger"} onClick={() => void submit()}
        disabled={pending || !account?.testnet}>{pending ? "Submitting…" : `Confirm ${side}`}</Button></>}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-ink-muted">Account</dt><dd>{account?.name ?? "—"}</dd><dt className="text-ink-muted">Mode</dt><dd>{mode}</dd>
        <dt className="text-ink-muted">Symbol</dt><dd>{displayTicker(symbol)}</dd><dt className="text-ink-muted">Side / type</dt><dd>{side} · {orderType}</dd>
        <dt className="text-ink-muted">Amount</dt><dd>{amount} {side === "BUY" ? "USDT quote" : "base"}
          {sendPositionFull ? " (the whole selected position)" : ""}</dd>
        {side === "SELL" && <><dt className="text-ink-muted">Sells</dt><dd>{selectedPosition
          ? "The selected position" : "From the wallet (not tied to a position)"}</dd></>}
        {orderType === "LIMIT" && <><dt className="text-ink-muted">Limit price</dt><dd>{limitPrice}</dd></>}
        <dt className="text-ink-muted">TP / SL</dt><dd>{tp || "none"} / {sl || "none"}</dd>
        <dt className="text-ink-muted">Protection</dt><dd>{side === "BUY" && (tp || sl)
          ? "bot-managed · not exchange-resting" : "none"}</dd>
      </dl>
    </Modal>
    {/* OD-2/OD-7: a manual BUY opens new exposure, so the server may ask for the code (a recent one suffices). */}
    <StepUpDialog open={stepUpOpen} title="Confirm this BUY" confirmLabel="Confirm BUY" tier="grant" autoSubmit
      initialMethod={lastStepUpRefusal.current?.method ?? null}
      onCancel={() => setStepUpOpen(false)} onConfirm={confirmWithCredential}
      intro={<p>A manual BUY opens new exposure, so it is confirmed with the code from your authenticator app.
        {orderSummary ? ` ${orderSummary}.` : ""}</p>} />
  </aside>;
}
