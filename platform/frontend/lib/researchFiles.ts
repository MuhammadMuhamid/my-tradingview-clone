/**
 * OWNER17:SHARE-01 — the research-file routes (`backend/src/api/routes/researchFiles.ts`):
 * export this account's own scripts, configs and results; preview and adopt
 * a file another account shared; this account's imported results.
 */

export type ResearchItemKind = "pine_script" | "strategy_config" | "backtest_result" | "search_result" | "stress_result" | "recipe_result";
export type ResearchCategory = "new" | "identical" | "conflict" | "incompatible" | "invalid";

export interface ExportableEntry { id: string; title: string; detail: string | null; at: string | null }
export type ExportableGroup = "pineScripts" | "configs" | "backtests" | "searches" | "stress" | "recipes" | "imported";
export type Exportable = Record<ExportableGroup, ExportableEntry[]>;

export interface FirstSource { label: string; exportId: string | null; exportedAt: string | null }
export interface ItemProvenance { exportedBy: string; origin: "created" | "imported"; originalSource: FirstSource | null }

export interface ResearchPreviewItem {
  index: number;
  digest: string;
  kind: ResearchItemKind | null;
  title: string;
  category: ResearchCategory;
  reasons: string[];
  inBulk: boolean;
  adoptAs: string | null;
  provenance: ItemProvenance | null;
  summary: Record<string, unknown> | null;
}
export interface ResearchPreview {
  format: string;
  exportId: string;
  exportedAt: string;
  sourceLabel: string;
  itemCount: number;
  counts: Record<ResearchCategory, number>;
  items: ResearchPreviewItem[];
}
export interface ResearchAdoptResult {
  exportId: string;
  adopted: { index: number; digest: string; kind: ResearchItemKind; name: string }[];
  skipped: { index: number; digest: string; category: ResearchCategory; reason: string }[];
}
export interface ImportedResult {
  id: string;
  kind: "backtest" | "search" | "stress" | "recipe";
  title: string;
  summary: Record<string, unknown>;
  source: { label: string; exportedBy: string | null; exportedAt: string | null; originalSource: FirstSource | null };
  importedAt: string;
  reproducedHere: false;
  /** SHARE-02: this account's own backtest started from these settings — independently reproduced here. */
  reproduction?: { backtestId: string; status: string; metrics: Record<string, unknown> | null } | null;
  /** SHARE-02, backtest results: the ordinary own run "Reproduce here" prefills, or why it cannot. */
  reproduce?: { request: Record<string, unknown> | null; reason: string | null } | null;
}

/** The server's limit for one file (`MAX_FILE_BYTES`), measured as compact JSON — what is sent. */
export const MAX_RESEARCH_FILE_BYTES = 8 * 1024 * 1024;
/** A loose guard on the file as saved: a downloaded export is indented, so it is larger on disk than what is sent. */
export const MAX_RESEARCH_FILE_DISK_BYTES = 32 * 1024 * 1024;

/**
 * Review M2: reads a chosen file the way the server will measure it. A file
 * this product exported (pretty-printed on disk) is judged by its compact size
 * after parsing, so every export that fit is importable again.
 */
export function readResearchFileText(text: string, diskBytes: number): { document: unknown } | { problem: string } {
  if (diskBytes > MAX_RESEARCH_FILE_DISK_BYTES) return { problem: "This file is larger than 32 MB; a research file never is." };
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { problem: "This is not a research file (it is not JSON)." };
  }
  if (new TextEncoder().encode(JSON.stringify(document)).length > MAX_RESEARCH_FILE_BYTES) {
    return { problem: "This file holds more than 8 MB of research, the most one import can take. Ask for it in smaller selections." };
  }
  return { document };
}

export const RESEARCH_CATEGORY_LABEL: Record<ResearchCategory, string> = {
  new: "New for you",
  identical: "Same as yours",
  conflict: "Differs from yours",
  incompatible: "Cannot be used here",
  invalid: "Not valid",
};

export const RESEARCH_KIND_LABEL: Record<ResearchItemKind, string> = {
  pine_script: "Pine script",
  strategy_config: "Saved config",
  backtest_result: "Backtest result",
  search_result: "Search result",
  stress_result: "Stress result",
  recipe_result: "Recipe result",
};

export const EXPORTABLE_GROUP_LABEL: Record<ExportableGroup, string> = {
  pineScripts: "Pine scripts",
  configs: "Saved configs",
  backtests: "Finished backtests",
  searches: "Finished searches",
  stress: "Finished Stress analyses",
  recipes: "Finished recipe runs (your own results)",
  imported: "Imported results",
};

export class ResearchFileRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ResearchFileRequestError";
  }
}

async function req<T>(path: string, init?: RequestInit, onResponse?: (res: Response) => void): Promise<T> {
  const hasBody = init?.body !== undefined && init.body !== null;
  const res = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  if (!res.ok) {
    let msg = res.status === 413 ? "This file is larger than 8 MB, the most one import can take." : `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) msg = body.error;
    } catch { /* keep the status words */ }
    throw new ResearchFileRequestError(msg, res.status);
  }
  onResponse?.(res);
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const researchFilesApi = {
  exportable: () => req<Exportable>("/api/research-files/items"),
  /** The file, and what the server left out of it (credential-named settings), in words. */
  exportFile: async (select: "all" | Partial<Record<ExportableGroup, string[]>>, includeOutput: boolean, label: string) => {
    let notes: string | null = null;
    const doc = await req<{ exportedAt: string; itemCount: number }>("/api/research-files/export", {
      method: "POST", body: JSON.stringify({ select, includeOutput, label: label.trim() || undefined }),
    }, (res) => { const h = res.headers.get("x-research-file-notes"); notes = h ? decodeURIComponent(h) : null; });
    return { doc, notes: notes as string | null };
  },
  preview: (document: unknown) =>
    req<ResearchPreview>("/api/research-files/preview", { method: "POST", body: JSON.stringify(document) }),
  adopt: (document: unknown, select: "all" | readonly string[], copy: readonly string[]) =>
    req<ResearchAdoptResult>("/api/research-files/adopt", { method: "POST", body: JSON.stringify({ document, select, copy }) }),
  imported: () => req<{ results: ImportedResult[] }>("/api/research-files/imported"),
  /** SHARE-02: link this account's own backtest it started from an imported result. */
  linkReproduction: (id: string, backtestId: string) =>
    req<{ linked: true }>(`/api/research-files/imported/${encodeURIComponent(id)}/reproduction`, { method: "POST", body: JSON.stringify({ backtestId }) }),
  deleteImported: (id: string) => req<void>(`/api/research-files/imported/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

/** A figure from an imported summary, as text: the source's number or "—". */
export function summaryFigure(summary: Record<string, unknown>, path: readonly string[], suffix = ""): string {
  let v: unknown = summary;
  for (const k of path) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  return typeof v === "number" && Number.isFinite(v) ? `${Math.round(v * 100) / 100}${suffix}` : "—";
}
