"use client";
import { AccountPage } from "@/components/AccountPage";
import { BotView } from "@/components/bot/BotView";

/** OWNER17 ACCT-C: every signed-in account's own page (its own rows only, enforced by the backend and the Bot). */
export default function BotPage() {
  return <AccountPage title="Execution Bot" width="narrow"><BotView view="overview" /></AccountPage>;
}
