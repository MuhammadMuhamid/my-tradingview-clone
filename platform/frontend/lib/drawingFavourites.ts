/**
 * R23 S3: drawing-tool favourites, ONE list for the rail and the function search.
 *
 * The rail's star and the palette's star used to write two different keys, so
 * a tool starred in "Search tool or function" never reached the rail's
 * favourites bar and vice versa. Both now read and write this list. It lives
 * under a `tv.` key, which `lib/accountStorage` keeps per account (another
 * account signing in on this device never sees it); it is a preference, not
 * chart data, so it is not synced with layouts. A change is announced on
 * `window` so an open rail and an open palette agree at once.
 */
export const DRAWING_FAVOURITES_KEY = "tv.drawing-tools.favourites.v1";
export const DRAWING_FAVOURITES_EVENT = "ts:drawing-favourites";

export function readDrawingFavourites(known?: ReadonlySet<string>): string[] {
  try {
    const raw = window.localStorage.getItem(DRAWING_FAVOURITES_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && (!known || known.has(v))) : [];
  } catch { return []; }
}

export function writeDrawingFavourites(next: readonly string[]): void {
  try { window.localStorage.setItem(DRAWING_FAVOURITES_KEY, JSON.stringify(next)); }
  catch { /* private window: the list still works for this visit */ }
  try { window.dispatchEvent(new window.CustomEvent(DRAWING_FAVOURITES_EVENT, { detail: [...next] })); }
  catch { /* an environment without CustomEvent: the writer still updates itself */ }
}

export function toggleDrawingFavourite(tool: string): string[] {
  const current = readDrawingFavourites();
  const next = current.includes(tool) ? current.filter((t) => t !== tool) : [...current, tool];
  writeDrawingFavourites(next);
  return next;
}
