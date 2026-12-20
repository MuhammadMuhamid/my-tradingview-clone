"use client";
/**
 * The frame every `/bot` route shares: the standard page shell, the page's one
 * heading and the Execution Bot's own tab row. It is an ordinary internal
 * Trading Scene page — the app shell's surfaces and tokens in dark and light,
 * with no appearance of its own.
 */
import Link from "next/link";
import { useEffect, type ReactNode } from "react";
import { PageHeader, PageShell } from "@/components/ui";
import { forget } from "@/lib/browserStorage";
import { LOCAL_TIME_NOTE } from "@/lib/format";

export type BotSection = "overview" | "bots" | "new" | "bot" | "accounts";

/**
 * Owner decision 10 (2026-12-20): the opt-in "Classic Bot colours" scheme is
 * retired. A browser that chose it still holds this one key; it is no longer
 * read, and the Bot pages remove exactly this key — nothing else — on a visit.
 */
export const RETIRED_CLASSIC_APPEARANCE_KEY = "trading-scene-bot-appearance";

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

export function BotShell({ section, title, description, actions, leading, children }: {
  section: BotSection;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  leading?: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => { forget(RETIRED_CLASSIC_APPEARANCE_KEY); }, []);
  // R23 V2: the Trading section's three tabs share one page width (Automations and Journal are wide).
  return (
    <PageShell>
      <header>
        <PageHeader title={title} description={description} actions={actions} leading={leading} />
        <nav aria-label="Execution Bot" className="mt-2 flex flex-wrap items-center justify-between gap-x-4 border-b border-border">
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
  );
}
