"use client";
/**
 * /optimizers — kept as an alias (RES-01). The leaderboards now live in the
 * Research page's Results tab (`/research?tab=results`); this address renders
 * the same component, inside the page's own shell, so every bookmark and link
 * keeps working. OWNER17:ACCT-A: they are the installation owner account's
 * Research results; for any other account the server says so, and this page
 * shows that sentence.
 */
import { PageShell } from "@/components/ui";
import { RecipeLeaderboards } from "@/components/research/RecipeLeaderboards";

export default function OptimizersPage() {
  return <PageShell><RecipeLeaderboards embedded explainOwnerOnly /></PageShell>;
}
