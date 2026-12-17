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
