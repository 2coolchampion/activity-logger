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

export function registerGraphTools(server: McpServer, db: Hyperdrive, auth: ActionAuthContext) {
  if (satisfiesScopes(auth.scopes, ['graph:read'])) {
    const uri = 'activity://schemas';
    const mimeType = 'application/json';
    server.registerResource('Trait schemas', uri, { mimeType }, async () => {
      const result = await withStore(db, (store) => executeAction(actionRegistry, 'schema_list', {}, auth, store));
      return { contents: [{ uri, mimeType, text: JSON.stringify(result) }] };
    });
  }
  for (const action of listAuthorizedActions(actionRegistry, auth.scopes)) {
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
          const validated = await withStore(db, (store) =>
            executeAction(actionRegistry, action.name, input, auth, store),
          );
          return { content: [{ type: 'text', text: JSON.stringify(validated) }], structuredContent: validated };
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
