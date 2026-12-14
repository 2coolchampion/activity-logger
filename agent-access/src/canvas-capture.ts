import type { captureProjection } from './canvas-projection';
import { Buffer } from 'node:buffer';
import {
  ActionNotFoundError, canonicalJson, defineAction, graphScopes, presenceSnapshot, satisfiesScopes,
  type ActionAuthContext, type ActionStore, type PresenceSession, type PresenceSnapshot,
} from '@activity-logger/core';
import { centerOriginLayoutEngine } from '@activity-logger/core/layout';
import { encode } from 'fast-png';
import { z } from 'zod';

const width = 640;
const height = 360;
const requiredScopes = ['ui:context', 'graph:read'] as const;
const outputSchema = z.strictObject({
  mime_type: z.literal('image/png'), width: z.literal(width), height: z.literal(height),
  data_base64: z.base64().min(64).max(65536),
});
type Layout = Pick<PresenceSnapshot, 'mode' | 'focus' | 'visible'>;
type CapturePort = {
  active(): Promise<PresenceSession | null>;
  enabled(auth: ActionAuthContext): Promise<boolean>;
};

// Only geometry crosses this boundary. Even a privileged reader gets no text,
// transclusions, selections, labels, attachments, stickers or overlay content.
function raster({ mode, focus, visible }: Layout): z.infer<typeof outputSchema> {
  const groups = [{ key: 'all', entityIds: visible }] as const;
  const { placements } = centerOriginLayoutEngine({
    mode, focusIds: focus, viewport: { width, height, chPx: 4, padding: 12 },
    rankedCandidates: visible.map((entityId, i) => ({ entityId, kind: 'note', score: visible.length - i })),
    searchClusters: groups, compactBuckets: groups,
  });
  const data = new Uint8Array(width * height * 3);
  function fill(x: number, y: number, w: number, h: number, color: number) {
    for (let row = Math.max(0, Math.round(y)); row < Math.min(height, Math.round(y + h)); row++) {
      for (let col = Math.max(0, Math.round(x)); col < Math.min(width, Math.round(x + w)); col++) {
        const offset = (row * width + col) * 3;
        data[offset] = color >> 16;
        data[offset + 1] = color >> 8;
        data[offset + 2] = color;
      }
    }
  }
  fill(0, 0, width, height, 0x102033);
  for (const { x, y, width: w, height: h, slot } of placements) {
    fill(x, y, w, h, slot === 'center' ? 0x47cbb2 : 0x83a6d1);
    fill(x + 2, y + 6, w - 4, h - 8, 0xf5f7fb);
  }
  const bytes = encode({ width, height, channels: 3, depth: 8, data });
  return { mime_type: 'image/png', width, height, data_base64: Buffer.from(bytes).toString('base64') };
}

function requireCurrent(value: unknown): asserts value {
  if (!value) throw new ActionNotFoundError();
}

function fresh(session: PresenceSession, auth: ActionAuthContext) {
  const now = Date.now();
  return session.credentialEpoch === auth.credentialEpoch && session.expiresAtMs > now &&
    session.at <= now && now - session.at < 30_000 && (auth.expiresAtMs === null || auth.expiresAtMs > now);
}

type CaptureStore = ActionStore & { captureProjection?: ReturnType<typeof captureProjection> };

async function project(port: CapturePort, store: CaptureStore, auth: ActionAuthContext) {
  requireCurrent(store.verifyConnectionPolicy && satisfiesScopes(auth.scopes, requiredScopes));
  const session = await port.active();
  requireCurrent(session && fresh(session, auth) && session.version && session.connectionId);
  const s = presenceSnapshot.safeParse(session.snapshot).data;
  requireCurrent(s && !s.streamer_mode && s.visible.length);
  if (auth.transport === 'ui') requireCurrent(session.connectionId === auth.connection.id);
  const owner = await store.verifyConnectionPolicy({
    ...auth, transport: 'ui', scopes: graphScopes, excludedEntityIds: [],
    connection: { ...auth.connection, id: session.connectionId }, expiresAtMs: session.expiresAtMs,
  });
  requireCurrent(satisfiesScopes(owner.scopes, requiredScopes));
  const excludedEntityIds = [...auth.excludedEntityIds, ...owner.excludedEntityIds];
  const policy = { ...auth, excludedEntityIds, scopes: requiredScopes };
  const normalize = (id: string) => id.startsWith('local:') ? id : id.toLowerCase();
  const focus = s.focus.map(normalize);
  const visible = s.visible.map(normalize);
  requireCurrent(new Set(visible).size === visible.length && new Set(focus).size === focus.length);
  if (s.mode === 'focus') requireCurrent(focus.length && focus.every(id => visible.includes(id)));
  const scope = s.scope.startsWith('entity:') ? s.scope.slice(7) : undefined;
  const ids = [...new Set([...visible, ...focus, ...(scope ? [scope] : [])])];
  const graph = ids.filter(id => !id.startsWith('local:'));
  // Local presence can attest to anonymous slots only, never to graph visibility.
  requireCurrent(s.local_only ? !graph.length && s.scope === 'global' : graph.length === ids.length);
  requireCurrent(store.captureProjection);
  const projection = graph.length ? await store.captureProjection(policy, graph) : undefined;
  const permitted = new Set(projection?.rows.map(row => row.entity_id));
  if (s.local_only) for (const item of s.local) if (!item.is_secret) permitted.add(item.id);
  if (scope) requireCurrent(permitted.has(scope));
  const layout = { mode: s.mode, focus: focus.filter(id => permitted.has(id)),
    visible: visible.filter(id => permitted.has(id)) };
  requireCurrent(layout.visible.length && (s.mode !== 'focus' || layout.focus.length));
  const revision = canonicalJson({
    version: session.version, at: session.at, connection: session.connectionId, expires: session.expiresAtMs,
    layout, scope: s.scope, excludedEntityIds, caller: auth.scopes, owner: owner.scopes,
    projection,
  });
  return { layout, revision, session };
}

export function canvasCapture(port: CapturePort) {
  return defineAction({
    name: 'capture_canvas', description: 'Explicitly capture the current permitted Canvas layout as a redacted PNG.',
    inputSchema: z.strictObject({}), outputSchema, requiredScopes, sensitivity: 'secret-aware',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    idempotency: 'none',
    async prepare(_, auth, store) {
      requireCurrent(await port.enabled(auth));
      const { layout, revision } = await store.transaction(async tx => {
        requireCurrent(tx.verifyConnectionPolicy);
        return project(port, tx, await tx.verifyConnectionPolicy(auth));
      });
      // Release policy locks before encoding so revocation can take effect.
      return { revision, image: raster(layout) };
    },
    async handler(_, { auth, store, prepared }) {
      const { revision, session } = await project(port, store, auth);
      const frame = prepared as { revision: string; image: z.infer<typeof outputSchema> };
      requireCurrent(frame.revision === revision && await port.enabled(auth));
      const latest = await port.active();
      requireCurrent(latest && latest.version === session.version && latest.connectionId === session.connectionId &&
        latest.snapshot?.streamer_mode === false && fresh(latest, auth));
      return frame.image;
    },
  });
}
