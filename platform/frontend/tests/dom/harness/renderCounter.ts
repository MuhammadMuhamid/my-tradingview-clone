/**
 * Count how many times named function components actually RENDERED.
 *
 * R26 E-14. Installed as React's devtools hook, so it must be imported before
 * anything that loads `react-dom` (first import of the test file). On each
 * commit the fiber tree is walked; a function component re-rendered in that
 * commit iff its hooks list (`memoizedState`) is a new object — a bailed-out
 * fiber is cloned with its old hooks list. Test-only; the product is untouched.
 */
type Fiber = {
  type?: { name?: string; displayName?: string } | string | null;
  child: Fiber | null; sibling: Fiber | null; memoizedState: unknown;
};

const seen = new WeakSet<object>();
const counts = new Map<string, number>();
const watched = new Set<string>();

function walk(fiber: Fiber | null): void {
  while (fiber) {
    const type = fiber.type;
    const name = typeof type === "function" ? (type as { name?: string }).name : undefined;
    if (name && watched.has(name)) {
      const state = fiber.memoizedState;
      if (state && typeof state === "object" && !seen.has(state)) {
        seen.add(state);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    walk(fiber.child);
    fiber = fiber.sibling;
  }
}

(globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true,
  renderers: new Map(),
  inject: () => 1,
  checkDCE: () => undefined,
  onScheduleFiberRoot: () => undefined,
  onCommitFiberRoot: (_id: number, root: { current: Fiber }) => { if (watched.size) walk(root.current); },
  onCommitFiberUnmount: () => undefined,
  onPostCommitFiberRoot: () => undefined,
};

export function watchRenders(...names: string[]): void { for (const name of names) watched.add(name); }
export function renderCounts(): Record<string, number> { return Object.fromEntries(counts); }
export function resetRenderCounts(): void { counts.clear(); }
