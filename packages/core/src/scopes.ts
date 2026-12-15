export const legacyScopes = ['notes:synced-query', 'notes:synced-write', 'offline_access'] as const;
export const retiredScope = 'notes:read';
export const graphScopes = [
  'graph:read',
  'graph:read-secret',
  'graph:write',
  'media:write',
  'schema:write',
  'ui:context',
  'ui:control',
] as const;
export type GraphScope = (typeof graphScopes)[number];
export type Scope = GraphScope | (typeof legacyScopes)[number];
const supported = new Set<string>([...legacyScopes, ...graphScopes]);

export function validScopes(scopes: readonly string[]): scopes is readonly Scope[] {
  return (
    Array.isArray(scopes) &&
    scopes.every((scope) => supported.has(scope)) &&
    (!scopes.includes('graph:read-secret') || scopes.includes('graph:read'))
  );
}

export function satisfiesScopes(scopes: readonly string[], required: readonly Scope[]) {
  return validScopes(scopes) && required.every((scope) => scopes.includes(scope));
}
