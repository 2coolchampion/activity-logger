import { textAction } from './v2-text-http';
import { notifyTenantSync } from './v2-sync-http';
import {
  ActionError,
  actionRegistry,
  assertSafeJsonInput,
  executeAction,
  listAuthorizedActions,
  satisfiesScopes,
  type ActionAuthContext,
} from '@activity-logger/core';
import type { McpServer } from '@modelcontextprotocol/server';
import { withStore } from './owner-session';

export function registerGraphTools(
  server: McpServer,
  db: Hyperdrive,
  auth: ActionAuthContext,
  env: Partial<Pick<DeployEnv, 'TENANT_SYNC' | 'TEXT_STREAMS'>> & Pick<DeployEnv, 'PUBLIC_ORIGIN'>,
  ctx: ExecutionContext,
) {
  if (satisfiesScopes(auth.scopes, ['graph:read'])) {
    const uri = 'activity://schemas';
    const mimeType = 'application/json';
    server.registerResource('Trait schemas', uri, { mimeType }, async () => {
      const result = await withStore(db, (store) =>
        executeAction(actionRegistry, 'schema_list', {}, auth, store),
      );
      return { contents: [{ uri, mimeType, text: JSON.stringify(result) }] };
    });
  }
  for (const action of listAuthorizedActions(actionRegistry, auth.scopes)) {
    if (!env.TEXT_STREAMS && action.name.startsWith('text_')) continue;
    server.registerTool(
      action.name,
      {
        description: action.description,
        annotations: action.annotations,
        inputSchema: action.inputSchema,
        outputSchema: action.outputSchema,
      },
      async (input) => {
        try {
          assertSafeJsonInput(input);
          const validated = action.name.startsWith('text_')
            ? await textAction(env, db, auth, action.name, input)
            : await withStore(db, async (store) => {
                const result = await executeAction(actionRegistry, action.name, input, auth, store);
                await notifyTenantSync(env, auth.tenantId, store.syncSeq, ctx);
                return result;
              });
          return {
            content: [{ type: 'text', text: JSON.stringify(validated) }],
            structuredContent: validated,
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              { type: 'text', text: error instanceof ActionError ? error.message : 'Action unavailable.' },
            ],
          };
        }
      },
    );
  }
}
