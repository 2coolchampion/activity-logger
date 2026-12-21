import { assertSafeJsonInput } from './actions/shared.ts';
import { z } from 'zod';
import {
  actionRegistry,
  playbookActionModule,
  createActionRegistry,
  syncActionRegistry,
  ActionError,
  ActionConflictError,
  ActionNotFoundError,
  ActionValidationError,
  type RegisteredAction,
} from './actions/index.ts';

const playbookSchemas = createActionRegistry([playbookActionModule]);
type Action<Name> = Extract<RegisteredAction, { name: Name }>;
type ActionName = RegisteredAction['name'];
type Input<Name> = z.input<Action<Name>['inputSchema']>;
type Output<Name> = z.output<Action<Name>['outputSchema']>;

export interface ClientOptions {
  baseUrl: string;
  fetch: typeof fetch;
  token?: string;
}

export function createUiActionClient(options: ClientOptions) {
  const url = options.baseUrl.replace(/\/$/, '') + '/v2/actions';
  async function request(path: string, body?: string) {
    const headers = new Headers();
    if (options.token) headers.set('Authorization', 'Bearer ' + options.token);
    if (body) headers.set('Content-Type', 'application/json');
    const init = {
      method: body ? 'POST' : 'GET',
      credentials: 'include',
      headers,
      body,
      redirect: 'error',
    } as const;
    const response = await options.fetch(url + path, init);
    if (response.status === 409) {
      const conflict = (await response.json()) as { details?: ActionConflictError['details'] };
      throw new ActionConflictError('Action conflict.', conflict.details);
    }
    if (!response.ok) throw new ActionError(response.status, 'request_failed', 'Action request failed.');
    return response.json();
  }
  const discovery = z.strictObject({ actions: z.array(z.object({ name: z.string() }).passthrough()) });
  return {
    async discover() {
      return discovery.parse(await request(''));
    },
    async discoverSync() {
      return discovery.parse(await request('?sync=1'));
    },
    async invoke<Name extends ActionName>(name: Name, input: Input<Name>): Promise<Output<Name>> {
      const normal = actionRegistry.get(name) ?? playbookSchemas.get(name);
      const sync = !normal;
      const action = normal ?? syncActionRegistry.get(name);
      if (!action) throw new ActionNotFoundError();
      assertSafeJsonInput(input);
      const parsed = action.inputSchema.safeParse(input);
      if (!parsed.success) throw new ActionValidationError();
      const result = await request('/' + name + (sync ? '?sync=1' : ''), JSON.stringify(parsed.data));
      return action.outputSchema.parse(result) as Output<Name>;
    },
  };
}
