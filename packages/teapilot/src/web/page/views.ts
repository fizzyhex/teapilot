import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { shellQuote } from '../../execution/shell.js';
import type { InputObserver, Point } from './controls.js';
import type { ViewFrame, ViewMode, ViewPointer } from './render-view.mjs';
import type { PageSession } from './session.js';

export const viewModes = ['default', 'before_vs_after', 'diff', 'contact-sheet'] as const satisfies readonly ViewMode[];

/** Captures raw browser frames and the cursor position independently of their presentation. */
export class PageViews {
  private mouse?: Point;
  private before?: ViewFrame;
  private after?: ViewFrame;
  private compared = false;
  private clickError?: string;
  private contact: ViewFrame[] = [];
  private pending?: Promise<void>;
  private contactError?: string;
  readonly input: InputObserver;

  constructor(private readonly session: PageSession, private readonly full: boolean, private readonly modes: readonly ViewMode[], private readonly signal: AbortSignal, private readonly previousMouse?: Point) {
    this.input = { mouse: point => { this.mouse = point; } };
    if (modes.includes('before_vs_after') || modes.includes('diff')) {
      this.input.beforeClick = async () => {
        if (this.compared) return;
        this.compared = true;
        try { this.before = await this.capture('before click'); }
        catch (error) { this.clickError = message(error); }
      };
      this.input.afterClick = async () => {
        if (!this.before || this.after || this.clickError) return;
        try {
          await delay(200, undefined, { signal });
          if (!await session.waitForPageLoad(signal)) throw new Error('the destination was still loading after 15s');
          this.after = await this.capture('after click');
        } catch (error) { this.clickError = message(error); }
      };
    }
  }

  get mousePosition(): Point | undefined { return this.mouse; }
  get pointer(): ViewPointer | undefined {
    return this.mouse && { ...this.mouse, from: this.previousMouse };
  }

  frame(shot: { png: Buffer; offset?: Point }): ViewFrame { return viewedFrame(shot, this.pointer); }

  private async capture(label: string): Promise<ViewFrame> {
    const pointer = this.pointer;
    const shot = await this.session.screenshot(this.full, this.signal);
    return viewedFrame(shot, pointer, label);
  }

  /** Capture the initial frame before the script, then sample while its input is running. */
  async start(): Promise<void> {
    if (!this.modes.includes('contact-sheet')) return;
    try { this.contact.push(await this.capture('0.0s')); }
    catch (error) { this.contactError = message(error); return; }
    const started = performance.now();
    this.pending = (async () => {
      for (let ms = 500; ms <= 3000; ms += 500) {
        await delay(Math.max(0, started + ms - performance.now()), undefined, { signal: this.signal });
        this.contact.push(await this.capture(`${((performance.now() - started) / 1000).toFixed(1)}s`));
      }
    })().catch(error => { this.contactError = message(error); });
  }

  async finish(): Promise<void> { await this.pending; }

  frames(mode: ViewMode, final: ViewFrame | undefined): ViewFrame[] {
    if (mode === 'default' && final) return [final];
    if (mode === 'contact-sheet' && !this.contactError) return this.contact;
    if ((mode === 'before_vs_after' || mode === 'diff') && this.before && this.after) return [this.before, this.after];
    return [];
  }

  unavailable(mode: ViewMode): string {
    if (mode === 'default') return 'the screenshot was unavailable';
    if (mode === 'contact-sheet') return this.contactError ?? 'no frames were captured';
    return this.clickError ?? 'the script did not call click()';
  }
}

function viewedFrame(shot: { png: Buffer; offset?: Point }, pointer?: ViewPointer, label?: string): ViewFrame {
  const offset = shot.offset;
  if (!pointer || !offset) return { png: shot.png, label, pointer };
  const shift = (point: Point) => ({ x: point.x + offset.x, y: point.y + offset.y });
  return {
    png: shot.png, label,
    pointer: { ...shift(pointer), viewport: { x: pointer.x, y: pointer.y }, from: pointer.from && shift(pointer.from) },
  };
}

export async function renderPageFrame(frame: ViewFrame): Promise<Buffer> {
  if (!frame.pointer) return frame.png;
  return await import('./render-view.mjs')
    .then(({ renderView }) => renderView('default', [frame]))
    .then(view => view.png, () => frame.png);
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const percent = (share: number) => share >= 0.1 ? `${Math.round(share * 100)}%` : share >= 0.001 ? `${(share * 100).toFixed(1)}%` : 'under 0.1%';

/** The host renders from memory. The editable copy in the scratchpad can render the same raw inputs again. */
export async function savePageViews(
  views: PageViews, modes: readonly ViewMode[], final: ViewFrame | undefined, scratch: string,
  checked: (path: string, directory?: boolean) => Promise<string>, shown: (path: string) => string,
  shellPath: (path: string) => string, report: string[],
): Promise<Buffer | undefined> {
  const inputs = modes.map(mode => ({ mode, frames: views.frames(mode, final) })).filter(({ mode, frames }) => {
    if (frames.length) return true;
    report.push(`${mode}: ${views.unavailable(mode)}.`);
    return false;
  });
  if (!inputs.length) return;
  const dir = await checked(join(scratch, `views-${randomUUID()}`), true);
  await mkdir(dir, { recursive: true });
  const write = async (name: string, data: Buffer | string) => {
    const file = await checked(join(dir, name));
    await writeFile(file, data, { flag: 'wx' });
    return file;
  };
  const { renderView } = await import('./render-view.mjs');
  const source = await readFile(new URL('./render-view.mjs', import.meta.url), 'utf8');
  const canvasUrl = pathToFileURL(createRequire(import.meta.url).resolve('@napi-rs/canvas')).href;
  const raw = new Map<ViewFrame, string>();
  const jobs: Array<{ mode: ViewMode; target: string; frames: Array<Omit<ViewFrame, 'png'> & { name: string }> }> = [];
  let single: Buffer | undefined;
  for (const { mode, frames } of inputs) {
    const target = `${mode}.png`;
    const args: typeof jobs[number]['frames'] = [];
    for (const frame of frames) {
      const { png, label, pointer } = frame;
      let name = raw.get(frame);
      if (!name) {
        name = `frame-${raw.size + 1}.png`;
        await write(name, png);
        raw.set(frame, name);
      }
      args.push({ name, label, pointer });
    }
    const result = await renderView(mode, frames);
    if (modes.length === 1) single = result.png;
    const output = await write(target, result.png);
    jobs.push({ mode, target, frames: args });
    const summary = result.resized ? ` (${result.resized.from} → ${result.resized.to})`
      : result.changed === undefined ? '' : result.changed ? ` (${percent(result.changed)} changed, marked red)` : ' (no visible change)';
    report.push(`${mode}${summary}: ${shown(output)}`);
  }
  const script = await write('render.mjs', `${source.replace("import canvas from '@napi-rs/canvas';", `const { default: canvas } = await import('@napi-rs/canvas').catch(() => import(${JSON.stringify(canvasUrl)}));`)}
import { readFile, writeFile } from 'node:fs/promises';
const jobs = ${JSON.stringify(jobs, null, 2)};
for (const { mode, target, frames } of jobs) {
  const input = await Promise.all(frames.map(async ({ name, ...frame }) => ({
    ...frame, png: await readFile(new URL(name, import.meta.url)),
  })));
  const { png } = await renderView(mode, input);
  await writeFile(new URL(target, import.meta.url), png);
}
`);
  report.push(`rebuild these views from the saved frames:\n\`\`\`sh\nnode ${shellQuote(shellPath(script))}\n\`\`\``);
  return single;
}
