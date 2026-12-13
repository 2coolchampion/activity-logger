import { expect, test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ViewPreviewPanel from '../src/views/ViewPreviewPanel';
import {
  consumers, initialPreview, localGraph, previewRows, runners, updatePreview,
} from '../src/views/view-preview-store';

test('draft, apply, reapply and discard stay detached from local data', () => {
  const saved = structuredClone(localGraph);
  const original = initialPreview();
  let state = original;
  for (const [i, runner] of runners.entries()) {
    const prior = previewRows(state);
    state = updatePreview(state, { type: 'toggle', runner });
    expect(previewRows(state)).toEqual(prior);
    state = updatePreview(state, { type: 'apply' });
    const rows = previewRows(state);
    expect(rows.map(r => r.id)).toEqual(consumers);
    for (const row of rows) {
      expect(row.before.name).toBe(runners[0]);
      expect(row.after?.name).toBe(runners[i + 1] ?? null);
      expect(row.after?.status).toBe(i === 2 ? 'unresolved' : 'resolved');
    }
  }
  expect(updatePreview(state, { type: 'discard' })).toEqual(original);
  expect(localGraph).toEqual(saved);
});

test('masking and Scope recompile both projections without retaining private details in state', () => {
  const applied = updatePreview({ ...initialPreview(), exhausted: [runners[0]] }, { type: 'apply' });
  const scoped = updatePreview(applied, { type: 'scope', scope: 'client:studio' });
  const masked = updatePreview(scoped, { type: 'streamer' });
  expect(previewRows(scoped).every(r => r.before.detail && r.after?.detail)).toBe(true);
  for (const state of [masked, applied]) {
    expect(JSON.stringify([state, previewRows(state)])).not.toContain('Private review');
    expect(previewRows(state).map(r => r.after?.name)).toEqual([runners[1], runners[1]]);
  }
  expect(updatePreview(masked, { type: 'discard' })).toMatchObject({ streamer: true, scope: 'client:studio' });
});

test('masked consumers and slots are omitted from both the cards and the change count', () => {
  const applied = { ...initialPreview(true), applied: [runners[0]] };
  const hidden = {
    ...localGraph,
    entities: localGraph.entities.map(e => ({ ...e, is_secret: e.entity_id === consumers[0] })),
    slots: localGraph.slots.map(s => ({ ...s, is_secret: s.container_id === consumers[1] })),
  };
  expect(previewRows(applied, hidden)).toEqual([]);
  expect(previewRows({ ...applied, streamer: false }, hidden)).toHaveLength(2);
});

test.each(['text-streamer', 'canvas-narrow'])('the preview locks masking when %s is active', key => {
  vi.stubGlobal('sessionStorage', { getItem: (name: string) => name === key ? '1' : null });
  try {
    const html = renderToStaticMarkup(createElement(ViewPreviewPanel));
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*checked=""[^>]*> Streamer Mode/);
  } finally {
    vi.unstubAllGlobals();
  }
});
