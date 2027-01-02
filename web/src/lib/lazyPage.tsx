import { Component, lazy, Suspense, useLayoutEffect, useRef, type ComponentType, type ReactNode } from 'react';

const loads: (() => Promise<unknown>)[] = [];

/**
 * A page in a file of its own, loaded when it is first shown (or by preloadPages, whichever comes first). An `overlay`
 * opens over the page, so what it shows until then does too.
 */
export function lazyPage<K extends string>(load: () => Promise<{ [P in K]: ComponentType }>, name: K, overlay = false): ComponentType {
  loads.push(load);
  const Page = lazy(() => load().then((m) => ({ default: m[name] as ComponentType })));
  return function LazyPage() {
    const waiting = overlay ? <Over><div role="status">Loading…</div></Over> : <div className="boot" />;
    return <PageBoundary overlay={overlay}><Suspense fallback={waiting}><Page /></Suspense></PageBoundary>;
  };
}

/**
 * Fetch the other pages once the first one is up, one at a time. They then open at once, and a tab left open over a
 * deploy already has them: the old build's files are gone from the server by then.
 */
export function preloadPages(): () => void {
  let stopped = false;
  const run = async () => { for (const load of loads) { if (stopped) return; await load().catch(() => {}); } };
  const timer = setTimeout(() => void run(), 3000);
  return () => { stopped = true; clearTimeout(timer); };
}

/**
 * Over the page and modal: it takes the focus and keeps it (it holds one button at most, so Tab has nowhere to go), and
 * gives it back before the dialog it waited for opens, which remembers in turn where the focus was.
 */
function Over({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    (box.current?.querySelector('button') ?? box.current)?.focus();
    return () => before?.focus?.();
  }, []);
  return (
    <div className="modal-root" onKeyDown={(e) => { if (e.key === 'Tab') e.preventDefault(); }}>
      <div className="modal-scrim" onMouseDown={(e) => e.preventDefault()} />
      <div ref={box} tabIndex={-1} className="modal page-wait" role="dialog" aria-modal="true" aria-label="Opening settings">{children}</div>
    </div>
  );
}

const loadFailed = (e: unknown) => /dynamically imported module|importing a module script|preload CSS/i.test(e instanceof Error ? e.message : '');

/** A page file that will not load (Bot HQ was updated, or the connection dropped) gets a way out. Other errors pass through. */
class PageBoundary extends Component<{ children: ReactNode; overlay: boolean }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    if (!loadFailed(this.state.error)) throw this.state.error;
    const failed = (
      <div className="cfg-empty" role="alert">
        This page could not be loaded. Bot HQ may have been updated since you opened it.{' '}
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
    return this.props.overlay ? <Over>{failed}</Over> : failed;
  }
}
