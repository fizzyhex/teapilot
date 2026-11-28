/** Key names as KeyboardEvent.key gives them, with the codes Chrome needs to dispatch them as real key presses. */
const named: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 }, ' ': { code: 'Space', keyCode: 32, text: ' ' },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 },
  Shift: { code: 'ShiftLeft', keyCode: 16 }, Control: { code: 'ControlLeft', keyCode: 17 }, Alt: { code: 'AltLeft', keyCode: 18 }, Meta: { code: 'MetaLeft', keyCode: 91 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, { code: `F${index + 1}`, keyCode: 112 + index }])),
};
const aliases: Record<string, string> = { Space: ' ', Esc: 'Escape', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Return: 'Enter', Ctrl: 'Control', Cmd: 'Meta' };
const symbols: Record<string, string> = { '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote' };

/** Input.dispatchKeyEvent's fields for a key, or undefined for a name Chrome would not know. */
export function keyEvent(name: string): { key: string; code: string; windowsVirtualKeyCode: number; text?: string } | undefined {
  const key = aliases[name] ?? name;
  const known = named[key];
  if (known) return { key, code: known.code, windowsVirtualKeyCode: known.keyCode, ...known.text ? { text: known.text } : {} };
  if ([...key].length !== 1) return undefined;
  const upper = key.toUpperCase();
  const code = /[a-z]/i.test(key) ? `Key${upper}` : /\d/.test(key) ? `Digit${key}` : symbols[key] ?? '';
  return { key, code, windowsVirtualKeyCode: /[a-z\d]/i.test(key) ? upper.charCodeAt(0) : 0, text: key };
}

/** Input.dispatch*Event's modifier bits. */
export function modifierBits(modifiers: unknown): number {
  const list = Array.isArray(modifiers) ? modifiers.map(String) : [];
  return (list.includes('Alt') ? 1 : 0) | (list.some(entry => ['Control', 'Ctrl'].includes(entry)) ? 2 : 0) | (list.some(entry => ['Meta', 'Cmd'].includes(entry)) ? 4 : 0) | (list.includes('Shift') ? 8 : 0);
}

/**
 * The helpers a page script gets, as source. Each sends real (trusted) input through the browser rather than a
 * synthetic event, which pages such as games and anything needing a user gesture ignore. They reach the host
 * through a binding and wait for it to finish.
 */
