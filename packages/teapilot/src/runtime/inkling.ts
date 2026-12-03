import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import { exists, inklingModelId as modelId, inklingReasoning } from '../config.js';
import { assessNvidia, detectNvidia, runProcess, type NvidiaGpu } from './nvidia.js';
import { command } from './process.js';
import { RuntimeError, type RuntimeContext, type RuntimeDriver } from './types.js';

const version = 'v0.7.5.1';
const archiveName = `llamampere-${version}-windows-x86_64-cuda12-server`;
const archive = {
  name: `${archiveName}.zip`,
  url: `https://github.com/JakeATX/llamAmpere/releases/download/${version}/${archiveName}.zip`,
  bytes: 911155408,
  sha256: '417c28510e67291cb5c44e794a2e2e95b9411ee12eb223ef91450aeb5f4ef77a',
};
const repository = 'Abiray/Inkling-2-Mini-Uncensored-GGUF';
const revision = '4f86d37974746901ab40a9a34bcd309ca64a4c83';
const weights = {
  name: 'Inkling-2-Mini-Uncensored-Q5_K_M.gguf', bytes: 19906437120,
  sha256: '699783d76520e6e4a3162f474d5a5c5ff73d514b46dd29545472a65239e81627',
};
const projector = {
  name: 'mmproj-Inkling-2-Mini-Uncensored-BF16.gguf', bytes: 641806496,
  sha256: '887d47ddd19cc6582b681a9bf5b80734e2453dd02f705b58f27481274df3cb87',
};
// Two slots share one 128K KV pool, each capped at 64K, so two agents keep their prompt caches instead of evicting
// each other. The 24ink preset forces one slot, so its settings are passed explicitly below.
const slots = 2;
const contextTokens = 65536;
const port = 5311;
const host = '127.0.0.1';
const base = `http://${host}:${port}`;
const baseUrl = `${base}/v1`;
const sample = { temperature: 1, top_p: 0.95, top_k: 0, min_p: 0 };
const size = (path: string) => stat(path).then(file => file.size, error => {
  if (error.code === 'ENOENT') return 0;
  throw error;
});

async function verified(path: string, asset: { bytes: number; sha256: string }, signal: AbortSignal): Promise<boolean> {
  if (await size(path) !== asset.bytes) return false;
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash, { signal });
  return hash.digest('hex') === asset.sha256;
}

