import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentBrowserConfig, agentBrowserEnvironment, agentBrowserJson, browserLaunchArgs, type Runner } from '../agent-browser.js';
import type { AddressPolicy } from '../policy.js';
import { Cdp, CdpTimeout } from './cdp.js';
import { PageControls, type InputObserver, type Point } from './controls.js';
import { PageHost, type Refusal, type SiteFiles } from './host.js';
import { helperSource, type ViewportImage } from './input.js';
import { pointerLockShim } from './pointer.js';
import { webrtcGuard } from './webrtc.js';

export interface Viewport { name: string; width: number; height: number; mobile: boolean }
export const viewports = {
  desktop: { name: 'desktop', width: 1280, height: 800, mobile: false },
  tablet: { name: 'tablet', width: 820, height: 1180, mobile: true },
  mobile: { name: 'mobile', width: 390, height: 844, mobile: true },
} satisfies Record<string, Viewport>;
/** A preset name or WIDTHxHEIGHT; undefined for anything else. */
export function viewportOf(value: string | undefined): Viewport | undefined {
  if (!value) return viewports.desktop;
  const preset = (viewports as Record<string, Viewport | undefined>)[value.trim().toLowerCase()];
  if (preset) return preset;
  const match = /^(\d{2,4})\s*[x×]\s*(\d{2,4})$/i.exec(value.trim());
  if (!match) return undefined;
  const width = Number(match[1]), height = Number(match[2]);
  return width >= 200 && width <= 2560 && height >= 200 && height <= 2560 ? { name: `${width}×${height}`, width, height, mobile: width < 700 } : undefined;
}

/** What the page said and did since the last report. */
export interface PageEvents {
  console: Array<{ level: string; text: string; count: number }>;
  errors: string[];
  /** Requests that failed or answered with an error status. */
  failed: string[];
  /** Requests that were not allowed to leave the page. */
  refused: Refusal[];
}

export interface ScriptResult { value?: unknown; error?: string; navigated?: string; timedOut?: boolean; cancelled?: boolean }

/** The script's lines start after the helpers and the two wrapping lines. */
const scriptStart = helperSource.split('\n').length + 1;
/** An error's stack with places in the wrapper dropped and places in the script given as its own lines. */
function scriptLines(error: string): string {
  return error.split('\n').flatMap(line => {
    const place = /<anonymous>:(\d+):(\d+)/.exec(line);
    if (!place) return [line];
    const number = Number(place[1]) - scriptStart;
    return number >= 1 ? [line.replace(place[0], `script line ${number}:${place[2]}`)] : [];
  }).join('\n');
}

/** Turns a recording into an animated WebP: 15 frames a second, at most 800 pixels wide, looping. */
function animatedWebp(video: string, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-vf', "fps=15,scale='min(800,iw)':-2:flags=lanczos", '-c:v', 'libwebp_anim', '-quality', '70', '-loop', '0', target],
      { windowsHide: true, timeout: 120_000 }, error => error ? reject(new Error(`ffmpeg could not make the animated webp: ${error.message.split('\n')[0]}`)) : resolve());
  });
}

/** The tallest full-page screenshot taken, in CSS pixels. */
export const fullPageLimit = 6000;
const loadTimeoutMs = 15_000;

/**
 * One browser tab, driven for an agent: agent-browser launches and owns the browser (headless, behind teapilot's
 * page host), and teapilot attaches to the tab over the DevTools protocol to navigate, run scripts with real input,
 * capture screenshots and hear what the page logs, fails to load, or is refused. The host checks the destination
 * of each connection, including HTTPS tunnels.
 */
export class PageSession {
  readonly host: PageHost;
  private cdp?: Cdp;
  private page?: string;
  private readonly sessions = new Set<string>();
  private events: PageEvents = { console: [], errors: [], failed: [], refused: [] };
  private readonly requests = new Map<string, { url: string; method: string }>();
  private readonly loading = new Set<string>();
  private loaded?: () => void;
  private mainFrame?: string;
  private mainLoading = false;
  private navigationVersion = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private active?: { id: string; cancel: AbortController; controls: PageControls; queue: Promise<void> };
  private readonly cursor = { x: 640, y: 400 };
  private pointerLocked = false;
  private readonly pointerChanges: boolean[] = [];
  private heartbeat?: NodeJS.Timeout;
  private renewing?: Promise<unknown>;
  viewport: Viewport = viewports.desktop;
  url?: string;
  private recording?: { video: string; target: string };

