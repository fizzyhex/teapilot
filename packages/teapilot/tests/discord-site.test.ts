import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { commandText } from '../src/discord/commands.js';
import { servedName, WorkspaceSites } from '../src/discord/play/site.js';
import { WorkspaceStore } from '../src/workspace/store.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function serve(): Promise<{ sites: WorkspaceSites; store: WorkspaceStore; origin: string; folder: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-sites-'));
  const store = WorkspaceStore.at(dir);
  const sites = new WorkspaceSites(store);
  const server: Server = createServer(async (req, res) => { if (!await sites.handle(req, res)) res.writeHead(418).end(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())), () => rm(dir, { recursive: true, force: true }));
  return { sites, store, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, folder: store.folder('c') };
}

it('serves a workspace page behind an expiring link, sandboxed, with storage that works there', async () => {
  const { sites, origin, folder } = await serve();
  await mkdir(join(folder, 'game/assets'), { recursive: true });
  await writeFile(join(folder, 'game/index.html'), '<!DOCTYPE html><title>g</title><script src="assets/main.js"></script>');
  await writeFile(join(folder, 'game/assets/main.js'), 'localStorage.setItem("best", 3)');
  await mkdir(join(folder, '.tmp-scratchpad/logs'), { recursive: true });
  await writeFile(join(folder, '.tmp-scratchpad/logs/bash-1.log'), 'secret output');
  await writeFile(join(folder, '.env'), 'TOKEN=1');

  expect(sites.link(origin, 'c', 'missing.html')).toBeUndefined();
  const link = sites.link(origin, 'c', 'game')!;
  expect(link).toMatch(new RegExp(`^${origin}/site/[\\w-]{32}/game/index\\.html$`));
  const page = await fetch(link);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
  expect(page.headers.get('content-security-policy')).not.toContain('allow-same-origin');
  const html = await page.text();
  expect(html.startsWith('<!DOCTYPE html><script>')).toBe(true);
  expect(html).toContain('<title>g</title>');

  const base = link.slice(0, link.indexOf('/game/'));
  const script = await fetch(`${base}/game/assets/main.js`);
  expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
  expect(script.headers.get('access-control-allow-origin')).toBe('*');
  expect(await script.text()).toBe('localStorage.setItem("best", 3)');
  // A folder without its slash is sent to one, so its relative links resolve inside it.
  const folderPage = await fetch(`${base}/game`, { redirect: 'manual' });
  expect([folderPage.status, folderPage.headers.get('location')]).toEqual([302, `${new URL(base).pathname}/game/`]);
  expect((await fetch(`${base}/game/`)).status).toBe(200);

  for (const hidden of ['.tmp-scratchpad/logs/bash-1.log', '.env', 'nope.js']) expect((await fetch(`${base}/${hidden}`)).status).toBe(404);
  expect((await fetch(`${base}/game/index.html`, { method: 'POST' })).status).toBe(405);
  expect((await fetch(`${origin}/site/${'x'.repeat(32)}/game/index.html`)).status).toBe(404);
});

it('opens the page a message shows, until the page is gone', async () => {
  const { sites, origin, folder } = await serve();
  await writeFile(join(folder, 'index.html'), '<h1>hi</h1>');
  sites.bindMessage('m1', 'c', 'index.html');
  expect(sites.hasMessage('m2')).toBe(false);
  const link = sites.linkForMessage(origin, 'm1')!;
  expect(await (await fetch(link)).text()).toContain('<h1>hi</h1>');
  await rm(join(folder, 'index.html'));
  expect(sites.linkForMessage(origin, 'm1')).toBeUndefined();
});

it('keeps internal files out of what links serve', () => {
  expect(servedName('index.html')).toBe(true);
  expect(servedName('.tmp-scratchpad/user-attachments/photo.png')).toBe(true);
  expect(servedName('.tmp-scratchpad/logs/bash-1.log')).toBe(false);
  expect(servedName('.git/config')).toBe(false);
  expect(servedName('node_modules/x/index.js')).toBe(false);
});

it('turns /preview into its session command', () => {
  expect(commandText('preview')).toBe('/preview');
  expect(commandText('preview', null, 'site/index.html')).toBe('/preview site/index.html');
});
