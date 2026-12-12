import {
  ActionError,
  ActionValidationError,
  canonicalJson,
  createUiActionClient,
  type ClientOptions,
  type RegisteredAction,
} from '../index.ts';

interface CliDependencies extends ClientOptions {
  token: string;
  stdout(line: string): void;
  stderr(line: string): void;
}

export async function runCli(argv: string[], deps: CliDependencies): Promise<number> {
  try {
    if (!deps.token) throw new ActionValidationError();
    const client = createUiActionClient({
      ...deps,
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('X-Action-Transport', 'cli');
        return deps.fetch(url, { ...init, headers });
      },
    });
    const [command, name, flag, input] = argv;
    if (command === 'discover' && argv.length === 1) {
      deps.stdout(canonicalJson(await client.discover()));
    } else if (command === 'invoke' && name && flag === '--input' && input && argv.length === 4) {
      deps.stdout(canonicalJson(await client.invoke(name as RegisteredAction['name'], JSON.parse(input))));
    } else throw new ActionValidationError();
    return 0;
  } catch (error) {
    deps.stderr(canonicalJson({ error: error instanceof ActionError ? error.code : 'invalid_request' }));
    return 1;
  }
}
