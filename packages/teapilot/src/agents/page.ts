import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { StringEnum, Type, type ImageContent, type TextContent } from '@earendil-works/pi-ai';
import { PolicyDenied, within, type ExecutionPolicy } from '../execution/policy.js';
import { modelImage, modelImageSize } from '../workspace/images.js';
import { checkUrl, WebRefusal, type AddressPolicy } from '../web/policy.js';
import type { Runner } from '../web/agent-browser.js';
import { PageBrowser } from '../web/page/browser.js';
import { CdpTimeout } from '../web/page/cdp.js';
import type { Point } from '../web/page/controls.js';
import { diffScreens } from '../web/page/diff.js';
import type { SiteFiles } from '../web/page/host.js';
import type { ViewportImage } from '../web/page/input.js';
import type { ViewMode, ViewPointer } from '../web/page/render-view.mjs';
import { fullPageLimit, viewportOf, type PageSession, type PageEvents, type ScriptResult } from '../web/page/session.js';
import { noteViewed } from '../web/page/viewed.js';
import { PageViews, renderPageFrame, savePageViews, viewModes } from '../web/page/views.js';

/** What page tools need from the session that offers them. */
export interface PageToolOptions {
  /** The file tools' policy: pages are served from its root, and only files it lets the agent read. */
  policy: ExecutionPolicy;
  /** The agent-browser executable. */
  bin: string;
  stateDir: string;
  vision: boolean;
  /** The scratchpad folder, where diffs and long outlines are kept. */
  scratch?: string;
  /** The conversation's browser key, independent of whether scratch storage is available on this attempt. */
  tabKey?: string;
  /** Hears of each file the tools save, so the workspace's list of files keeps up. */
  changed?: () => Promise<unknown>;
  viewer?: string;
  onFrame?: (png: Buffer) => void;
  /** Whether pages may make direct (peer-to-peer) connections, kept off private addresses: PAGE_WEBRTC. */
  webrtc?: boolean;
  /** Overrides for tests. */
  run?: Runner; address?: AddressPolicy;
}

interface Open { session: PageSession; shots: Map<string, Buffer>; viewer?: string; mouse?: Point; pointer?: ViewPointer; image?: ViewportImage }
interface OpenBrowser { browser: PageBrowser; cancel: AbortController; timer?: NodeJS.Timeout; diffs: number; key: string; root: string }
const browsers = new Map<string, OpenBrowser>();
const observations = new WeakMap<PageSession, Open>();

function tabState(session: PageSession): Open {
  let state = observations.get(session);
  if (!state) {
    state = { session, shots: new Map(), viewer: session.opener && observations.get(session.opener)?.viewer };
    observations.set(session, state);
  }
  return state;
}
const closing = new Map<string, Promise<void>>();
const held = new Map<string, number>();
const idleMs = 15 * 60_000;
const scriptMs = { default: 10_000, max: 60_000 };
const videoTypes = new Set(['.webp', '.mp4', '.webm']);

