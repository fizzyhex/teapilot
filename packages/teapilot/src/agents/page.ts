import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { Type, type ImageContent, type TextContent } from '@earendil-works/pi-ai';
import { PolicyDenied, within, type ExecutionPolicy } from '../execution/policy.js';
import { modelImage } from '../workspace/images.js';
import { checkUrl, WebRefusal, type AddressPolicy } from '../web/policy.js';
import type { Runner } from '../web/agent-browser.js';
import { diffScreens } from '../web/page/diff.js';
import type { SiteFiles } from '../web/page/host.js';
import { fullPageLimit, PageSession, viewportOf, type PageEvents, type ScriptResult } from '../web/page/session.js';
import { noteViewed } from '../web/page/viewed.js';

/** What page tools need from the session that offers them. */
export interface PageToolOptions {
  /** The file tools' policy: pages are served from its root, and only files it lets the agent read. */
  policy: ExecutionPolicy;
  /** The agent-browser executable. */
  bin: string;
  stateDir: string;
  vision: boolean;
  /** The scratchpad folder, where diffs and long outlines are kept; the conversation's tab is keyed by it too. */
  scratch?: string;
  /** Hears of each file the tools save, so the workspace's list of files keeps up. */
  changed?: () => Promise<unknown>;
  /** Whether pages may make direct (peer-to-peer) connections, kept off private addresses: PAGE_WEBRTC. */
  webrtc?: boolean;
  /** Overrides for tests. */
  run?: Runner; address?: AddressPolicy;
}

interface Open { session: PageSession; timer?: NodeJS.Timeout; shots: Map<string, Buffer>; diffs: number; key: string; root: string }
/** One tab per conversation (or root), kept between turns while it is in use and closed when it is not. */
const tabs = new Map<string, Open>();
const idleMs = 10 * 60_000, maxTabs = 3;
const scriptMs = { default: 10_000, max: 60_000 };
const videoTypes = new Set(['.webp', '.mp4', '.webm']);

function keep(open: Open): void {
  clearTimeout(open.timer);
  open.timer = setTimeout(() => { tabs.delete(open.key); void open.session.stop(); }, idleMs);
  open.timer.unref();
}
/** Closes every tab; for shutdown and tests. */
export async function closePages(): Promise<void> {
  const open = [...tabs.values()]; tabs.clear();
  await Promise.all(open.map(entry => { clearTimeout(entry.timer); return entry.session.stop(); }));
}

/** The files of `root` as a page loads them: what the policy lets the agent read, a folder meaning its index.html. */
function siteFiles(policy: ExecutionPolicy): SiteFiles {
  return async path => {
    const candidates = !path || path.endsWith('/') ? [`${path}index.html`] : [path, `${path}/index.html`];
    for (const name of candidates) {
      try {
        policy.requireRead(name);
        // A page's pictures and fonts may be larger than a file read; the checks are otherwise a read's.
        const target = await policy.path(name, true);
        const info = await stat(target);
        if (!info.isFile() || info.size > 50 * 1024 * 1024) continue;
        return { name, data: await readFile(target) };
      } catch { /* not served */ }
    }
    return undefined;
  };
}

