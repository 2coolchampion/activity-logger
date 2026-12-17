import CanvasWorkspace from './canvas/CanvasWorkspace';
import LibraryGate from './library/LibraryGate';

export default function App() {
  return (
    <main className="canvas-shell">
      <div className="brand">
        <img src="/journal.svg" width="32" alt="" /> Activity Logger
      </div>
      <LibraryGate>{library =>
        <CanvasWorkspace key={library.session} library={library} />
      }</LibraryGate>
    </main>
  );
}