  /** `webrtc` lets pages make direct connections (PAGE_WEBRTC), kept off private addresses; without it the browser refuses them. */
  constructor(private readonly options: { bin: string; stateDir: string; name: string; files: SiteFiles; policy?: AddressPolicy; run?: Runner; webrtc?: boolean }) {
    this.host = new PageHost(options.files, options.policy);
  }

  /** Runs `work` after every earlier call has finished, so two tool calls never drive the tab at once. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  get open(): boolean { return Boolean(this.cdp?.open && this.page); }
  get pointerLockActive(): boolean { return this.pointerLocked; }

  private disconnect(): void {
    clearInterval(this.heartbeat);
    this.active?.cancel.abort();
    this.cdp?.close();
    this.cdp = undefined;
    this.page = undefined;
    this.sessions.clear();
    this.mainFrame = undefined;
    this.mainLoading = false;
    this.notePointerLock(false);
  }

  /** If Chrome stops answering page commands, the next navigation starts with a fresh browser. */
  private async pageCommand<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    try { return await this.cdp!.send<T>(method, params, this.page, undefined, signal); }
    catch (error) {
      if (error instanceof CdpTimeout) this.disconnect();
      throw error;
    }
  }

  private config?: string;
  /**
   * How the browser is launched. agent-browser compares these on every command and restarts the browser when they
   * differ, so they go in the environment of every command rather than on the first one.
   */
  private launch: Record<string, string> = {};
  private async agent<T = Record<string, unknown>>(args: string[], timeoutMs = 30_000): Promise<T> {
    this.config ??= await agentBrowserConfig(this.options.stateDir);
    return await agentBrowserJson<T>(this.options.bin, [...args, '--session', this.options.name, '--namespace', 'teapilot', '--config', this.config],
      // Its daemon outlives the command; the temporary folder is a working directory nothing needs to remove.
      { cwd: tmpdir(), env: { ...agentBrowserEnvironment(), ...this.launch }, timeoutMs, run: this.options.run });
  }

  /** Starts the browser and its host, or does nothing when they are running. */
  async ensure(): Promise<void> {
    if (this.open) return;
    this.disconnect();
    await this.renewing;
    await this.host.close();
    await this.host.start();
    // A session left by an earlier run, or a browser that went away, would keep its old proxy.
    await this.agent(['close'], 15_000).catch(() => undefined);
    this.launch = {
      AGENT_BROWSER_PROXY: this.host.origin, AGENT_BROWSER_PROXY_BYPASS: '<-loopback>', AGENT_BROWSER_IDLE_TIMEOUT_MS: String(25 * 60_000),
      AGENT_BROWSER_ARGS: [...browserLaunchArgs, '--disable-background-networking', ...this.webrtc ? [] : ['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--force-webrtc-ip-handling-policy']].join(','),
    };
    const opened = await this.agent<{ targetId?: string }>(['open', 'about:blank'], 60_000);
    const { cdpUrl } = await this.agent<{ cdpUrl?: string }>(['get', 'cdp-url'], 15_000);
    if (!opened.targetId || !cdpUrl) throw new Error('agent-browser did not report its tab');
    const cdp = this.cdp = await Cdp.connect(cdpUrl);
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: opened.targetId, flatten: true });
    this.page = sessionId;
    this.listen(cdp);
    await this.prepare(sessionId, true);
    // DevTools traffic bypasses the daemon. Renew its lease while the host owns the tab.
    this.heartbeat = setInterval(() => {
      if (this.open) this.renewing = this.agent(['get', 'cdp-url'], 5000).catch(() => undefined);
    }, 5 * 60_000);
    this.heartbeat.unref();
  }

  /** What every session of this tab, its frames' and workers' included, reports and refuses. */
  private async prepare(sessionId: string, main = false): Promise<void> {
    const cdp = this.cdp!;
    this.sessions.add(sessionId);
    const enable = [
      cdp.send('Runtime.enable', {}, sessionId),
      cdp.send('Network.enable', {}, sessionId),
    ];
    if (main) enable.push(cdp.send('Page.enable', {}, sessionId), cdp.send('Log.enable', {}, sessionId), cdp.send('Runtime.addBinding', { name: '__teapilotInput' }, sessionId));
    // Every frame gets the WebRTC guard before its own scripts run; workers have no peer connections, and refuse both.
    enable.push(cdp.send('Runtime.addBinding', { name: '__teapilotNotice' }, sessionId), cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: webrtcGuard(this.webrtc) }, sessionId),
      // A real pointer lock would confine the cursor of whoever sits at this computer; pages get an emulated one.
      cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: pointerLockShim }, sessionId));
    await Promise.all(enable.map(step => step.catch(() => undefined)));
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => undefined);
    if (!main) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
  }

  private listen(cdp: Cdp): void {
    const ours = (sessionId?: string) => sessionId !== undefined && this.sessions.has(sessionId);
    cdp.on('Target.attachedToTarget', (params, sessionId) => {
      if (!ours(sessionId)) return;
      void this.prepare(String((params as { sessionId: string }).sessionId));
    });
    cdp.on('Target.detachedFromTarget', params => {
      const id = String((params as { sessionId?: string }).sessionId);
      this.sessions.delete(id);
      if (id === this.page) this.page = undefined;
    });
    cdp.on('Runtime.consoleAPICalled', (params, sessionId) => {
      if (!ours(sessionId)) return;
      const { type, args } = params as { type: string; args: Array<{ value?: unknown; description?: string; unserializableValue?: string; type: string }> };
      const text = args.map(arg => arg.type === 'string' ? String(arg.value) : arg.value !== undefined ? JSON.stringify(arg.value) : arg.unserializableValue ?? arg.description ?? arg.type).join(' ');
      this.logged(type === 'warning' ? 'warn' : type, text);
    });
    cdp.on('Runtime.exceptionThrown', (params, sessionId) => {
      if (!ours(sessionId)) return;
      const details = (params as { exceptionDetails: { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } } }).exceptionDetails;
      const message = (details.exception?.description ?? details.text ?? 'error').split('\n').slice(0, 3).join('\n');
      this.error(details.url && !message.includes(details.url) ? `${message} (${this.shortUrl(details.url)}:${(details.lineNumber ?? 0) + 1})` : message);
    });
    cdp.on('Log.entryAdded', (params, sessionId) => {
      if (!ours(sessionId)) return;
      const { entry } = params as { entry: { level: string; text: string; source: string } };
      // Network failures are reported from the requests themselves.
      if (entry.source !== 'network' && ['error', 'warning'].includes(entry.level)) this.logged(entry.level === 'warning' ? 'warn' : 'error', entry.text);
    });
    cdp.on('Network.requestWillBeSent', (params, sessionId) => {
      if (!ours(sessionId)) return;
      const { requestId, request } = params as { requestId: string; request: { url: string; method: string } };
      this.requests.set(requestId, request);
      if (!request.url.startsWith('data:')) this.loading.add(requestId);
      if (this.requests.size > 2000) this.requests.delete(this.requests.keys().next().value!);
    });
    cdp.on('Network.responseReceived', (params, sessionId) => {
      if (!ours(sessionId)) return;
      const { requestId, response } = params as { requestId: string; response: { status: number; url: string } };
      const method = this.requests.get(requestId)?.method ?? 'GET';
      if (response.status >= 400 && !this.wasRefused(response.url, method) && !/\/favicon\.ico$/.test(response.url)) this.failure(`${response.status} ${method} ${this.shortUrl(response.url)}`);
    });
    cdp.on('Network.loadingFinished', params => { this.settled(String((params as { requestId: string }).requestId)); });
    cdp.on('Network.loadingFailed', (params, sessionId) => {
      const { requestId, errorText, canceled } = params as { requestId: string; errorText: string; canceled?: boolean };
      this.settled(requestId);
      if (!ours(sessionId) || canceled) return;
      const request = this.requests.get(requestId);
      if (!request) return;
      // Requests the host or the tab refused are listed with their reason instead.
      if (errorText === 'net::ERR_BLOCKED_BY_CLIENT' || this.wasRefused(request.url, request.method)) return;
      this.failure(`${errorText.replace(/^net::/, '')} ${request.method} ${this.shortUrl(request.url)}`);
    });
    cdp.on('Page.loadEventFired', (_params, sessionId) => { if (sessionId === this.page) this.loaded?.(); });
    cdp.on('Page.frameStartedLoading', (params, sessionId) => {
      if (sessionId === this.page && params.frameId === this.mainFrame) {
        this.mainLoading = true;
        this.navigationVersion++;
      }
    });
    cdp.on('Page.frameStoppedLoading', (params, sessionId) => {
      if (sessionId === this.page && params.frameId === this.mainFrame) this.mainLoading = false;
    });
    cdp.on('Page.frameNavigated', (params, sessionId) => {
      const frame = (params as { frame: { id: string; parentId?: string; url: string } }).frame;
      if (sessionId === this.page && !frame.parentId) {
        this.mainFrame = frame.id;
        this.navigationVersion++;
        this.url = frame.url;
        this.notePointerLock(false);
      }
    });
    cdp.on('Runtime.bindingCalled', (params, sessionId) => {
      if (!ours(sessionId)) return;
      const { name, payload, executionContextId } = params as { name: string; payload: string; executionContextId: number };
      if (name === '__teapilotInput' && sessionId === this.page) void this.input(payload, executionContextId);
      if (name === '__teapilotNotice') this.notice(payload, sessionId === this.page);
    });
  }

  /** A URL as reports show it: a path for the site's own files, and a refusal's method kept in front. */
  shortUrl(url: string): string {
    const method = /^([A-Z]+) (\S+)$/.exec(url);
    if (method) return `${method[1]} ${this.shortUrl(method[2]!)}`;
    return url.startsWith(`${this.host.origin}/`) ? url.slice(this.host.origin.length) : url.length > 160 ? `${url.slice(0, 157)}...` : url;
  }
  private logged(level: string, text: string): void {
    const clipped = text.length > 400 ? `${text.slice(0, 397)}...` : text;
    const same = this.events.console.find(entry => entry.level === level && entry.text === clipped);
    if (same) same.count++; else if (this.events.console.length < 40) this.events.console.push({ level, text: clipped, count: 1 });
  }
  private error(text: string): void {
    text = text.replaceAll(`${this.host.origin}/`, '/');
    if (!this.events.errors.includes(text) && this.events.errors.length < 20) this.events.errors.push(text); }
  private failure(text: string): void { if (!this.events.failed.includes(text) && this.events.failed.length < 30) this.events.failed.push(text); }
  private refuse(url: string, reason: string): void { if (!this.events.refused.some(entry => entry.url === url) && this.events.refused.length < 30) this.events.refused.push({ url, reason }); }
  private settled(requestId: string): void { this.loading.delete(requestId); }
  private get webrtc(): boolean { return this.options.webrtc !== false; }
  /** Page shim events such as pointer lock and refused WebRTC connections. */
  private notice(payload: string, main: boolean): void {
    let kind: unknown, detail: unknown;
    try { ({ kind, detail } = JSON.parse(payload) as { kind?: unknown; detail?: unknown }); } catch { return; }
    const where = String(detail ?? '').slice(0, 100);
    if (kind === 'pointerLock' && main && typeof detail === 'boolean') this.notePointerLock(detail);
    else if (kind === 'off') this.refuse('webrtc', 'direct (peer-to-peer) connections are off in this browser (PAGE_WEBRTC=off), whatever the network');
    else if (kind === 'candidate') this.refuse(`webrtc ${where}`, 'private and local addresses are never reached; a peer there can still connect from its side');
    else if (kind === 'server') this.refuse(`webrtc server ${where}`, 'private and local addresses are never reached');
  }
  /** Whether this request or its HTTPS tunnel was refused and will be reported with a reason. */
  private wasRefused(url: string, method: string): boolean {
    let origin: string;
    try { origin = new URL(url).origin; } catch { return false; }
    return [...this.events.refused, ...this.host.refused].some(entry =>
      entry.url === url || entry.url === `${method} ${url}` || (origin.startsWith('https://') && entry.url === origin));
  }

  /** What happened since the last call, the host's refusals included. */
  takeEvents(): PageEvents {
    const events = this.events;
    this.events = { console: [], errors: [], failed: [], refused: [] };
    for (const refusal of this.host.takeRefused()) if (!events.refused.some(entry => entry.url === refusal.url)) events.refused.push(refusal);
    return events;
  }

  private notePointerLock(locked: boolean): void {
    if (locked === this.pointerLocked) return;
    this.pointerLocked = locked;
    if (this.pointerChanges.length === 6) this.pointerChanges.shift();
    this.pointerChanges.push(locked);
  }

  async takePointerLockChanges(signal?: AbortSignal): Promise<boolean[]> {
    // A removed lock target can disappear without an event from the shim.
    if (this.open) {
      const result = await this.evaluate('Boolean(document.pointerLockElement)', 2000, signal).catch(() => undefined);
      if (typeof result?.value === 'boolean') this.notePointerLock(result.value);
    }
    signal?.throwIfAborted();
    return this.pointerChanges.splice(0);
  }

  /** Opens `url` at `viewport` and waits for it to load and settle; returns a navigation error, if any. */
  async navigate(url: string, viewport: Viewport): Promise<{ error?: string; ms: number; slow?: boolean }> {
    await this.ensure();
    const cdp = this.cdp!, page = this.page!;
    this.viewport = viewport;
    Object.assign(this.cursor, { x: viewport.width / 2, y: viewport.height / 2 });
    await this.pageCommand('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile }, page).catch(() => undefined);
    this.takeEvents(); this.loading.clear();
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const loaded = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), loadTimeoutMs);
      this.loaded = () => resolve(true);
    });
    try {
      const result = await this.pageCommand<{ errorText?: string }>('Page.navigate', { url });
      if (result.errorText) return { error: result.errorText.replace(/^net::/, ''), ms: Date.now() - started };
      const finished = await loaded;
      await this.settle();
      return { ms: Date.now() - started, slow: !finished };
    } finally {
      clearTimeout(timer);
      this.loaded = undefined;
    }
  }

  /** Waits for requests to stop (at most a few seconds) and for two frames to paint. */
  async settle(maxMs = 3000): Promise<void> {
    const until = Date.now() + maxMs;
    let quiet = 0;
    while (Date.now() < until && quiet < 300) { await delay(50); quiet = this.loading.size ? 0 : quiet + 50; }
    await this.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))', 2000).catch(() => undefined);
  }

  /** Wait for a top-level document load already in progress, including the time before it commits. */
  async waitForPageLoad(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (!this.mainLoading) return true;
    const waiting = AbortSignal.timeout(loadTimeoutMs);
    const loaded = await new Promise<boolean>((resolve, reject) => {
      const done = (loaded: boolean) => {
        remove();
        waiting.removeEventListener('abort', timeout);
        signal?.removeEventListener('abort', abort);
        if (signal?.aborted) reject(signal.reason);
        else resolve(loaded);
      };
      const timeout = () => done(false);
      const abort = () => done(false);
      const remove = this.cdp!.on('Page.frameStoppedLoading', (params, sessionId) => {
        if (sessionId === this.page && params.frameId === this.mainFrame) done(true);
      });
      waiting.addEventListener('abort', timeout, { once: true });
      signal?.addEventListener('abort', abort, { once: true });
    });
    if (loaded) await this.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))', 2000, signal).catch(() => undefined);
    signal?.throwIfAborted();
    return loaded;
  }

  private async evaluate(expression: string, timeoutMs: number, signal?: AbortSignal): Promise<{ value?: unknown; error?: string }> {
    const result = await this.cdp!.send<{ result?: { value?: unknown; type?: string; description?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true }, this.page, timeoutMs, signal);
    if (result.exceptionDetails) return { error: (result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'error').split('\n').slice(0, 4).join('\n') };
    return { value: result.result?.type === 'undefined' ? undefined : result.result?.value ?? result.result?.description };
  }

  /** Runs `script`, the body of an async function, with the input helpers; its return value comes back as JSON. */
  async run(script: string, timeoutMs: number, signal?: AbortSignal, input?: InputObserver, image?: ViewportImage): Promise<ScriptResult> {
    if (!this.open) throw new Error('no page is open');
    if (signal?.aborted) return { cancelled: true };
    if (this.active) throw new Error('a page script is already running');
    const id = randomUUID(), cancel = new AbortController();
    const running = signal ? AbortSignal.any([cancel.signal, signal]) : cancel.signal;
    const active = { id, cancel, controls: new PageControls(this.cdp!, this.page!, this.cursor, running, input), queue: Promise.resolve() };
    this.active = active;
    const before = this.navigationVersion;
    let interrupted = false;
    let outcome: { value?: unknown; error?: string };
    try { outcome = await this.evaluate(`(async () => {const __teapilotRun = ${JSON.stringify(id)};const __teapilotImage = ${JSON.stringify(image ?? null)};${helperSource}\nreturn await (async () => {\n${script}\n})();\n})()`, timeoutMs, running); }
    catch (error) {
      if (running.aborted) return { cancelled: true };
      if (error instanceof CdpTimeout) return { timedOut: true };
      const message = error instanceof Error ? error.message : String(error);
      if (!/context was destroyed|navigated|Cannot find context/i.test(message)) throw error;
      interrupted = true;
      outcome = {};
    } finally {
      cancel.abort();
      await active.queue;
      await active.controls.release();
      this.active = undefined;
    }
    if (signal?.aborted) return { cancelled: true };
    if (outcome.error) outcome.error = scriptLines(outcome.error);
    // A script that follows a link or submits a form takes the page with it.
    if (this.navigationVersion !== before || interrupted) {
      await this.waitForPageLoad(signal);
      await this.settle();
      return { navigated: this.url };
    }
    await this.settle(1500);
    return outcome;
  }

  /** Real input for a helper call, then the helper's promise settled in the page. */
  private async input(payload: string, context: number): Promise<void> {
    const cdp = this.cdp!, page = this.page!;
    let id = '', failure: string | undefined;
    try {
      const { id: callId, run, op, args } = JSON.parse(payload) as { id: string; run: string; op: string; args: Record<string, unknown> };
      id = callId;
      const active = this.active;
      if (!active || active.id !== run || active.controls.signal.aborted) throw new Error('this page script has ended');
      const next = active.queue.then(() => active.controls.perform(op, args, context));
      active.queue = next.catch(() => undefined);
      await next;
    } catch (error) { failure = error instanceof Error ? error.message : String(error); }
    if (!id) return;
    const settle = `(() => { const call = globalThis.__teapilotPending?.get(${JSON.stringify(id)}); globalThis.__teapilotPending?.delete(${JSON.stringify(id)}); ${failure ? `call?.reject(new Error(${JSON.stringify(failure)}))` : 'call?.resolve()'}; })()`;
    await cdp.send('Runtime.evaluate', { expression: settle, contextId: context }, page, 2000).catch(() => undefined);
  }

  async title(): Promise<string> {
    const { value } = await this.evaluate('document.title', 2000).catch(() => ({ value: '' }));
    return typeof value === 'string' ? value.trim() : '';
  }

  /** A PNG of the viewport, or of the whole page up to fullPageLimit pixels tall. */
  async screenshot(full = false, signal?: AbortSignal): Promise<{ png: Buffer; height: number; cut?: number; offset?: Point }> {
    if (!this.open) throw new Error('no page is open');
    if (!full) {
      const { data } = await this.pageCommand<{ data: string }>('Page.captureScreenshot', { format: 'png' }, signal);
      return { png: Buffer.from(data, 'base64'), height: this.viewport.height };
    }
    const metrics = await this.pageCommand<{ cssContentSize: { width: number; height: number }; cssLayoutViewport?: { pageX: number; pageY: number } }>('Page.getLayoutMetrics', {}, signal);
    // A mobile page without a viewport tag lays out wider than the screen, so the content's own width is taken.
    const width = Math.min(2560, Math.max(this.viewport.width, Math.ceil(metrics.cssContentSize.width)));
    const total = Math.ceil(metrics.cssContentSize.height), height = Math.max(this.viewport.height, Math.min(total, fullPageLimit));
    const { data } = await this.pageCommand<{ data: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } }, signal);
    const offset = metrics.cssLayoutViewport && { x: metrics.cssLayoutViewport.pageX, y: metrics.cssLayoutViewport.pageY };
    return { png: Buffer.from(data, 'base64'), height, offset, ...total > height ? { cut: total } : {} };
  }

  /** The page as an accessibility tree, compact: what a reader or a model without vision gets of it. */
  async outline(): Promise<string> {
    const data = await this.agent<{ snapshot?: string }>(['snapshot', '-c'], 20_000);
    return (data.snapshot ?? '').trim();
  }

  /**
   * Starts recording the tab to `path`: .mp4, .webm, or .webp for an animated picture, which is smaller than either
   * and plays inline wherever images do (Discord included). ffmpeg must be installed.
   */
  async startRecording(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    // agent-browser records video; an animated WebP is made from it once the recording stops.
    const video = path.toLowerCase().endsWith('.webp') ? join(tmpdir(), `teapilot-recording-${randomUUID()}.mp4`) : path;
    await this.agent(['record', 'start', video], 30_000);
    this.recording = { video, target: path };
  }
  async stopRecording(): Promise<void> {
    const recording = this.recording;
    if (!recording) return;
    this.recording = undefined;
    await this.agent(['record', 'stop'], 120_000);
    if (recording.video === recording.target) return;
    try { await animatedWebp(recording.video, recording.target); }
    finally { await rm(recording.video, { force: true }); }
  }

  /** Closes the browser and the host. */
  async stop(): Promise<void> {
    this.disconnect();
    await this.renewing;
    await this.agent(['close'], 15_000).catch(() => undefined);
    await this.host.close().catch(() => undefined);
  }
}
