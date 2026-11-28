/**
 * Runs in every page before its own scripts. A real pointer lock confines the operating system's cursor to the browser
 * window: on Windows that is the cursor of the person at the computer, even with the browser headless. Pages get an
 * emulated lock instead: the element is reported locked, pointerlockchange fires as it would, and Escape releases it.
 * The agent's relative input uses that lock to decide how to move.
 */
export const pointerLockShim = `(() => {
  const request = Element.prototype.requestPointerLock;
  if (!request || request.__teapilot) return;
  let locked = null;
  const current = () => locked && locked.isConnected ? locked : null;
  const changed = () => {
    if (window === window.top) {
      try { globalThis.__teapilotNotice(JSON.stringify({ kind: 'pointerLock', detail: Boolean(current()) })); } catch {}
    }
    queueMicrotask(() => document.dispatchEvent(new Event('pointerlockchange', { bubbles: true })));
  };
  const lock = function () { if (locked !== this) { locked = this; changed(); } return Promise.resolve(); };
  Object.defineProperty(lock, '__teapilot', { value: true });
  Element.prototype.requestPointerLock = lock;
  Document.prototype.exitPointerLock = function () { if (locked) { locked = null; changed(); } };
  Object.defineProperty(Document.prototype, 'pointerLockElement', { configurable: true, get: current });
  if (globalThis.ShadowRoot) Object.defineProperty(ShadowRoot.prototype, 'pointerLockElement', { configurable: true, get() { const element = current(); return element && element.getRootNode() === this ? element : null; } });
  addEventListener('keydown', event => { if (event.key === 'Escape' && locked) document.exitPointerLock(); }, true);
})();`;
