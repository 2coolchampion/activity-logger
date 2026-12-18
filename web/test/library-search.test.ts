import { expect, it } from 'vitest';
import { prepareAuthorizedCanvasItems, searchCanvas } from '@activity-logger/core/layout';
import { mergeSearch, splitQuery } from '../src/library/search';

const items = prepareAuthorizedCanvasItems(['exact', 'similar', 'unrelated', 'protected'].map(entityId => ({
  entityId, title: entityId, body: entityId === 'exact' ? 'Čamac log.error()' : 'boat',
  traits: ['image', entityId === 'unrelated' ? 'red' : 'blue'],
  kind: 'note', isSecret: entityId === 'protected',
})), { scopes: ['graph:read'] });

it('keeps lexical order and joins suggestions once to current visible facet matches', () => {
  expect(splitQuery(' #blue  čamac log.error() ')).toEqual({ filters: '#blue', terms: 'čamac log.error()' });
  const query = '#blue čamac log.error()';
  expect(mergeSearch(items, query, [])).toEqual(searchCanvas(items, query));
  const result = mergeSearch(items, query, ['deleted', 'protected', 'unrelated', 'similar', 'similar', 'exact']);
  expect(result.clusters).toEqual([{ key: 'blue', entityIds: ['exact', 'similar'] }]);
  expect(result.hits.map(item => item.entityId)).toEqual(['exact', 'similar']);
});

it('fuses eligible offline rankings by reciprocal rank with stable ties and groups', () => {
  const query = '#blue boat';
  const result = mergeSearch(items, query, [], ['unrelated', 'exact', 'similar']);
  expect(result.hits.map(item => item.entityId)).toEqual(['similar', 'exact']);
  expect(result.clusters).toEqual([{ key: 'blue', entityIds: ['similar', 'exact'] }]);
  const tie = mergeSearch(items, '#blue čamac', [], ['similar']);
  expect(tie.clusters).toEqual([{ key: 'blue', entityIds: ['exact', 'similar'] }]);
});

it('ignores the retired pin filter locally and in remote terms', () => {
  expect(splitQuery('is:pinned boat')).toEqual({ filters: '', terms: 'boat' });
  expect(mergeSearch(items, 'boat IS:PINNED', [])).toEqual(searchCanvas(items, 'boat'));
});
