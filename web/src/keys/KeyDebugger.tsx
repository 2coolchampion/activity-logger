import { formatShortcut } from './shortcut';
import { CardClose } from '../canvas/CardClose';
import { componentRef } from '../learn/registry';
import { useState } from 'react';
import type { KeyContext } from '@activity-logger/core/workspace';
import type { Trace } from './context';

export function KeyDebugger({ context, events, close }: {
  context: KeyContext; events: Trace[]; close: () => void;
}) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify({ context, events: events.length,
        consumed: events.filter(e => e.consumed).length, blocked: events.filter(e => e.blocked.length).length }));
      setMessage('Summary copied');
    } catch { setMessage('Clipboard unavailable'); }
  }
  return <aside ref={componentRef('keys.debugger')} className="key-debugger squircle-lg" aria-label="Context & Key Debugger">
    <CardClose panel title="debugger" close={close} />
    <header><h3>Context &amp; Key Debugger</h3></header>
    <div>{Object.entries(context).map(([key, value]) =>
      <code key={key} data-active={!!value}>{key} = {String(value)}</code>)}</div>
    <small>Recent keys · {events.length} / 100</small>
    <ol>{events.map((event, i) => <li key={i}>
      <span><kbd>{formatShortcut(event.chord)}</kbd> {event.action ?? (event.prefix ? 'Prefix' : 'Unbound')}
      <small>{event.consumed ? 'Consumed' : 'Passed through'}</small></span>
      {event.blocked.map((item, j) => <div key={j}>{item.action} blocked by {item.reason}</div>)}
    </li>)}</ol>
    <button onClick={copy}>Copy redacted summary</button> <small>{message}</small>
  </aside>;
}
