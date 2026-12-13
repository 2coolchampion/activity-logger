import { Component, lazy, Suspense, type ReactNode } from 'react';
import type { HybridStore } from '../canvas/hybrid-store';
import type { StickerProps } from '../candy/CandySticker';

export interface AppProps {
  host: string;
  store: HybridStore;
  open: (id: string) => void;
}

// Only these literal imports can produce code, even for a corrupted cached Trait.
export const components = {
  'candy-sticker': () => import('../candy/CandySticker'),
  tool: () => import('./MiniAppHost'),
  checklist: () => import('./Checklist'),
  outline: () => import('./Outline'),
};
const apps = {
  tool: lazy(components.tool),
  checklist: lazy(components.checklist),
  outline: lazy(components.outline),
};

export function resolveApp(traits: readonly string[]) {
  const id = traits.find((name): name is keyof typeof apps => Object.hasOwn(apps, name));
  return id && apps[id];
}

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <small role="status">Component unavailable</small> : this.props.children;
  }
}

export function RegisteredApp({ traits, ...props }: AppProps & { traits: readonly string[] }) {
  const App = resolveApp(traits);
  if (!App) return <small>Unknown Mini-App</small>;
  return <Boundary key={String(props.store.masked)}>
    <Suspense fallback={<small>Loading tool…</small>}><App {...props} /></Suspense>
  </Boundary>;
}

const Sticker = lazy(components['candy-sticker']);
export function RegisteredSticker(props: StickerProps) {
  return <Boundary><Suspense fallback={null}><Sticker {...props} /></Suspense></Boundary>;
}
