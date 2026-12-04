import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';

const seed = 'Walked 🚲 home.';
const bytes = (value) => new TextEncoder().encode(value).length;
const encode = (data) => btoa(String.fromCharCode(...data));
const decode = (data) => Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
const reply = (value, status = 200) => Response.json(value, { status });

export default {
  fetch(request, env) {
    const [, api, room] = new URL(request.url).pathname.split('/');
    if (api !== 'api' || !/^(?:revision|crdt)-[a-z0-9-]+$/.test(room ?? '')) {
      return reply({ error: 'unknown disposable room' }, 404);
    }
    return env.ROOM.getByName(room).fetch(request);
  },
};

export class PrototypeRoom extends DurableObject {
  #counts = { httpRequests: 0, socketUpgrades: 0, socketMessagesIn: 0, socketMessagesOut: 0,
    httpBytesIn: 0, httpBytesOut: 0, socketBytesOut: 0, sqlRowsRead: 0, sqlRowsWritten: 0 };
  #noteEnsured = false;

  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS note (slot INTEGER PRIMARY KEY, rev INTEGER, body TEXT, ystate TEXT, retired INTEGER);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, request TEXT, result TEXT);
      CREATE TABLE IF NOT EXISTS expired (client TEXT PRIMARY KEY);`);
  }

  #ensureNote(isCrdt) {
    if (this.#noteEnsured) return;
    const sql = this.ctx.storage.sql;
    this.#noteEnsured = Boolean(sql.exec('SELECT 1 FROM note').toArray().length);
    if (this.#noteEnsured) return;
    let update = null;
    if (isCrdt) {
      const doc = new Y.Doc();
      doc.getText('note').insert(0, seed);
      update = encode(Y.encodeStateAsUpdate(doc));
      doc.destroy();
    }
    sql.exec('INSERT INTO note VALUES (1, 0, ?, ?, 0)', seed, update);
    this.#noteEnsured = true;
  }

  #query(statement, ...args) {
    const cursor = this.ctx.storage.sql.exec(statement, ...args);
    const rows = cursor.toArray();
    this.#counts.sqlRowsRead += cursor.rowsRead;
    this.#counts.sqlRowsWritten += cursor.rowsWritten;
    return rows;
  }

  #active(client) {
    return ['a', 'b'].includes(client) && !this.#query('SELECT 1 FROM expired WHERE client = ?', client).length;
  }

  #response(value, status = 200) {
    const json = JSON.stringify(value);
    this.#counts.httpBytesOut += bytes(json);
    return new Response(json, { status, headers: { 'content-type': 'application/json' } });
  }

  async fetch(request) {
    const [, , room, action] = new URL(request.url).pathname.split('/');
    const isCrdt = room.startsWith('crdt-');
    const upgrade = request.headers.get('upgrade') === 'websocket';
    const client = upgrade ? /^probe-([ab])$/.exec(request.headers.get('sec-websocket-protocol') ?? '')?.[1]
      : /^Bearer probe-([ab])$/.exec(request.headers.get('authorization') ?? '')?.[1];
    const active = this.#active(client);
    if (active) this.#ensureNote(isCrdt);
    if (action === 'metrics' && active) {
      const storage = this.ctx.storage.sql.exec(`SELECT sum(length(CAST(request AS BLOB)) +
        length(CAST(result AS BLOB))) as receiptBytes FROM receipts`).one();
      const note = this.ctx.storage.sql.exec('SELECT * FROM note').one();
      return reply({ ...this.#counts, physicalSqliteBytes: this.ctx.storage.sql.databaseSize,
        storedBodyBytes: bytes(note.body ?? ''), storedCrdtBytes: isCrdt ? decode(note.ystate).length : 0,
        receiptBytes: storage.receiptBytes ?? 0 });
    }
    this.#counts[upgrade ? 'socketUpgrades' : 'httpRequests'] += 1;
    if (!active) return this.#response({ error: 'access expired' }, 403);
    if (action === 'events' && upgrade) {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment(client);
      return new Response(null, { status: 101, webSocket: pair[0],
        headers: { 'Sec-WebSocket-Protocol': `probe-${client}` } });
    }
    if (action === 'expire' && request.method === 'POST') {
      this.#query('INSERT OR IGNORE INTO expired VALUES (?)', client);
      this.#closeExpired(client);
      return this.#response({ expired: true });
    }
    if (action === 'snapshot' && request.method === 'GET') {
      const { rev, body, retired, ystate } = this.#query('SELECT * FROM note').at(0);
      return this.#response({ rev, body, retired: Boolean(retired), update: isCrdt && !retired ? ystate : null });
    }
    if (action === 'receipts' && request.method === 'GET') {
      return this.#response(this.#query('SELECT result FROM receipts ORDER BY rowid').map(({ result }) => JSON.parse(result)));
    }
    if (action !== 'write' || request.method !== 'POST') return this.#response({ error: 'fixture route' }, 404);
    const payload = await request.text();
    this.#counts.httpBytesIn += bytes(payload);
    const operation = JSON.parse(payload);
    if (typeof operation.id !== 'string' || typeof operation.body !== 'string' || bytes(payload) > 16000 ||
      !Number.isSafeInteger(operation.clientTime) || !Number.isSafeInteger(operation.base) ||
      !['edit', 'delete'].includes(operation.kind)) {
      return this.#response({ error: 'unsupported synthetic operation' }, 400);
    }
    const { response, event, status } = this.ctx.storage.transactionSync(() => {
      if (!this.#active(client)) return { response: { error: 'access expired' }, status: 403 };
      return this.#write(client, operation, isCrdt);
    });
    if (event) this.#broadcast(event);
    return this.#response(response, status);
  }

  #write(client, operation, isCrdt) {
    const { id, base, body, kind, update, clientTime } = operation;
    const identity = JSON.stringify([client, base, body, kind, update, clientTime]);
    const existing = this.#query('SELECT request, result FROM receipts WHERE id = ?', id).at(0);
    if (existing) {
      return existing.request === identity ? { response: JSON.parse(existing.result) }
        : { response: { error: 'different retry' }, status: 409 };
    }
    const before = this.#query('SELECT * FROM note').at(0);
    let outcome = 'accepted';
    let afterBody = body;
    let afterState = before.ystate;
    let changed = true;
    if (before.retired) outcome = 'deleted';
    else if ((!isCrdt || kind === 'delete') && before.rev !== base) outcome = 'conflict';
    else if (isCrdt && kind === 'edit') {
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, decode(before.ystate));
        const previous = encode(Y.encodeStateAsUpdate(doc));
        Y.applyUpdate(doc, decode(update));
        afterState = encode(Y.encodeStateAsUpdate(doc));
        afterBody = doc.getText('note').toString();
        changed = previous !== afterState;
      } finally {
        doc.destroy();
      }
    }
    changed = outcome === 'accepted' && changed;
    const retired = kind === 'delete' && changed;
    const rev = before.rev + Number(changed);
    if (changed) this.#query('UPDATE note SET rev = ?, body = ?, ystate = ?, retired = ?',
      rev, retired ? null : afterBody, afterState, Number(retired));
    const response = { id, outcome, rev, incoming: body, accepted: changed ? (retired ? null : afterBody) : before.body,
      author: client, clientTime, serverTime: Date.now() };
    this.#query('INSERT INTO receipts VALUES (?, ?, ?)', id, identity, JSON.stringify(response));
    return { response, event: changed ? { rev, retired, update: isCrdt && !retired ? update : null } : null };
  }

  #closeExpired(client) {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.deserializeAttachment() === client) socket.close(1008, 'expired');
    }
  }

  #broadcast(event) {
    const payload = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets()) {
      if (!this.#active(socket.deserializeAttachment())) continue;
      socket.send(payload);
      this.#counts.socketMessagesOut += 1;
      this.#counts.socketBytesOut += bytes(payload);
    }
  }

  webSocketMessage(socket) {
    this.#counts.socketMessagesIn += 1;
    if (!this.#active(socket.deserializeAttachment())) socket.close(1008, 'expired');
  }

  webSocketClose(socket, code, reason) {
    socket.close(code === 1006 ? 1011 : code, reason);
  }
}