function keep(open: OpenBrowser): void {
  clearTimeout(open.timer);
  if (held.has(open.key)) return;
  open.timer = setTimeout(() => void closePage(open.key), idleMs);
  open.timer.unref();
}
/** Keeps the browser through a whole request, including checkpoint decisions and all successor agents. */
export function holdPage(key: string): () => void {
  held.set(key, (held.get(key) ?? 0) + 1);
  clearTimeout(browsers.get(key)?.timer);
  return () => {
    const remaining = (held.get(key) ?? 1) - 1;
    if (remaining) held.set(key, remaining);
    else {
      held.delete(key);
      const open = browsers.get(key);
      if (open) keep(open);
    }
  };
}
/** Gives up the conversation's browser, including any queued input. */
export async function closePage(key: string): Promise<void> {
  const open = browsers.get(key);
  if (!open) return await closing.get(key);
  browsers.delete(key);
  clearTimeout(open.timer);
  open.cancel.abort();
  const done = Promise.all([closing.get(key), open.browser.exclusive(() => open.browser.stop())]).then(() => undefined);
  closing.set(key, done);
  try { await done; }
  finally { if (closing.get(key) === done) closing.delete(key); }
}
/** Closes every tab; for shutdown and tests. */
export async function closePages(): Promise<void> {
  await Promise.all([...new Set([...browsers.keys(), ...closing.keys()])].map(closePage));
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

const pageKey = (options: PageToolOptions) => options.tabKey ?? options.scratch ?? options.policy.root;

function browserFor(options: PageToolOptions): OpenBrowser {
  const key = pageKey(options);
  let open = browsers.get(key);
  if (!open) {
    const name = `teapilot-page-${randomUUID()}`;
    open = { key, root: options.policy.root, cancel: new AbortController(), diffs: 0, browser: new PageBrowser({ bin: options.bin, stateDir: options.stateDir, name, files: siteFiles(options.policy), policy: options.address, run: options.run, webrtc: options.webrtc, onTab: tabState }) };
    browsers.set(key, open);
  }
  keep(open);
  return open;
}

const text = (value: string): TextContent => ({ type: 'text', text: value });
const failed = (message: string): AgentToolResult<unknown> => ({ content: [text(message)], details: { outcome: { code: 'refused', changed: false, failed: true } } });
const runtimeError = { code: 'runtime_error', failed: true } as const;
const clip = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, limit - 3)}...`;
const percent = (share: number) => share >= 0.1 ? `${Math.round(share * 100)}%` : share >= 0.001 ? `${(share * 100).toFixed(1)}%` : 'under 0.1%';
const observationModes = ['inline', 'file', 'none'] as const;
type ObservationMode = typeof observationModes[number];

export const pageObservationGuidance = 'For page tools, use observe: "inline" when the next decision depends on the resulting page state, "file" for later inspection, and "none" for predictable sequences. Batch actions when intermediate observations are unnecessary. Verify uncertain or consequential outcomes before proceeding. Successful input dispatch only confirms that the input was sent.';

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

/** Browser tools for navigating, inspecting and driving the conversation's tabs. */
export function pageTools(options: PageToolOptions): AgentTool[] {
  const { policy, vision } = options;
  const scriptSource = async (script: string | undefined, path: string | undefined): Promise<string | undefined> => {
    if (path === undefined) return script;
    if (script !== undefined) throw new Error('pass either script or script_path');
    policy.requireRead(path);
    const file = await policy.path(path, false);
    const info = await stat(file);
    if (!info.isFile() || info.size > 1_000_000) throw new Error('script_path needs a file up to 1 MB');
    return await readFile(file, 'utf8');
  };
  const toolSignal = (open: OpenBrowser, signal?: AbortSignal) => signal ? AbortSignal.any([open.cancel.signal, signal]) : open.cancel.signal;
  const scratch = options.scratch ?? policy.scratch;
  const scratchRequired = () => failed('saved observations need an enabled scratchpad.');
  function observation(observe: ObservationMode, presentation: ViewMode | ViewMode[] = 'default') {
    const requested = observe === 'none' ? [] : [...new Set(Array.isArray(presentation) ? presentation : [presentation])];
    const save = observe === 'file' || requested.length > 1 || requested.some(mode => mode !== 'default');
    const inline = observe === 'inline' && vision && requested.length === 1;
    return { modes: inline || save ? requested : [], save, inline, outline: observe === 'inline' && !vision };
  }

  /** Capture a raw screenshot, optionally comparing it with the last one of the same page. */
  async function look(open: Open, owner: OpenBrowser, full: boolean, compare: boolean, report: string[], signal: AbortSignal): Promise<Awaited<ReturnType<PageSession['screenshot']>> | undefined> {
    const { session } = open;
    let shot: Awaited<ReturnType<PageSession['screenshot']>>;
    try { shot = await session.screenshot(full, signal); }
    catch (error) {
      if (!(error instanceof CdpTimeout)) throw error;
      report.push(`screenshot failed: ${error.message}. call page_view to reopen the page.`);
      return undefined;
    }
    if (shot.cut) report.push(`the page is ${shot.cut}px tall; the screenshot shows the first ${fullPageLimit}px.`);
    const key = `${session.url}|${session.viewport.name}|${full}`;
    const before = open.shots.get(key);
    open.shots.set(key, shot.png);
    if (compare && before) {
      const diff = await diffScreens(before, shot.png).catch(() => undefined);
      if (diff?.resized) report.push(`since your last look: the page went from ${diff.resized.from} to ${diff.resized.to}.`);
      else if (diff && !diff.changed) report.push('since your last look: nothing visible changed.');
      else if (diff?.box) {
        let where = '';
        if (diff.image && options.scratch) {
          const file = join(options.scratch, 'views', `diff-${++owner.diffs}.png`);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, diff.image).then(() => { where = `; red marks changes in the diff overlay ${shown(policy, file)}`; }, () => undefined);
        }
        report.push(`since your last look: ${percent(diff.changed)} of it changed, within x ${diff.box.x}-${diff.box.x + diff.box.width}, y ${diff.box.y}-${diff.box.y + diff.box.height} in the original screenshot${where}.`);
      }
    }
    return shot;
  }

  async function present(open: Open, views: PageViews, observe: ReturnType<typeof observation>, shot: Awaited<ReturnType<PageSession['screenshot']>> | undefined, full: boolean, report: string[], images: ImageContent[]): Promise<Buffer | undefined> {
    const frame = shot && views.frame(shot);
    let png: Buffer | undefined;
    if (observe.save) {
      try {
        png = await savePageViews(views, observe.modes, frame, scratch!, (path, directory) => policy.path(path, true, directory), path => shown(policy, path),
          path => (within(policy.root, path) ? relative(policy.root, path) : path).replaceAll('\\', '/'), report);
      } catch (error) { report.push(`could not save page views: ${error instanceof Error ? error.message : String(error)}`); }
    } else if (observe.inline && frame) {
      png = await renderPageFrame(frame);
    }
    if (!observe.inline || !png) return;
    const viewport = !observe.save && !full ? png : undefined;
    const image = await modelImage(png, 'image/png');
    if (!image) return viewport;
    images.push(image);
    open.image = undefined;
    if (observe.modes[0] !== 'default') return viewport;
    // The PNG's IHDR gives the screenshot dimensions before modelImage scales it.
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    const size = modelImageSize(width, height);
    if (full) report.push(`full-page image: ${size.width}×${size.height}. use a viewport screenshot for click coordinates.`);
    else {
      open.image = { ...size, cssWidth: width, cssHeight: height };
      report.push(`screenshot: ${size.width}×${size.height} pixels. use click({imageX, imageY}) for image pixels and click({x, y}) for css coordinates like those on the cursor label.`);
    }
    return viewport;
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
  async function act(open: Open, script: string | undefined, seconds: number | undefined, video: string | undefined, report: string[], signal: AbortSignal, views: PageViews): Promise<boolean> {
    const { session } = open;
    if (video) await session.startRecording(video);
    let result: ScriptResult | undefined;
    try {
      await views.start();
      // A recording without a script shows the page for a few seconds, for its animations.
      const body = script ?? (video ? 'await sleep(3000);' : undefined);
      if (body) result = await session.run(body, Math.min(scriptMs.max, Math.max(1000, (seconds ?? scriptMs.default / 1000) * 1000)), signal, views.input, open.image);
    } finally {
      open.pointer = views.pointer;
      open.mouse = views.mousePosition ?? open.mouse;
      try { if (video) await session.stopRecording(); }
      finally { await views.finish(); }
    }
    if (!script || !result) return true;
    if (result.timedOut) report.push(`script timed out after ${seconds ?? scriptMs.default / 1000}s. further input from it is disabled.`);
    else if (result.cancelled) report.push('script cancelled. further input from it is disabled.');
    else if (result.navigated) {
      open.image = undefined;
      report.push(`script: the page navigated to ${session.shortUrl(result.navigated)}.`);
    }
    else if (result.error) report.push(`script threw: ${clip(result.error, 1500)}`);
    else if (result.value !== undefined) report.push(`script returned: ${clip(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 1), 3000)}`);
    else report.push('script finished.');
    return !result.error && !result.timedOut && !result.cancelled;
  }

  async function saved(file: { path: string; video: boolean }, png: Buffer): Promise<string> {
    if (!file.video) { await mkdir(dirname(file.path), { recursive: true }); await writeFile(file.path, png); }
    await options.changed?.().catch(() => undefined);
    return `saved ${file.video ? 'the recording' : 'the screenshot'} as ${shown(policy, file.path)}.`;
  }

  async function reportPointerLock(session: PageSession, report: string[], signal: AbortSignal): Promise<void> {
    const changes = await session.takePointerLockChanges(signal);
    if (!changes.length) return;
    const states = changes.map(locked => locked ? 'locked' : 'unlocked').join(' → ');
    report.push(`pointer lock: ${states}. moveBy ${session.pointerLockActive ? 'sends camera input' : 'moves the cursor'}.`);
  }

  const scriptHelp = 'the body of an async function run in the page; return a value to see it. use await fill(css selector or element, text) to replace a text field, and await click(css selector, element, "text=Continue", or coordinates; none clicks the centre). point targets take {imageX, imageY} from the last inline viewport screenshot or {x, y} in viewport css pixels. use coordinates for controls drawn on a canvas. click also accepts button:has-text("Continue") and uses associated labels for hidden checkboxes and radios. other helpers: move(target, {steps, duration: ms}), moveBy(dx, dy, {steps, duration: ms}) for cursor offsets in css pixels or camera input under pointer lock, mouseDown(button), mouseUp(button), drag(from, to), wheel(dy, target), press(key, {hold: ms}), keyDown(key), keyUp(key), type(text), sleep(ms), waitFor(css selector or fn, ms); $ and $$ query by css. viewport x increases right and y increases down, so positive dy moves an unlocked cursor down. held inputs release when the script ends.';
  const scriptPathParameter = Type.Optional(Type.String({ description: 'run saved javascript from this workspace or .tmp-scratchpad/ path as an async function body. use instead of script.' }));
  const diffParameter = Type.Optional(Type.Boolean({ description: 'compare the screenshot with your last look and report visible changes (default false).' }));
  const observeParameter = Type.Optional(StringEnum(observationModes, { default: 'none', description: 'observation output: inline, scratchpad file, or none.' }));
  const mode = Type.Union(viewModes.map(value => Type.Literal(value)));
  const presentation = Type.Optional(Type.Union([mode, Type.Array(mode, { minItems: 1, maxItems: viewModes.length, uniqueItems: true })], {
    description: 'observation format: default (screenshot), before_vs_after or diff (first click and 200ms later or after navigation loads), contact-sheet (first 3s). multiple formats go to the scratchpad. mouse input marks the cursor with viewport css coordinates and a trail from its previous position.',
  }));
  async function reportNewTabs(browser: PageBrowser, before: number, report: string[]): Promise<void> {
    if (browser.lastTab === before) return;
    const added = (await browser.list().catch(() => [])).filter(tab => Number(tab.id) > before);
    if (added.length) report.push(`opened ${added.map(tab => `tab ${tab.id} (${tab.url || 'loading'})`).join(', ')}. use page_tabs to select one.`);
  }

  const view: AgentTool = {
    name: 'page_view', label: 'View page',
    description: `open a ${policy.own ? 'workspace' : 'repository'} page (served over http from its root) or public http(s) url in a headless browser. reports js errors, console output and failed requests. use new_tab to keep the current page open, page_tabs to switch, and page_act to inspect without reloading. pages can make requests to public urls, including POST; private networks are unreachable.`,
    parameters: Type.Object({
      path: Type.String({ description: 'a file or folder (index.html), or an http(s) url.' }),
      new_tab: Type.Optional(Type.Boolean({ description: 'open in a separate tab in the same browser session.' })),
      viewport: Type.Optional(Type.String({ description: 'desktop (1280×800, default), tablet, mobile, or WIDTHxHEIGHT.' })),
      full_page: Type.Optional(Type.Boolean({ description: 'screenshot the whole page rather than the viewport.' })),
      diff: diffParameter,
      observe: observeParameter,
      presentation,
      script: Type.Optional(Type.String({ description: `runs once the page has loaded, before the screenshot: ${scriptHelp}` })),
      script_path: scriptPathParameter,
      seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 60, description: 'how long the script may run (default 10).' })),
      save: Type.Optional(Type.String({ description: 'also write the screenshot to this .png, or record the load and script as an animated .webp (or .mp4/.webm), for file_send.' })),
    }),
    execute: async (_id, params, signal) => {
      const args = params as { path: string; new_tab?: boolean; viewport?: string; full_page?: boolean; diff?: boolean; observe?: ObservationMode; presentation?: ViewMode | ViewMode[]; script?: string; script_path?: string; seconds?: number; save?: string };
      const observe = observation(args.observe ?? 'none', args.presentation);
      if (observe.save && !scratch) return scratchRequired();
      const viewport = viewportOf(args.viewport);
      if (!viewport) return failed('viewport takes desktop, tablet, mobile or WIDTHxHEIGHT (200 to 2560 each).');
      const file = args.save ? await destination(args.save) : undefined;
      if (typeof file === 'string') return failed(file);
      let script: string | undefined;
      try { script = await scriptSource(args.script, args.script_path); }
      catch (error) { return failed(`script could not be read: ${error instanceof Error ? error.message : String(error)}`); }
      const raw = args.path.trim();
      let local: string | undefined, url: string | undefined;
      if (/^https?:\/\//i.test(raw)) {
        try { url = checkUrl(raw, options.address?.allowPort).href; } catch (error) { return failed(`not opened: ${error instanceof WebRefusal ? error.message : 'invalid url'}`); }
      } else {
        local = raw.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/^\.$/, '');
        try { policy.requireRead(local || '.'); await policy.path(local || '.', true, true); }
        catch (error) { if (error instanceof PolicyDenied) return failed(`not opened: ${error.message}.`); throw error; }
        if (!await siteFiles(policy)(local)) return failed(`not opened: no file ${JSON.stringify(raw)}${local && !extname(local) ? ' or index.html in it' : ''}. write the page first, or check the name with ls.`);
      }
      signal?.throwIfAborted();
      const owner = browserFor(options);
      return await owner.browser.exclusive(async () => {
        const running = toolSignal(owner, signal);
        running.throwIfAborted();
        const { browser } = owner;
        const previous = browser.current;
        try { await browser.ensure(); }
        catch (error) { return failed(`the browser could not start: ${error instanceof Error ? error.message : String(error)}. if chrome is missing, \`agent-browser install\` downloads one.`); }
        running.throwIfAborted();
        const session = (args.new_tab && previous ? undefined : browser.current) ?? await browser.newTab();
        await browser.use(session, running);
        const open = tabState(session);
        const before = browser.lastTab;
        const report: string[] = [], images: ImageContent[] = [];
        let loaded: Awaited<ReturnType<PageSession['navigate']>>;
        open.viewer = options.viewer;
        open.mouse = undefined;
        open.pointer = undefined;
        open.image = undefined;
        try { loaded = await session.navigate(url ?? `${session.host.origin}/${local!.split('/').map(encodeURIComponent).join('/')}`, viewport); }
        catch (error) {
          if (!(error instanceof CdpTimeout)) throw error;
          loaded = { error: error.message, ms: 0 };
        }
        if (loaded.error) {
          open.viewer = undefined;
          report.push(`the page did not load: ${loaded.error}.`, ...eventLines(session.takeEvents(), session));
          await reportPointerLock(session, report, running);
          return failed(report.join('\n'));
        }
        if (local !== undefined) noteViewed(owner.root, local || 'index.html');
        const title = await session.title();
        report.push(`tab ${session.id}: ${title ? `${JSON.stringify(title)} — ` : ''}${session.shortUrl(session.url ?? '')} (${viewport.name} ${viewport.width}×${viewport.height}, loaded in ${loaded.ms} ms${loaded.slow ? ', still loading after 15s' : ''})`);
        const full = Boolean(args.full_page);
        const views = new PageViews(session, full, observe.modes, running);
        let scriptOk = false;
        try { scriptOk = await act(open, script, args.seconds, file?.video ? file.path : undefined, report, running, views); }
        catch (error) { report.push(`script: ${error instanceof Error ? error.message : String(error)}`); }
        running.throwIfAborted();
        const capture = observe.modes.includes('default') || args.diff || Boolean(file && !file.video);
        const shot = capture ? await look(open, owner, full, Boolean(args.diff), report, running) : undefined;
        await present(open, views, observe, shot, full, report, images);
        report.push(...eventLines(session.takeEvents(), session));
        if (observe.outline && session.open) report.push('outline:', clip(await session.outline().catch(() => '(unavailable)'), 3000));
        if (file && (file.video || shot)) report.push(await saved(file, shot?.png ?? Buffer.alloc(0)));
        await reportPointerLock(session, report, running);
        await reportNewTabs(browser, before, report);
        return { content: [text(report.join('\n')), ...images], details: { tab: session.id, url: session.url, pointerLocked: session.pointerLockActive, ...(!scriptOk || capture && !shot) && { outcome: runtimeError } } };
      });
    },
  };

  const act_: AgentTool = {
    name: 'page_act', label: 'Use page',
    description: `inspect the current page without reloading it. optionally run a script: ${scriptHelp} reports the value, new errors, console output and requests.`,
    parameters: Type.Object({
      script: Type.Optional(Type.String({ description: 'javascript, run as the body of an async function. omit to look at the current page.' })),
      script_path: scriptPathParameter,
      seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 60, description: 'how long it may run (default 10).' })),
      screenshot: Type.Optional(Type.Boolean({ description: 'legacy alias for observe when omitted: true is inline, false is none.' })),
      diff: diffParameter,
      observe: observeParameter,
      presentation,
      save: Type.Optional(Type.String({ description: 'save the current screenshot at original resolution (e.g. .tmp-scratchpad/page.png) without reloading, or record the script as .webp, .mp4 or .webm.' })),
    }),
    execute: async (_id, params, signal) => {
      const args = params as { script?: string; script_path?: string; seconds?: number; screenshot?: boolean; diff?: boolean; observe?: ObservationMode; presentation?: ViewMode | ViewMode[]; save?: string };
      const observe = observation(args.observe ?? (args.screenshot ? 'inline' : 'none'), args.presentation);
      if (observe.save && !scratch) return scratchRequired();
      const owner = browsers.get(pageKey(options));
      if (!owner) return failed('no page is open: call page_view first.');
      keep(owner);
      const file = args.save ? await destination(args.save) : undefined;
      if (typeof file === 'string') return failed(file);
      let script: string | undefined;
      try { script = await scriptSource(args.script, args.script_path); }
      catch (error) { return failed(`script could not be read: ${error instanceof Error ? error.message : String(error)}`); }
      return await owner.browser.exclusive(async () => {
        const running = toolSignal(owner, signal);
        running.throwIfAborted();
        const { browser } = owner;
        const session = browser.current;
        if (!session) return failed('no page is open in the current tab. select one with page_tabs or open a page with page_view.');
        await browser.use(session, running);
        const open = tabState(session);
        const before = browser.lastTab;
        const report: string[] = [], images: ImageContent[] = [];
        const views = new PageViews(session, false, observe.modes, running, open.mouse);
        let scriptOk: boolean;
        try { scriptOk = await act(open, script, args.seconds, file?.video ? file.path : undefined, report, running, views); }
        catch (error) {
          report.push(`the script could not run: ${error instanceof Error ? error.message : String(error)}`);
          await reportPointerLock(session, report, running);
          return failed(report.join('\n'));
        }
        running.throwIfAborted();
        const capture = observe.modes.includes('default') || args.diff || Boolean(file && !file.video);
        const shot = capture ? await look(open, owner, false, Boolean(args.diff), report, running) : undefined;
        const viewport = await present(open, views, observe, shot, false, report, images);
        report.push(...eventLines(session.takeEvents(), session));
        if (observe.outline && session.open) report.push('outline:', clip(await session.outline().catch(() => '(unavailable)'), 3000));
        if (file && (file.video || shot)) report.push(await saved(file, shot?.png ?? Buffer.alloc(0)));
        if (options.onFrame && open.viewer === options.viewer && !running.aborted) {
          const preview = shot ?? (!capture ? await session.screenshot(false, running).catch(() => undefined) : undefined);
          const frame = viewport ?? (preview && await renderPageFrame(views.frame(preview)));
          if (frame && !running.aborted) options.onFrame(frame);
        }
        await reportPointerLock(session, report, running);
        await reportNewTabs(browser, before, report);
        return { content: [text(report.join('\n') || 'page is open.'), ...images], details: { tab: session.id, url: session.url, pointerLocked: session.pointerLockActive, ...(!scriptOk || capture && !shot) && { outcome: runtimeError } } };
      });
    },
  };
  const tabs: AgentTool = {
    name: 'page_tabs', label: 'Manage browser tabs',
    description: "list open tabs (including popups), select one for page_view and page_act, or close one. tabs share the conversation's browser session.",
    parameters: Type.Object({
      action: StringEnum(['list', 'select', 'close'] as const),
      tab: Type.Optional(Type.String({ description: 'tab id from the list. close defaults to the current tab.' })),
    }),
    execute: async (_id, params, signal) => {
      const { action, tab } = params as { action: 'list' | 'select' | 'close'; tab?: string };
      const owner = browsers.get(pageKey(options));
      if (!owner) return action === 'list' ? { content: [text('no tabs are open.')], details: { tabs: [] } } : failed('no tabs are open: call page_view first.');
      keep(owner);
      return await owner.browser.exclusive(async () => {
        const running = toolSignal(owner, signal);
        running.throwIfAborted();
        const { browser } = owner;
        if (action !== 'list') {
          if (action === 'select' && !tab) return failed('select needs a tab id from page_tabs.');
          const page = tab === undefined ? browser.current : browser.getTab(tab);
          if (!page) return failed(tab === undefined ? 'no tab is open.' : `tab ${JSON.stringify(tab)} is no longer open. use page_tabs to list tabs.`);
          if (action === 'close') await browser.closeTab(page);
          else await browser.use(page, running);
        }
        const tabs = await browser.list();
        const report = tabs.map(tab => `tab ${tab.id}${tab.active ? ' (current)' : ''}: ${tab.title ? `${JSON.stringify(clip(tab.title, 120))} — ` : ''}${tab.url || 'loading'}`);
        return { content: [text(report.join('\n') || 'no tabs are open.')], details: { tabs } };
      });
    },
  };
  return [view, act_, tabs];
}

