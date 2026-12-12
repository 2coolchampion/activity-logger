import { clearAllReplicas, clearTextQueues, textQueueKeys } from './sync/replica-db';

type Tab = Pick<Storage, 'removeItem'>;
export const expiryKey = 'text-expires';
export const selectedKey = 'text-selection';
export const modeKey = 'text-streamer';
const pendingMode = 'pending';

export function isStreamerMode(tab: Pick<Storage, 'getItem'>) {
  const value = tab.getItem(modeKey);
  return value === '1' || value === pendingMode;
}

// Canvas cannot drain a live editor's outbox. Defer the usual reload purge
// when those edits predate the switch, keeping the text view masked.
export function setCanvasStreamerMode(tab: Tab & Pick<Storage, 'setItem'>, enabled: boolean) {
  const pending = enabled && !streamerMode(tab, 'enable');
  if (pending) tab.removeItem(selectedKey);
  tab.setItem(modeKey, pending ? pendingMode : enabled ? '1' : '0');
}

export function restoreTextMode(tab: Tab & Pick<Storage, 'getItem'>) {
  if (tab.getItem(modeKey) === pendingMode) {
    tab.removeItem(selectedKey);
    return true;
  }
  return isStreamerMode(tab) && streamerMode(tab, 'reload');
}

export function rememberSelection(
  tab: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  current: { entity_id: string; is_secret?: boolean } | undefined,
  mask: boolean,
) {
  const id = current && !current.is_secret ? current.entity_id : '';
  if (id && !mask && !isStreamerMode(tab) && Number(tab.getItem(expiryKey)) > Date.now())
    tab.setItem(selectedKey, id);
  else tab.removeItem(selectedKey);
  return id;
}

export async function endTextAccess(tab: Tab, reason: 'denied' | 'logout', db?: IDBDatabase) {
  clearTextQueues(tab);
  tab.removeItem(expiryKey);
  if (reason === 'logout') {
    tab.removeItem('activity-graph-session');
    await clearAllReplicas(db);
  }
}

export function streamerMode(tab: Tab, action: 'enable' | 'reload') {
  if (action === 'enable' && textQueueKeys(tab).length) return false;
  clearTextQueues(tab);
  return true;
}

export function enforceExpiry(
  expiresAt: number,
  expire: () => void,
  page: EventTarget = document,
  browser: EventTarget = window,
) {
  let timer: ReturnType<typeof setTimeout>;
  function stop() {
    clearTimeout(timer);
    page.removeEventListener('visibilitychange', check);
    browser.removeEventListener('focus', check);
    browser.removeEventListener('online', check);
  }
  function check() {
    clearTimeout(timer);
    const remaining = expiresAt - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      stop();
      expire();
    } else timer = setTimeout(check, Math.min(remaining, 2147483647));
  }
  page.addEventListener('visibilitychange', check);
  browser.addEventListener('focus', check);
  browser.addEventListener('online', check);
  check();
  return stop;
}
