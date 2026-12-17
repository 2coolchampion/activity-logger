import { fitPresence, presenceLimit, focusCommand, parseHeartbeat, type PresenceSnapshot } from '@activity-logger/core/presence';

export function encodePresence(snapshot: PresenceSnapshot) {
  const encoder = new TextEncoder();
  const fitted = fitPresence(snapshot, candidate =>
    encoder.encode(JSON.stringify({ snapshot: candidate })).length <= presenceLimit);
  const frame = JSON.stringify({ snapshot: fitted });
  return parseHeartbeat(frame) ? frame : JSON.stringify({ snapshot: null });
}

export function remoteTargets(raw: string, permitted: (id: string) => boolean) {
  try {
    const command = focusCommand.safeParse(JSON.parse(raw)).data;
    if (!command?.entity_ids.every(id => !id.startsWith('local:'))) return;
    const ids = command.entity_ids.map(id => id.toLowerCase());
    if (ids.every(permitted)) return ids;
  } catch {
    // Ignore acknowledgements and malformed frames.
  }
}
