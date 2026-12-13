import { lazy, Suspense } from 'react';

const CanvasWorkspace = lazy(() => import('./canvas/CanvasWorkspace'));
const TextWorkspace = lazy(() => import('./TextWorkspace'));
const SyncWorkspace = lazy(() => import('./SyncWorkspace'));
const ViewPreviewPanel = lazy(() => import('./views/ViewPreviewPanel'));
const Workspace = lazy(() => import('./Workspace'));

export default function App() {
  const query = new URLSearchParams(location.search);
  const enabled = import.meta.env.VITE_STEP0_ENABLED === 'true' || query.get('step0') === '1';
  return (
    <main className={query.get('canvas') === '1' ? 'canvas-shell' : undefined}>
      <div className="brand">
        <img src="/journal.svg" width="32" alt="" /> Activity Logger
      </div>
      {query.get('canvas') === '1' ? (
        <Suspense fallback={<p>Opening canvas…</p>}>
          <CanvasWorkspace />
        </Suspense>
      ) : query.get('text') === '1' ? (
        <Suspense fallback={<p>Opening text…</p>}>
          <TextWorkspace />
        </Suspense>
      ) : query.get('sync') === '1' ? (
        <Suspense fallback={<p>Opening graph…</p>}>
          <SyncWorkspace />
        </Suspense>
      ) : query.get('views') === '1' ? (
        <Suspense fallback={<p>Opening views…</p>}>
          <ViewPreviewPanel />
        </Suspense>
      ) : !enabled ? (
        <section>
          <h1>Shared editor preview</h1>
          <p>Step 0 is off. Use disposable text only in this local experiment.</p>
          <button
            onClick={() => {
              const url = new URL(location.href);
              url.searchParams.set('step0', '1');
              location.assign(url);
            }}
          >
            Enable Step 0
          </button>
        </section>
      ) : (
        <Suspense fallback={<p>Opening stream…</p>}>
          <Workspace />
        </Suspense>
      )}
    </main>
  );
}
