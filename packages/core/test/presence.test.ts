import { actionRegistry, executeAction, type ActionAuthContext, type ActionStore } from '../src/index.ts';
import { expect, test } from 'vitest';
import fc from 'fast-check';
import { fitPresence, permittedIds, presenceContext, parseHeartbeat, type PresenceSnapshot } from '../src/presence/index.ts';

const snapshot: PresenceSnapshot = {
  mode: 'focus', streamer_mode: false, scope: 'global', filtered: false,
  focus: ['local:field', 'local:vault'], peek: 'local:vault', visible: ['local:field'],
  local: [{ id: 'local:field', is_secret: false }, { id: 'local:vault', is_secret: true }],
  selection: { id: 'local:field', parts: [{ text: 'public', is_secret: false }, { text: 'hidden', is_secret: true }] },
};
const live = { snapshot, at: 100 };
test('expiry and disconnect drop the entire snapshot including excerpts', () => {
  expect(presenceContext(live, 300099, true, [])).toMatchObject({ is_stale: false, staleness_ms: 299999 });
  expect(presenceContext(live, 300100, true, [])).toEqual({ status: 'stale', is_stale: true, staleness_ms: 300000, context: null });
  expect(presenceContext(null, 100, true, []).status).toBe('absent');
});

test('protected selections and identities never survive masking, including mixed selections', () => {
  fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.string(), (secrets, streamer_mode, suffix) => {
    const s = structuredClone(snapshot);
    s.streamer_mode = streamer_mode;
    if (s.selection && 'parts' in s.selection) s.selection.parts[1]!.text += suffix;
    const result = presenceContext({ snapshot: s, at: 0 }, 100, secrets, []).context;
    if (!secrets || streamer_mode) {
      expect(result?.selection?.excerpt).toBe('public');
      expect(JSON.stringify(result)).not.toMatch(/vault|hidden/);
    } else expect(result?.selection?.excerpt).toContain('hidden');
  }));
});
test('wire budget counts bytes and rejects arbitrary previews and screenshots', () => {
  expect(parseHeartbeat(JSON.stringify({ snapshot }))).toEqual({ snapshot });
  expect(parseHeartbeat(JSON.stringify({ snapshot: { ...snapshot, preview: 'leak' } }))).toBeUndefined();
  expect(parseHeartbeat(JSON.stringify({ snapshot: null, screenshot: 'x' }))).toBeUndefined();
  expect(parseHeartbeat(' '.repeat(4096) + '{"snapshot":null}')).toBeUndefined();
});


test('presence actions recheck policy and never dispatch hidden, expired or oversized requests', async () => {
  const auth: ActionAuthContext = {
    tenantId: 't', actorId: 'a', ownerHash: 'owner', credentialEpoch: 1, transport: 'http',
    connection: { id: 'agent', clientName: 'test', ownerLabel: null, label: 'test' },
    scopes: ['ui:context','graph:read'], excludedEntityIds: [], expiresAtMs: null, revokedAtMs: null,
  };
  const commands: string[][] = [];
  let ownerGranted = true;
  const store = {
    transaction: (run: (s: ActionStore) => unknown) => run(store),
    verifyConnectionPolicy: async (a: ActionAuthContext) =>
      a.connection.id === 'owner' && !ownerGranted ? { ...a, scopes: [] } : a,
    graphRead: { entities: async () => [] },
    presence: {
      active: async () => ({ ...live, at: Date.now(), version: 'v', connectionId: 'owner', credentialEpoch: 1, expiresAtMs: Date.now()+5000 }),
      send: async (_: string, ids: string[]) => !!commands.push(ids),
    },
  } as unknown as ActionStore;
  const call = (name: string, input = {}) => executeAction(actionRegistry, name, input, auth, store);
  const focus = (...entity_ids: string[]) => call('focus_ui_entities', { entity_ids });
  await expect(focus('local:field')).rejects.toMatchObject({ status: 403 });
  expect(JSON.stringify(await call('get_ui_context'))).not.toMatch(/vault|hidden/);
  auth.scopes = ['ui:control'];
  await expect(call('get_ui_context')).rejects.toMatchObject({ status: 403 });
  await expect(focus('local:field', 'local:kit', 'local:route')).rejects.toMatchObject({ status: 400 });
  for (const id of ['local:vault', 'local:unknown', crypto.randomUUID()])
    expect(await focus(id)).toEqual({ status: 'target_unavailable' });
  expect(await focus('local:field')).toEqual({ status: 'dispatched' });
  ownerGranted = false;
  expect(await focus('local:field')).toEqual({ status: 'no_active_tab' });
  auth.revokedAtMs = Date.now();
  await expect(focus('local:field')).rejects.toMatchObject({ status: 401 });
  expect(commands).toEqual([['local:field']]);
});

