import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { ExecutionPolicy } from '../src/execution/policy.js';
import { gitBash } from '../src/execution/shell.js';
import { canvasLibrary, encode } from '../src/discord/images.js';
import { closePage, closePages, pageTools, previewOpenPage } from '../src/agents/page.js';
import { pickTip } from '../src/agents/tips.js';
import { sessionTools } from '../src/agents/tools.js';
import { findAgentBrowser, type Runner } from '../src/web/agent-browser.js';
import { isPublicAddress } from '../src/web/policy.js';
import { PageBrowser } from '../src/web/page/browser.js';
import { Cdp, CdpTimeout } from '../src/web/page/cdp.js';
import { diffScreens } from '../src/web/page/diff.js';
import { PageHost } from '../src/web/page/host.js';
import { keyEvent, modifierBits } from '../src/web/page/input.js';
import { PageSession, viewportOf } from '../src/web/page/session.js';
import { lastViewed } from '../src/web/page/viewed.js';
import { fixture } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
afterAll(() => closePages());

// "public.test" stands in for a public host: it resolves to a loopback server the policy is told to allow.
const testPolicy = (upstream: number) => ({
  lookup: async (host: string) => host === 'private.test' ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '127.0.0.1', family: 4 }],
  allowAddress: (address: string) => address === '127.0.0.1' || isPublicAddress(address),
  allowPort: (port: string) => port === String(upstream),
});

async function upstreamServer(): Promise<{ server: Server; port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.end('upstream'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise(resolve => server.close(() => resolve())));
  return { server, port: (server.address() as { port: number }).port, seen };
}

/** One request through the host, in the absolute form a browser sends a proxy. */
function viaProxy(host: PageHost, url: string, method = 'GET', body?: string): Promise<{ status: number; body: string }> {
  const proxy = new URL(host.origin);
  return new Promise((resolve, reject) => {
    const req = request({ host: proxy.hostname, port: proxy.port, method, path: url, headers: { host: new URL(url).host, ...body === undefined ? {} : { 'content-length': Buffer.byteLength(body) } } }, res => {
      let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject); req.end(body);
  });
}

async function startHost(files: Record<string, string>, upstream: number): Promise<PageHost> {
  const host = new PageHost(async path => {
    const name = path || 'index.html';
    return name in files ? { name, data: Buffer.from(files[name]!) } : undefined;
  }, testPolicy(upstream));
  await host.start();
  cleanups.push(() => host.close());
  return host;
}

it('serves the site at its own origin and passes requests to public hosts only', async () => {
  const { port, seen } = await upstreamServer();
  const host = await startHost({ 'index.html': '<h1>hi</h1>', 'app/main.js': 'x()' }, port);
  expect(await viaProxy(host, `${host.origin}/`)).toEqual({ status: 200, body: '<h1>hi</h1>' });
  expect((await viaProxy(host, `${host.origin}/app/main.js`)).body).toBe('x()');
  expect((await viaProxy(host, `${host.origin}/missing.css`)).status).toBe(404);
  expect((await viaProxy(host, `${host.origin}/../secret`)).status).toBe(404);
  expect((await viaProxy(host, `${host.origin}/form`, 'POST')).status).toBe(405);

  expect(await viaProxy(host, `http://public.test:${port}/lib.js`)).toEqual({ status: 200, body: 'upstream' });
  expect((await viaProxy(host, `http://public.test:${port}/collect`, 'POST')).status).toBe(200);
  expect((await viaProxy(host, `http://private.test:${port}/collect`, 'POST')).status).toBe(403);
  expect((await viaProxy(host, 'http://private.test/')).status).toBe(403);
  expect((await viaProxy(host, 'http://localhost:9999/')).status).toBe(403);
  expect(seen).toEqual(['GET /lib.js', 'POST /collect']);
  expect(host.takeRefused().map(entry => entry.url)).toEqual([`POST ${host.origin}/form`, `http://private.test:${port}/collect`, 'http://private.test/', 'http://localhost:9999/']);
});

it('forwards request methods, bodies and headers through the public proxy', async () => {
  const { server, port } = await upstreamServer();
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ method: req.method, body, host: req.headers.host }));
  });
  const host = await startHost({}, port);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const result = await viaProxy(host, `http://public.test:${port}/api`, method, '{"value":42}');
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ method, body: '{"value":42}', host: `public.test:${port}` });
  }
});

