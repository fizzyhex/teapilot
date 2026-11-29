import { tmpdir } from 'node:os';
import { agentBrowserConfig, agentBrowserEnvironment, agentBrowserJson, browserLaunchArgs, type Runner } from '../agent-browser.js';
import type { AddressPolicy } from '../policy.js';
import { Cdp } from './cdp.js';
import { PageHost, type SiteFiles } from './host.js';
import { PageSession } from './session.js';

interface TargetInfo { targetId: string; type: string; title: string; url: string; browserContextId?: string; openerId?: string }
interface Attached { targetInfo: TargetInfo; sessionId: string; waitingForDebugger: boolean }

/** One conversation's browser, proxy and queue. Tabs share the browser context. */
export class PageBrowser {
  readonly host: PageHost;
  private cdp?: Cdp;
  private context?: string;
  private selected?: PageSession;
  private next = 0;
  private readonly pages = new Map<string, { page: PageSession; ready: Promise<void> }>();
  private queue: Promise<unknown> = Promise.resolve();
  private heartbeat?: NodeJS.Timeout;
  private renewing?: Promise<unknown>;
  private config?: string;
  private launch?: Record<string, string>;

  constructor(private readonly options: { bin: string; stateDir: string; name: string; files: SiteFiles; policy?: AddressPolicy; run?: Runner; webrtc?: boolean; onTab?: (tab: PageSession) => void }) {
    this.host = new PageHost(options.files, options.policy);
  }

  get webrtc(): boolean { return this.options.webrtc !== false; }
  get current(): PageSession | undefined { return this.selected?.open ? this.selected : undefined; }

  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async agent<T = Record<string, unknown>>(args: string[], timeoutMs = 30_000): Promise<T> {
    this.config ??= await agentBrowserConfig(this.options.stateDir);
    return await agentBrowserJson<T>(this.options.bin, [...args, '--session', this.options.name, '--namespace', 'teapilot', '--config', this.config],
      { cwd: tmpdir(), env: { ...agentBrowserEnvironment(), ...this.launch }, timeoutMs, run: this.options.run });
  }

  async bind(page: PageSession): Promise<void> {
    // Outline and recording run through the daemon. Pin it to this exact target even if a popup takes focus.
    await this.agent(['tab', page.targetId, '--pin-tab'], 15_000);
  }

