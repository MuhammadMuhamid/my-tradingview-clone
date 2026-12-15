"use client";
/**
 * /optimizers — kept as an alias (RES-01). The leaderboards now live in the
 * Research page's Results tab (`/research?tab=results`); this address renders
 * the same component, inside the page's own shell, so every bookmark and link
 * keeps working.
 */
import { AdminOnlyPage } from "@/components/AdminOnlyPage";
import { PageShell } from "@/components/ui";
import { RecipeLeaderboards } from "@/components/research/RecipeLeaderboards";

/** An ordinary account is told this page is the administrator's; the page is not mounted. */
export default function OptimizersPage() {
  return (
    <AdminOnlyPage title="Recipe leaderboards">
      <PageShell><RecipeLeaderboards embedded /></PageShell>
    </AdminOnlyPage>
  );
}
