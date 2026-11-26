import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { stripVTControlCharacters, styleText } from 'node:util';
import { terminalColour, terminalRows, type TerminalPresentation } from '../presentation.js';
import type { ActivityUI } from '../activity.js';
import type { ComposerContext } from '../composer.js';
import { SetupScreen } from './screen.js';

export interface SetupUI extends ActivityUI {
  input(message: string, fallback?: string, secret?: boolean, signal?: AbortSignal): Promise<string>;
  choose(message: string, choices: string[], fallback?: number, signal?: AbortSignal): Promise<number>;
  confirm(message: string, signal?: AbortSignal): Promise<boolean>;
  log(message: string): void;
  /** Take over the terminal for tabbed setup, when it is interactive and large enough. */
  screen?(): SetupScreen | undefined;
}

export async function chooseMany(ui: SetupUI, message: string, choices: string[], fallback = 0): Promise<number[]> {
  ui.log(`\n${message}\n${choices.map((choice, index) => `  ${index + 1}. ${choice}`).join('\n')}`);
  for (;;) {
    const answer = (await ui.input('Choose one or more numbers, separated by commas or spaces', String(fallback + 1))).trim() || String(fallback + 1);
    const parts = answer.split(/[\s,]+/);
    const values = parts.map(Number);
    if (parts.every(part => /^\d+$/.test(part)) && values.every(value => Number.isInteger(value) && value >= 1 && value <= choices.length)) {
      return [...new Set(values.map(value => value - 1))];
    }
    ui.log(`Enter numbers from 1 to ${choices.length}, for example 1, 2.`);
  }
}