it('tunnels to public hosts and refuses tunnels to private ones', async () => {
  const { port } = await upstreamServer();
  const host = await startHost({}, port);
  const tunnel = (authority: string) => new Promise<string>((resolve, reject) => {
    const socket = connect(Number(new URL(host.origin).port), '127.0.0.1', () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    socket.once('data', chunk => { resolve(chunk.toString().split('\r\n')[0]!); socket.destroy(); });
    socket.on('error', reject);
  });
  expect(await tunnel(`public.test:${port}`)).toBe('HTTP/1.1 200 Connection Established');
  expect(await tunnel('private.test:443')).toBe('HTTP/1.1 403 Forbidden');
  expect(await tunnel('public.test:22')).toBe('HTTP/1.1 403 Forbidden');
});

it('launches the page browser muted', async () => {
  const state = await mkdtemp(join(tmpdir(), 'teapilot-page-')); cleanups.push(() => rm(state, { recursive: true, force: true }));
  const launches: string[] = [];
  const run: Runner = async (_bin, args, options) => {
    if (args[0] === 'open') launches.push(options.env.AGENT_BROWSER_ARGS ?? '');
    throw new Error('no browser in tests');
  };
  const browser = new PageBrowser({ bin: 'agent-browser', stateDir: state, name: 'test', files: async () => undefined, run });
  await expect(browser.ensure()).rejects.toThrow('no browser in tests');
  expect(launches).toHaveLength(1);
  expect(launches[0]!.split(',')).toContain('--mute-audio');
});

it('times out an unanswered DevTools navigation and ignores its late reply', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(() => new Promise(resolve => server.close(() => resolve())));
  server.on('connection', socket => {
    let navigation: number;
    socket.on('message', raw => {
      const { id, method } = JSON.parse(raw.toString());
      if (method === 'Page.navigate') { navigation = id; return; }
      socket.send(JSON.stringify({ id: navigation, result: { late: true } }));
      socket.send(JSON.stringify({ id, result: { ready: true } }));
    });
  });
  const cdp = await Cdp.connect(`ws://127.0.0.1:${(server.address() as { port: number }).port}`);
  cleanups.unshift(async () => cdp.close());
  await expect(cdp.send('Page.navigate', { url: 'about:blank' }, 'tab', 25)).rejects.toBeInstanceOf(CdpTimeout);
  await expect(cdp.send('Page.getNavigationHistory')).resolves.toEqual({ ready: true });
});

