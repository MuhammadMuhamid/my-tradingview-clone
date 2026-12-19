"use client";
import { AccountPage } from "@/components/AccountPage";
import { BotView } from "@/components/bot/BotView";

/** R20-06: Execution Bot → Bots, the account's own bots and their trades. */
export default function BotsPage() {
  return <AccountPage title="Execution Bot" width="narrow"><BotView view="bots" /></AccountPage>;
}