async function download(path: string, asset: typeof archive, { ui, signal }: RuntimeContext): Promise<void> {
  ui.log(`Checking ${asset.name}...`);
  if (await verified(path, asset, signal)) return;
  const partial = `${path}.part`;
  let offset = await size(partial);
  if (offset >= asset.bytes) {
    if (await verified(partial, asset, signal)) { await rename(partial, path); return; }
    await rm(partial);
    offset = 0;
  }
  const disk = await statfs(dirname(path));
  if (disk.bavail * disk.bsize < asset.bytes - offset) throw new RuntimeError('download', `Free disk space before downloading ${asset.name}.`);
  try {
    const response = await fetch(asset.url, {
      headers: offset ? { Range: `bytes=${offset}-` } : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(4 * 60 * 60 * 1000)]),
    });
    if (response.status === 200) offset = 0;
    else if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${offset}-${asset.bytes - 1}/${asset.bytes}`) {
      await response.body?.cancel();
      throw new Error(`Unexpected download response (HTTP ${response.status}).`);
    }
    if (!response.body) throw new Error('The server returned no file.');
    let received = offset;
    let progress = -1;
    await pipeline(response.body as ReadableStream<Uint8Array>, new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > asset.bytes) { callback(new Error('Download exceeded the expected size.')); return; }
        const percent = Math.floor(received / asset.bytes * 20) * 5;
        if (percent !== progress) ui.log(`Downloading ${asset.name}: ${progress = percent}%`);
        callback(null, chunk);
      },
    }), createWriteStream(partial, { flags: offset ? 'a' : 'w' }), { signal });
    if (received !== asset.bytes) throw new Error('The download ended early.');
    if (!await verified(partial, asset, signal)) {
      await rm(partial);
      throw new Error('SHA-256 checksum mismatch.');
    }
    await rename(partial, path);
  } catch (error) {
    signal.throwIfAborted();
    throw new RuntimeError('download', `Could not download ${asset.name}. Rerun setup to retry.`, String(error));
  }
}

function portOpen(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const done = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function ready(signal: AbortSignal): Promise<boolean> {
  try {
    const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]), redirect: 'error' as const };
    const health = await fetch(`${base}/health`, options);
    await health.body?.cancel();
    if (!health.ok) return false;
    const response = await fetch(`${baseUrl}/models`, options);
    if (!response.ok) { await response.body?.cancel(); return false; }
    const models = await response.json() as { data?: Array<{ id: string; meta?: { n_ctx?: number } }> };
    return models.data?.some(model => model.id === modelId && model.meta?.n_ctx === contextTokens) ?? false;
  } catch { signal.throwIfAborted(); return false; }
}

async function hardware(signal: AbortSignal) {
  if (process.platform !== 'win32' || process.arch !== 'x64') return { suitable: false as const, reason: 'Needs Windows x64.' };
  const detected = await detectNvidia(signal);
  if (detected.kind !== 'found') return assessNvidia(detected, { minimumMemoryMiB: 24 * 1024, minimumDriver: '551.61' });
  const gpus = detected.gpus.filter(gpu => /\b(?:RTX 3090(?: Ti)?|RTX A5000|RTX A5500)\b/i.test(gpu.name));
  if (!gpus.length) return { suitable: false as const, reason: 'Needs a supported 24 GB NVIDIA Ampere GPU, such as an RTX 3090.' };
  return assessNvidia({ kind: 'found', gpus }, { minimumMemoryMiB: 23 * 1024, minimumDriver: '551.61' });
}

export function inklingDriver(root = join(homedir(), '.teapilot', 'runtimes', 'inkling2')): RuntimeDriver {
  const install = join(root, 'llamampere');
  const executable = join(install, 'llama-server.exe');
  const models = join(root, 'models');
  const modelPath = join(models, weights.name);
  const projectorPath = join(models, projector.name);
  const pidPath = join(root, 'server.pid');
  const logPath = join(root, 'server.stderr.log');
  const installed = async (signal: AbortSignal) => {
    if (!await exists(executable)) return false;
    const result = await runProcess(executable, ['--version'], AbortSignal.any([signal, AbortSignal.timeout(10000)])).catch(() => undefined);
    signal.throwIfAborted();
    return result?.code === 0 && /\b3bebebfc4\b/i.test(result.stdout);
  };
  async function ownedPid(signal: AbortSignal): Promise<number | undefined> {
    const pid = Number(await readFile(pidPath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    }));
    if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform !== 'win32') return;
    const path = await command(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`],
      AbortSignal.any([signal, AbortSignal.timeout(10000)]));
    if (path.toLowerCase() === executable.toLowerCase()) return pid;
  }

  async function launch(gpu: NvidiaGpu, { ui, signal }: RuntimeContext): Promise<void> {
    const owned = await ownedPid(signal);
    if (!owned && await portOpen()) throw new RuntimeError('not-ready', `Port ${port} is in use. Stop the server on that port and retry Inkling setup.`);
    const log = await open(logPath, 'a', 0o600);
    let child;
    try {
      if (!owned) {
        const args = [
          '-m', modelPath, '--mmproj', projectorPath, '--no-mmproj-offload',
          '--host', host, '--port', String(port), '--alias', modelId, '--jinja', '-ngl', '99',
          '-c', String(contextTokens * slots), '-np', String(slots), '--kv-unified', '--kv-unified-per-slot', String(contextTokens),
          '-fa', 'on', '-ctk', 'sjkvarn4', '-ctv', 'sjkvarn4',
          '-b', '1024', '-ub', '512', '--temp', '1', '--top-p', '0.95', '--top-k', '0', '--min-p', '0',
          '--reasoning-effort', 'medium', '--cache-ram', '4096', '--spec-type', 'none',
          '--no-ui', '--cors-origins', base,
        ];
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          !/KEY|TOKEN|SECRET|PASSWORD/i.test(name) && !/^(TEAPILOT|JEV|LLAMA|GGML)_/i.test(name)));
        child = spawn(executable, args, {
          // LLAMA_DEEPCTX_LADDER is the one setting the 24ink preset sets through the environment.
          cwd: root, env: { ...env, CUDA_DEVICE_ORDER: 'PCI_BUS_ID', CUDA_VISIBLE_DEVICES: String(gpu.index), LLAMA_DEEPCTX_LADDER: '1' },
          detached: true, windowsHide: true, stdio: ['ignore', log.fd, log.fd],
        });
        const running = child;
        await new Promise<void>((resolve, reject) => { running.once('spawn', resolve); running.once('error', reject); });
        await writeFile(pidPath, `${running.pid}\n`);
      }
      ui.log('Loading Inkling 2 on the GPU...');
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        if (await ready(signal)) { child?.unref(); return; }
        if (child && child.exitCode !== null) break;
        await delay(1000, undefined, { signal });
      }
      throw new RuntimeError('load', `Inkling 2 did not load. Free GPU memory by stopping other model servers, then retry. See ${logPath}.`);
    } catch (error) {
      child?.kill();
      throw error;
    } finally { await log.close(); }
  }

  async function start(context: RuntimeContext): Promise<void> {
    if (await ready(context.signal) && await ownedPid(context.signal)) return;
    const gpu = await hardware(context.signal);
    if (!gpu.suitable) throw new RuntimeError('hardware', gpu.reason);
    if (!await installed(context.signal) || await size(modelPath) !== weights.bytes || await size(projectorPath) !== projector.bytes) {
      throw new RuntimeError('model-missing', 'Inkling 2 is not installed. Select it in teapilot setup first.');
    }
    await launch(gpu.gpu, context);
  }

  return {
    id: 'inkling', label: 'Inkling 2 Mini (llamAmpere)', ownership: 'managed', requestTimeoutMs: 180000,
    async suitability(signal) {
      const gpu = await hardware(signal);
      if (!gpu.suitable) return { ...gpu, kind: 'hardware' };
      return { suitable: true, summary: gpu.summary, notes: ['Q5_K_M with vision and two 64K slots. Uses the same model for fast and capable tiers.'] };
    },
    async ensure(context) {
      if (await installed(context.signal)) { context.ui.log(`Using the installed llamAmpere ${version}.`); return; }
      if (await exists(install)) throw new RuntimeError('runtime', `The llamAmpere directory already exists at ${install}. Move it aside and rerun setup to install ${version}.`);
      const { ui, signal } = context;
      if (!await ui.confirm(`Download and install llamAmpere ${version} from GitHub into ${root}?`)) throw new RuntimeError('declined', 'llamAmpere installation declined.');
      await mkdir(root, { recursive: true });
      const archivePath = join(root, archive.name);
      await download(archivePath, archive, context);
      const temporary = await mkdtemp(join(root, 'extract-'));
      try {
        await command(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', archivePath, '-C', temporary], signal);
        const extracted = join(temporary, archiveName);
        if (!await exists(join(extracted, 'llama-server.exe'))) throw new RuntimeError('runtime', 'The llamAmpere archive did not contain llama-server.exe.');
        await rename(extracted, install);
      } finally { await rm(temporary, { recursive: true, force: true }); }
    },
    async provision(context) {
      const { ui, signal } = context;
      if ((await size(modelPath) !== weights.bytes || await size(projectorPath) !== projector.bytes) &&
          !await ui.confirm('Download Inkling 2 Mini Q5_K_M and its vision projector (20.5 GB) from Hugging Face?')) {
        throw new RuntimeError('declined', 'Inkling 2 model download declined.');
      }
      await mkdir(models, { recursive: true });
      for (const asset of [weights, projector]) {
        await download(join(models, asset.name), { ...asset, url: `https://huggingface.co/${repository}/resolve/${revision}/${asset.name}` }, context);
      }
      signal.throwIfAborted();
      await start(context);
      return [{
        roles: ['fast', 'capable'], source: 'Inkling 2 Mini Uncensored Q5_K_M',
        apiKeyEnv: 'INKLING_API_KEY', apiKey: null,
        model: {
          id: modelId, provider: 'llamacpp', baseUrl, contextTokens, maxOutputTokens: 16384, concurrency: slots,
          vision: true, toolCalling: true, supportsDeveloperRole: false, supportsUsage: true, compatibility: false,
          temperature: 1, sampling: { off: sample, low: sample, medium: sample, high: sample, xhigh: sample },
          reasoning: structuredClone(inklingReasoning),
        },
      }];
    },
    start,
    async stop(signal) {
      const pid = await ownedPid(signal);
      if (pid) process.kill(pid);
    },
    async inspect(signal) {
      const present = await exists(executable);
      return { ownership: 'managed', ready: present && await ready(signal), baseUrl, version: present ? `llamAmpere ${version}` : undefined, detail: present ? undefined : 'not installed' };
    },
    async hint(model, signal) {
      if (model.id === modelId && model.baseUrl.replace(/\/$/, '') === baseUrl && !await ready(signal)) {
        return 'Inkling 2 is not ready. Run teapilot runtime start and check the server log if it fails.';
      }
    },
  };
}
