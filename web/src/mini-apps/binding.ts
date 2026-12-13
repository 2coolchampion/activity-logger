import type { Draft } from '../canvas/draft';
import type { HybridStore } from '../canvas/hybrid-store';

export function binding(store: HybridStore, host: string, input: string) {
  const link = store.attachments(host).filter(link => link.input === input).at(-1);
  if (!link) return;
  const item = store.visible(link.target);
  if (item) return { ...item, local: !!link.local };
}

// Draft identity scopes scratch to one host and journal, outside persisted snapshots.
const scratch = new WeakMap<Draft, Map<string, string>>();

function scratchHost(store: HybridStore, host: string) {
  const draft = store.drafts.get(host);
  if (store.masked || !draft || draft.source.isSecret || draft.source.traits.some(trait =>
    /^#?(private|secret)$/i.test(typeof trait === 'string' ? trait : trait.name))) return;
  return draft;
}

export function readScratch(store: HybridStore, host: string, input: string) {
  const draft = scratchHost(store, host);
  return draft ? scratch.get(draft)?.get(input) ?? '' : '';
}

export function editBinding(store: HybridStore, host: string, input: string, text: string) {
  if (store.masked) return;
  const item = binding(store, host, input);
  if (item) {
    store.drafts.get(item.entityId)?.setText(text);
    return;
  }
  const draft = scratchHost(store, host);
  if (!draft) return;
  const inputs = scratch.get(draft) ?? new Map<string, string>();
  inputs.set(input, text);
  scratch.set(draft, inputs);
}
