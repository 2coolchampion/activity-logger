import { expect, test } from 'vitest';
import { HybridStore } from '../src/canvas/hybrid-store';
import { sampleJournal } from '../src/canvas/journal';
import { decodeClipboard } from '../src/canvas/clipboard';
import { binding, editBinding } from '../src/mini-apps/binding';

const privacy = { streamer: false, narrow: false };
const target = { kind: 'input', entityId: 'counter', input: 'checklist' } as const;

test.each(['route', 'span'])('nested %s binding follows edits both ways and shift paste stays independent', kind => {
  const store = new HybridStore(sampleJournal(0), privacy);
  const id = kind === 'span' ? store.promote('route', { startUtf16: 0, endUtf16: 4 })! : 'route';
  const raw = store.copy(id)!;
  store.paste(target, decodeClipboard(raw, false, false)!);
  const plain = { ...target, input: 'outline' };
  store.paste(plain, decodeClipboard(raw, true, false)!);
  const live = () => binding(store, 'counter', 'checklist')!;
  expect(live().entityId).toBe(id);
  editBinding(store, 'counter', 'checklist', 'Hike');
  expect(store.visible('route')!.body).toMatch(/^Hike/);
  store.drafts.get(id)!.setText('Cycle');
  expect(live().body).toBe('Cycle');
  expect(binding(store, 'counter', 'outline')!.body).toMatch(/^Walk/);
  expect(store.transclude(id, 'counter')).toEqual({ ok: false, code: 'recursive_container_cycle' });
});

test('hidden sources disappear and restricted controls cannot write', () => {
  const store = new HybridStore(sampleJournal(0), privacy);
  store.transclude('counter', 'field', 'outline');
  store.transclude('counter', 'private', 'checklist');
  store.restrict({ ...privacy, streamer: true });
  expect(binding(store, 'counter', 'checklist')).toBeUndefined();
  expect(binding(store, 'counter', 'outline')?.body).not.toContain('JuniperQuay');
  editBinding(store, 'counter', 'outline', 'overwrite');
  store.restrict(privacy);
  expect(store.visible('field')!.body).toContain('JuniperQuay');
});

test('only trusted component IDs resolve to real modules', async () => {
  const { components, resolveApp } = await import('../src/mini-apps/registry');
  expect((await components['candy-sticker']()).default).toBeTypeOf('function');
  for (const id of ['tool', 'outline', 'checklist'] as const) {
    expect(resolveApp([id])).toBeDefined();
    expect((await components[id]()).default).toBeTypeOf('function');
  }
  for (const id of ['constructor', '__proto__', 'https://remote.test/tool.js', 'javascript:alert(1)', '../file'])
    expect(resolveApp([id])).toBeUndefined();
});
