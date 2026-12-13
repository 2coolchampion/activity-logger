import type { HybridStore } from '../canvas/hybrid-store';

export function binding(store: HybridStore, host: string, input: string) {
  const link = store.attachments(host).filter(link => link.input === input).at(-1);
  if (!link) return;
  const item = store.visible(link.target);
  if (item) return { ...item, local: !!link.local };
}

export function editBinding(store: HybridStore, host: string, input: string, text: string) {
  if (store.masked) return;
  const item = binding(store, host, input);
  if (item) store.drafts.get(item.entityId)?.setText(text);
}
