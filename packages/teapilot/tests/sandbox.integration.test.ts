import { cpSync, existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspace } from '../src/agents/workspace.js';
import { ShellJobs, ShellTurn } from '../src/execution/jobs.js';
import { ensureRepository, gitEnvironment } from '../src/workspace/git.js';
import { SrtSandbox, type RunOptions } from '../src/workspace/sandbox.js';
import { WorkspaceStore } from '../src/workspace/store.js';
import { toolsFolder } from '../src/workspace/toolchain.js';

/**
 * The real sandbox, where it is installed: Linux needs bubblewrap, socat and ripgrep; Windows needs the one-time
 * `srt windows-install`. Elsewhere this whole file is skipped. pandoc and Pillow come from the system, or from what
 * `teapilot doctor` installed for the default profile.
 */
const state = await mkdtemp(join(tmpdir(), 'teapilot-sandbox-'));
const installed = toolsFolder(join(homedir(), '.teapilot'));
if (existsSync(installed)) cpSync(installed, toolsFolder(state), { recursive: true });
const sandbox = new SrtSandbox(state);
const status = await sandbox.status();
const store = WorkspaceStore.at(state);
const offline: RunOptions = { timeoutSeconds: 60, network: async () => false };
const tool = (kind: string) => status.tools.find(entry => entry.kind === kind)?.name;
const python = status.tools.find(entry => entry.kind === 'python')?.name;

