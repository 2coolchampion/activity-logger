import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openKolkoStore, type CreateEntity, type KolkoStore } from './store.ts';

export function seedStore(store: KolkoStore, { reset = false } = {}) {
  if (reset) store.resetAll();
  else if (store.listEntities({ limit: 1 }).length) return { skipped: true, entityIds: [], edgeCount: 0 };

  const now = Date.now();
  const minute = 60_000;
  const entities: (CreateEntity & { id: string })[] = [
    { id: 'architecture', title: 'Kolko Architecture', is_root: true,
      plain_text: 'One local graph. SQLite stores links and metadata. Each entity has its own Loro text document.' },
    { id: 'daily', title: 'Daily Notes', is_root: true, traits: { cadence: 'daily' } },
    { id: 'design', title: 'Design Assets', is_root: true, traits: { palette: ['teal', 'slate'] } },
    { id: 'links', title: 'Link review', traits: { status: 'draft', tags: ['graph', 'navigation'] },
      plain_text: 'Show a breadcrumb for each parent. Opening a shared file from either route edits the same text.' },
    { id: 'edge', title: 'edge.ts', traits: { fileType: 'ts', module: 'graph' },
      plain_text: 'export type Link = { source_id: string; target_id: string; relation: string };' },
    { id: 'theme', title: 'theme.ts', traits: { fileType: 'ts', module: 'canvas' },
      plain_text: "export const accent = '#1e8580';" },
    { id: 'swatch', title: 'Teal swatch', traits: { hex: '#1e8580' } },
    { id: 'today', title: 'Studio log', plain_text: 'Tested the shared link view. Try the new teal accent on selected links.' },
  ];
  const entityIds = entities.map((item, i) => store.createEntity({
    ...item, created_at: now - (20 - i) * 60 * minute, updated_at: now - (10 - i) * minute,
    last_opened_at: now - ((i * 3) % entities.length + 1) * minute,
  }).id);
  const links = [
    ['architecture', 'links'], ['architecture', 'edge'], ['architecture', 'theme'],
    ['daily', 'today'], ['today', 'links'], ['design', 'theme'], ['design', 'swatch'],
  ] as const;
  for (const [source_id, target_id] of links) store.createEdge({ source_id, target_id });
  store.attachBlob('swatch', {
    name: 'teal.png', mime: 'image/png',
    data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGOQa22AIwbiOADTAxIxN4iu+wAAAABJRU5ErkJggg==', 'base64'),
  });
  return { skipped: false, entityIds, edgeCount: links.length };
}

if (import.meta.main) {
  // pnpm forwards an optional argument separator to the script.
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const { values } = parseArgs({ args, options: { dir: { type: 'string' }, reset: { type: 'boolean' } } });
  const dir = values.dir ?? process.env.KOLKO_DATA_DIR ?? './.kolko-data';
  const store = openKolkoStore(resolve(process.env.INIT_CWD ?? process.cwd(), dir));
  try { console.log(JSON.stringify(seedStore(store, values))); }
  finally { store.close(); }
}
