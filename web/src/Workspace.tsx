import { useImperativeHandle, useRef, useState, type Ref } from 'react';
import { inspect, useStep0Stream } from './useStep0Stream';

const titles = { primary: 'Primary View', secondary: 'Second View · Transclusion', peek: 'Floating Peek' };

type FocusHandle = { focus(): void };

function Editor({ id, close, ref }: { id: keyof typeof titles; close?: () => void; ref?: Ref<FocusHandle> }) {
  const { host, editor, info, status } = useStep0Stream(id === 'peek');
  useImperativeHandle(ref, () => ({ focus: () => editor.current?.focus() }), [editor]);
  const { anchor, head, text, queued } = info;
  const unicode = (n: number) => Array.from(text.slice(0, n)).length;
  const ready = status === 'Connected';
  const selected = ready && anchor !== head;
  return <section className={id} data-testid={'editor-' + id} aria-label={titles[id]}
    onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) close?.(); }}>
    <header>
      <h2>{titles[id]}</h2>
      {close && <button onClick={close} aria-label="Close Peek">Close ×</button>}
    </header>
    <div className="actions" onMouseDown={e => e.preventDefault()}>
      <button disabled={!ready} data-testid={'undo-' + id} onClick={() => editor.current?.undo()}>Undo</button>
      <button disabled={!ready} data-testid={'redo-' + id} onClick={() => editor.current?.redo()}>Redo</button>
      <button disabled={!selected} data-testid={'promote-' + id}
        onClick={() => editor.current?.promote(false)}>Promote Selection</button>
      <button disabled={!selected} data-testid={'promote-secret-' + id}
        onClick={() => editor.current?.promote(true)}>Promote #secret</button>
    </div>
    <div ref={host} className="surface" />
    <footer>
      <span data-testid={'selection-' + id}>UTF-16 {anchor}–{head} · Unicode {unicode(anchor)}–{unicode(head)}</span>
      <span data-testid={'status-' + id}>{status}{queued > 0 && ' · queued ' + queued}</span>
    </footer>
  </section>;
}

function Inspector() {
  const [output, setOutput] = useState('Choose a scope to inspect the stored projection.');
  const [busy, setBusy] = useState(false);
  async function run(action: Parameters<typeof inspect>[0]) {
    setBusy(true);
    try { setOutput(JSON.stringify(await inspect(action), null, 2)); }
    catch (error) { setOutput(String(error)); }
    finally { setBusy(false); }
  }
  return <section className="inspector">
    <h2>Projection &amp; Redaction Inspector</h2>
    <div className="actions">
      <button disabled={busy} onClick={() => run('graph:read')}>Restricted Projection · graph:read</button>
      <button disabled={busy} onClick={() => run('graph:read-secret')}>Authorized Projection · graph:read-secret</button>
      <button disabled={busy} onClick={() => run('reload')}>Trigger Server Reload</button>
    </div>
    <pre data-testid="projection">{output}</pre>
  </section>;
}

export default function Workspace() {
  const [second, setSecond] = useState(false);
  const [peek, setPeek] = useState(false);
  const primary = useRef<FocusHandle>(null);
  const secondary = useRef<FocusHandle>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  function closePeek() {
    setPeek(false);
    const target = previousFocus.current;
    if (target?.isConnected && !target.matches('.ProseMirror, body')) target.focus();
    else if (target?.closest('.secondary') && secondary.current) secondary.current.focus();
    else primary.current?.focus();
  }
  return <>
      <header>
        <h1>Stream A</h1>
        <nav>
          <button aria-pressed={second} onClick={() => setSecond(!second)}>Second View</button>
          <button aria-pressed={peek} onMouseDown={e => e.preventDefault()}
            onClick={() => {
              if (peek) return closePeek();
              previousFocus.current = document.activeElement as HTMLElement;
              setPeek(true);
            }}>Peek</button>
        </nav>
      </header>
      <div className="views">
        <Editor ref={primary} id="primary" />
        {second && <Editor ref={secondary} id="secondary" />}
      </div>
      {peek && <Editor id="peek" close={closePeek} />}
      <Inspector />
    </>;
}
