import { canReadSecrets, type ActionAuthContext } from '../index.ts';

// All graph reads reserve the same first three parameters.
export function permissions(auth: ActionAuthContext) {
  return [auth.tenantId, auth.excludedEntityIds, canReadSecrets(auth.scopes)];
}
export function graphVisible(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM android_hidden_entities hidden
    WHERE hidden.tenant_id=${alias}.tenant_id AND hidden.entity_id=${alias}.entity_id)`;
}
export function allowed(alias: string, inbound = false) {
  return `(${alias}.entity_id IS NOT NULL AND ${inbound ? 'true' : graphVisible(alias)} AND ${alias}.deleted_at IS NULL AND
 NOT (${alias}.entity_id=ANY($2::uuid[])) AND ($3::boolean OR NOT ${alias}.is_secret))`;
}

export const traitEntities = `JOIN entities e USING(tenant_id,entity_id)
 LEFT JOIN entities c ON c.tenant_id=t.tenant_id AND c.entity_id=t.scope_entity_id`;
export const traitVisibility = `NOT EXISTS (SELECT 1 FROM managed_trait_schemas m WHERE m.tenant_id=t.tenant_id AND m.trait_name=t.trait_name) AND t.tenant_id=$1 AND ${allowed('e')} AND ($3 OR NOT t.is_secret)
 AND (t.scope_entity_id IS NULL OR ${allowed('c')})`;
export const protectedData = '(t.is_secret OR e.is_secret OR coalesce(c.is_secret,false))';
