import { createUiActionClient, type ClientOptions } from '@activity-logger/core';

export function createWebActions(options: ClientOptions) {
  async function session(path: string, body?: { code: string; allow_secret: boolean }) {
    const response = await options.fetch(options.baseUrl.replace(/\/$/, '') + '/v2/session' + path, {
      method: path ? 'POST' : 'GET',
      credentials: 'include',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw Object.assign(new Error('Session request failed.'), {status:response.status});
    return response.json();
  }
  return {
    ...createUiActionClient(options),
    login: (code: string, { allowSecret = false }: { allowSecret?: boolean } = {}) =>
      session('/login', { code, allow_secret: allowSecret }),
    logout: () => session('/logout'),
    session: () => session(''),
  };
}
