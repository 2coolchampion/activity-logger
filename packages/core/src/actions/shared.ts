import { z } from 'zod';
import { scopePattern, parseScopeKey } from '../scope-key.ts';
import { canReadSecrets, visible } from './entities.ts';
import {
  ActionValidationError,
  ActionForbiddenError,
  type ActionAuthContext,
  type ActionStore,
} from './contract.ts';

export const traitName = z.string().regex(/^[#a-z][a-z0-9_.:-]{0,127}$/);
export const scopeKey = z.string().regex(scopePattern);
export const jsonObject = z.record(z.string(), z.json());
export const policy = z.enum(['eager', 'lazy']);
export const revision = z.int().positive();
export const read = {
  requiredScopes: ['graph:read'],
  secretScope: 'graph:read-secret',
  sensitivity: 'secret-aware',
  idempotency: 'none',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;
export const selection = {
  scopes: z.array(scopeKey).optional(),
  include_global: z.boolean().default(true),
  include_lazy: z.boolean().default(false),
};
export function layers({
  scopes = [],
  include_global = true,
}: {
  scopes?: string[];
  include_global?: boolean;
}) {
  return [...new Set([...(include_global ? ['global'] : []), ...scopes.filter((k) => k !== 'global')])];
}
export function requireSecret(auth: ActionAuthContext, secret?: boolean) {
  if (secret && !canReadSecrets(auth.scopes)) throw new ActionForbiddenError();
}
// Lock endpoints in stable order, including the context, before checking the
// current revision. This serializes concurrent inserts for absent keys too.
export async function lockVisible(
  auth: ActionAuthContext,
  store: ActionStore,
  scope: string,
  ...ids: (string | null | undefined)[]
) {
  const context = parseScopeKey(scope)!.entityId;
  for (const id of [...new Set([...ids, context].map((id) => id?.toLowerCase()))].sort()) {
    if (id && !visible(auth, await store.findEntity(auth.tenantId, id, true, auth))) return false;
  }
  return true;
}

// Inspect raw JSON before recursive Zod parsing can drop keys or exhaust the stack.
export function assertSafeJsonInput(value: unknown, { maxDepth = 32, maxNodes = 10000 } = {}) {
  const stack = [{ value, depth: 0 }];
  let nodes = 1;
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (depth > maxDepth || nodes > maxNodes) throw new ActionValidationError();
    if (value === null || typeof value !== 'object') continue;
    for (const key of Object.getOwnPropertyNames(value)) {
      if (Array.isArray(value) && key === 'length') continue;
      if (
        (key === '__proto__' || key === 'constructor' || key === 'prototype') &&
        Object.prototype.hasOwnProperty.call(value, key)
      )
        throw new ActionValidationError();
      if (++nodes > maxNodes) throw new ActionValidationError();
      stack.push({ value: (value as Record<string, unknown>)[key], depth: depth + 1 });
    }
  }
}
