"use client";
/**
 * The frame every `/bot` route shares: the Classic-appearance wrapper (the
 * opt-in token override in `app/globals.css`, dark theme only), the page shell
 * and the section's own navigation.
 *
 * One component so the classic preference reaches every Bot route — the
 * overview, a bot's form and the exchange accounts — and nothing outside them.
 */
import Link from "next/link";
import type { ReactNode } from "react";
import { PageHeader, PageShell } from "@/components/ui";
import { LOCAL_TIME_NOTE } from "@/lib/format";
import { useClassicBotAppearance } from "./classicAppearance";

export type BotSection = "overview" | "bots" | "new" | "bot" | "accounts";

/**
 * BOTUNIFY-01: the Execution Bot's own tabs, Overview · Bots · Exchange
 * accounts, drawn with the header's section-tab grammar (`tvc-control`,
 * `aria-pressed`, `aria-current`) so no new primitive is needed. R20-06:
 * "Bots" is its own view, /bot/bots (it was the `/bot#bots` anchor, which
 * left Overview selected), and stays current on a bot's create and edit pages.
 */
export const BOT_TABS: { href: string; label: string; sections: BotSection[] }[] = [
  { href: "/bot", label: "Overview", sections: ["overview"] },
  { href: "/bot/bots", label: "Bots", sections: ["bots", "new", "bot"] },
  { href: "/bot/accounts", label: "Exchange accounts", sections: ["accounts"] },
];

export function BotShell({ section, title, description, actions, leading, children, classic: controlled }: {
  section: BotSection;
  /** The overview owns the toggle and passes its state, so a change shows at once. */
  classic?: boolean;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  leading?: ReactNode;
  children: ReactNode;
}) {
  const [stored] = useClassicBotAppearance();
  const classic = controlled ?? stored;
  return (
    <div data-bot-appearance={classic ? "classic" : undefined} className="min-h-full bg-bg">
      <PageShell width="narrow">
        <header>
          <PageHeader title={title} description={description} actions={actions} leading={leading} />
          <nav aria-label="Execution Bot" className="mt-1 flex flex-wrap items-center justify-between gap-x-4 border-b border-border">
            <div className="flex flex-wrap gap-0.5">
              {BOT_TABS.map((tab) => {
                const current = tab.sections.includes(section);
                return (
                  <Link key={tab.href} href={tab.href} aria-current={current ? "page" : undefined} aria-pressed={current}
                    className="tvc-control flex h-[34px] items-center whitespace-nowrap px-3 text-[14px] text-ink">
                    {tab.label}
                  </Link>
                );
              })}
            </div>
            {/* R20-06: Journal is the Trading header's tab and Operations the System
                menu's; the duplicate links that sat here are gone (owner, 2026-12-18). */}
            <span className="text-xs text-ink-faint">{LOCAL_TIME_NOTE}</span>
          </nav>
        </header>
        {children}
      </PageShell>
    </div>
  );
}