/** Look at the current viewport after earlier tab work finishes, keeping its navigation and inputs intact. */
export async function previewOpenPage(key: string, viewer: string, operator: boolean): Promise<Buffer | undefined> {
  const owner = browsers.get(key);
  if (!owner) return undefined;
  return await owner.browser.exclusive(async () => {
    const session = owner.browser.current;
    if (owner.cancel.signal.aborted || !session) return undefined;
    const open = tabState(session);
    if (!open.viewer || (open.viewer !== viewer && !operator)) return undefined;
    keep(owner);
    const { png } = await session.screenshot();
    const frame = await renderPageFrame({ png, pointer: open.pointer });
    return owner.cancel.signal.aborted ? undefined : frame;
  });
}

/**
 * A screenshot of a page under `policy`'s root for people rather than the agent (Discord's /preview), in a tab of its
 * own that closes afterwards, so it never moves a page a running turn is using.
 */
export async function previewPage(options: Omit<PageToolOptions, 'vision' | 'changed'>, page: string): Promise<{ png: Buffer; title: string; problems: string[] }> {
  const name = `teapilot-preview-${createHash('sha256').update(options.scratch ?? options.policy.root).digest('hex').slice(0, 12)}`;
  const browser = new PageBrowser({ bin: options.bin, stateDir: options.stateDir, name, files: siteFiles(options.policy), policy: options.address, run: options.run, webrtc: options.webrtc });
  try {
    await browser.ensure();
    const session = browser.current!;
    const loaded = await session.navigate(`${session.host.origin}/${page.split('/').map(encodeURIComponent).join('/')}`, viewportOf('desktop')!);
    if (loaded.error) throw new Error(`page failed to load: ${loaded.error}`);
    const events = session.takeEvents();
    const count = (n: number, what: string) => n ? [`${n} ${what}${n === 1 ? '' : 's'}`] : [];
    return { png: (await session.screenshot()).png, title: await session.title(), problems: [...count(events.errors.length, 'js error'), ...count(events.failed.length, 'failed request')] };
  } finally { await browser.stop(); }
}
