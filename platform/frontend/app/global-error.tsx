"use client";
import { useEffect } from "react";

/**
 * The last resort: an error thrown by the root layout itself, which `error.tsx`
 * cannot catch because it renders inside that layout.
 *
 * It replaces the whole document, so it must supply its own `<html>` and
 * `<body>` and cannot use anything from the layout — including the stylesheet.
 * The styles are therefore inline, which is the one place in this application
 * where that is correct rather than lazy.
 */
export default function GlobalError({
  error, reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => { console.error("[root error]", error); }, [error]);

  // The one documented exception to "a colour is a token" (contract §2): this
  // replaces the root layout, so the stylesheet that defines the tokens may be
  // what failed. These literals are the dark tokens' values (bg, ink,
  // ink-muted, surface, line-strong, accent) and change with them.
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#0c0c0c", color: "#ececea",
        fontFamily: "ui-sans-serif, system-ui, -apple-system, sans-serif" }}>
        <div style={{ display: "flex", minHeight: "100vh", flexDirection: "column",
          alignItems: "center", justifyContent: "center", gap: "1rem", padding: "1rem",
          textAlign: "center" }}>
          <h1 style={{ fontSize: "1.125rem", fontWeight: 600, margin: 0 }}>
            Trading Scene could not start
          </h1>
          <p style={{ fontSize: "0.875rem", color: "#aaa6a0", margin: 0, maxWidth: "32rem" }}>
            Something went wrong while the page was loading. It is a display problem in your browser:
            nothing was sent to your bot and no orders were affected. Try again, or reload the page.
          </p>
          {/* UX-01 (U-07): the raw message is for a support request, not the headline. */}
          <details style={{ maxWidth: "32rem", width: "100%", fontSize: "0.75rem", color: "#aaa6a0" }}>
            <summary style={{ cursor: "pointer" }}>Details</summary>
            <pre style={{ overflow: "auto", background: "#151515", whiteSpace: "pre-wrap",
              border: "1px solid #333333", borderRadius: "0.375rem", padding: "0.5rem 0.75rem",
              textAlign: "left", marginTop: "0.5rem" }}>
              {error.message || "Unknown error"}
              {error.digest ? `\n\ndigest: ${error.digest}` : ""}
            </pre>
          </details>
          <button
            onClick={reset}
            style={{ background: "#518cf2", color: "#fff", border: 0, borderRadius: "0.375rem",
              padding: "0.375rem 1rem", fontSize: "0.875rem", fontWeight: 500, cursor: "pointer" }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
