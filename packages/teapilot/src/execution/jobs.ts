import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readSync, rmdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from '@earendil-works/pi-ai';
import type { BashOperations } from '@earendil-works/pi-coding-agent';

const outputLimit = 16 * 1024 * 1024;
const retainedJobs = 16;
const runningLimit = 8;
const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });

type Status = 'running' | 'stopping' | 'finished' | 'failed' | 'stopped';
type Move = 'requested' | 'manual' | 'timeout';
type ShellArgs = { command: string; timeout?: number; run_in_background?: boolean };
type JobListener = (job: ShellJob) => void;

export class ShellJob {
  readonly id = randomBytes(5).toString('hex');
  readonly controller = new AbortController();
  readonly started = Date.now();
  status: Status = 'running';
  reason?: string;
  bytes = 0;
  ended?: number;
  available = true;
  private fd?: number;
  private readonly changes = new Set<() => void>();

  constructor(readonly label: string, private readonly file: string) {}

  get summary(): string {
    return `${this.status}${this.reason ? ` (${this.reason})` : ''}`;
  }

  stop(reason = 'stopped on request'): boolean {
    if (this.status !== 'running') return false;
    this.status = 'stopping';
    this.reason = reason;
    this.controller.abort();
    return true;
  }

  append(chunk: Buffer): void {
    if (!chunk.length || this.controller.signal.aborted) return;
    const count = Math.min(chunk.length, outputLimit - this.bytes);
    try {
      this.fd ??= openSync(this.file, 'wx', 0o600);
      this.bytes += count ? writeSync(this.fd, chunk, 0, count) : 0;
      if (count < chunk.length) this.stop('output limit reached');
    } catch {
      this.stop('could not save shell output');
    }
    for (const changed of this.changes) changed();
  }

  output(offset?: number, limit = 8000): { text: string; from: number; to: number } {
    if (!this.available) throw new Error('shell job output is no longer available');
    const from = Math.min(this.bytes, offset ?? Math.max(0, this.bytes - limit));
    const data = Buffer.alloc(Math.min(limit, this.bytes - from));
    if (!data.length) return { text: '', from, to: from };
    const fd = openSync(this.file, 'r');
    try {
      const read = readSync(fd, data, 0, data.length, from);
      return { text: data.subarray(0, read).toString('utf8'), from, to: from + read };
    } finally { closeSync(fd); }
  }

