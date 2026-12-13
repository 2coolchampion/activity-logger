import { useState, type ReactNode } from 'react';
import { binding, editBinding } from './binding';
import type { AppProps } from './registry';

export function BoundInput({ host, store, open, input, children }: AppProps & {
  input: string;
  children: (value: string, edit: (text: string) => void) => ReactNode;
}) {
  const source = binding(store, host, input);
  const [scratch, setScratch] = useState('');
  function edit(text: string) {
    if (store.masked) return;
    if (source) editBinding(store, host, input, text);
    else setScratch(text);
  }
  const value = source?.body ?? scratch;
  return <div data-mini-app={input}>
    <textarea rows={2} aria-label={input + ' text'} data-canvas-input={input}
      placeholder="Paste an Entity or type a scratch note" readOnly={store.masked}
      value={value} onChange={e => edit(e.target.value)} />
    {source && <button onMouseDown={e => e.preventDefault()} onClick={() => open(source.entityId)}>
      Peek {source.local ? 'copy' : 'source'} · {source.title}
    </button>}
    {children(value, edit)}
  </div>;
}
