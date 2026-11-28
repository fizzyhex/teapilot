import { afterAll, afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { ExecutionPolicy } from '../src/execution/policy.js';
import { canvasLibrary, encode } from '../src/discord/images.js';
import { closePage, closePages, pageTools, previewOpenPage } from '../src/agents/page.js';
import { pickTip } from '../src/agents/tips.js';
import { findAgentBrowser, type Runner } from '../src/web/agent-browser.js';
import { isPublicAddress } from '../src/web/policy.js';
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
  const session = new PageSession({ bin: 'agent-browser', stateDir: state, name: 'test', files: async () => undefined, run });
  cleanups.push(() => session.host.close());
  await expect(session.ensure()).rejects.toThrow('no browser in tests');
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
  const before = await previewOpenPage(f.cwd, 'alice', false);
  expect(before?.length).toBeGreaterThan(0);
  expect(await previewOpenPage(f.cwd, 'bob', false)).toBeUndefined();
  expect(frames).toHaveLength(0);
  const initial = await act!.execute('2', {});
  expect(initial.content[0]).toMatchObject({ text: expect.stringContaining('1024×640 pixels for a 1280×800 css viewport') });
  expect(initial.content[1]).toMatchObject({ type: 'image' });
  const missing = await act!.execute('3', { script: "await click('text=Done')", screenshot: false });
  expect(missing.details).toMatchObject({ outcome: { failed: true } });
  const click = await act!.execute('4', { script: 'await click({x: 512 * 1280 / 1024, y: 460 * 800 / 640}); return window.selected' });
  expect(click.content[0]).toMatchObject({ text: expect.stringContaining('script returned: true') });
  const current = await previewOpenPage(f.cwd, 'operator', true);
  expect(current).toEqual(frames.at(-1));
  expect(current).not.toEqual(before);
  const refreshed = await act!.execute('5', {});
  expect(refreshed.content[0]).toMatchObject({ text: expect.stringContaining('nothing visible changed') });
  const scrolled = await act!.execute('6', { script: 'await wheel(120, {x: 640, y: 400}); return await waitFor(() => window.wheelEvent)', screenshot: false });
  expect(scrolled.content[0]).toMatchObject({ text: expect.stringContaining('script returned: [\n 120,\n 640,\n 400\n]') });
  expect(scrolled.content).toHaveLength(1);
  expect(frames).toHaveLength(5);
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

  await closePage(scratch);
  expect(textOf(await act!.execute('10', {}))).toContain('no page is open');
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
  const session = new PageSession({ bin: bin!, stateDir: f.config.stateDir, name: 'test-post', files: async () => undefined, policy: testPolicy(port) });
  cleanups.unshift(() => session.stop());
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

  const viewed = textOf(await view!.execute('1', { path: '.' }));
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
  expect((await readFile(join(f.cwd, 'shots/after.png'))).subarray(1, 4).toString()).toBe('PNG');
  expect(changed).toBe(1);

  const clicked = textOf(await act!.execute('3', { script: "await click('#reset'); return $('#n').textContent", screenshot: true }));
  expect(clicked).toContain('script returned: 0');
  expect(clicked).toMatch(/since your last look: .* changed/);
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

  // Pointer lock is emulated, so a mouse-look page never confines the real cursor; look() sends its relative movement.
  await writeFile(join(f.cwd, 'look.html'), `<canvas id="c" style="width:100vw;height:100vh"></canvas><script>
window.turned = 0; c.onclick = () => c.requestPointerLock();
addEventListener('mousemove', event => { if (document.pointerLockElement === c) turned += event.movementX; });
</script>`);
  await view!.execute('10', { path: 'look.html' });
  expect(textOf(await act!.execute('11', { script: "await click(); await look(90, 10); const locked = document.pointerLockElement?.id; await press('Escape'); await look(40); return [locked, turned, document.pointerLockElement]", screenshot: false })))
    .toContain('script returned: [\n "c",\n 90,\n null\n]');

  if (!ffmpeg) return;
  // A recording that shows the counter change is animated; a page that never changes would make a still picture.
  await view!.execute('12', { path: '.' });
  const recorded = textOf(await act!.execute('8', { script: "for (let i = 0; i < 3; i++) { await press('ArrowUp'); await sleep(100); }", save: 'clips/count.webp' }));
  expect(recorded).toContain('saved the recording as clips/count.webp');
  const webp = await readFile(join(f.cwd, 'clips/count.webp'));
  expect([webp.subarray(0, 4).toString(), webp.subarray(8, 12).toString(), webp.includes(Buffer.from('ANIM'))]).toEqual(['RIFF', 'WEBP', true]);
});
