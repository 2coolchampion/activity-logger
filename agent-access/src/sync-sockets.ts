import { z } from 'zod';

export const credential = z.object({
  connectionId: z.string().min(1),
  expiresAtMs: z.int().positive().nullable(),
  credentialEpoch: z.int().positive(),
});
export const revocation = z.union([
  z.strictObject({ connectionId: z.string().min(1) }),
  z.strictObject({ minCredentialEpoch: z.int().positive() }),
]);

// Only the Worker can call this binding. Never forward client identity headers.
export async function revokeSockets(
  binding: DeployEnv['TENANT_SYNC'] | undefined,
  tenant: string,
  reason: z.infer<typeof revocation>,
) {
  if (!binding) return;
  const stub = binding.get(binding.idFromName(tenant));
  const response = await stub.fetch('https://tenant/revoke', { method: 'POST', body: JSON.stringify(reason) });
  if (!response.ok) throw new Error('Socket revocation failed.');
}

type Delivery = z.infer<typeof revocation> | { seq?: number; active: Map<string, number> };
export function deliver(socket: WebSocket, event: Delivery) {
  const auth = credential.safeParse(socket.deserializeAttachment()).data;
  if (
    !auth ||
    (auth.expiresAtMs !== null && auth.expiresAtMs <= Date.now()) ||
    ('connectionId' in event && auth.connectionId === event.connectionId) ||
    ('minCredentialEpoch' in event && auth.credentialEpoch < event.minCredentialEpoch) ||
    ('active' in event && event.active.get(auth.connectionId) !== auth.credentialEpoch)
  ) {
    socket.close(1008, 'revoked');
    return;
  }
  if ('seq' in event && event.seq) {
    try {
      socket.send(JSON.stringify({ type: 'sync_tick', seq: event.seq }));
    } catch {
      socket.close(1011);
    }
  }
}