export const helperSource = String.raw`
const __call = (op, args) => new Promise((resolve, reject) => {
  const id = Math.random().toString(36).slice(2);
  const pending = (globalThis.__teapilotPending ??= new Map());
  pending.set(id, { resolve, reject });
  globalThis.__teapilotInput(JSON.stringify({ id, run: __teapilotRun, op, args }));
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const $ = selector => document.querySelector(selector), $$ = selector => [...document.querySelectorAll(selector)];
const __normalize = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const __byText = (selector, text) => {
  const wanted = __normalize(text);
  if (!wanted) throw new Error('text selector needs text');
  const matches = $$(selector).filter(element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    .map(element => ({ element, text: __normalize(element.innerText ?? element.textContent ?? '') }));
  return (matches.find(match => match.text === wanted) ?? matches.find(match => match.text.includes(wanted)))?.element;
};
const __resolve = target => {
  if (typeof target !== 'string') return target;
  if (target.startsWith('text=')) return __byText('button, a, label, [role="button"], [role="link"]', target.slice(5));
  try { return $(target); }
  catch (error) {
    // Also accept the common selector:has-text("text") form, including comma-separated alternatives.
    const part = /\s*([^,]+?):has-text\(\s*(?:"([^"]*)"|'([^']*)')\s*\)\s*(,\s*(?=\S)|$)/gy;
    let found;
    let end = 0;
    for (const match of target.matchAll(part)) {
      found ??= __byText(match[1].trim(), match[2] ?? match[3]);
      end = match.index + match[0].length;
    }
    if (end && end === target.length) return found;
    throw error;
  }
};
const __point = target => {
  if (target === undefined) return { x: innerWidth / 2, y: innerHeight / 2 };
  if (target && typeof target === 'object' && !(target instanceof Element)) return { x: Number(target.x), y: Number(target.y) };
  const element = typeof target === 'string' ? document.querySelector(target) : target;
  if (!element) throw new Error('no element matches ' + target);
  element.scrollIntoView({ block: 'center', inline: 'center' });
  const box = element.getBoundingClientRect();
  if (!box.width && !box.height) throw new Error('the element is not visible: ' + target);
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
};
const __hitPoint = (element, label = false) => {
  element.scrollIntoView({ block: 'center', inline: 'center' });
  const box = element.getBoundingClientRect();
  const left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
  const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
  if (left >= right || top >= bottom) return;
  const y = (top + bottom) / 2;
  for (const fraction of label ? [0.5, 0.1, 0.9] : [0.5]) {
    const x = left + (right - left) * fraction;
    const hit = document.elementFromPoint(x, y);
    if (hit && element.contains(hit) && (!label || !hit.closest('a, button, input, select, textarea'))) return { x, y };
  }
};
const click = (target, options = {}) => {
  const element = __resolve(target);
  if (typeof target === 'string' && !element) throw new Error('no element matches ' + target);
  if (!(element instanceof Element)) return __call('click', { ...__point(target), ...options });
  let point = __hitPoint(element);
  if (!point && element instanceof HTMLInputElement && ['checkbox', 'radio'].includes(element.type)) {
    for (const label of element.labels ?? []) {
      point = __hitPoint(label, true);
      if (point) break;
    }
  }
  if (!point) throw new Error('the element is hidden or covered: ' + (typeof target === 'string' ? target : element.localName));
  return __call('click', { ...point, ...options });
};
const drag = (from, to, options = {}) => __call('drag', { from: __point(from), to: __point(to), ...options });
const move = (target, options = {}) => __call('move', { ...__point(target), ...options });
const mouseDown = (button = 'left') => __call('mouseDown', { button });
const mouseUp = (button = 'left') => __call('mouseUp', { button });
const wheel = (dy, target) => __call('wheel', { ...__point(target), dy });
const press = (key, options = {}) => __call('press', { key, ...options });
const keyDown = (key, options = {}) => __call('keyDown', { key, ...options });
const keyUp = (key, options = {}) => __call('keyUp', { key, ...options });
const type = text => __call('type', { text: String(text) });
const fill = async (target, text) => {
  const field = typeof target === 'string' ? $(target) : target;
  const editable = field instanceof HTMLTextAreaElement ||
    field instanceof HTMLInputElement && ['text', 'search', 'tel', 'url', 'email', 'password'].includes(field.type);
  if (!editable || field.matches(':disabled, [readonly]') || !field.checkVisibility({ visibilityProperty: true })) {
    throw new Error('fill needs a visible, editable text input or textarea');
  }
  field.focus();
  field.select();
  if (field.getRootNode().activeElement !== field) throw new Error('could not focus the field');
  const value = String(text);
  if (value) await __call('insertText', { text: value });
  else await press('Backspace');
};
// Relative mouse movement, as a pointer-locked page (a first-person camera) reads it: movementX/Y, a frame per step.
const look = async (dx, dy = 0, options = {}) => {
  const steps = Math.max(1, Math.min(120, options.steps ?? Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 25)));
  let sentX = 0, sentY = 0;
  for (let step = 1; step <= steps; step++) {
    const movementX = Math.round(dx * step / steps) - sentX, movementY = Math.round(dy * step / steps) - sentY;
    sentX += movementX; sentY += movementY;
    await __call('look', { movementX, movementY, buttons: options.buttons });
    if (step < steps) await new Promise(resolve => requestAnimationFrame(resolve));
  }
};
const waitFor = async (check, timeout = 5000) => {
  const until = Date.now() + timeout;
  for (;;) {
    const found = typeof check === 'string' ? document.querySelector(check) : await check();
    if (found) return found;
    if (Date.now() > until) throw new Error('waitFor timed out after ' + timeout + ' ms: ' + check);
    await sleep(50);
  }
};
`;

/** Relative motion for the emulated pointer lock, which leaves the operating system cursor alone. */
export const relativeMotion = String.raw`({ movementX, movementY, buttons }) => {
  const clientX = innerWidth / 2, clientY = innerHeight / 2;
  const target = document.pointerLockElement ?? document.elementFromPoint(clientX, clientY) ?? document.body;
  const init = { bubbles: true, composed: true, cancelable: true, movementX, movementY, clientX, clientY, buttons };
  target.dispatchEvent(new PointerEvent('pointermove', { ...init, pointerType: 'mouse', isPrimary: true }));
  target.dispatchEvent(new MouseEvent('mousemove', init));
}`;