describe.skipIf(!status.available)('sandboxed workspace commands', () => {
  let mine: string, other: string;
  beforeAll(async () => {
    mine = store.folder('dm:mine'); other = store.folder('dm:other');
    await writeFile(join(other, 'secret.txt'), 'other conversation');
    await writeFile(join(state, 'host-secret.txt'), 'teapilot state');
    await copyFile(join(import.meta.dirname, '..', '..', '..', 'samples', 'tree.png'), join(mine, 'tree.png'));
  });
  afterAll(async () => { await sandbox.close(); await rm(state, { recursive: true, force: true }); });

  it('reads and writes its own workspace by relative names', async () => {
    const result = await sandbox.run(mine, 'echo hello > out.txt && cat out.txt', offline);
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(result.output).toContain('hello');
  }, 60_000);

  it('runs Node scripts from the workspace and enables the sandbox proxy for Node', async () => {
    await writeFile(join(mine, 'message.cjs'), 'module.exports = "listener ready";');
    await writeFile(join(mine, 'listener.js'), 'console.log(require("./message.cjs")); console.log(process.env.NODE_USE_ENV_PROXY);');
    const result = await sandbox.run(mine, 'node ./listener.js', offline);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toMatch(/listener ready\r?\n1$/);
  }, 60_000);

  it('finishes and reconciles a background workspace command after releasing the turn', async () => {
    const conversation = 'dm:background';
    const folder = store.folder(conversation);
    const { shell } = await workspace({ store, conversation, sandbox }, async () => false, true);
    const jobs = new ShellJobs();
    const turn = new ShellTurn(jobs);
    const managed = jobs.wrap(shell!, turn, { foregroundSeconds: 60, maxSeconds: 300 });
    try {
      const result = await managed.execute('call', { command: 'while [ ! -f proceed ]; do sleep 0.05; done; printf done > result.txt; cat result.txt', timeout: 30, run_in_background: true });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('running in the background') });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Between user turns, output stays in the job log until the next request.') });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('up to 300s total') });
      expect(() => store.beginCommand(conversation)).toThrow('already running');
      const id = jobs.list().split(' ')[0]!;
      const output = jobs.tool().execute('wait', { action: 'wait', id, offset: 0 });
      await writeFile(join(folder, 'proceed'), '');
      expect((await output).content[0]).toMatchObject({ text: expect.stringMatching(/\ndone$/) });
      await jobs.wait();
      expect(jobs.output(id)).toMatch(/\ndone$/);
      expect(store.list(conversation).map(file => file.name)).toContain('result.txt');
      store.beginCommand(conversation)();
    } finally { await jobs.close(); }
  }, 60_000);

  it.skipIf(!tool('git'))('starts a git repository in a workspace and commits as the agent it runs for', async () => {
    const folder = store.folder('dm:git');
    expect(await ensureRepository(folder, sandbox, status)).toBe(true);
    await writeFile(join(folder, 'notes.txt'), 'hello');
    const result = await sandbox.run(folder, 'git add -A && git commit -q -m "add notes" && git log --format="%an %s" && git status --porcelain', { ...offline, env: gitEnvironment('tea-junior-alfa') });
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.output).toMatch(/tea-junior-alfa add notes\r?\nteapilot start workspace/);
  }, 60_000);

  it('cannot read another conversation\'s workspace or teapilot\'s state, nor write outside its own', async () => {
    const read = (path: string) => sandbox.run(mine, `cat "${path}"`, offline);
    expect((await read(join(other, 'secret.txt'))).output).not.toContain('other conversation');
    expect((await read(join(state, 'host-secret.txt'))).output).not.toContain('teapilot state');
    const escape = join(state, 'escaped.txt');
    await sandbox.run(mine, `echo x > "${escape}"`, offline);
    expect(existsSync(escape)).toBe(false);
    await sandbox.run(mine, `echo x > "${join(other, 'planted.txt')}"`, offline);
    expect(existsSync(join(other, 'planted.txt'))).toBe(false);
  }, 120_000);

  it('routes Node fetch through the sandbox host approval', async ({ skip }) => {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major! < 24 && !(major === 22 && minor! >= 21)) skip();
    const asked: string[] = [];
    const conversation = 'dm:proxy-check';
    const { shell } = await workspace({ store, conversation, sandbox }, async approval => { asked.push(approval.summary); return false; }, true);
    const jobs = new ShellJobs();
    const turn = new ShellTurn(jobs, undefined, undefined, undefined, true);
    const managed = jobs.wrap(shell!, turn, { foregroundSeconds: 60, maxSeconds: 300 });
    try {
      await managed.execute('call', {
        command: `node -e "fetch('https://workspace-proxy-check.invalid', { signal: AbortSignal.timeout(5000) }).catch(() => {})"`,
        run_in_background: true,
      });
      const id = jobs.list().split(' ')[0]!;
      const result = await jobs.tool().execute('wait', { action: 'wait', id });
      expect(asked).toEqual([expect.stringContaining('workspace-proxy-check.invalid')]);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('connection to workspace-proxy-check.invalid was not approved') });
    } finally { await jobs.close(); }
  }, 60_000);

  it.skipIf(!tool('imagemagick'))('turns an image with ImageMagick', async () => {
    const result = await sandbox.run(mine, `${tool('imagemagick')} tree.png -flop -rotate 90 turned.png`, offline);
    expect(result.exitCode, result.output).toBe(0);
    const changes = await store.reconcile('dm:mine');
    expect(changes.added.find(file => file.name === 'turned.png')).toMatchObject({ width: 300, height: 480 });
  }, 60_000);

  it.skipIf(!tool('ffmpeg'))('makes audio with ffmpeg', async () => {
    const result = await sandbox.run(mine, 'ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=d=1 tone.mp3', offline);
    expect(result.exitCode, result.output).toBe(0);
    expect(existsSync(join(mine, 'tone.mp3'))).toBe(true);
  }, 60_000);

  it.skipIf(!tool('pandoc'))('converts a document with pandoc', async () => {
    await writeFile(join(mine, 'notes.md'), '# Notes\n\nSome **bold** text.\n');
    const result = await sandbox.run(mine, 'pandoc notes.md -o notes.docx', offline);
    expect(result.exitCode, result.output).toBe(0);
    expect((await readFile(join(mine, 'notes.docx'))).subarray(0, 2).toString()).toBe('PK');
  }, 60_000);

  it.skipIf(!tool('pillow'))('edits an image with Pillow', async () => {
    const result = await sandbox.run(mine, `${python} -c "from PIL import Image; Image.open('tree.png').transpose(Image.Transpose.ROTATE_90).save('pillow.png')"`, offline);
    expect(result.exitCode, result.output).toBe(0);
    const changes = await store.reconcile('dm:mine');
    expect(changes.added.find(file => file.name === 'pillow.png')).toMatchObject({ width: 300, height: 480 });
  }, 60_000);

  it.skipIf(!tool('numpy') || !tool('yt-dlp'))('computes with numpy, and has the yt-dlp command', async () => {
    const sum = await sandbox.run(mine, `${python} -c "import numpy; print(int(numpy.arange(10).sum()))"`, offline);
    expect(sum.output, sum.output).toMatch(/^45$/m);
    const version = await sandbox.run(mine, 'yt-dlp --version', offline);
    expect(version.exitCode, version.output).toBe(0);
  }, 60_000);

  it('names the proxy for websockets too, so clients that look it up by scheme still go through it', async () => {
    const result = await sandbox.run(mine, 'echo "https=$HTTPS_PROXY"; echo "wss=$WSS_PROXY"; echo "http=$HTTP_PROXY"; echo "ws=$WS_PROXY"', offline);
    const value = (name: string) => result.output.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim();
    expect(value('https'), result.output).toMatch(/^http:\/\//);
    expect(value('wss')).toBe(value('https'));
    expect(value('ws')).toBe(value('http'));
  }, 60_000);

  it.skipIf(!tool('python'))('asks before reaching the network, and connects only when approved', async () => {
    const fetch = `${tool('python')} -c "import urllib.request as u; print(u.urlopen('https://pypi.org/simple/six/', timeout=20).status)"`;
    const asked: string[] = [];
    const denied = await sandbox.run(mine, fetch, { timeoutSeconds: 60, network: async host => { asked.push(host); return false; } });
    expect(denied.output).not.toMatch(/^200$/m);
    expect(asked).toContain('pypi.org');
    const approved = await sandbox.run(mine, fetch, { timeoutSeconds: 60, network: async host => host === 'pypi.org' });
    expect(approved.output).toMatch(/^200$/m);
  }, 120_000);
});
