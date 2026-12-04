import * as Y from 'yjs';

const config = new URLSearchParams(location.search);
const room = config.get('room') ?? 'revision-demo';
const client = config.get('client') ?? 'a';
const mode = room.split('-')[0];
const key = `prototype:${room}:${client}`;
const encode = (data) => btoa(String.fromCharCode(...data));
const decode = (data) => Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
const text = document.getElementById('text');
const status = document.getElementById('status');
const state = JSON.parse(localStorage.getItem(key) ?? 'null') ?? {
  rev: 0, body: '', pending: null, retired: false, recovery: [], last: null, encoded: null,
};
const doc = new Y.Doc();
const note = doc.getText('note');
const notifications = [];
let socket;
let lastClose;
let failure;
let online = false;
if (state.encoded) Y.applyUpdate(doc, decode(state.encoded));
document.getElementById('identity').textContent = `${mode === 'crdt' ? 'Shared note' : 'Saved revisions'} · Client ${client.toUpperCase()}`;

function render() {
  status.textContent = JSON.stringify({ online, revision: state.rev, retired: state.retired,
    acceptedOrLocalText: state.body, pending: state.pending, lastOutcome: state.last, recovery: state.recovery, failure }, null, 2);
}

function saveState(showText = true) {
  if (mode === 'crdt') state.encoded = encode(Y.encodeStateAsUpdate(doc));
  localStorage.setItem(key, JSON.stringify(state));
  if (showText) text.value = state.body ?? '';
  render();
}

async function api(action, init) {
  const response = await fetch(`/api/${room}/${action}`, { ...init, headers: { authorization: `Bearer probe-${client}` } });
  return { status: response.status, data: await response.json() };
}

async function pull() {
  const result = await api('snapshot');
  if (result.status !== 200) return result;
  const data = result.data;
  if (data.rev < state.rev) return result;
  state.rev = data.rev;
  state.retired = data.retired;
  if (data.update) Y.applyUpdate(doc, decode(data.update));
  if (!state.pending) state.body = data.body;
  saveState();
  return result;
}

async function connect() {
  if (socket) socket.close();
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const opening = new WebSocket(`${scheme}//${location.host}/api/${room}/events`, `probe-${client}`);
  socket = opening;
  opening.onclose = (event) => {
    if (socket !== opening) return;
    online = false;
    lastClose = event.code;
    render();
  };
  opening.onmessage = ({ data }) => {
    const event = JSON.parse(data);
    notifications.push(event);
    if (event.rev <= state.rev) return;
    if (mode !== 'crdt' || event.retired || event.rev !== state.rev + 1) {
      pull().catch(report);
      return;
    }
    Y.applyUpdate(doc, decode(event.update));
    if (!state.pending) state.body = note.toString();
    state.rev = event.rev;
    saveState();
  };
  await new Promise((resolve, reject) => {
    opening.onopen = resolve;
    opening.onerror = () => reject(new Error('could not connect this disposable profile'));
  });
  online = true;
  return pull();
}

function disconnect() {
  socket?.close();
  socket = undefined;
  online = false;
  render();
}

function changeDocument(body, bold) {
  const previous = [...note.toString()];
  const next = [...body];
  let first = 0;
  while (first < previous.length && first < next.length && previous[first] === next[first]) first += 1;
  let tail = 0;
  while (first + tail < previous.length && first + tail < next.length && previous.at(-1 - tail) === next.at(-1 - tail)) tail += 1;
  const offset = previous.slice(0, first).join('').length;
  const removed = previous.slice(first, previous.length - tail).join('').length;
  const inserted = next.slice(first, next.length - tail).join('');
  const vector = Y.encodeStateVector(doc);
  doc.transact(() => {
    if (removed) note.delete(offset, removed);
    if (inserted) note.insert(offset, inserted);
    const mark = bold ? body.indexOf(bold) : -1;
    if (mark >= 0) note.format(mark, bold.length, { bold: true });
  });
  return encode(Y.encodeStateAsUpdate(doc, vector));
}

function save(body, { kind = 'edit', bold, id = crypto.randomUUID() } = {}) {
  if (state.pending) throw new Error('Send the saved edit before creating another in this proof');
  const update = mode === 'crdt' && kind === 'edit' ? changeDocument(body, bold) : null;
  state.pending = { id, base: state.rev, body, kind, update, clientTime: Date.now() };
  state.body = kind === 'delete' ? null : body;
  saveState();
  return state.pending;
}

async function send() {
  if (!online || !state.pending) throw new Error('Connect and save an edit first');
  const operation = { ...state.pending };
  const result = await api('write', { method: 'POST', body: JSON.stringify(operation) });
  if (result.status === 200) {
    state.last = result.data;
    if (result.data.outcome !== 'accepted') state.recovery.push(result.data);
    state.pending = null;
    await pull();
  }
  return result;
}

function report(error) { failure = error.message; render(); }
for (const [id, handler] of Object.entries({ save: () => save(text.value), send, offline: disconnect,
  online: connect, pull, delete: () => save('', { kind: 'delete' }) })) {
  document.getElementById(id).onclick = async () => {
    failure = null;
    try { await handler(); } catch (error) { report(error); }
  };
}

window.probe = {
  api, save, send, pull, connect, disconnect,
  view: () => ({ ...state, online, lastClose, notifications, delta: note.toDelta() }),
};
saveState();
