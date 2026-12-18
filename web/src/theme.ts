export const themes = ['system', 'light', 'dark'] as const;
export type Theme = typeof themes[number];
const key = 'activity.theme.v1';
const listeners = new Set<() => void>();
const valid = (value: unknown): Theme => value === 'light' || value === 'dark' ? value : 'system';
let current: Theme = 'system';
try { current = valid(localStorage.getItem(key)); } catch { /* Private browsing. */ }

export const getTheme = () => current;

function apply(choice: Theme) {
  current = choice;
  const { dataset } = document.documentElement;
  if (choice === 'system') delete dataset.theme;
  else dataset.theme = choice;
  const dark = choice === 'dark' || (choice === 'system' && media.matches);
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = dark ? '#171717' : '#ffffff';
  listeners.forEach(listener => listener());
}

const media = matchMedia('(prefers-color-scheme: dark)');
media.addEventListener('change', () => { if (current === 'system') apply(current); });
window.addEventListener('storage', event => {
  if (event.key === key || event.key === null) apply(valid(event.newValue));
});
apply(current);

export function setTheme(choice: Theme) {
  apply(valid(choice));
  try { localStorage.setItem(key, current); } catch { /* Retain the tab choice. */ }
}

export function subscribeTheme(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
