import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

const bootstrap = readFileSync(new URL('../index.html', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1];
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it.each(['light', 'dark', 'system', 'invalid', null])('first paint and live theme agree for %s', async choice => {
  const media = Object.assign(new EventTarget(), { matches: true });
  const meta = { content: '' };
  const root = { dataset: {} };
  const env = {
    window: new EventTarget(),
    matchMedia: () => media,
    document: { documentElement: root, querySelector: () => meta },
    localStorage: {
      getItem(key: string) {
        expect(key).toBe('activity.theme.v1');
        if (!choice) throw Error('Denied');
        return choice;
      },
      setItem() { throw Error('Denied'); },
    },
  };
  for (const [key, value] of Object.entries(env)) vi.stubGlobal(key, value);
  runInNewContext(bootstrap!, env);
  const system = choice !== 'light' && choice !== 'dark';
  expect(root.dataset).toEqual(system ? {} : { theme: choice });
  expect(meta.content).toBe(choice === 'light' ? '#ffffff' : '#171717');
  const theme = await import('../src/theme');
  const dispose = theme.subscribeTheme(() => {});
  expect(theme.getTheme()).toBe(system ? 'system' : choice);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  expect(meta.content).toBe(choice === 'dark' ? '#171717' : '#ffffff');
  theme.setTheme('dark');
  expect(theme.getTheme()).toBe('dark');
  expect(meta.content).toBe('#171717');
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'activity.theme.v1', newValue: 'system' }));
  expect(root.dataset).toEqual({});
  expect(meta.content).toBe('#ffffff');
  dispose();
});
