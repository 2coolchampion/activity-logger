import CanvasWorkspace from './canvas/CanvasWorkspace';
import LibraryGate from './library/LibraryGate';

export default function App() {
  return (
    <main className="canvas-shell">
      <LibraryGate>{library =>
        <CanvasWorkspace key={library.session} library={library} />
      }</LibraryGate>
    </main>
  );
}