  async waitForChange(seconds: number, offset?: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const ready = () => this.ended !== undefined || (offset !== undefined && this.bytes > offset);
    if (ready()) return;
    await new Promise<void>((resolve, reject) => {
      const finish = () => { cleanup(); resolve(); };
      const changed = () => { if (ready()) finish(); };
      const abort = () => { cleanup(); reject(signal?.reason); };
      const timer = setTimeout(finish, seconds * 1000);
      const cleanup = () => {
        clearTimeout(timer);
        this.changes.delete(changed);
        signal?.removeEventListener('abort', abort);
      };
      this.changes.add(changed);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  finish(error?: unknown, exitCode?: number | null): void {
    this.ended = Date.now();
    this.status = this.controller.signal.aborted ? 'stopped' : error ? 'failed' : 'finished';
    if (this.status === 'failed') {
      const message = error instanceof Error ? error.message : String(error);
      if (exitCode) this.reason = `exit ${exitCode}`;
      else if (/timed out/i.test(message)) this.reason = 'time limit reached';
      else if (!this.bytes) this.append(Buffer.from(message));
    }
    if (this.fd !== undefined) { closeSync(this.fd); this.fd = undefined; }
    for (const changed of this.changes) changed();
  }

  dispose(): void {
    this.available = false;
    rmSync(this.file, { force: true });
  }
}

interface RunningShell {
  job: ShellJob;
  moved: boolean;
  backgroundNetwork: boolean;
  exitCode?: number | null;
  start(): void;
}
const runningShell = new AsyncLocalStorage<RunningShell>();

/** Keep pi's execution and formatting, while capturing raw output from the same process across a handoff. */
export function jobOperations(operations: BashOperations, startsInBackend = false): BashOperations {
  return { exec: (command, cwd, options) => {
    const run = runningShell.getStore();
    if (!run) return operations.exec(command, cwd, options);
    if (!startsInBackend) run.start();
    return operations.exec(command, cwd, { ...options, onData: chunk => {
      run.job.append(chunk);
      if (!run.moved) options.onData(chunk);
    } }).then(result => { run.exitCode = result.exitCode; return result; });
  } };
}

export function startShellJob(): void { runningShell.getStore()?.start(); }

export function shellNetworkContext(): { canAsk(): boolean; denied(host: string): void } {
  const run = runningShell.getStore();
  return {
    canAsk: () => !run?.moved || run.backgroundNetwork,
    denied: host => {
      if (run && run.job.ended === undefined) run.job.append(Buffer.from(`\n[teapilot] connection to ${host} was not approved.\n`));
    },
  };
}

/** The foreground command and UI listeners belong to a turn. Jobs and their logs belong to its session. */
export class ShellTurn {
  move?: (why: Move) => boolean;
  purpose?: string;
  constructor(readonly jobs: ShellJobs, readonly changed?: JobListener, readonly foreground?: () => void,
    readonly lifetime?: AbortSignal, readonly backgroundNetwork = false) {}
  background(): boolean { return this.move?.('manual') ?? false; }
}

export class ShellJobs {
  private readonly jobs = new Map<string, ShellJob>();
  private readonly active = new Set<ShellJob>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly notices = new Set<ShellJob>();
  private folder?: string;
  private closed = false;
  private clearing?: Promise<void>;

  constructor(private readonly backgroundMs?: number) {}

  list(redact: (text: string) => string = text => text): string {
    return [...this.jobs.values()].reverse().map(job =>
      `${job.id}  ${job.summary}  ${redact(job.label)}`).join('\n') || 'no background commands.';
  }

  stop(id: string): string {
    const job = this.jobs.get(id);
    return job ? job.stop() ? `stopping ${id}…` : `${id} is ${job.summary}.` : 'that shell job is unavailable.';
  }

  output(id: string, offset?: number): string {
    const job = this.jobs.get(id);
    if (!job) return 'that shell job is unavailable.';
    const { text, from, to } = job.output(offset);
    return `${id} · ${job.summary} · bytes ${from}–${to} of ${job.bytes}\n${text || '(no output yet)'}`;
  }

  completed(): string[] {
    const messages = [...this.notices].map(job => `[shell job ${job.id}] ${job.summary}. Use shell_jobs to read its output.`);
    this.notices.clear();
    return messages;
  }

  tool(): AgentTool {
    return {
      name: 'shell_jobs', label: 'Shell jobs',
      description: 'List, read output, wait, or stop a background shell job. Wait for exit, or pass the last byte offset to wait for more output. Output without an offset shows the tail.',
      parameters: Type.Object({
        action: Type.Union([Type.Literal('list'), Type.Literal('output'), Type.Literal('wait'), Type.Literal('stop')]),
        id: Type.Optional(Type.String()),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        wait_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: 'Wait duration in seconds, default 10.' })),
      }),
      execute: async (_call, params, signal) => {
        const { action, id, offset, wait_seconds = 10 } = params as { action: 'list' | 'output' | 'wait' | 'stop'; id?: string; offset?: number; wait_seconds?: number };
        if (action === 'list') return result(this.list());
        if (!id) return result('pass the shell job id.');
        if (action === 'stop') return result(this.stop(id));
        if (action === 'wait') await this.jobs.get(id)?.waitForChange(wait_seconds, offset, signal);
        return result(this.output(id, offset));
      },
    };
  }

