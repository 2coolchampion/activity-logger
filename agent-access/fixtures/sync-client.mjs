// Client B. Redirection keeps the offline copy and operation local between calls.
import { randomUUID } from 'node:crypto';

const [command, value] = process.argv.slice(2);

try {
  let body;
  if (command === 'edit') {
    const note = await stdin();
    body = { journalId: 'synthetic-walk', operationId: randomUUID(), noteId: note.noteId, baseRevision: note.revision, text: value };
  } else {
    const url = new URL(process.env.FIXTURE_ORIGIN ?? '');
    const key = process.env.FIXTURE_KEY_B ?? '';
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !/^[a-f0-9]{64}$/.test(key)) throw new Error('Set the fixture HTTPS origin and Client B credential in the environment.');
    const path = command === 'feed' ? `/changes?limit=1${value ? `&after=${encodeURIComponent(value)}` : ''}`
      : command === 'read' && value ? `/notes/${encodeURIComponent(value)}`
      : command === 'send' ? '/operations' : null;
    if (!path) throw new Error('Use feed [cursor], read NOTE_ID, edit TEXT, or send.');
    const response = await fetch(`${url.origin}/v1/fixture${path}`, {
      ...(command === 'send' ? { method: 'POST', body: JSON.stringify(await stdin()) } : {}),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Fixture returned HTTP ${response.status}`);
    body = await response.json();
  }
  console.log(JSON.stringify(body, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

async function stdin() {
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  return JSON.parse(text);
}
