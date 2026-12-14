import { clearLibrary } from './library/cache';
import { createUiActionClient, type ClientOptions } from '@activity-logger/core';

export function createWebActions(options: ClientOptions) {
  async function session(path: string, body?: {
    code: string; allow_secret: boolean; allow_media?: boolean; allow_providers?: boolean;
    allow_candy_admin?: boolean; allow_playbooks?: boolean;
  }) {
    const response = await options.fetch(options.baseUrl.replace(/\/$/, '') + '/v2/session' + path, {
      method: path ? 'POST' : 'GET',
      credentials: 'include',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw Object.assign(new Error('Session request failed.'), {status:response.status});
    if (path && typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
      await clearLibrary();
      if (path === '/login') localStorage.removeItem('canvas-library-logout');
    }
    return response.json();
  }
  return {
    ...createUiActionClient(options),
    login: (code: string, options: {
      allowSecret?: boolean; media?: boolean; providers?: boolean; candyAdmin?: boolean; playbooks?: boolean;
    } = {}) => session('/login', {
      code, allow_secret: options.allowSecret ?? false, allow_media: options.media,
      allow_providers: options.providers, allow_candy_admin: options.candyAdmin, allow_playbooks: options.playbooks,
    }),
    logout: () => session('/logout'),
    session: () => session(''),
  };
}
