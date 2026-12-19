"use client";
import { Component, type ReactNode } from "react";

/**
 * R20-01: a display error inside ONE chart pane stays in that pane.
 *
 * Before this the only boundary was the route's (`app/error.tsx`): an
 * overlay the chart library refused unmounted the whole chart page, and
 * "Back to the chart" reopened the same saved studies and patterns, so the
 * same error came straight back (owner crash recording, 2026-12-18). Here the
 * pane shows what failed, the header, navigation and other panes stay up,
 * and the user can retry or retry with the pattern overlays switched off.
 * Nothing saved is cleared: the layout, studies and drawings are untouched.
 */
export class PaneErrorBoundary extends Component<{
  children: ReactNode;
  /** A change (symbol, interval) clears the error and tries again. */
  resetKey: string;
  /** Offered only while a pattern study is on in this pane. */
  onDisablePatterns?: () => void;
}, { error: Error | null; resetKey: string }> {
  state = { error: null as Error | null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string }, state: { error: Error | null; resetKey: string },
  ) {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error) {
    // Kept visible for diagnosis; this is not swallowed.
    console.error("[chart pane error]", error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const retry = () => this.setState({ error: null });
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <p className="text-sm font-medium text-ink">This chart could not be drawn.</p>
        <p className="max-w-md text-xs text-ink-muted">
          A display problem in this pane only — nothing was sent to your bot and your saved
          layout, studies and drawings are unchanged.
        </p>
        <details className="w-full max-w-md text-left text-xs text-ink-muted">
          <summary className="cursor-pointer text-center">Details</summary>
          <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-2 px-3 py-2">
            {error.message || "Unknown error"}
          </pre>
        </details>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button type="button" onClick={retry}
            className="tvc-control rounded-md border border-border bg-surface-2 px-3 py-1 text-xs text-ink">
            Try again
          </button>
          {this.props.onDisablePatterns && (
            <button type="button"
              onClick={() => { this.props.onDisablePatterns?.(); retry(); }}
              className="tvc-control rounded-md border border-border bg-surface-2 px-3 py-1 text-xs text-ink">
              Turn off pattern overlays and try again
            </button>
          )}
        </div>
      </div>
    );
  }
}