it('names keys as Chrome dispatches them', () => {
  expect(keyEvent('ArrowUp')).toEqual({ key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  expect(keyEvent('Space')).toEqual({ key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
  expect(keyEvent('a')).toEqual({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a' });
  expect(keyEvent('7')?.code).toBe('Digit7');
  expect(keyEvent('Enter')?.text).toBe('\r');
  expect(keyEvent('Bogus')).toBeUndefined();
  expect(modifierBits(['Shift', 'Ctrl'])).toBe(10);
});

it('reads viewports as presets or sizes', () => {
  expect(viewportOf(undefined)?.name).toBe('desktop');
  expect(viewportOf('Mobile')).toMatchObject({ width: 390, mobile: true });
  expect(viewportOf('1440x900')).toMatchObject({ width: 1440, height: 900, mobile: false });
  expect(viewportOf('99999x2')).toBeUndefined();
  expect(viewportOf('huge')).toBeUndefined();
});

it('measures what changed between two screenshots', async () => {
  const { createCanvas } = await canvasLibrary();
  const draw = async (box?: [number, number, number, number]) => {
    const canvas = createCanvas(100, 50), context = canvas.getContext('2d');
    context.fillStyle = '#fff'; context.fillRect(0, 0, 100, 50);
    if (box) { context.fillStyle = '#000'; context.fillRect(...box); }
    return encode(canvas, 'png');
  };
  const blank = await draw();
  expect(await diffScreens(blank, await draw())).toEqual({ changed: 0 });
  const diff = await diffScreens(blank, await draw([10, 20, 30, 10]));
  expect(diff.changed).toBeCloseTo(300 / 5000);
  expect(diff.box).toEqual({ x: 10, y: 20, width: 30, height: 10 });
  expect(diff.image?.length).toBeGreaterThan(0);
  const other = createCanvas(80, 50);
  expect((await diffScreens(blank, await encode(other, 'png'))).resized).toEqual({ from: '100×50', to: '80×50' });
});

it('tips about page_view after a page is written, once page tools are there', () => {
  const call = { tool: 'write', path: 'site/index.html', succeeded: true, scratch: false, pressure: false };
  expect(pickTip({ ...call, tools: new Set(['write', 'page_view']) }, () => false)?.name).toBe('checkPage');
  expect(pickTip({ ...call, tools: new Set(['write']) }, () => false)).toBeUndefined();
  expect(pickTip({ ...call, path: 'main.py', tools: new Set(['write', 'page_view']) }, () => false)).toBeUndefined();
});

// The rest drives a real browser: it runs where agent-browser and Chrome are installed.
const bin = await findAgentBrowser(join(homedir(), '.teapilot')).catch(() => undefined);
const ffmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

it.skipIf(!bin)('keeps an inbox session and an unfinished signup in separate tabs across turns', { timeout: 120_000 }, async () => {
  const { server, port } = await upstreamServer();
  const f = await fixture(); cleanups.unshift(closePages); cleanups.push(f.cleanup);
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/inbox') {
      res.setHeader('Set-Cookie', 'signed_in=yes; HttpOnly; Path=/');
      res.end('<title>Inbox</title><a id="message" href="/message" target="_blank" rel="noopener">Verification message</a>');
    } else if (req.url === '/message') {
      res.end(`<title>Verification message</title><h1>${req.headers.cookie === 'signed_in=yes' ? 'Code 4829' : 'Sign in'}</h1>
<script>window.guardedOnLoad = Boolean(globalThis.RTCPeerConnection?.__teapilot)</script>`);
    } else {
      res.end('<title>Signup</title><label>Name <input id="name"></label><label>Code <input id="code"></label>');
    }
  });
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, undefined, true);
  const options = { policy, bin: bin!, stateDir: f.config.stateDir, vision: false, address: testPolicy(port), tabKey: 'signup-conversation' };
  const [view, act, tabs] = pageTools(options);
  expect((await tabs!.execute('empty', { action: 'list' })).details).toEqual({ tabs: [] });
  expect((await view!.execute('inbox', { path: `http://mail.test:${port}/inbox`, new_tab: true })).details).toMatchObject({ tab: '1' });
  expect((await view!.execute('signup', { path: `http://signup.test:${port}/signup`, new_tab: true })).details).toMatchObject({ tab: '2' });
  await act!.execute('draft', { script: "await fill('#name', 'Alice'); window.draft = 1;" });

  const [, nextAct, nextTabs] = pageTools(options);
  expect((await nextTabs!.execute('list', { action: 'list' })).details).toMatchObject({
    tabs: [{ id: '1', title: 'Inbox', active: false }, { id: '2', title: 'Signup', active: true }],
  });
  await nextTabs!.execute('inbox', { action: 'select', tab: '1' });
  expect((await nextAct!.execute('open-message', { script: "await click('#message');" })).content[0])
    .toMatchObject({ text: expect.stringContaining('opened tab 3') });
  await nextTabs!.execute('message', { action: 'select', tab: '3' });
  const message = await nextAct!.execute('read', { observe: 'inline', script: 'return window.guardedOnLoad' });
  expect(message.content[0]).toMatchObject({ text: expect.stringContaining('script returned: true') });
  expect(message.content[0]).toMatchObject({ text: expect.stringContaining('Code 4829') });

  await nextTabs!.execute('signup', { action: 'select', tab: '2' });
  const completed = await nextAct!.execute('enter-code', {
    script: "await fill('#code', '4829'); return window.draft + ':' + $('#name').value + ':' + $('#code').value;",
  });
  expect(completed.content[0]).toMatchObject({ text: 'script returned: 1:Alice:4829' });
  expect((await nextTabs!.execute('close-message', { action: 'close', tab: '3' })).details).toMatchObject({
    tabs: [{ id: '1', active: false }, { id: '2', active: true }],
  });
  expect((await nextTabs!.execute('missing', { action: 'select', tab: '3' })).details).toMatchObject({ outcome: { failed: true } });
  expect((await nextTabs!.execute('close-signup', { action: 'close' })).details).toMatchObject({ tabs: [{ id: '1', active: true }] });
  expect((await nextTabs!.execute('close-inbox', { action: 'close' })).details).toEqual({ tabs: [] });
  const reopened = await view!.execute('reopen', { path: `http://mail.test:${port}/message`, observe: 'inline' });
  expect(reopened.details).toMatchObject({ tab: '4' });
  expect(reopened.content[0]).toMatchObject({ text: expect.stringContaining('Code 4829') });

  const [isolated] = pageTools({ ...options, tabKey: 'other-conversation' });
  const other = await isolated!.execute('separate', { path: `http://mail.test:${port}/message`, observe: 'inline' });
  expect(other.content[0]).toMatchObject({ text: expect.stringContaining('Sign in') });
});

async function viewPixel(png: Buffer, x: number, y: number): Promise<number[]> {
  const { createCanvas, loadImage } = await canvasLibrary();
  const context = createCanvas(1, 1).getContext('2d');
  context.drawImage(await loadImage(png), -x, -y);
  return [...context.getImageData(0, 0, 1, 1).data];
}

it.skipIf(!bin)('saves selected views and a rerunnable renderer while capturing the first click and three seconds of input', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  const scratch = join(f.cwd, '.tmp-scratchpad');
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><meta name="viewport" content="width=device-width">
<style>html { background: #fff }</style><script>
let clicks = 0;
addEventListener('click', () => {
  if (++clicks === 1) setTimeout(() => document.documentElement.style.background = '#0000ff', 80);
  else document.documentElement.style.background = '#008000';
});
</script>`);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, scratch, true);
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: true, scratch });
  const capture = vi.spyOn(PageSession.prototype, 'screenshot');
  cleanups.push(async () => { capture.mockRestore(); });
  const idle = await view!.execute('idle', { path: '.', viewport: '320x200' });
  expect(idle.content).toHaveLength(1);
  const skipped = await act!.execute('skip', { observe: 'none', presentation: 'contact-sheet', screenshot: true, script: 'return 42' });
  expect(skipped.content).toEqual([expect.objectContaining({ text: 'script returned: 42' })]);
  expect(capture).not.toHaveBeenCalled();
  const opened = await view!.execute('open', { path: '.', viewport: '320x200', observe: 'file' });
  expect(opened.content).toEqual([expect.objectContaining({ text: expect.stringContaining('/default.png') })]);
  const result = await act!.execute('present', {
    script: 'await click({x: 40, y: 50}); await sleep(1500); await click({x: 80, y: 80}); return clicks;',
    observe: 'inline',
    presentation: ['before_vs_after', 'diff', 'contact-sheet', 'default'],
    save: 'raw.png',
  });
  expect(result.content).toHaveLength(1);
  const report = result.content[0];
  expect(report).toMatchObject({ type: 'text', text: expect.stringContaining('script returned: 2') });
  const output = report?.type === 'text' ? report.text : '';
  expect(output).toContain('diff (100% changed, marked red)');
  const folder = /node '(\.tmp-scratchpad\/views-[\w-]+)\/render\.mjs'/.exec(output)?.[1];
  expect(folder).toBeDefined();
  const dir = join(f.cwd, folder!);
  const [comparison, diff, contact, still, raw] = await Promise.all([
    ...['before_vs_after', 'diff', 'contact-sheet', 'default'].map(name => readFile(join(dir, `${name}.png`))),
    readFile(join(f.cwd, 'raw.png')),
  ]);
  expect(await viewPixel(comparison!, 10, 100)).toEqual([255, 255, 255, 255]);
  expect(await viewPixel(comparison!, 330, 100)).toEqual([0, 0, 255, 255]);
  expect(await viewPixel(comparison!, 363, 81)).toEqual([89, 255, 66, 255]);
  expect(await viewPixel(diff!, 10, 100)).toEqual([230, 30, 60, 255]);
  expect(await viewPixel(contact!, 330, 100)).toEqual([0, 0, 255, 255]);
  expect(await viewPixel(contact!, 10, 548)).toEqual([0, 128, 0, 255]);
  expect(await viewPixel(still!, 83, 87)).toEqual([89, 255, 66, 255]);
  expect(await viewPixel(raw!, 80, 80)).toEqual([0, 128, 0, 255]);
  execFileSync(process.execPath, [join(dir, 'render.mjs')], { cwd: f.cwd });
  expect(await readFile(join(dir, 'diff.png'))).toEqual(diff);
});

it.skipIf(!bin)('captures a loaded destination when the first click navigates', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  const server = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><style>html { background: #120da0 }</style>');
    }, 500);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const scratch = join(f.cwd, '.tmp-scratchpad');
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><meta name="viewport" content="width=device-width"><a href="http://public.test:${port}/next">next</a>`);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, scratch, true);
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: true, scratch, address: testPolicy(port) });
  await view!.execute('open', { path: '.', viewport: '320x200' });
  const result = await act!.execute('navigate', { script: "await click('a')", observe: 'inline', presentation: 'before_vs_after' });
  expect(result.details).toMatchObject({ url: `http://public.test:${port}/next` });
  const report = result.content[0];
  const path = report?.type === 'text' && /(\.tmp-scratchpad\/views-[\w-]+\/before_vs_after\.png)/.exec(report.text)?.[1];
  expect(path).toBeTruthy();
  expect(await viewPixel(await readFile(join(f.cwd, path as string)), 330, 100)).toEqual([18, 13, 160, 255]);
  const image = result.content[1];
  expect(image?.type).toBe('image');
  if (image?.type === 'image') expect(await viewPixel(Buffer.from(image.data, 'base64'), 330, 100)).toEqual([18, 13, 160, 255]);
});