export function terminalUI(signal: AbortSignal, presentation?: TerminalPresentation): SetupUI & { close(): void; prompt(message: string, cwd: string, context?: ComposerContext): Promise<string>; keys(handlers: Record<string, () => void>): () => void } {
  const colour = terminalColour(process.stderr.isTTY) && !process.env.NODE_DISABLE_COLORS;
  const paint = (format: Parameters<typeof styleText>[0], text: string) => colour ? styleText(format, text, { validateStream: false }) : text;
  // `£` marks anything that can incur charges.
  const charge = paint(['bold', 'yellow'], '£');
  let hidden = false;
  const output = new Writable({ write(chunk, _encoding, callback) {
    if (!hidden) process.stderr.write(chunk);
    callback();
  } });
  Object.defineProperty(output, 'columns', { get: () => process.stderr.columns });
  const resize = () => output.emit('resize');
  process.stderr.on('resize', resize);
  const input = new PassThrough();
  const forward = (chunk: Buffer) => input.write(chunk);
  process.stdin.on('data', forward);
  const terminal = createInterface({ input, output, terminal: Boolean(process.stdin.isTTY) });
  // Readline must not echo stray keys into an operation's live display.
  terminal.pause();
  process.stdin.pause();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  const write = (text: string) => presentation ? presentation.write(text) : process.stderr.write(text);
  const touch = () => presentation?.touchPrompt();
  process.stdin.prependListener('data', touch);
  // Single keys while work runs (see keys): they never reach readline, and any prompt takes the keyboard back meanwhile.
  let onKey: ((chunk: Buffer) => void) | undefined, keysOn = false;
  const keysOff = () => {
    if (!keysOn || !onKey) return;
    keysOn = false;
    process.stdin.removeListener('data', onKey);
    // Paused but left raw: on Windows, leaving raw mode while a read is pending turns it into a cooked read that
    // swallows the next prompt's keys (see prompt.ts). Whoever reads next sets the mode it needs.
    process.stdin.pause();
    process.stdin.on('data', forward); process.stdin.prependListener('data', touch);
  };
  const keysBack = () => {
    if (keysOn || !onKey) return;
    keysOn = true;
    process.stdin.removeListener('data', forward); process.stdin.removeListener('data', touch);
    process.stdin.setRawMode(true);
    process.stdin.on('data', onKey);
    process.stdin.resume();
  };
  const ui = {
    activity: presentation?.activity,
    suspend: () => {
      const resume = presentation?.suspend();
      terminal.pause();
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      return () => resume?.();
    },
    log: (message: string) => {
      const format = message.trim() === 'Ready to save' ? 'bold' : /FAIL|failed|Invalid/.test(message) ? 'red' : /NOT TESTED|not tested|unverified|Not verified|Partial|Skipped/.test(message) ? 'yellow' : /PASS|Passed|Ready|saved/.test(message) ? 'green' : /^(Next:|Then:|  \w+:)/.test(message) ? 'cyan' : 'dim';
      write(`${paint(format, message)}\n`);
    },
    async input(message: string, fallback?: string, secret = false, extraSignal?: AbortSignal): Promise<string> {
      signal.throwIfAborted();
      const label = `${paint('bold', message)}${fallback !== undefined && !secret && fallback !== '' ? paint('cyan', ` [${fallback}]`) : ''}: `;
      const combined = extraSignal ? AbortSignal.any([signal, extraSignal]) : signal;
      const plainLabel = stripVTControlCharacters(label);
      presentation?.beginPrompt(label, () => secret
        ? { rows: Math.floor(plainLabel.length / (process.stderr.columns || 80)), cols: plainLabel.length % (process.stderr.columns || 80) }
        : terminal.getCursorPos());
      let submitted = false;
      let answer = '';
      const listening = keysOn;
      keysOff();
      if (secret) { process.stderr.write(label); hidden = true; }
      try {
        process.stdin.resume();
        if (process.stdin.isTTY) process.stdin.setRawMode(true);
        answer = await terminal.question(secret ? '' : label, { signal: combined });
        submitted = true;
        return answer.trim() || fallback || '';
      } finally {
        terminal.pause();
        process.stdin.pause();
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        hidden = false;
        if (secret || !submitted) process.stderr.write('\n');
        const text = plainLabel + (secret ? '' : answer);
        const occupied = submitted && terminalRows(text, process.stderr.columns || 80) !== undefined
          ? Math.floor(text.length / (process.stderr.columns || 80)) + 1 : undefined;
        presentation?.endPrompt(submitted, occupied ?? Number.MAX_SAFE_INTEGER);
        if (listening) keysBack();
      }
    },
    async choose(message: string, choices: string[], fallback = 0, extraSignal?: AbortSignal): Promise<number> {
      write(`\n${paint('bold', message)}\n\n`);
      choices.forEach((choice, index) => write(`  ${paint('cyan', String(index + 1))}. ${choice}\n`));
      for (;;) {
        const value = Number(await ui.input('Choose', String(fallback + 1), false, extraSignal));
        if (Number.isInteger(value) && value >= 1 && value <= choices.length) return value - 1;
        ui.log(`Enter a number from 1 to ${choices.length}.`);
      }
    },
    confirm: async (message: string, extraSignal?: AbortSignal) => {
      try { let r = (await ui.input(`${message} Type yes to confirm`, 'no', false, extraSignal)); return r === 'yes' || r === "ya"; }
      catch (error) { if (signal.aborted || extraSignal?.aborted) return false; throw error; }
    },
    prompt: async (message: string, cwd: string, context?: ComposerContext) => {
      const { promptInput } = await import('../prompt.js');
      keysOff(); onKey = undefined;
      terminal.pause();
      process.stdin.removeListener('data', forward);
      presentation?.pause();
      const art = presentation && context ? { begin: presentation.beginComposer.bind(presentation), end: presentation.endPrompt.bind(presentation) } : undefined;
      try { return await promptInput(message, cwd, signal, context, art); }
      finally { process.stdin.on('data', forward); }
    },
    screen: () => {
      if (!process.stdin.isTTY || !process.stderr.isTTY || process.env.TERM === 'dumb' || (process.stderr.columns || 0) < 60 || (process.stderr.rows || 0) < 24) return undefined;
      presentation?.pause();
      terminal.pause();
      // The screen reads keys itself until it closes.
      process.stdin.removeListener('data', forward);
      process.stdin.removeListener('data', touch);
      const screen = new SetupScreen({ colour, motion: presentation?.motion ?? false, onClose: () => { process.stdin.on('data', forward); process.stdin.prependListener('data', touch); } });
      screen.open();
      return screen;
    },
    /**
     * Listens for single keys while work runs, case-insensitively; Ctrl+C still interrupts. Returns how to stop.
     * Nothing is listened for unless stdin is a terminal.
     */
    keys: (handlers: Record<string, () => void>): (() => void) => {
      if (!process.stdin.isTTY) return () => undefined;
      keysOff();
      const handler = (chunk: Buffer) => {
        const key = chunk.toString('utf8');
        if (key === '\x03') { process.emit('SIGINT'); return; }
        handlers[key.toLowerCase()]?.();
      };
      onKey = handler;
      keysBack();
      return () => { if (onKey !== handler) return; keysOff(); onKey = undefined; };
    },
    close: () => { keysOff(); onKey = undefined; process.stdin.removeListener('data', forward); input.destroy(); process.stdin.pause(); process.stdin.removeListener('data', touch); process.stderr.removeListener('resize', resize); terminal.close(); },
  };
  terminal.on('SIGINT', () => process.emit('SIGINT'));
  return ui;
}
