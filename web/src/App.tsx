import { lazy, Suspense } from 'react';

const Workspace = lazy(() => import('./Workspace'));

export default function App() {
  const enabled = import.meta.env.VITE_STEP0_ENABLED === 'true' ||
    new URLSearchParams(location.search).get('step0') === '1';
  return <main>
    <div className="brand"><img src="/journal.svg" width="32" alt="" /> Activity Logger</div>
    {!enabled ? <section>
      <h1>Shared editor preview</h1>
      <p>Step 0 is off. Use disposable text only in this local experiment.</p>
      <button onClick={() => {
        const url = new URL(location.href);
        url.searchParams.set('step0', '1');
        location.assign(url);
      }}>Enable Step 0</button>
    </section> : <Suspense fallback={<p>Opening stream…</p>}><Workspace /></Suspense>}
  </main>;
}
