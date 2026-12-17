import { expect, test, vi } from 'vitest';
import { enforceExpiry } from '../src/library/expiry';

test.each(['timeout', 'visibilitychange', 'focus', 'online'])('offline expiry triggers revocation on %s', event => {
  vi.useFakeTimers();
  const events = new EventTarget();
  const expire = vi.fn();
  const stop = enforceExpiry(Date.now() + 500, expire, events, events);
  try {
    vi.advanceTimersByTime(499);
    expect(expire).not.toHaveBeenCalled();
    if (event === 'timeout') vi.advanceTimersByTime(1);
    else {
      vi.setSystemTime(Date.now() + 1000);
      events.dispatchEvent(new Event(event));
    }
    expect(expire).toHaveBeenCalledOnce();
  } finally { stop(); vi.useRealTimers(); }
});