function tabFor(options: PageToolOptions): Open {
  const key = options.scratch ?? options.policy.root;
  let open = tabs.get(key);
  if (!open) {
    while (tabs.size >= maxTabs) {
      const [oldest, entry] = tabs.entries().next().value!;
      tabs.delete(oldest); clearTimeout(entry.timer); void entry.session.stop();
    }
    const name = `teapilot-page-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
    open = { key, root: options.policy.root, shots: new Map(), diffs: 0, session: new PageSession({ bin: options.bin, stateDir: options.stateDir, name, files: siteFiles(options.policy), policy: options.address, run: options.run, webrtc: options.webrtc }) };
    tabs.set(key, open);
  }
  keep(open);
  return open;
}

const text = (value: string): TextContent => ({ type: 'text', text: value });
const failed = (message: string): AgentToolResult<unknown> => ({ content: [text(message)], details: { outcome: { code: 'refused', changed: false, failed: true } } });
const clip = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, limit - 3)}...`;
const percent = (share: number) => share >= 0.1 ? `${Math.round(share * 100)}%` : share >= 0.001 ? `${(share * 100).toFixed(1)}%` : 'under 0.1%';

/** A place as the agent names it: relative to the root when inside it. */
function shown(policy: ExecutionPolicy, path: string): string {
  const scratch = policy.scratch;
  if (scratch && within(scratch, path, true) && scratch.endsWith('.tmp-scratchpad')) return `.tmp-scratchpad/${relative(scratch, path).split('\\').join('/')}`;
  return within(policy.root, path) ? relative(policy.root, path).split('\\').join('/') : path;
}

function eventLines(events: PageEvents, session: PageSession): string[] {
  const lines: string[] = [];
  if (events.errors.length) lines.push('errors:', ...events.errors.map(error => `  ${clip(error.replace(/\n/g, '\n    '), 600)}`));
  if (events.console.length) lines.push(`console:`, ...events.console.map(entry => `  [${entry.level}] ${entry.text}${entry.count > 1 ? ` (×${entry.count})` : ''}`));
  const requests = [...events.failed, ...events.refused.map(entry => `refused ${session.shortUrl(entry.url)}: ${entry.reason}`)];
  if (requests.length) lines.push('requests:', ...requests.map(line => `  ${line}`));
  return lines;
}

/**
 * The browser tools: page_view opens a page and reports what it looks like and what went wrong, and page_act runs
 * the agent's own JavaScript in it, with helpers for real input. Both keep the same tab, so a page can be loaded once
 * and then played, filled in or inspected step by step.
 */
export function pageTools(options: PageToolOptions): AgentTool[] {
  const { policy, vision } = options;

  /** A screenshot as the model is shown it, compared with the last one of the same page. */
  async function look(open: Open, full: boolean, report: string[], images: ImageContent[]): Promise<Buffer> {
    const { session } = open;
    const shot = await session.screenshot(full);
    if (shot.cut) report.push(`the page is ${shot.cut}px tall; the screenshot shows the first ${fullPageLimit}px.`);
    const key = `${session.url}|${session.viewport.name}|${full}`;
    const before = open.shots.get(key);
    open.shots.set(key, shot.png);
    if (before) {
      const diff = await diffScreens(before, shot.png).catch(() => undefined);
      if (diff?.resized) report.push(`since your last look: the page went from ${diff.resized.from} to ${diff.resized.to}.`);
      else if (diff && !diff.changed) report.push('since your last look: nothing visible changed.');
      else if (diff?.box) {
        let where = '';
        if (diff.image && options.scratch) {
          const file = join(options.scratch, 'views', `diff-${++open.diffs}.png`);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, diff.image).then(() => { where = `; changes marked in ${shown(policy, file)}`; }, () => undefined);
        }
        report.push(`since your last look: ${percent(diff.changed)} of it changed, within x ${diff.box.x}-${diff.box.x + diff.box.width}, y ${diff.box.y}-${diff.box.y + diff.box.height}${where}.`);
      }
    }
    if (vision) { const image = await modelImage(shot.png, 'image/png'); if (image) images.push(image); }
    return shot.png;
  }

  /** Where `save` goes: a file the session owns, or a refusal to show the model. */
  async function destination(save: string): Promise<{ path: string; video: boolean } | string> {
    const type = extname(save).toLowerCase();
    if (type !== '.png' && !videoTypes.has(type)) return 'save takes a .png for the screenshot, or a .webp (animated, best for chat), .mp4 or .webm to record.';
    if (isAbsolute(save) || !policy.owns(save)) return `save writes into ${policy.own ? 'the workspace' : 'the scratchpad (.tmp-scratchpad/)'}; give a path there.`;
    try { return { path: await policy.path(save, true), video: videoTypes.has(type) }; }
    catch (error) { if (error instanceof PolicyDenied) return `cannot save there: ${error.message}.`; throw error; }
  }

  /** Runs a script, recording it when asked, and adds what it returned to the report. */
  async function act(open: Open, script: string | undefined, seconds: number | undefined, video: string | undefined, report: string[]): Promise<void> {
    const { session } = open;
    if (video) await session.startRecording(video);
    let result: ScriptResult | undefined;
    try {
      // A recording without a script shows the page for a few seconds, for its animations.
      const body = script ?? (video ? 'await sleep(3000);' : undefined);
      if (body) result = await session.run(body, Math.min(scriptMs.max, Math.max(1000, (seconds ?? scriptMs.default / 1000) * 1000)));
    } finally { if (video) await session.stopRecording(); }
    if (!script || !result) return;
    if (result.timedOut) report.push(`script: still running after ${seconds ?? scriptMs.default / 1000}s, so it was left running; pass seconds for longer scripts.`);
    else if (result.navigated) report.push(`script: the page navigated to ${session.shortUrl(result.navigated)}.`);
    else if (result.error) report.push(`script threw: ${clip(result.error, 1500)}`);
    else if (result.value !== undefined) report.push(`script returned: ${clip(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 1), 3000)}`);
    else report.push('script finished.');
  }

  async function saved(file: { path: string; video: boolean }, png: Buffer): Promise<string> {
    if (!file.video) { await mkdir(dirname(file.path), { recursive: true }); await writeFile(file.path, png); }
    await options.changed?.().catch(() => undefined);
    return `saved ${file.video ? 'the recording' : 'the screenshot'} as ${shown(policy, file.path)}.`;
  }

  const scriptHelp = 'the body of an async function run in the page; return a value to see it. use await fill(css selector or element, text) to replace a text field, and await click(css selector, element, "text=Continue", or {x, y}; none clicks the centre). click also accepts button:has-text("Continue") and uses associated labels for hidden checkboxes and radios. other helpers: drag(from, to), press(key, {hold: ms}), keyDown(key), keyUp(key), type(text) into the focused field, look(dx, dy) for mouse-look, sleep(ms), waitFor(css selector or fn, ms); $ and $$ query by css.';
  const view: AgentTool = {
    name: 'page_view', label: 'View page',
    description: `open a page in a headless browser to check it as a person would: a ${policy.own ? 'workspace' : 'repository'} file or folder (served over http from its root, so root-relative links work), or a public http(s) url. reports ${vision ? 'a screenshot, ' : 'an outline of the page, '}js errors, console output, failed requests and what changed since your last look. the page stays open for page_act. pages can make requests to public urls, including POST; private networks are unreachable.`,
    parameters: Type.Object({
      path: Type.String({ description: 'a file or folder (index.html), or an http(s) url.' }),
      viewport: Type.Optional(Type.String({ description: 'desktop (1280×800, default), tablet, mobile, or WIDTHxHEIGHT.' })),
      full_page: Type.Optional(Type.Boolean({ description: 'screenshot the whole page rather than the viewport.' })),
      script: Type.Optional(Type.String({ description: `runs once the page has loaded, before the screenshot: ${scriptHelp}` })),
      seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 60, description: 'how long the script may run (default 10).' })),
      save: Type.Optional(Type.String({ description: 'also write the screenshot to this .png, or record the load and script as an animated .webp (or .mp4/.webm), for file_send.' })),
    }),
    execute: async (_id, params) => {
      const args = params as { path: string; viewport?: string; full_page?: boolean; script?: string; seconds?: number; save?: string };
      const viewport = viewportOf(args.viewport);
      if (!viewport) return failed('viewport takes desktop, tablet, mobile or WIDTHxHEIGHT (200 to 2560 each).');
      const file = args.save ? await destination(args.save) : undefined;
      if (typeof file === 'string') return failed(file);
      const raw = args.path.trim();
      let local: string | undefined, url: string | undefined;
      if (/^https?:\/\//i.test(raw)) {
        try { url = checkUrl(raw).href; } catch (error) { return failed(`not opened: ${error instanceof WebRefusal ? error.message : 'invalid url'}`); }
      } else {
        local = raw.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/^\.$/, '');
        try { policy.requireRead(local || '.'); await policy.path(local || '.', true, true); }
        catch (error) { if (error instanceof PolicyDenied) return failed(`not opened: ${error.message}.`); throw error; }
        if (!await siteFiles(policy)(local)) return failed(`not opened: no file ${JSON.stringify(raw)}${local && !extname(local) ? ' or index.html in it' : ''}. write the page first, or check the name with ls.`);
      }
      const open = tabFor(options);
      return await open.session.exclusive(async () => {
        const { session } = open;
        const report: string[] = [], images: ImageContent[] = [];
        let loaded: Awaited<ReturnType<PageSession['navigate']>>;
        try {
          await session.ensure();
          loaded = await session.navigate(url ?? `${session.host.origin}/${local!.split('/').map(encodeURIComponent).join('/')}`, viewport);
        } catch (error) { return failed(`the browser could not start: ${error instanceof Error ? error.message : String(error)}. if chrome is missing, \`agent-browser install\` downloads one.`); }
        if (loaded.error) return failed(`the page did not load: ${loaded.error}.\n${eventLines(session.takeEvents(), session).join('\n')}`.trim());
        if (local !== undefined) noteViewed(open.root, local || 'index.html');
        const title = await session.title();
        report.push(`${title ? `${JSON.stringify(title)} — ` : ''}${session.shortUrl(session.url ?? '')} (${viewport.name} ${viewport.width}×${viewport.height}, loaded in ${loaded.ms} ms${loaded.slow ? ', still loading after 15s' : ''})`);
        try { await act(open, args.script, args.seconds, file?.video ? file.path : undefined, report); }
        catch (error) { report.push(`script: ${error instanceof Error ? error.message : String(error)}`); }
        const png = await look(open, Boolean(args.full_page), report, images);
        report.push(...eventLines(session.takeEvents(), session));
        if (!vision) report.push('outline:', clip(await session.outline().catch(() => '(unavailable)'), 3000));
        if (file) report.push(await saved(file, png));
        return { content: [text(report.join('\n')), ...images], details: { url: session.url } };
      });
    },
  };

  const act_: AgentTool = {
    name: 'page_act', label: 'Use page',
    description: `run javascript in the page page_view opened, then see the result: ${scriptHelp} reports the value, new errors, console output and requests${vision ? ', and a screenshot' : ''}.`,
    parameters: Type.Object({
      script: Type.String({ description: 'javascript, run as the body of an async function.' }),
      seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 60, description: 'how long it may run (default 10).' })),
      screenshot: Type.Optional(Type.Boolean({ description: `look at the page afterwards (default ${vision ? 'true' : 'false'}).` })),
      save: Type.Optional(Type.String({ description: 'write the screenshot to this .png, or record the script as an animated .webp (or .mp4/.webm), for file_send.' })),
    }),
    execute: async (_id, params) => {
      const args = params as { script: string; seconds?: number; screenshot?: boolean; save?: string };
      const open = tabs.get(options.scratch ?? policy.root);
      if (!open?.session.open) return failed('no page is open: call page_view first.');
      keep(open);
      const file = args.save ? await destination(args.save) : undefined;
      if (typeof file === 'string') return failed(file);
      return await open.session.exclusive(async () => {
        const { session } = open;
        const report: string[] = [], images: ImageContent[] = [];
        try { await act(open, args.script, args.seconds, file?.video ? file.path : undefined, report); }
        catch (error) { return failed(`the script could not run: ${error instanceof Error ? error.message : String(error)}`); }
        const png = (args.screenshot ?? vision) || (file && !file.video) ? await look(open, false, report, images) : undefined;
        report.push(...eventLines(session.takeEvents(), session));
        if (file) report.push(await saved(file, png ?? Buffer.alloc(0)));
        return { content: [text(report.join('\n')), ...args.screenshot === false ? [] : images], details: { url: session.url } };
      });
    },
  };
  return [view, act_];
}

