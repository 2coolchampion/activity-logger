export const scopePattern =
  /^(?:global|entity:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|client:[a-z0-9][a-z0-9_.:-]{0,127})$/;
export function parseScopeKey(key: string) {
  if (!scopePattern.test(key)) return null;
  if (key === 'global') return { kind: 'global', key, entityId: null } as const;
  if (key.startsWith('entity:')) return { kind: 'entity', key, entityId: key.slice(7) } as const;
  return { kind: 'client', key, entityId: null } as const;
}

export function computeFreshness(
  verified_at: string | null,
  stale_after: string | null,
  nowMs: number,
  source_sensor_id: string | null = null,
) {
  const status = !verified_at
    ? 'unverified'
    : stale_after && Date.parse(stale_after) <= nowMs
      ? 'stale'
      : 'fresh';
  return { status, verified_at, stale_after, source_sensor_id } as const;
}