test('a tab switching to Streamer Mode while graph visibility is checked invalidates the read', async () => {
  const id = crypto.randomUUID();
  const auth: ActionAuthContext = {
    tenantId: 't', actorId: 'a', ownerHash: 'owner', credentialEpoch: 1, transport: 'mcp',
    connection: { id: 'agent', clientName: 'test', ownerLabel: null, label: 'test' },
    scopes: ['ui:context','graph:read','graph:read-secret'], excludedEntityIds: [], expiresAtMs: null, revokedAtMs: null,
  };
  const session = { at: Date.now(), version: 'first', connectionId: 'owner', credentialEpoch: 1,
    expiresAtMs: Date.now() + 5000, snapshot: { ...snapshot, visible: [id] } };
  const store = {
    transaction: (run: (s: ActionStore) => unknown) => run(store),
    verifyConnectionPolicy: async (a: ActionAuthContext) => a,
    graphRead: { entities: async () => {
      session.version = 'second';
      session.snapshot.streamer_mode = true;
      return [{ entity_id: id }];
    } },
    presence: { active: async () => structuredClone(session) },
  } as unknown as ActionStore;
  const result = await executeAction(actionRegistry, 'get_ui_context', {}, auth, store);
  expect(result.context).toBeNull();
});

test('attachment budget keeps focus, peek and visible permissions ahead of off-screen drafts', () => {
  const drafts = Array.from({ length: 24 }, () => ({ id: 'local:' + crypto.randomUUID(), is_secret: false }));
  const visible = ['local:route', 'local:light'];
  const crowded = { ...snapshot, visible, local: [
    ...snapshot.local, ...drafts, ...visible.map(id => ({ id, is_secret: false })),
  ] };
  const size = (snapshot: PresenceSnapshot) => new TextEncoder().encode(JSON.stringify({
    tab: 'tab', connectionId: 'owner', live: { at: 100, version: 'v', snapshot },
  })).length;
  expect(size(crowded)).toBeGreaterThan(1950);
  const saved = fitPresence(crowded, candidate => size(candidate) <= 1950)!;
  expect(size(saved)).toBeLessThanOrEqual(1950);
  expect(saved.visible).toEqual(visible);
  expect(['local:field', ...visible].every(permittedIds(saved, false, []))).toBe(true);
  expect(permittedIds(saved, false, [])('local:vault')).toBe(false);
  expect(permittedIds(saved, true, [])('local:vault')).toBe(true);
});

test('an oversized visible list loses tail targets and their local metadata together', () => {
  const local = Array.from({ length: 22 }, () => ({ id: 'local:' + crypto.randomUUID(), is_secret: false }));
  const visible = local.map(item => item.id);
  const crowded = { ...snapshot, visible, local: [...snapshot.local, ...local] };
  expect(parseHeartbeat(JSON.stringify({ snapshot: crowded }))).toBeDefined();
  const saved = fitPresence(crowded, candidate => new TextEncoder().encode(JSON.stringify(candidate)).length <= 1950)!;
  expect(saved.visible.length).toBeGreaterThan(0);
  expect(saved.visible.length).toBeLessThan(visible.length);
  expect(saved.visible).toEqual(visible.slice(0, saved.visible.length));
  expect(saved.local).toEqual([...snapshot.local, ...local.slice(0, saved.visible.length)]);
});