  wrap(tool: AgentTool, turn: ShellTurn, sandbox?: { foregroundSeconds: number; maxSeconds: number }): AgentTool {
    const schema = tool.parameters as typeof tool.parameters & { properties: Record<string, unknown> };
    return {
      ...tool,
      description: `${tool.description} Use run_in_background for long-running commands; shell_jobs tracks them. Foreground commands can move to the background at timeout.`,
      parameters: { ...schema, properties: { ...schema.properties, run_in_background: Type.Optional(Type.Boolean()) } },
      execute: async (id, params, signal, update) => {
        const args = params as ShellArgs;
        const seconds = Math.min(args.timeout ?? sandbox?.foregroundSeconds ?? 120, sandbox?.maxSeconds ?? Infinity);
        if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('timeout must be a positive number of seconds');
        signal?.throwIfAborted();
        if (this.closed || this.clearing) throw new Error('shell session is closing');
        // Leave ordinary foreground commands usable if all background slots are occupied.
        if (this.active.size >= runningLimit) {
          if (args.run_in_background) throw new Error('too many shell jobs are running; stop one first');
          return tool.execute(id, params, signal, update);
        }
        this.folder ??= mkdtempSync(join(tmpdir(), 'teapilot-shell-'));
        const job = new ShellJob(turn.purpose ?? 'shell command', join(this.folder, `${randomBytes(12).toString('hex')}.log`));
        this.active.add(job);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let release!: (value: ReturnType<typeof result>) => void;
        const detached = new Promise<ReturnType<typeof result>>(resolve => { release = resolve; });
        const abort = () => job.stop('turn interrupted');
        const end = () => job.stop('session ended');
        const move = (why: Move) => {
          if (run.moved || job.status !== 'running' || signal?.aborted) return false;
          run.moved = true;
          if (turn.move === move) turn.move = undefined;
          signal?.removeEventListener('abort', abort);
          clearTimeout(timer);
          const backgroundMs = why === 'requested' && args.timeout !== undefined ? Math.min(this.backgroundMs ?? Infinity, seconds * 1000) : this.backgroundMs;
          if (backgroundMs !== undefined && (sandbox || this.backgroundMs !== undefined)) timer = setTimeout(() => job.stop('time limit reached'), backgroundMs);
          this.jobs.set(job.id, job);
          this.trim();
          const prefix = why === 'timeout' ? `Command reached its ${seconds}s foreground timeout and moved to the background.` : 'Command running in the background.';
          const workspace = sandbox ? ` This job holds the workspace shell slot and can run for up to ${sandbox.maxSeconds}s total.` : '';
          release(result(`${prefix} Shell job ${job.id}. Use shell_jobs to wait in this turn, read output, or stop it. Between user turns, output stays in the job log until the next request.${workspace}`));
          turn.changed?.(job);
          turn.foreground?.();
          return true;
        };
        const timedMove = !/^\s*sleep(?:\s|$)/.test(args.command);
        const run: RunningShell = { job, moved: false, backgroundNetwork: turn.backgroundNetwork, start: () => {
          if (args.run_in_background && move('requested')) return;
          timer = setTimeout(() => timedMove ? move('timeout') : job.stop('time limit reached'), seconds * 1000);
          turn.move = move;
          turn.foreground?.();
        } };
        signal?.addEventListener('abort', abort, { once: true });
        turn.lifetime?.addEventListener('abort', end, { once: true });
        if (turn.lifetime?.aborted) end();
        const execution = runningShell.run(run, () => tool.execute(id, {
          ...args, timeout: sandbox?.maxSeconds,
        } as typeof params, job.controller.signal, value => { if (!run.moved) update?.(value); }));
        const finished = execution.then(value => {
          job.finish();
          return value;
        }, error => {
          job.finish(error, run.exitCode);
          if (!run.moved && job.reason === 'time limit reached') throw new Error(`Command timed out after ${seconds} seconds`);
          throw error;
        }).finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          turn.lifetime?.removeEventListener('abort', end);
          this.active.delete(job);
          this.pending.delete(finished);
          if (turn.move === move) { turn.move = undefined; turn.foreground?.(); }
          if (run.moved) {
            this.notices.add(job);
            turn.changed?.(job);
          } else job.dispose();
        });
        this.pending.add(finished);
        return Promise.race([finished, detached]);
      },
    };
  }

  private trim(): void {
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= retainedJobs) break;
      if (this.active.has(job)) continue;
      this.jobs.delete(id);
      this.notices.delete(job);
      job.dispose();
    }
  }

  async wait(): Promise<void> { await Promise.allSettled(this.pending); }

  clear(): Promise<void> {
    return this.clearing ??= this.clearJobs().finally(() => { this.clearing = undefined; });
  }

  private async clearJobs(): Promise<void> {
    for (const job of this.active) job.stop('session ended');
    await this.wait();
    for (const job of this.jobs.values()) job.dispose();
    this.jobs.clear();
    this.notices.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.clear();
    if (this.folder) {
      rmdirSync(this.folder);
      this.folder = undefined;
    }
  }
}