it.skipIf(!bin)('refreshes a canvas screenshot in place and reports the scale for trusted clicks', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><title>canvas menu</title>
<style>body { margin: 0 }</style>
<canvas width="1280" height="800"></canvas>
<script>
const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d');
ctx.fillRect(600, 550, 80, 50);
window.selected = false;
canvas.addEventListener('wheel', event => {
  if (event.isTrusted) window.wheelEvent = [event.deltaY, event.clientX, event.clientY];
});
canvas.addEventListener('click', event => {
  if (event.isTrusted && event.clientX === 640 && event.clientY === 575) {
    window.selected = true;
    ctx.clearRect(600, 550, 80, 50);
  }
});
</script>`);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, undefined, true);
  const frames: Buffer[] = [];
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: true, viewer: 'alice', onFrame: frame => frames.push(frame) });
  await view!.execute('1', { path: '.' });
  const reopened = await view!.execute('reopen', { path: '.', observe: 'inline' });
  expect(reopened.content[0]).toMatchObject({ text: expect.not.stringContaining('since your last look') });
  expect(reopened.content[1]).toMatchObject({ type: 'image' });
  const compared = await view!.execute('compare', { path: '.', diff: true, script: 'await click({imageX: 512, imageY: 460})' });
  expect(compared.content[0]).toMatchObject({ text: expect.stringContaining('nothing visible changed') });
  expect(compared.content[0]).toMatchObject({ text: expect.stringContaining('image coordinates need an inline viewport screenshot first') });
  const before = await previewOpenPage(f.cwd, 'alice', false);
  expect(before?.length).toBeGreaterThan(0);
  expect(await previewOpenPage(f.cwd, 'bob', false)).toBeUndefined();
  expect(frames).toHaveLength(0);
  const initial = await act!.execute('2', { observe: 'inline' });
  expect(initial.content[0]).toMatchObject({ text: expect.stringContaining('1024×640 pixels. use click({imageX, imageY})') });
  expect(initial.content[1]).toMatchObject({ type: 'image' });
  expect(frames.at(-1)).toEqual(before);
  const missing = await act!.execute('3', { script: "await click('text=Done')", screenshot: false });
  expect(missing.details).toMatchObject({ outcome: { failed: true } });
  const click = await act!.execute('4', { observe: 'inline', script: 'await click({imageX: 512, imageY: 460}); return window.selected' });
  expect(click.content[0]).toMatchObject({ text: expect.stringContaining('script returned: true') });
  expect(click.content[0]).toMatchObject({ text: expect.not.stringContaining('since your last look') });
  const inline = click.content[1];
  expect(inline?.type).toBe('image');
  if (inline?.type === 'image') {
    expect(await viewPixel(Buffer.from(inline.data, 'base64'), 532, 454)).toEqual([80, 80, 84, 255]);
  }
  const current = await previewOpenPage(f.cwd, 'operator', true);
  expect(current).toEqual(frames.at(-1));
  expect(await viewPixel(current!, 643, 582)).toEqual([89, 255, 66, 255]);
  expect(await viewPixel(current!, 665, 567)).toEqual([80, 80, 84, 255]);
  const refreshed = await act!.execute('5', { diff: true });
  expect(refreshed.content[0]).toMatchObject({ text: expect.stringContaining('nothing visible changed') });
  expect(await viewPixel(frames.at(-1)!, 643, 582)).toEqual([255, 255, 255, 255]);
  const scrolled = await act!.execute('6', { script: 'await wheel(120, {x: 640, y: 400}); return await waitFor(() => window.wheelEvent)', screenshot: false });
  expect(scrolled.content[0]).toMatchObject({ text: expect.stringContaining('script returned: [\n 120,\n 640,\n 400\n]') });
  expect(scrolled.content).toHaveLength(1);
  expect(frames).toHaveLength(5);
  expect(await viewPixel(frames.at(-1)!, 643, 407)).toEqual([89, 255, 66, 255]);
  expect(await viewPixel(frames.at(-1)!, 665, 392)).toEqual([80, 80, 84, 255]);
  expect(await previewOpenPage(f.cwd, 'alice', false)).toEqual(frames.at(-1));
  const [red, green] = await viewPixel(frames.at(-1)!, 640, 522);
  expect(green! - red!).toBeGreaterThan(80);
});

it.skipIf(!bin)('types URL punctuation as physical keys in canvas fields', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><canvas tabindex="0"></canvas><input><script>
const canvas = document.querySelector('canvas');
window.typed = '';
window.colon = [];
for (const kind of ['keydown', 'keyup']) {
  canvas.addEventListener(kind, event => {
    if (event.key === ':') window.colon.push([kind, event.code, event.keyCode, event.shiftKey, event.isTrusted]);
    if (event.key.length === 1 && (kind === 'keydown' || !event.code)) window.typed += event.key;
  });
}
</script>`);
  const scratch = join(f.cwd, '.tmp-scratchpad');
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, scratch, true);
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: false, scratch });
  await view!.execute('open', { path: '.', observe: 'none' });
  const url = 'wss://relay.example.test/';
  const result = await act!.execute('type', { observe: 'none', script: `
await click('canvas');
await type(${JSON.stringify(url)});
await click('input');
await type(${JSON.stringify(url)});
return JSON.stringify([window.typed, $('input').value, window.colon]);
` });
  expect(result.content).toEqual([expect.objectContaining({ text: `script returned: ${JSON.stringify([url, url, [
    ['keydown', 'Semicolon', 186, true, true], ['keyup', 'Semicolon', 186, true, true],
  ]])}` })]);
});

