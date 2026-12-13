import { z } from 'zod';
import {
  contextOutput, focusInput, permittedIds, presenceContext, presenceTtlMs, type LivePresence,
} from '../presence/index.ts';
import { graphScopes, satisfiesScopes } from '../scopes.ts';
import { ActionError, defineAction, type ActionContext } from './contract.ts';
import { canReadSecrets, visible } from './entities.ts';
import { read } from './shared.ts';

export interface PresenceSession extends LivePresence {
  version: string;
  connectionId: string;
  credentialEpoch: number;
  expiresAtMs: number;
}
export interface PresencePort {
  active(): Promise<PresenceSession | null>;
  send(version: string, ids: string[]): Promise<boolean>;
}

// Intersect the current policies of both ends inside the action transaction.
// A revoked owner tab is indistinguishable from an absent one.
async function current({ auth, store }: ActionContext, targets?: string[]) {
  const session = await store.presence?.active();
  if (!session || session.expiresAtMs <= Date.now() || session.credentialEpoch !== auth.credentialEpoch ||
    !store.verifyConnectionPolicy) return;
  const owner = await store.verifyConnectionPolicy({
    ...auth, excludedEntityIds: [], transport: 'ui', actorId: auth.tenantId, scopes: graphScopes,
    connection: { ...auth.connection, id: session.connectionId }, expiresAtMs: session.expiresAtMs,
  }).catch(error => {
    if (!(error instanceof ActionError && [401,403].includes(error.status))) throw error;
  });
  if (!owner || !satisfiesScopes(owner.scopes, ['graph:read', targets ? 'ui:control' : 'ui:context'])) return;
  const s = session.snapshot;
  const secrets = !!s && !s.streamer_mode && canReadSecrets(auth.scopes) && canReadSecrets(owner.scopes);
  const policy = { ...auth, excludedEntityIds: [...auth.excludedEntityIds, ...owner.excludedEntityIds],
    scopes: secrets ? auth.scopes : auth.scopes.filter(scope => scope !== 'graph:read-secret') };
  const ids = !s || Date.now() - session.at >= presenceTtlMs ? [] : targets ??
    [...s.focus, ...s.visible, s.peek, s.scope.startsWith('entity:') ? s.scope.slice(7) : null];
  const graph = s?.local_only ? [] : ids.filter((id): id is string => !!id && !id.startsWith('local:'));
  const rows = graph.length ? await store.graphRead.entities(policy, graph) : [];
  return { session, secrets, policy, permitted: rows.filter(row => visible(policy, row)).map(row => row.entity_id) };
}

const context = defineAction({
  ...read, name: 'get_ui_context', description: 'Read permitted live Canvas context and its age.',
  requiredScopes: ['ui:context', 'graph:read'],
  inputSchema: z.strictObject({}), outputSchema: contextOutput,
  async handler(_, ctx) {
    const tab = await current(ctx);
    if (!tab) return presenceContext(null, Date.now(), false, []);
    const { session, secrets, policy, permitted } = tab;
    const selection = session.snapshot?.selection;
    let excerpt: string | undefined;
    // Graph selections carry offsets only. Never accept text from a tab for a graph ID.
    if (selection && 'revision' in selection && permitted.includes(selection.id.toLowerCase())) {
      const { id, revision, start_utf16, end_utf16 } = selection;
      excerpt = await ctx.store.text?.selection?.(policy, id, revision, start_utf16, end_utf16).catch(error => {
        if (!(error instanceof ActionError)) throw error;
        return undefined;
      });
    }
    // Do not serialize the previous tab's excerpt if focus or privacy changed during I/O.
    if ((await ctx.store.presence?.active())?.version !== session.version || session.expiresAtMs <= Date.now())
      return presenceContext(null, Date.now(), false, []);
    return presenceContext(session, Date.now(), secrets, permitted, excerpt);
  },
});
const focus = defineAction({
  ...read, name: 'focus_ui_entities', description: 'Request focus on one or two permitted Canvas Entities.',
  requiredScopes: ['ui:control'],
  annotations: { ...read.annotations, readOnlyHint: false },
  inputSchema: focusInput,
  outputSchema: z.strictObject({ status: z.enum(['no_active_tab', 'target_unavailable', 'dispatched']) }),
  async handler({ entity_ids }, ctx) {
    const tab = await current(ctx, entity_ids);
    const snapshot = tab?.session.snapshot;
    if (!tab || !snapshot || Date.now() - tab.session.at >= presenceTtlMs)
      return { status: 'no_active_tab' as const };
    if (!entity_ids.every(permittedIds(snapshot, tab.secrets, tab.permitted)))
      return { status: 'target_unavailable' as const };
    const sent = await ctx.store.presence?.send(tab.session.version, entity_ids);
    return { status: sent ? 'dispatched' as const : 'no_active_tab' as const };
  },
});
export const presenceActionModule = { id: 'presence', actions: [context, focus] } as const;
