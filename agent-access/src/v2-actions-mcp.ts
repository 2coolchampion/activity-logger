import {
  ActionError,
  actionRegistry,
  executeAction,
  listAuthorizedActions,
  type ActionAuthContext,
} from '@activity-logger/core';
import type { McpServer } from '@modelcontextprotocol/server';
import { withStore } from './owner-session';

export function registerGraphTools(server: McpServer, db: Hyperdrive, auth: ActionAuthContext) {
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
