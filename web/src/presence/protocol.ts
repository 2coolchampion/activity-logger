import { focusCommand, parseHeartbeat, type PresenceSnapshot } from '@activity-logger/core/presence';
import type { CanvasItem } from '@activity-logger/core/layout';
import type { Range } from '../canvas/draft';

export const localId = (id: string) => 'local:' + id;

// Use the editor's source offsets. DOM selections can cross nested apps,
// link widgets and even separate Entities.
export function localSelection(item: CanvasItem, range: Range): PresenceSnapshot['selection'] {
  const { startUtf16: start, endUtf16 } = range;
  if (start < 0 || endUtf16 <= start || endUtf16 > item.body.length) return null;
  const end = Math.min(start + 512, endUtf16);
  const secret = (item.spans ?? []).filter(s => s.isSecret || s.label === '#secret');
  const parts: { text: string; is_secret: boolean }[] = [];
  for (let i = start; i < end; i++) {
    const hidden = !!item.isSecret || secret.some(s => s.startUtf16 <= i && i < s.endUtf16);
    const previous = parts.at(-1);
    if (previous && previous.is_secret === hidden) previous.text += item.body[i];
    else parts.push({ text: item.body[i], is_secret: hidden });
    if (parts.length > 32) return null;
  }
  return { id: localId(item.entityId), parts };
}

export function encodePresence(snapshot: PresenceSnapshot) {
  const full = JSON.stringify({ snapshot });
  if (parseHeartbeat(full)) return full;
  const minimal = JSON.stringify({ snapshot: { ...snapshot, visible: [], selection: null,
    local: snapshot.local.filter(item => snapshot.focus.includes(item.id) || snapshot.peek === item.id) } });
  return parseHeartbeat(minimal) ? minimal : JSON.stringify({ snapshot: null });
}

export function remoteTargets(raw: string, permitted: (id: string) => boolean) {
  try {
    const command = focusCommand.safeParse(JSON.parse(raw)).data;
    if (!command?.entity_ids.every(id => id.startsWith('local:'))) return;
    const ids = command.entity_ids.map(id => id.slice(6));
    if (ids.every(permitted)) return ids;
  } catch {
    // Ignore acknowledgements and malformed frames.
  }
}