/**
 * A screenshot of a page under `policy`'s root for people rather than the agent (Discord's /preview), in a tab of its
 * own that closes afterwards, so it never moves a page a running turn is using.
 */
export async function previewPage(options: Omit<PageToolOptions, 'vision' | 'changed'>, page: string): Promise<{ png: Buffer; title: string; problems: string[] }> {
  const name = `teapilot-preview-${createHash('sha256').update(options.scratch ?? options.policy.root).digest('hex').slice(0, 12)}`;
  const session = new PageSession({ bin: options.bin, stateDir: options.stateDir, name, files: siteFiles(options.policy), policy: options.address, run: options.run, webrtc: options.webrtc });
  try {
    await session.ensure();
    const loaded = await session.navigate(`${session.host.origin}/${page.split('/').map(encodeURIComponent).join('/')}`, viewportOf('desktop')!);
    if (loaded.error) throw new Error(`the page did not load: ${loaded.error}`);
    const events = session.takeEvents();
    const count = (n: number, what: string) => n ? [`${n} ${what}${n === 1 ? '' : 's'}`] : [];
    return { png: (await session.screenshot()).png, title: await session.title(), problems: [...count(events.errors.length, 'js error'), ...count(events.failed.length, 'failed request')] };
  } finally { await session.stop(); }
}