it.skipIf(!bin)('runs saved moves and releases input on completion, timeout and abort', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  const scratch = join(f.cwd, '.tmp-scratchpad');
  await mkdir(scratch);
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><style>body{margin:0}canvas{display:block}</style><canvas width="1280" height="800"></canvas><script>
window.inputs = [];
for (const name of ['mousedown', 'mouseup', 'mousemove', 'keydown', 'keyup']) {
  addEventListener(name, event => inputs.push([name, event.key ?? event.buttons, event.clientX ?? 0, event.isTrusted]));
}
document.addEventListener('contextmenu', event => event.preventDefault());
</script>`);
  await writeFile(join(f.cwd, 'prepare.js'), 'window.prepared = 42');
  await writeFile(join(scratch, 'moves.js'), `
await move({ x: 80, y: 100 });
await keyDown('w');
await mouseDown('right');
await move({ x: 160, y: 100 }, { steps: 4, duration: 160 });
return { prepared: window.prepared, moved: inputs.some(([type, buttons, x, trusted]) => type === 'mousemove' && buttons === 2 && x === 160 && trusted) };
`);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, scratch, true);
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: false, scratch });
  const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content.find(part => part.type === 'text')?.text;
  expect(textOf(await view!.execute('1', { path: '.', script_path: 'prepare.js' }))).toContain('script finished');
  expect(textOf(await act!.execute('2', { script_path: '.tmp-scratchpad/moves.js' }))).toContain('"moved": true');
  expect(textOf(await act!.execute('3', { script: 'return JSON.stringify(window.inputs.slice(-2))' }))).toContain('[["mouseup",0,160,true],["keyup","w",0,true]]');
  expect(textOf(await act!.execute('4', { script_path: '../outside.js' }))).toContain('Path must be a file inside');
  expect(textOf(await act!.execute('5', { script: 'return 1', script_path: 'prepare.js' }))).toContain('pass either script or script_path');

  const pending = `window.inputs.length = 0; await move({x: 180, y: 100}); await keyDown('w'); await mouseDown();
await sleep(1300);
await look(90).catch(() => {});
await click({x: 220, y: 100}).catch(() => {});
window.lateScript = true;`;
  expect(textOf(await act!.execute('6', { seconds: 1, script: pending }))).toContain('script timed out after 1s');
  const after = await act!.execute('7', { script: "await waitFor(() => window.lateScript); return JSON.stringify(window.inputs);" });
  expect(textOf(after)).toContain('[["mousemove",0,180,true],["keydown","w",0,true],["mousedown",1,180,true],["mouseup",0,180,true],["keyup","w",0,true]]');

  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(new Error('user stopped')), 500);
  try {
    await expect(act!.execute('8', { script: "await keyDown('w'); await press('a', {hold: 5000})" }, controller.signal)).rejects.toThrow('user stopped');
  } finally { clearTimeout(abort); }
  const later = await act!.execute('9', { script: 'return JSON.stringify(window.inputs.slice(-4))' });
  expect(textOf(later)).toContain('[["keydown","w",0,true],["keydown","a",0,true],["keyup","a",0,true],["keyup","w",0,true]]');

  const relative = await act!.execute('relative', { script: `
await move({ x: 100, y: 80 });
window.cursorEvents = [];
addEventListener('mousemove', event => window.cursorEvents.push([event.clientX, event.clientY, event.buttons, event.isTrusted]));
await mouseDown();
await moveBy(10, 20, { steps: 2 });
await mouseUp();
return JSON.stringify(window.cursorEvents);
` });
  expect(textOf(relative)).toContain('[[105,90,1,true],[110,100,1,true]]');
  const next = await act!.execute('relative-next', { script: `
await moveBy(-7);
await moveBy(0, -5);
return JSON.stringify(window.cursorEvents.slice(-2));
` });
  expect(textOf(next)).toContain('[[103,100,0,true],[103,95,0,true]]');
  const invalid = await act!.execute('relative-invalid', { script: 'await moveBy(Infinity, 10)' });
  expect(invalid.details).toMatchObject({ outcome: { failed: true } });

  await closePage(scratch);
  expect(textOf(await act!.execute('10', {}))).toContain('no page is open');
});

it.skipIf(!bin || !gitBash())('validates saved browser views with a local script', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  const scratch = join(f.cwd, '.tmp-scratchpad');
  const dir = '.tmp-scratchpad/scan';
  await mkdir(join(f.cwd, dir), { recursive: true });
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><title>visual scan</title>
<style>body { margin: 0 } canvas { display: block }</style>
<canvas width="320" height="200"></canvas>
<script>
const ctx = document.querySelector('canvas').getContext('2d');
window.heading = 0;
window.confirmed = false;
ctx.fillStyle = '#202020';
ctx.fillRect(0, 0, 320, 200);
ctx.fillStyle = '#ff00cc';
ctx.fillRect(4, 4, 8, 8);
addEventListener('mousemove', event => {
  window.heading += event.movementX;
  if (window.heading >= 60) ctx.fillRect(150, 90, 8, 8);
});
addEventListener('keydown', event => {
  if (event.isTrusted && event.key === 'Enter' && window.heading === 60) window.confirmed = true;
});
</script>`);
  await writeFile(join(f.cwd, dir, 'step.js'), 'await moveBy(20, 0); return window.heading;');
  const canvas = pathToFileURL(createRequire(import.meta.url).resolve('@napi-rs/canvas')).href;
  await writeFile(join(f.cwd, dir, 'inspect.mjs'), `
import { writeFile } from 'node:fs/promises';
import canvas from ${JSON.stringify(canvas)};
const { createCanvas, loadImage } = canvas;
const [operation, ...args] = process.argv.slice(2);
if (operation === 'measure') {
  const [path, color, region] = args;
  const [x, y, width, height] = region.split(',').map(Number);
  const [r, g, b] = color.match(/../g).map(hex => parseInt(hex, 16));
  const image = await loadImage(path);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(x, y, width, height).data;
  let matches = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b) matches++;
  }
  console.log(JSON.stringify({ matches }));
} else if (operation === 'sheet') {
  const [output, ...views] = args;
  const sheet = createCanvas(320 * views.length, 224);
  const ctx = sheet.getContext('2d');
  ctx.font = '14px sans-serif';
  const labels = [];
  for (const [index, view] of views.entries()) {
    const [label, path] = view.split('=');
    const x = index * 320;
    ctx.drawImage(await loadImage(path), 0, 0, 320, 200, x, 24, 320, 200);
    ctx.fillText(label, x + 8, 17);
    labels.push(label);
  }
  await writeFile(output, sheet.toBuffer('image/png'));
  console.log(JSON.stringify({ labels }));
}
`);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, scratch, true);
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: true, scratch });
  const tools = sessionTools(policy, { shell: 'host', vision: true, stateDir: f.config.stateDir });
  const bash = tools.find(tool => tool.name === 'bash')!;
  const read = tools.find(tool => tool.name === 'read')!;
  const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content.find(part => part.type === 'text')?.text ?? '';

  async function scan(limit: number) {
    const opened = await view!.execute('open', { path: '.', script: "await $('canvas').requestPointerLock()" });
    expect(textOf(opened)).toContain('visual scan');
    expect(textOf(opened)).toMatch(/pointer lock: (?:unlocked → )?locked\. moveBy sends camera input\.$/);
    const views: string[] = [];
    for (let step = 1; step <= limit; step++) {
      const path = `${dir}/step-${step}.png`;
      const result = await act!.execute('step', { script_path: `${dir}/step.js`, screenshot: false, save: path });
      expect(result.content).toHaveLength(1);
      expect(textOf(result)).toContain(`script returned: ${step * 20}`);
      expect(textOf(result)).toContain(`saved the screenshot as ${path}`);
      views.push(`step-${step}=${path}`);
      const measurement = await bash.execute('measure', { command: `node ${dir}/inspect.mjs measure ${path} ff00cc 140,80,32,32` });
      const { matches } = JSON.parse(textOf(measurement)) as { matches: number };
      if (matches >= 64) return { status: 'match', views };
    }
    return { status: 'no match', views };
  }

  expect(await scan(2)).toMatchObject({ status: 'no match', views: [expect.any(String), expect.any(String)] });
  const scanResult = await scan(5);
  expect(scanResult.status).toBe('match');
  expect(scanResult.views).toHaveLength(3);
  const output = `${dir}/sheet.png`;
  const sheet = await bash.execute('sheet', { command: `node ${dir}/inspect.mjs sheet ${output} ${scanResult.views.join(' ')}` });
  expect(JSON.parse(textOf(sheet))).toEqual({ labels: ['step-1', 'step-2', 'step-3'] });
  const image = (await read.execute('read', { path: output })).content.find(part => part.type === 'image');
  expect(image).toBeDefined();
  const { createCanvas, loadImage } = await canvasLibrary();
  const viewSheet = await loadImage(Buffer.from(image!.data, 'base64'));
  const ctx = createCanvas(viewSheet.width, viewSheet.height).getContext('2d');
  ctx.drawImage(viewSheet, 0, 0);
  expect([...ctx.getImageData(150, 114, 1, 1).data]).toEqual([32, 32, 32, 255]);
  expect([...ctx.getImageData(2 * 320 + 150, 114, 1, 1).data]).toEqual([255, 0, 204, 255]);

  expect(textOf(await act!.execute('check', { script: 'return window.confirmed', screenshot: false }))).toContain('script returned: false');
  expect(textOf(await act!.execute('confirm', { script: "await press('Enter'); return window.confirmed", screenshot: false }))).toContain('script returned: true');
});

