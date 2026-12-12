import { useEffect, useRef, useState } from 'react';
import { loroEngine } from '@activity-logger/text-stream';
import { bindStream, type EditorInfo } from './prosemirror-text-stream';

const streamId = new URLSearchParams(location.search).get('stream') || 'stream-a';
const origin = import.meta.env.VITE_STEP0_ORIGIN || 'http://127.0.0.1:8787';
const base = new URL('/v1/step0/streams/' + encodeURIComponent(streamId) + '/', origin);
// Public disposable local fixture in wrangler.step0.jsonc.
const token = 'step0-local-owner-token';

export async function inspect(action: 'graph:read' | 'graph:read-secret' | 'reload') {
  const reload = action === 'reload';
  const result = await fetch(new URL(reload ? 'reload' : 'projection?scope=' + action, base), {
    method: reload ? 'POST' : 'GET',
    headers: action === 'graph:read' ? {} : { 'X-Step0-Owner-Token': token },
  });
  if (!result.ok) throw new Error('Request failed (' + result.status + ')');
  return result.json();
}

export function useStep0Stream(autoFocus: boolean) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<ReturnType<typeof bindStream> | null>(null);
  const [status, setStatus] = useState('Connecting');
  const [info, setInfo] = useState<EditorInfo>({ anchor: 0, head: 0, text: '', queued: 0 });
  useEffect(() => {
    const url = new URL('ws', base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, ['step0', 'step0-owner.' + token]);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = event => {
      const bytes = new Uint8Array(event.data);
      if (editor.current) return editor.current.receive(bytes);
      editor.current = bindStream(host.current!, loroEngine.create(bytes),
        update => socket.send(update), setInfo);
      setStatus('Connected');
      if (autoFocus) editor.current.focus();
    };
    socket.onclose = () => {
      setStatus('Disconnected · reload to reconnect');
      host.current?.setAttribute('inert', '');
    };
    return () => {
      socket.onmessage = socket.onclose = null;
      socket.close();
      editor.current?.destroy();
      editor.current = null;
    };
  }, [autoFocus]);
  return { host, editor, status, info };
}
