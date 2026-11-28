import { setTimeout as delay } from 'node:timers/promises';
import type { Cdp } from './cdp.js';
import { keyEvent, modifierBits, relativeMotion } from './input.js';

type Point = { x: number; y: number };
const buttonBits = { left: 1, right: 2, middle: 4 };
type Button = keyof typeof buttonBits;
const point = (value: unknown): Point => {
  const { x, y } = (value ?? {}) as Point;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('input needs a viewport point');
  return { x, y };
};
const buttonOf = (value: unknown): Button => {
  if (value === undefined) return 'left';
  if (value === 'left' || value === 'right' || value === 'middle') return value;
  throw new Error('mouse button must be left, right or middle');
};

/** The presses owned by one script, with coordinates shared across scripts in the same tab. */
export class PageControls {
  private readonly keys = new Map<string, string>();
  private readonly buttons = new Set<Button>();

  constructor(private readonly cdp: Cdp, private readonly page: string, private readonly cursor: Point, readonly signal: AbortSignal) {}

  private send(method: string, params: Record<string, unknown>, signal = this.signal): Promise<unknown> {
    return this.cdp.send(method, params, this.page, 15_000, signal);
  }

  private mask(): number {
    return [...this.buttons].reduce((mask, button) => mask | buttonBits[button], 0);
  }

  private mouse(type: string, position: Point, modifiers: number, fields: Record<string, unknown> = {}, signal = this.signal): Promise<unknown> {
    return this.send('Input.dispatchMouseEvent', { type, ...position, modifiers, button: 'none', buttons: this.mask(), ...fields }, signal);
  }

  private async move(to: Point, steps: number, duration: number, modifiers: number): Promise<void> {
    const from = { ...this.cursor };
    const started = performance.now();
    for (let step = 1; step <= steps; step++) {
      this.signal.throwIfAborted();
      const wait = started + duration * step / steps - performance.now();
      if (wait > 0) await delay(wait, undefined, { signal: this.signal });
      const pos = { x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps };
      Object.assign(this.cursor, pos);
      await this.mouse('mouseMoved', pos, modifiers);
    }
  }

  private async mouseButton(down: boolean, button: Button, clickCount: number, modifiers: number, signal = this.signal): Promise<void> {
    // Remember a press before sending it, since the event may be delivered before its acknowledgement is cancelled.
    if (down) this.buttons.add(button);
    await this.mouse(down ? 'mousePressed' : 'mouseReleased', this.cursor, modifiers, {
      button, clickCount, buttons: down ? this.mask() : this.mask() & ~buttonBits[button],
    }, signal);
    if (!down) this.buttons.delete(button);
  }

  private async key(down: boolean, name: string, modifiers: number, signal = this.signal): Promise<void> {
    const event = keyEvent(name);
    if (!event) throw new Error(`unknown key ${JSON.stringify(name)}; use KeyboardEvent.key names such as ArrowUp, Enter or a`);
    const { text, ...rest } = event;
    const id = event.code || event.key;
    if (down) this.keys.set(id, name);
    const pressed = [...this.keys].flatMap(([key, value]) => down || key !== id ? [value] : []);
    await this.send('Input.dispatchKeyEvent', {
      type: down ? text ? 'keyDown' : 'rawKeyDown' : 'keyUp', modifiers: modifiers | modifierBits(pressed), ...rest,
      ...(down && text ? { text, unmodifiedText: text } : {}),
    }, signal);
    if (!down) this.keys.delete(id);
  }

  async perform(op: string, args: Record<string, unknown>, contextId: number): Promise<void> {
    this.signal.throwIfAborted();
    const modifiers = modifierBits(args.modifiers) | modifierBits([...this.keys.values()]);
    if (op === 'move' || op === 'drag') {
      const duration = Number(args.duration ?? 0);
      const steps = op === 'drag' ? Math.max(2, Math.min(60, Number(args.steps ?? 12))) : Number(args.steps ?? Math.max(1, Math.ceil(duration / 16)));
      if (!Number.isFinite(duration) || duration < 0 || duration > 10_000 || !Number.isInteger(steps) || steps < 1 || steps > 1000) {
        throw new Error('move needs 1 to 1000 steps and a duration in milliseconds from 0 to 10000');
      }
      if (op === 'move') await this.move(point(args), steps, duration, modifiers);
      else {
        const to = point(args.to), button = buttonOf(args.button);
        await this.move(point(args.from), 1, 0, modifiers);
        await this.mouseButton(true, button, 1, modifiers);
        await this.move(to, steps, duration, modifiers);
        await this.mouseButton(false, button, 1, modifiers);
      }
    } else if (op === 'click') {
      const button = buttonOf(args.button), count = Number(args.count ?? 1);
      await this.move(point(args), 1, 0, modifiers);
      for (let index = 1; index <= count; index++) {
        await this.mouseButton(true, button, index, modifiers);
        await this.mouseButton(false, button, index, modifiers);
      }
    } else if (op === 'mouseDown' || op === 'mouseUp') {
      await this.mouseButton(op === 'mouseDown', buttonOf(args.button), 1, modifiers);
    } else if (op === 'wheel') {
      const { dy } = args;
      if (typeof dy !== 'number' || !Number.isFinite(dy)) throw new Error('wheel needs a pixel delta');
      await this.mouse('mouseWheel', point(args), modifiers, { deltaX: 0, deltaY: dy });
    } else if (op === 'look') {
      const { movementX, movementY } = args;
      if (typeof movementX !== 'number' || typeof movementY !== 'number') throw new Error('look needs finite mouse deltas');
      await this.send('Runtime.evaluate', { contextId, expression: `(${relativeMotion})(${JSON.stringify({ movementX, movementY, buttons: args.buttons ?? this.mask() })})` });
    } else if (op === 'press' || op === 'keyDown' || op === 'keyUp') {
      const name = String(args.key), keyModifiers = modifierBits(args.modifiers);
      if (op !== 'keyUp') await this.key(true, name, keyModifiers);
      if (op === 'press') await delay(Math.max(0, Math.min(10_000, Number(args.hold ?? 0))), undefined, { signal: this.signal });
      if (op !== 'keyDown') await this.key(false, name, keyModifiers);
    } else if (op === 'insertText') {
      await this.send('Input.insertText', { text: String(args.text) });
    } else if (op === 'type') {
      for (const character of String(args.text).slice(0, 2000)) {
        const name = character === '\n' ? 'Enter' : character;
        if (keyEvent(name)) {
          await this.key(true, name, modifiers);
          await this.key(false, name, modifiers);
        } else await this.send('Input.insertText', { text: character });
      }
    } else throw new Error(`unknown input ${op}`);
  }

  /** Release the script's inputs even when its own signal is already aborted. */
  async release(): Promise<void> {
    const signal = AbortSignal.timeout(2000);
    // Send every release even if Chrome is slow to acknowledge the first one.
    const releases: Promise<void>[] = [];
    for (const button of [...this.buttons].reverse()) {
      this.buttons.delete(button);
      releases.push(this.mouseButton(false, button, 1, modifierBits([...this.keys.values()]), signal));
    }
    for (const [id, name] of [...this.keys].reverse()) {
      this.keys.delete(id);
      releases.push(this.key(false, name, 0, signal));
    }
    await Promise.allSettled(releases);
  }
}
