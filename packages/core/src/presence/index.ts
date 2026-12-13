import { z } from 'zod';
import { scopePattern } from '../scope-key.ts';

export const presenceTtlMs = 300_000;
export const presenceLimit = 4096;
const localId = z.string().regex(/^local:[a-zA-Z0-9_-]{1,64}$/);
const id = z.union([localId, z.uuid()]);
const mode = z.enum(['focus', 'search-cluster', 'compact-list']);
const offset = z.int().nonnegative();
const scope = z.string().regex(scopePattern);
const summary = {
  mode, filtered: z.boolean(), streamer_mode: z.boolean(),
  focus: z.array(id).max(2), peek: id.nullable(), visible: z.array(id).max(50),
};
export const presenceSnapshot = z.strictObject({
  ...summary, scope, local_only: z.boolean().optional(),
  // Only the owner tab can attest to browser-local identities. Graph IDs
  // always require an independent server projection and permission check.
  local: z.array(z.strictObject({ id: localId, is_secret: z.boolean() })).max(50)
    .refine(items => new Set(items.map(item => item.id)).size === items.length),
  selection: z.union([
    z.strictObject({ id: localId, parts: z.array(z.strictObject({
      text: z.string().max(512), is_secret: z.boolean(),
    })).max(32) }),
    z.strictObject({ id: z.uuid(), revision: offset, start_utf16: offset, end_utf16: offset }),
  ]).nullable(),
});
export type PresenceSnapshot = z.infer<typeof presenceSnapshot>;
export type LivePresence = { at: number; snapshot: PresenceSnapshot | null };
// Callers measure the complete envelope (heartbeat or hibernation attachment).
export function fitPresence(snapshot: PresenceSnapshot, fits: (candidate: PresenceSnapshot) => boolean) {
  if (fits(snapshot)) return snapshot;
  const candidate = { ...snapshot, visible: [...snapshot.visible] };
  const pinned = new Set([...snapshot.focus, snapshot.peek]);
  const trimLocal = () => {
    const targets = new Set([...pinned, ...candidate.visible]);
    candidate.local = candidate.local.filter(item => targets.has(item.id));
  };
  trimLocal();
  if (fits(candidate)) return candidate;
  candidate.selection = null;
  while (!fits(candidate)) {
    if (!candidate.visible.length) return null;
    candidate.visible.pop();
    trimLocal();
  }
  return candidate;
}

const heartbeat = z.strictObject({ snapshot: presenceSnapshot.nullable() });
export function parseHeartbeat(raw: string) {
  if (new TextEncoder().encode(raw).length > presenceLimit) return;
  try {
    return heartbeat.safeParse(JSON.parse(raw)).data;
  } catch {
    return;
  }
}
export const focusInput = z.strictObject({
  entity_ids: z.array(id).min(1).max(2).refine(ids => new Set(ids.map(v => v.toLowerCase())).size === ids.length),
});
export const focusCommand = focusInput.extend({ type: z.literal('focus') });
export const contextOutput = z.strictObject({
  status: z.enum(['absent', 'stale', 'live']),
  staleness_ms: offset.nullable(), is_stale: z.boolean(),
  context: z.strictObject({
    ...summary, scope: scope.nullable(),
    selection: z.strictObject({ id, excerpt: z.string().max(512) }).nullable(),
  }).nullable(),
});

export function presenceContext(live: LivePresence | null, now: number, secrets: boolean,
  permitted: readonly string[], graphExcerpt?: string): z.infer<typeof contextOutput> {
  if (!live) return { status: 'absent', is_stale: true, staleness_ms: null, context: null };
  const staleness_ms = Math.max(0, now - live.at);
  if (!live.snapshot || staleness_ms >= presenceTtlMs)
    return { status: 'stale', is_stale: true, staleness_ms, context: null };
  const s = live.snapshot;
  const allowed = permittedIds(s, secrets, permitted);
  const selected = s.selection;
  const excerpt = selected && allowed(selected.id) && (s.focus.includes(selected.id) || s.peek === selected.id)
    ? 'parts' in selected
      ? selected.parts.filter(p => !p.is_secret || (secrets && !s.streamer_mode)).map(p => p.text).join('')
      : graphExcerpt
    : undefined;
  return {
    status: 'live', is_stale: false, staleness_ms,
    context: {
      mode: s.mode, filtered: s.filtered, streamer_mode: s.streamer_mode,
      scope: s.scope.startsWith('entity:') && !allowed(s.scope.slice(7)) ? null : s.scope,
      focus: s.focus.filter(allowed), peek: s.peek && allowed(s.peek) ? s.peek : null,
      visible: s.visible.filter(allowed),
      selection: selected && excerpt ? { id: selected.id, excerpt: excerpt.slice(0, 512) } : null,
    },
  };
}

export function permittedIds(snapshot: PresenceSnapshot, secrets: boolean, graphIds: readonly string[]) {
  const graph = new Set(graphIds.map(id => id.toLowerCase()));
  return (id: string) => id.startsWith('local:')
    ? snapshot.local.some(item => item.id === id && (!item.is_secret || (secrets && !snapshot.streamer_mode)))
    : graph.has(id.toLowerCase());
}
