import { assertSafeJsonInput } from './shared.ts';
import { satisfiesScopes } from '../scopes.ts';
import {
  ActionAuthError,
  ActionConflictError,
  ActionForbiddenError,
  ActionNotFoundError,
  ActionValidationError,
  canonicalJson,
  sha256Hex,
  type ActionAuthContext,
  type ActionContext,
  type ActionStore,
  type AnyActionDefinition,
} from './contract.ts';

export interface ActionModule {
  id: string;
  actions: readonly AnyActionDefinition[];
}
export type ActionRegistry = ReadonlyMap<string, AnyActionDefinition>;

export function createActionRegistry(modules: readonly ActionModule[]): ActionRegistry {
  const registry = new Map<string, AnyActionDefinition>();
  for (const module of modules) {
    for (const action of module.actions) {
      if (registry.has(action.name)) throw new Error('Duplicate action name');
      registry.set(action.name, action);
    }
  }
  return registry;
}

export function listAuthorizedActions(registry: ActionRegistry, scopes: readonly string[]) {
  return [...registry.values()]
    .filter((a) => satisfiesScopes(scopes, a.requiredScopes))
    .sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
}

function authorize(auth: ActionAuthContext, action: AnyActionDefinition) {
  if (
    !auth?.tenantId ||
    !auth.actorId ||
    !auth.ownerHash ||
    !auth.connection?.id ||
    !Number.isSafeInteger(auth.credentialEpoch) ||
    auth.credentialEpoch < 1 ||
    auth.revokedAtMs !== null ||
    (auth.expiresAtMs !== null && !(auth.expiresAtMs > Date.now()))
  )
    throw new ActionAuthError();
  if (!satisfiesScopes(auth.scopes, action.requiredScopes)) throw new ActionForbiddenError();
  action.authorizeCaller?.(auth);
}

export async function executeAction(
  registry: ActionRegistry,
  name: string,
  rawInput: unknown,
  auth: ActionAuthContext,
  store: ActionStore,
) {
  assertSafeJsonInput(rawInput);
  const action = registry.get(name);
  if (!action) throw new ActionNotFoundError();
  authorize(auth, action);
  const parsed = action.inputSchema.safeParse(rawInput);
  if (!parsed.success) throw new ActionValidationError();
  const input = parsed.data;
  const prepared = await action.prepare?.(input, auth, store);
  return store.transaction(async (tx) => {
    const verified = tx.verifyConnectionPolicy ? await tx.verifyConnectionPolicy(auth) : auth;
    authorize(verified, action);
    const ctx: ActionContext = { auth: verified, store: tx, prepared };
    const run = async () => action.outputSchema.parse(await action.handler(input, ctx));
    // Stream writes reserve action_operations in the text store, including
    // binary WebSocket edits. Only the projection transaction assigns sync_seq.
    if (action.idempotency === 'none' || action.streamReceipt) return run();
    const id = input.operation_id;
    if (typeof id !== 'string') throw new ActionValidationError();
    const payloadSha256 = await sha256Hex(canonicalJson(input));
    const prior = await tx.lockOperation(verified.tenantId, id);
    if (prior) {
      const original = registry.get(prior.actionName);
      if (original?.streamReceipt) throw new ActionConflictError('operation_id already used.');
      if (!original) throw new ActionForbiddenError();
      authorize(verified, original);
      const receipt = original.outputSchema.parse(prior.response);
      if (original.canReplay && !(await original.canReplay(receipt, ctx, prior.replayMeta)))
        throw new ActionForbiddenError();
      if (prior.actionName !== name || prior.payloadSha256 !== payloadSha256) {
        throw new ActionConflictError('operation_id was already used for a different request.');
      }
      return receipt;
    }
    if (action.strictRevision && !tx.prepareMutation) throw new ActionForbiddenError();
    // Compound handlers lock the sequence and log each affected record.
    if (!action.compoundMutation) await tx.prepareMutation?.(verified, input, action.strictRevision === true);
    const response = await run();
    if (
      action.compoundMutation &&
      ['stale_impact', 'not_found', 'conflict', 'cycle_detected'].includes(String(response.status))
    )
      return response;
    // Strict creation can reach the handler when the record is absent but
    // an endpoint is hidden. Match preparation's protected-record response.
    if (action.strictRevision && response.status === 'not_found') throw new ActionNotFoundError();
    await tx.recordOperation(verified, id, {
      actionName: name,
      compoundMutation: action.compoundMutation,
      payloadSha256,
      response,
      replayMeta: ctx.replayMeta,
    });
    return response;
  });
}