  /** Starts the browser, its first tab and its host, or reuses the running browser. */
  async ensure(): Promise<void> {
    if (this.cdp?.open) return;
    await this.stop();
    try {
      await this.host.start();
      this.launch = {
        AGENT_BROWSER_PROXY: this.host.origin, AGENT_BROWSER_PROXY_BYPASS: '<-loopback>', AGENT_BROWSER_IDLE_TIMEOUT_MS: String(25 * 60_000),
        AGENT_BROWSER_ARGS: [...browserLaunchArgs, '--disable-background-networking', ...this.webrtc ? [] : ['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--force-webrtc-ip-handling-policy']].join(','),
      };
      const opened = await this.agent<{ targetId?: string }>(['open', 'about:blank'], 60_000);
      const { cdpUrl } = await this.agent<{ cdpUrl?: string }>(['get', 'cdp-url'], 15_000);
      if (!opened.targetId || !cdpUrl) throw new Error('agent-browser did not report its tab');
      const cdp = this.cdp = await Cdp.connect(cdpUrl);
      const { targetInfo } = await cdp.send<{ targetInfo: TargetInfo }>('Target.getTargetInfo', { targetId: opened.targetId });
      this.context = targetInfo.browserContextId;
      cdp.on('Target.attachedToTarget', (params, parent) => {
        if (parent) return;
        const { targetInfo: info, sessionId, waitingForDebugger } = params as unknown as Attached;
        if (info.browserContextId !== this.context || (!waitingForDebugger && info.targetId !== opened.targetId)) {
          if (waitingForDebugger) void cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
          void cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
          return;
        }
        const opener = info.openerId ? this.pages.get(info.openerId)?.page : undefined;
        const page = new PageSession(this, cdp, sessionId, String(++this.next), info.targetId, opener);
        const ready = page.initialize(waitingForDebugger);
        this.pages.set(info.targetId, { page, ready });
        this.options.onTab?.(page);
        void ready.catch(() => cdp.send('Target.closeTarget', { targetId: info.targetId }).catch(() => undefined));
      });
      cdp.on('Target.targetDestroyed', ({ targetId }) => {
        const id = String(targetId);
        if (this.selected?.targetId === id) this.selected = undefined;
        this.pages.get(id)?.page.detach();
        this.pages.delete(id);
      });
      await cdp.send('Target.setDiscoverTargets', { discover: true });
      // Pause new tabs, including site popups, until the same guards used on the initial tab are installed.
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }, { exclude: true }] });
      this.selected = await this.attached(opened.targetId);
      // DevTools traffic bypasses the daemon, so renew the browser's lease while teapilot owns it.
      this.heartbeat = setInterval(() => {
        if (cdp.open) this.renewing = this.agent(['get', 'cdp-url'], 5000).catch(() => undefined);
      }, 5 * 60_000);
      this.heartbeat.unref();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private async attached(targetId: string): Promise<PageSession> {
    const cdp = this.cdp!;
    if (!this.pages.has(targetId)) {
      // Target creation and auto-attach are separate CDP messages.
      await new Promise<void>((resolve, reject) => {
        const remove = cdp.on('Target.attachedToTarget', () => {
          if (!this.pages.has(targetId)) return;
          clearTimeout(timer);
          remove();
          resolve();
        });
        const timer = setTimeout(() => {
          remove();
          reject(new Error('Chrome did not attach to the new tab'));
        }, 5000);
      });
    }
    const attached = this.pages.get(targetId);
    if (!attached) throw new Error('the tab closed');
    const { page, ready } = attached;
    await ready;
    if (!page.open) throw new Error('the tab closed');
    return page;
  }

  async use(page: PageSession, signal?: AbortSignal): Promise<void> {
    await this.pages.get(page.targetId)?.ready;
    if (!page.open) throw new Error('the tab closed');
    await page.focus(signal);
    this.selected = page;
  }

  async newTab(): Promise<PageSession> {
    const cdp = this.cdp!;
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId: this.context });
    try {
      return await this.attached(targetId);
    } catch (error) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
      throw error;
    }
  }

  async closeTab(page: PageSession): Promise<void> {
    const wasSelected = this.selected === page;
    const { success } = await this.cdp!.send<{ success: boolean }>('Target.closeTarget', { targetId: page.targetId });
    if (!success) throw new Error('Chrome could not close the tab');
    this.pages.delete(page.targetId);
    page.detach();
    if (wasSelected) this.selected = [...this.pages.values()].findLast(({ page }) => page.open)?.page;
  }

  getTab(id: string): PageSession | undefined {
    return [...this.pages.values()].find(({ page }) => page.id === id && page.open)?.page;
  }

  get lastTab(): number { return this.next; }

  async list(): Promise<Array<{ id: string; title: string; url: string; active: boolean }>> {
    if (!this.cdp?.open) return [];
    const { targetInfos } = await this.cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    const info = new Map(targetInfos.map(target => [target.targetId, target]));
    const current = this.current;
    return [...this.pages.values()].flatMap(({ page }) => {
      const target = info.get(page.targetId);
      return target && page.open ? [{ id: page.id, title: target.title, url: page.shortUrl(target.url), active: page === current }] : [];
    });
  }

  async stop(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const { page } of this.pages.values()) page.detach();
    this.pages.clear();
    this.selected = undefined;
    this.cdp?.close();
    this.cdp = undefined;
    await this.renewing;
    if (this.launch) await this.agent(['close'], 15_000).catch(() => undefined);
    this.launch = undefined;
    await this.host.close();
  }
}
