/**
 * R25 Shariah/safety audit L-1: the operator halt and entries pause for the
 * sandbox execution routes (X3A spot, X3B derivatives, X4 equities, X5
 * traditional).
 *
 * Those four routes are paper/testnet/demo only and off by default. They
 * gated Shariah but never read the halt, so while "Halt all trading" was on
 * they could still open a position. This is the same refusal the manual
 * ticket (`manualTrading.ts` `assertNotHalted`) and the deployment test-signal
 * apply, for the same intents. Both of these refuse:
 *
 *  - the installation halt or entries pause, and
 *  - the acting account's own automation halt or entries pause. These routes
 *    carry a durable deployment identity, so they are automation intents.
 *
 * Only an OPENING intent is refused. A close, a reduce or a cover is never
 * refused here, exactly as everywhere else: an operator must always be able
 * to get out.
 */
import { ManualBotError } from "../manualTrading/client";
import * as liveSafety from "../repositories/liveSafety";

export interface ExecutionControls {
  limits: { tradingHalted: boolean; haltedReason: string | null;
    entriesPaused?: boolean; entriesPausedReason?: string | null };
  account: { halted: boolean; haltedReason: string | null;
    entriesPaused: boolean; entriesPausedReason: string | null };
}

/** Production: the installation row and the account's own switches, in one read. */
export const readExecutionControls = (account: string): Promise<ExecutionControls> =>
  liveSafety.getRiskLimitsForAccount(account);

export async function assertOpeningNotHalted(input: {
  opening: boolean;
  account: string;
  read?: (account: string) => Promise<ExecutionControls>;
}): Promise<void> {
  if (!input.opening) return;
  const { limits, account } = await (input.read ?? readExecutionControls)(input.account);
  const exit = " Closing or reducing an existing position is still allowed.";
  if (limits.tradingHalted) {
    throw new ManualBotError(
      `trading is halted${limits.haltedReason ? `: ${limits.haltedReason}` : ""}.${exit}`, 409, "trading_halted");
  }
  if (limits.entriesPaused === true) {
    throw new ManualBotError(
      `new entries are paused${limits.entriesPausedReason ? `: ${limits.entriesPausedReason}` : ""}.${exit}`,
      409, "entries_paused");
  }
  if (account.halted) {
    throw new ManualBotError(
      `this account's automations are halted${account.haltedReason ? `: ${account.haltedReason}` : ""}.${exit}`,
      409, "account_halted");
  }
  if (account.entriesPaused) {
    throw new ManualBotError(
      `this account's new entries are paused${account.entriesPausedReason ? `: ${account.entriesPausedReason}` : ""}.${exit}`,
      409, "account_entries_paused");
  }
}