it.skipIf(!bin)('allows browser scripts to POST to public sites', { timeout: 120_000 }, async () => {
  const { server, port } = await upstreamServer();
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'text/html');
    res.end(req.method === 'POST' ? `received ${body}` : '<title>public site</title>');
  });
  const f = await fixture(); cleanups.push(f.cleanup);
  const browser = new PageBrowser({ bin: bin!, stateDir: f.config.stateDir, name: 'test-post', files: async () => undefined, policy: testPolicy(port) });
  cleanups.unshift(() => browser.stop());
  await browser.ensure();
  const session = browser.current!;
  await session.navigate(`http://public.test:${port}/`, viewportOf(undefined)!);
  expect(await session.run("return await (await fetch('/api', { method: 'POST', body: 'hello' })).text()", 10_000))
    .toEqual({ value: 'received hello' });
  expect(session.takeEvents().refused).toEqual([]);
});

it.skipIf(!bin)('fills and submits a public form through the page tools', { timeout: 120_000 }, async () => {
  const { server, port } = await upstreamServer();
  const form = `<!doctype html><title>Example signup</title>
<style>
  #agreement { position: absolute; width: 0; height: 0; opacity: 0; }
  label { display: block; width: 250px; text-align: center; }
</style>
<button hidden>Continue with Email</button>
<button id="open">Continue with Email</button>
<form hidden>
  <input name="email" type="email" value="old@example.test" required>
  <input name="password" type="password" value="old" required>
  <textarea name="notes">old notes</textarea>
  <input id="agreement" name="agreement" type="checkbox" required>
  <label for="agreement">Accept <a href="/terms">the terms</a> today</label>
  <button>Create Account, please</button>
</form>
<output></output>
<script>
const form = document.querySelector('form');
document.querySelector('#open').onclick = () => { form.hidden = false; };
form.addEventListener('input', event => {
  if (event.isTrusted) event.target.dataset.edited = 'yes';
});
form.onsubmit = async event => {
  event.preventDefault();
  const result = await fetch('http://public.test:${port}/register', { method: 'POST', body: new URLSearchParams(new FormData(form)) });
  document.querySelector('output').textContent = await result.text();
};
</script>`;
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    res.setHeader('content-type', 'text/plain');
    res.setHeader('access-control-allow-origin', '*');
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(body);
  });
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  await writeFile(join(f.cwd, 'index.html'), form);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, undefined, true);
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: false, address: testPolicy(port) });
  expect((await view!.execute('1', { path: '.' })).content[0]).toMatchObject({
    text: expect.stringContaining('Example signup'),
  });
  const result = await act!.execute('2', { script: `
await click('text=Continue with Email');
await fill('input[type=email]', 'new@example.test');
await fill($('input[type=password]'), 'new password!');
await fill('textarea', '');
await click($('#agreement'));
const trusted = $$('input, textarea').every(field => field.dataset.edited === 'yes');
await click('a:has-text("Create Account, please"), button:has-text("Create Account, please")');
const output = await waitFor(() => $('output').textContent);
return { trusted, output };
` });
  expect(result.content[0]).toMatchObject({
    text: expect.stringContaining('script returned: {\n "trusted": true,\n "output": "email=new%40example.test&password=new+password%21&notes=&agreement=on"\n}'),
  });
});

