import { createUiActionClient, type ClientOptions } from '@activity-logger/core';

export function createWebActions(options: ClientOptions) {
  async function session(path: string, code?: string) {
    const response = await options.fetch(options.baseUrl.replace(/\/$/, '') + '/v2/session' + path, {
      method: path ? 'POST' : 'GET',
      credentials: 'include',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: code === undefined ? undefined : JSON.stringify({ code }),
    });
    if (!response.ok) throw new Error('Session request failed.');
    return response.json();
  }
  return {
    ...createUiActionClient(options),
    login: (code: string) => session('/login', code),
    logout: () => session('/logout'),
    session: () => session(''),
  };
}
