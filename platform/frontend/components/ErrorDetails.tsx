/**
 * The cause of a failure, exactly as it arrived, behind a "Details" disclosure.
 *
 * Fable §12.4: an error is a visible sentence (what happened, what to do) and
 * the technical text sits behind "Details" — never only in a hover title,
 * which a phone, a keyboard and a screen reader cannot reach. The sentence is
 * the caller's (`lib/errorCopy`, `lib/accountCopy`); this is the second half.
 *
 * Nothing is drawn when there is no cause, or when the cause is already the
 * sentence on the page: "Details" that repeats the headline is noise.
 */
export function ErrorDetails({ detail, shown = "" }: {
  /** The cause verbatim (`FailureCopy.detail`). */
  detail: string | null | undefined;
  /** The sentence already on the page, so the same words are not offered twice. */
  shown?: string;
}) {
  const raw = String(detail ?? "").trim();
  const plain = (text: string) => text.trim().replace(/[.!?]+$/, "").toLowerCase();
  if (!raw || plain(shown).endsWith(plain(raw))) return null;
  return (
    <details className="mt-1 text-[12px] opacity-90">
      <summary className="cursor-pointer select-none">Details</summary>
      <p className="mt-1 whitespace-pre-wrap break-words">{raw}</p>
    </details>
  );
}
