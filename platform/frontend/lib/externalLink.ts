/**
 * An outbound link's href, only when it is an absolute http(s) URL.
 *
 * Provider text (news articles, SEC filings, source attributions) reaches the
 * page through the backend, which already keeps only http(s) links. The browser
 * does not rely on that alone: a parser regression or a poisoned cache entry
 * must not turn a headline into a `javascript:` or `data:` link. `undefined`
 * renders an `<a>` without href, i.e. plain text.
 */
export function httpHref(url: string | null | undefined): string | undefined {
  if (typeof url !== "string") return undefined;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}