it.skipIf(!bin)('views a workspace page, runs scripts with real input and reports what went wrong', { timeout: 120_000 }, async () => {
  const f = await fixture(); cleanups.push(closePages, f.cleanup);
  const scratch = join(f.cwd, '.tmp-scratchpad');
  await mkdir(scratch, { recursive: true });
  await writeFile(join(f.cwd, 'index.html'), `<!doctype html><title>counter</title><link rel="stylesheet" href="/gone.css">
<h1>count <span id="n">0</span></h1><button id="reset">reset</button>
<script>
addEventListener('keydown', event => { if (event.isTrusted && event.key === 'ArrowUp') n.textContent = +n.textContent + 1; });
reset.onclick = () => { n.textContent = 0; };
console.warn('warming up');
fetch('/api', { method: 'POST' }).catch(() => {});
missing();
</script>`);
  const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, scratch, true);
  let changed = 0;
  const [view, act] = pageTools({ policy, bin: bin!, stateDir: f.config.stateDir, vision: false, scratch, changed: async () => { changed++; } });
  const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

  const viewed = textOf(await view!.execute('1', { path: '.', observe: 'inline' }));
  expect(viewed).toContain('"counter"');
  expect(viewed).toMatch(/ReferenceError: missing is not defined/);
  expect(viewed).toContain('[warn] warming up');
  expect(viewed).toContain('404 GET /gone.css');
  expect(viewed).toContain('refused POST /api');
  expect(viewed).toMatch(/outline:[\s\S]*heading "count 0"/);
  expect(lastViewed(f.cwd)?.path).toBe('index.html');

  const pressed = textOf(await act!.execute('2', { script: "await press('ArrowUp'); await press('Up'); return $('#n').textContent", save: 'shots/after.png' }));
  expect(pressed).toContain('script returned: 2');
  expect(pressed).toContain('saved the screenshot as shots/after.png');
  expect(pressed).not.toContain('since your last look');
  await expect(readFile(join(scratch, 'views', 'diff-1.png'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await readFile(join(f.cwd, 'shots/after.png'))).subarray(1, 4).toString()).toBe('PNG');
  expect(changed).toBe(1);

  const clicked = textOf(await act!.execute('3', { script: "await click('#reset'); return $('#n').textContent", diff: true }));
  expect(clicked).toContain('script returned: 0');
  expect(clicked).toMatch(/since your last look: .* changed/);
  expect(clicked).toContain('.tmp-scratchpad/views/diff-1.png');
  expect(textOf(await act!.execute('4', { script: "await click('#nothing-here')" }))).toMatch(/script threw: Error: no element matches #nothing-here\n.*script line 1/);

  expect(textOf(await view!.execute('5', { path: 'nope.html' }))).toContain('no file "nope.html"');
  expect(textOf(await view!.execute('6', { path: '.', save: '../outside.png' }))).toContain('save writes into the workspace');
  expect(textOf(await view!.execute('7', { path: 'http://192.168.0.1/' }))).toContain('not opened');

  // Direct connections are allowed, but not to private addresses: those candidates and servers are dropped and reported.
  const rtc = textOf(await act!.execute('9', { script: `const pc = new RTCPeerConnection({ iceServers: [{ urls: 'turn:192.168.1.2:3478', username: 'u', credential: 'c' }, { urls: 'stun:stun.example.com' }] });
    pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer());
    await pc.addIceCandidate({ candidate: 'candidate:1 1 udp 2122260223 10.0.0.9 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 });
    return pc.getConfiguration().iceServers.length;`, screenshot: false }));
  expect(rtc).toContain('script returned: 1');
  expect(rtc).toContain('refused webrtc server 192.168.1.2: private and local addresses are never reached');
  expect(rtc).toContain('refused webrtc 10.0.0.9: private and local addresses are never reached');

  // Relative input follows the emulated pointer lock and reports each change in the tool text.
  await writeFile(join(f.cwd, 'look.html'), `<canvas id="c" style="width:100vw;height:100vh"></canvas><script>
window.turned = 0; c.onclick = () => c.requestPointerLock();
addEventListener('mousemove', event => {
  if (document.pointerLockElement === c) turned += event.movementX;
  else window.cursor = [event.clientX, event.clientY];
});
</script>`);
  await view!.execute('10', { path: 'look.html' });
  const locked = await act!.execute('11', { script: 'await click(); await moveBy(90, 10); return turned;', screenshot: false });
  expect(textOf(locked)).toBe('script returned: 90\npointer lock: locked. moveBy sends camera input.');
  expect(locked.details).toMatchObject({ pointerLocked: true });
  const steady = await act!.execute('still-locked', { script: 'await look(10); return turned;', screenshot: false });
  expect(textOf(steady)).toBe('script returned: 100');
  const unlocked = await act!.execute('unlock', { script: "await press('Escape'); await moveBy(40, 5); return JSON.stringify([turned, window.cursor]);", screenshot: false });
  expect(textOf(unlocked)).toBe('script returned: [100,[680,405]]\npointer lock: unlocked. moveBy moves the cursor.');
  expect(unlocked.details).toMatchObject({ pointerLocked: false });
  const both = await act!.execute('both', { script: "await click(); await press('Escape');", screenshot: false });
  expect(textOf(both)).toBe('script finished.\npointer lock: locked → unlocked. moveBy moves the cursor.');

  await act!.execute('relock', { script: 'await click();', screenshot: false });
  const reopened = await view!.execute('12', { path: '.' });
  expect(textOf(reopened)).toMatch(/pointer lock: unlocked\. moveBy moves the cursor\.$/);
  if (!ffmpeg) return;
  // A recording that shows the counter change is animated; a page that never changes would make a still picture.
  const recorded = textOf(await act!.execute('8', { script: "for (let i = 0; i < 3; i++) { await press('ArrowUp'); await sleep(100); }", save: 'clips/count.webp' }));
  expect(recorded).toContain('saved the recording as clips/count.webp');
  const webp = await readFile(join(f.cwd, 'clips/count.webp'));
  expect([webp.subarray(0, 4).toString(), webp.subarray(8, 12).toString(), webp.includes(Buffer.from('ANIM'))]).toEqual(['RIFF', 'WEBP', true]);
});
