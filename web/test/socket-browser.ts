import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { onTestFinished, vi } from 'vitest';

// Minimal DOM for mounting the real React effects in the Node test suite.
class ElementStub extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  children: ElementStub[] = [];
  textContent = '';
  set nodeValue(value: string) { this.textContent = value; }
  value = '';
  constructor(readonly tagName: string) { super(); }
  get options() { return this.children; }
  setAttribute() {}
  removeAttribute() {}
  appendChild(child: ElementStub) { this.children.push(child); }
  removeChild(child: ElementStub) { this.children.splice(this.children.indexOf(child), 1); }
  insertBefore(child: ElementStub, before: ElementStub) {
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  text(): string { return this.textContent + this.children.map(child => child.text()).join(''); }
}

export function socketBrowser() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const network = { onLine: true };
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn(() => { this.readyState = 3; });
    onopen?: () => void;
    onmessage?: (event: { data: string | Uint8Array }) => void;
    onclose?: (event: { code: number }) => void;
    constructor() { sockets.push(this); }
    finish(code = 1006) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('navigator', network);
  vi.stubGlobal('location', new URL('https://journal.test/?presence=1'));
  vi.stubGlobal('HTMLElement', ElementStub);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    HTMLIFrameElement: class {}, setTimeout, clearTimeout, fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    visibilityState: 'visible', hasFocus: () => true, defaultView: window,
    createElement: (tag: string) => new ElementStub(tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new ElementStub('#text'), { textContent: text }),
  }));
  const container = new ElementStub('DIV');
  const root = createRoot(container as unknown as HTMLElement);
  const unmount = () => act(() => root.unmount());
  onTestFinished(() => {
    unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  return {
    network, sockets,
    mount: (node: ReactNode) => act(async () => root.render(node)),
    text: () => container.text(),
    event: (name: string) => act(() => { window.dispatchEvent(new Event(name)); }),
    advance: (ms: number) => act(() => { vi.advanceTimersByTime(ms); }),
  };
}
