import { expect, test } from 'vitest';
import { sampleJournal, navigate, initialState } from '../src/canvas/journal';
import { localSelection, remoteTargets, encodePresence } from '../src/presence/protocol';
import { parseHeartbeat, presenceContext } from '@activity-logger/core/presence';

test('a mixed local selection distinguishes the private Span, even across a larger range', () => {
  const field = sampleJournal(0)[0];
  const selection = localSelection(field, { startUtf16: 0, endUtf16: field.body.length });
  const frame = encodePresence({
    mode: 'focus', focus: ['local:field'], visible: [], peek: null, streamer_mode: false,
    scope: 'global', filtered: false, local: [{ id: 'local:field', is_secret: false }], selection,
  });
  const snapshot = parseHeartbeat(frame)?.snapshot;
  expect(snapshot).toBeTruthy();
  const context = (secrets: boolean) => presenceContext({ at: 1, snapshot: snapshot! }, 2, secrets, []).context;
  expect(context(true)?.selection?.excerpt).toContain('JuniperQuay');
  expect(context(false)?.selection?.excerpt).toContain('first ferry');
  expect(context(false)?.selection?.excerpt).not.toContain('JuniperQuay');
});
test('remote focus is atomic and ignores inaccessible, malformed, foreign and excessive requests', () => {
  const focus = (...entity_ids: string[]) =>
    remoteTargets(JSON.stringify({ type: 'focus', entity_ids }), id => ['field','route','light'].includes(id));
  expect(focus('local:field','local:private')).toBeUndefined();
  expect(focus('local:field','local:field')).toBeUndefined();
  expect(focus('local:field','local:route','local:light')).toBeUndefined();
  expect(focus(crypto.randomUUID())).toBeUndefined();
  expect(remoteTargets('ack', () => true)).toBeUndefined();
  const ids = focus('local:route','local:light');
  expect(navigate(initialState, { type: 'remote', ids: ids! }).focusIds).toEqual(['route','light']);
});

test('over-budget UTF-8 snapshots keep the permitted center and omit the excerpt', () => {
  const local = Array.from({ length: 50 }, (_, i) => ({ id: 'local:entity' + i, is_secret: false }));
  const frame = encodePresence({
    mode: 'focus', focus: [local[0].id], visible: local.map(item => item.id), peek: null,
    streamer_mode: false, local_only: true, scope: 'global', filtered: false, local,
    selection: { id: local[0].id, parts: [{ text: '森'.repeat(512), is_secret: false }] },
  });
  expect(new TextEncoder().encode(frame).length).toBeLessThanOrEqual(4096);
  expect(parseHeartbeat(frame)?.snapshot).toMatchObject({ selection: null, focus: [local[0].id] });
});

test('off-screen drafts cannot crowd visible local targets out of a heartbeat', () => {
  const local = Array.from({ length: 50 }, (_, i) => ({ id: 'local:' + String(i).padStart(60, '0'), is_secret: false }));
  const visible = [local[1].id, local[2].id];
  const frame = encodePresence({
    mode: 'focus', focus: [local[0].id], visible, peek: null, selection: null,
    streamer_mode: false, local_only: true, scope: 'global', filtered: false, local,
  });
  const snapshot = parseHeartbeat(frame)?.snapshot;
  expect(snapshot?.visible).toEqual(visible);
  expect(snapshot?.local).toEqual(expect.arrayContaining(local.slice(0, 3)));
});
