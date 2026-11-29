import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHost, type CheckpointView } from '../src/host.js';
import { checkpointCard, concerns, continuation, latest, needsFreshContext, renewal, taskwriteTool, workflowTasks, Workflow, type CheckpointDecision, type CheckpointRecord } from '../src/agents/checkpoint.js';
import { Steering } from '../src/agents/steering.js';
import { closePage, pageTools } from '../src/agents/page.js';
import { runSession } from '../src/chat.js';
import { ExecutionPolicy } from '../src/execution/policy.js';
import { findAgentBrowser } from '../src/web/agent-browser.js';
import { completion, events, fixture, jev, mockServer, type Handler } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.unstubAllGlobals(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function folder(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'teapilot-checkpoint-'));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function setup(handler: Handler) {
  const f = await fixture(); cleanups.push(f.cleanup);
  const server = await mockServer(handler); cleanups.push(server.close);
  f.config.router.endpoint = `${server.url}/jev`;
  f.config.models.fast.baseUrl = `${server.url}/fast/v1`;
  f.config.models.capable.baseUrl = `${server.url}/capable/v1`;
  // A small window of 8: due with 3 calls left, so the orchestrator reads five times before it is asked to hand off.
  Object.assign(f.config.policy.limits, { maxToolCalls: 20, instructorToolCalls: 8 });
  for (let index = 0; index < 12; index++) await writeFile(join(f.cwd, `input-${index}.txt`), `part ${index}`);
  return { ...f, scratch: join(f.cwd, '.tmp-scratchpad') };
}

/** Each read is of a different file, so none of them looks like a loop. */
const read = (res: any, body: any) => completion(res, { tool: { name: 'read', arguments: { path: `input-${(sent(body).match(/"name":"read"|toolName":"read/g) ?? []).length % 12}.txt` } } });
const toolNames = (body: any): string[] => (body.tools ?? []).map((tool: any) => tool.function?.name);
const sent = (body: any) => JSON.stringify(body.messages);
const generation = (body: any) => /\[checkpoint (\d+)\] you are continuing/.exec(sent(body))?.[1];
const browserBin = await findAgentBrowser(join(homedir(), '.teapilot')).catch(() => undefined);

describe('workflow state', () => {
  it('keeps actionable blockers through parking, refreshes them, and clears them on resume', async () => {
    const scratch = await folder();
    const flow = new Workflow('r1', 3, scratch);
    const task = flow.openTask('controls', 'junior-alfa');
    const blocker = { reason: 'missing API credentials', next: 'provide credentials or choose an offline approach', needsInput: true };
    await taskwriteTool(flow).execute('x', { task: task.id, state: 'blocked', blocker });
    expect(workflowTasks(flow)).toContain('blocked - missing API credentials; needs your input: provide credentials or choose an offline approach');
    const record = await flow.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    flow.save({ ...record, status: 'parked' });
    const restored = Workflow.open('r2', 3, scratch);
    expect(restored.tasks.get(task.id)?.blocker).toEqual(blocker);
    expect(continuation(restored.parked!)).toContain('needs your input: provide credentials');
    await taskwriteTool(restored).execute('y', { task: task.id, state: 'blocked', note: 'source unavailable' });
    expect(restored.tasks.get(task.id)?.blocker).toEqual({ reason: 'source unavailable' });
    restored.move(task.id, 'running');
    expect(restored.tasks.get(task.id)?.blocker).toBeUndefined();
    expect(restored.tasks.get(task.id)?.note).toBeUndefined();
    expect(workflowTasks(restored)).not.toContain('source unavailable');
    expect(() => restored.move(task.id, 'awaiting_verification', undefined, blocker)).toThrow('a blocker needs the blocked state');
    expect(restored.tasks.get(task.id)?.state).toBe('running');
  });

  it('projects current task states and lets a repeated state refresh its note', async () => {
    const flow = new Workflow('r', 3);
    const task = flow.openTask('level data', 'junior-alfa');
    flow.move(task.id, 'blocked', 'needs research');
    task.result = { status: 'stuck', file: 'reports/turn-1.md', consumed: true };
    expect(workflowTasks(flow)).toContain('blocked - needs research; result stuck (reports/turn-1.md)');
    await taskwriteTool(flow).execute('x', { task: task.id, state: 'blocked', note: 'source unavailable; try another' });
    expect(workflowTasks(flow)).toContain('blocked - source unavailable; try another');
    flow.move(task.id, 'verified', 'checked partial output');
    expect(workflowTasks(flow)).toContain('verified - checked partial output');
    expect(workflowTasks(flow)).not.toContain('result stuck');
    expect(workflowTasks(new Workflow('empty', 3))).toBeUndefined();
  });
  it('enforces task transitions and lets taskwrite reach only verified, blocked or cancelled', async () => {
    const flow = new Workflow('r', 3);
    const task = flow.openTask('level data', 'junior-alfa');
    expect(task).toMatchObject({ id: 't1', state: 'open' });
    flow.move('t1', 'running');
    expect(() => flow.move('t1', 'verified')).toThrow(/running; it can become partial, awaiting_verification, blocked, cancelled/);
    flow.move('t1', 'awaiting_verification');
    const tool = taskwriteTool(flow);
    const result = await tool.execute('x', { task: 't1', state: 'verified', note: 'checked the level file' });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('verified - checked the level file') });
    expect(() => flow.move('t1', 'running')).toThrow(/final/);
    expect(flow.taskOf('junior-alfa')).toBeUndefined();
    // A junior that reported itself stuck may still have finished: its orchestrator can verify it directly.
    const stuck = flow.openTask('controls', 'junior-bravo'); flow.move(stuck.id, 'running'); flow.move(stuck.id, 'blocked');
    expect(flow.move(stuck.id, 'verified').state).toBe('verified');
    await expect(tool.execute('y', { task: 't9', state: 'cancelled' })).rejects.toThrow(/no task t9/);
  });

  it('keeps unconfirmed side effects unknown rather than failed, and marks interrupted juniors', async () => {
    const flow = new Workflow('r', 3);
    flow.begin('a', 'bash', { command: 'npm publish' });
    flow.settle('a', 'bash', { command: 'npm publish' }, true, 'Command timed out after 120 seconds');
    flow.begin('b', 'edit', { path: 'x.js' });
    flow.settle('b', 'edit', { path: 'x.js' }, true, 'oldText not found');
    flow.begin('c', 'play_start', { path: 'game.js' });
    flow.begin('d', 'read', { path: 'x.js' });
    const task = flow.openTask('controls', 'junior-bravo'); flow.move(task.id, 'running');
    const record = await flow.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    expect(record.host.unknown.map(item => item.call)).toEqual(['bash "npm publish"', 'delegate_task to junior-bravo (t1)', 'play_start "game.js"']);
    expect(record.host.failures).toEqual([{ tool: 'edit', call: 'edit "x.js"', error: 'oldText not found' }]);
    expect(record.host.tasks[0]).toMatchObject({ state: 'running', result: { status: 'interrupted', consumed: false } });
    expect(record.handoff).toBeUndefined();
    const text = continuation(record);
    expect(text).toContain('outcome unknown: bash "npm publish" (Command timed out after 120 seconds). check its effect before repeating it');
    expect(text).toContain('the previous agent left no handoff.');
    expect(checkpointCard(record)).toMatchObject({ title: 'checkpoint 1 · out of time (forced)', lines: expect.arrayContaining(['⚠ 3 operations with unknown outcome']) });
  });

  it('records each checkpoint\'s own commits and the working tree, from git itself', async () => {
    const root = await folder();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    git('init', '-q', '-b', 'main'); await writeFile(join(root, 'a.txt'), 'a'); git('add', '-A'); git('commit', '-qm', 'start');
    const flow = new Workflow('r', 3);
    await flow.useRoot(root);
    await writeFile(join(root, 'b.txt'), 'b'); git('add', '-A'); git('commit', '-qm', 'add level data');
    await writeFile(join(root, 'c.txt'), 'c');
    await mkdir(join(root, '.tmp-scratchpad'), { recursive: true }); await writeFile(join(root, '.tmp-scratchpad', 'notes.md'), 'mine');
    const record = await flow.checkpoint({ reason: 'tool_calls', forced: false, attempts: 1, handoff: { status: 'level data done', next: 'controls' } });
    expect(record.host.git).toMatchObject({ branch: 'main', dirty: ['?? c.txt'], dirtyCount: 1 });
    expect(record.host.git!.commits).toHaveLength(1);
    expect(record.host.git!.commits[0]).toContain('add level data');
    const text = continuation(record);
    // Host facts come before the agent's words, which are labelled as guidance.
    expect(text.indexOf('objective state (host-recorded)')).toBeLessThan(text.indexOf("previous agent's handoff (guidance, not fact)"));
    // A tool withdrawn since is named beside the handoff that may still suggest it.
    expect(text).not.toContain('withdrawn');
    expect(continuation(record, false, ['web_search'])).toContain("- next: controls\n- withdrawn for this request: web_search. skip any step that needs it.");
    // The next checkpoint shows only what was committed after this one, on its card too.
    git('add', '-A'); git('commit', '-qm', 'add controls');
    const second = await flow.checkpoint({ reason: 'tool_calls', forced: true, attempts: 0 });
    expect(second.host.git!.commits).toHaveLength(1);
    expect(second.host.git!.commits[0]).toContain('add controls');
    expect(second.host.git!.base).toBe(record.host.git!.head);
    expect(checkpointCard(second).lines).toContain(`commits: 1 new (${second.host.git!.head})`);
    const quiet = await flow.checkpoint({ reason: 'tool_calls', forced: true, attempts: 0 });
    expect(quiet.host.git!.commits).toEqual([]);
    expect(checkpointCard(quiet).lines).toContain(`commits: none new (${quiet.host.git!.head})`);
  });

  it('counts commits from where a parked checkpoint left off', async () => {
    const root = await folder(), scratch = await folder();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    git('init', '-q', '-b', 'main'); await writeFile(join(root, 'a.txt'), 'a'); git('add', '-A'); git('commit', '-qm', 'start');
    const flow = new Workflow('r1', Infinity, scratch);
    await flow.useRoot(root);
    await writeFile(join(root, 'b.txt'), 'b'); git('add', '-A'); git('commit', '-qm', 'before parking');
    const parked = await flow.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    flow.save({ ...parked, status: 'parked' });
    await writeFile(join(root, 'c.txt'), 'c'); git('add', '-A'); git('commit', '-qm', 'after resuming');
    const resumed = Workflow.open('r2', Infinity, scratch);
    await resumed.useRoot(root);
    const record = await resumed.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    expect(record.host.git!.commits).toEqual([expect.stringContaining('after resuming')]);
  });

  it('has no checkpoint cap unless one is configured, and reports every task change', async () => {
    const changes: string[] = [];
    const flow = new Workflow('r', Infinity);
    flow.onTask = task => changes.push(`${task.id}:${task.state}`);
    for (let index = 0; index < 25; index++) await flow.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    expect(flow.canCheckpoint).toBe(true);
    const task = flow.openTask('level data', 'junior-alfa');
    flow.move(task.id, 'running'); flow.move(task.id, 'awaiting_verification'); flow.move(task.id, 'verified');
    expect(changes).toEqual(['t1:open', 't1:running', 't1:awaiting_verification', 't1:verified']);
  });

  it('writes each generation whole and restores a parked one with its tasks and juniors', async () => {
    const scratch = await folder();
    const flow = new Workflow('r1', 2, scratch);
    flow.openTask('research', 'junior-alfa');
    flow.juniors.set('junior-alfa', { name: 'junior-alfa', description: 'research', turns: [{ user: 'go', assistant: 'found it' }], scratch: join(scratch, 'juniors', 'junior-alfa'), turn: 1 });
    const record = await flow.checkpoint({ reason: 'tool_calls', forced: false, attempts: 1, handoff: { status: 's', next: 'n' } });
    expect(latest(scratch)).toMatchObject({ generation: 1, status: 'continued', handoff: { status: 's', next: 'n' } });
    flow.save({ ...record, status: 'parked' });
    const restored = Workflow.open('r2', 2, scratch);
    expect(restored.parked?.generation).toBe(1);
    expect(restored.tasks.get('t1')).toMatchObject({ label: 'research', junior: 'junior-alfa' });
    expect(restored.juniors.get('junior-alfa')?.turn).toBe(1);
    // Its limit counts this request's own checkpoints.
    expect(restored.canCheckpoint).toBe(true);
    await restored.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    await restored.checkpoint({ reason: 'time', forced: true, attempts: 0 });
    expect(restored.canCheckpoint).toBe(false);
    expect(latest(scratch)).toMatchObject({ generation: 3, sequence: 3 });
    // A later request in the same conversation numbers its own checkpoints from 1, without overwriting these.
    const later = Workflow.open('r3', 2, scratch);
    expect(await later.checkpoint({ reason: 'time', forced: true, attempts: 0 })).toMatchObject({ generation: 1, sequence: 4 });
    expect(readdirSync(join(scratch, 'checkpoints'))).toEqual(['0001.json', '0002.json', '0003.json', '0004.json']);
  });
});

describe('checkpoints through the host', () => {
  it('carries actionable task blockers from the host into the Discord card', async () => {
    const { StatusCard } = await import('../src/discord/render.js');
    const card = new StatusCard(text => text, { now: () => 0 });
    const blocker = { reason: 'missing API credentials', next: 'provide credentials or choose an offline approach', needsInput: true };
    let turns = 0;
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      if (toolNames(body).includes('report')) return completion(res, { tool: { name: 'report', arguments: { status: 'needs_input', summary: 'API access unavailable', question: 'credentials or offline?', blocker } } });
      turns++;
      return completion(res, turns === 1 ? { tool: { name: 'delegate_task', arguments: { label: 'Build controls', prompt: 'build controls', agent_type: 'write', artifacts: [] } } } : { text: 'please provide credentials or choose offline mode.' });
    });
    const seen: any[] = [];
    await runHost(f.config, { cwd: f.cwd, prompt: 'Build controls', scratch: f.scratch }, {
      approve: async () => true, onEvent: event => { seen.push(event); card.push(event); },
    });
    expect(seen.find(event => event.type === 'task' && event.state === 'blocked')).toMatchObject({ blocker });
    expect(card.render()).toContain('blocked... missing API credentials');
    expect(card.render()).toContain('needs your input: provide credentials or choose an offline approach');
  });

  it('offers a checkpoint when delegation is spent, even with instructor calls remaining', async () => {
    const bodies: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      bodies.push(body);
      if (toolNames(body).includes('report')) return completion(res, { tool: { name: 'report', arguments: { status: 'done', summary: 'first phase ready' } } });
      if (generation(body)) return completion(res, { text: 'continued with renewed delegation.' });
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 'first phase ready', next: 'verify first phase and delegate next' } } });
      return completion(res, { tool: { name: 'delegate_task', arguments: { label: 'Inspect first phase', prompt: 'inspect first phase', agent_type: 'research', artifacts: [] } } });
    });
    f.config.policy.limits.maxJuniorTurns = 1;
    const views: CheckpointView[] = [];
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Build app', scratch: f.scratch }, {
      approve: async () => true, onCheckpoint: async view => { views.push(view); return { action: 'continue' }; },
    });
    expect(result.success).toBe(true);
    expect(views).toHaveLength(1);
    expect(views[0]!.record.host.reason).toBe('junior_calls');
    const due = bodies.find(body => toolNames(body).includes('checkpoint'));
    expect(sent(due)).toContain('junior allowance for this window is spent');
    expect(toolNames(bodies.find(body => generation(body)))).toContain('delegate_task');
  });
  it.each([false, true])('gives missing tool calls one fresh-context recovery, without chaining (still broken: %s)', async broken => {
    const bodies: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      bodies.push(body);
      if (generation(body) && !broken) return completion(res, { text: 'finished with a simpler approach.' });
      res.setHeader('Content-Type', 'text/event-stream');
      const common = { id: 'missing-call', object: 'chat.completion.chunk', created: 1, model: 'mock-model' };
      res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    f.config.policy.escalation.maxEscalations = 0;
    const views: CheckpointView[] = [];
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Build app', scratch: f.scratch }, {
      approve: async () => true, onCheckpoint: async view => { views.push(view); return { action: 'continue' }; },
    });
    expect(result.success).toBe(!broken);
    expect(result.attempts).toBe(2);
    expect(views).toHaveLength(1);
    expect(views[0]!.record.host.reason).toBe('missing_tool_call');
    // A broken context is the cause here, so the next agent starts clean from the host's record.
    expect(sent(bodies.find(body => generation(body)))).toContain('objective state (host-recorded)');
    expect(sent(bodies.find(body => generation(body)))).toContain('do not reconstruct or replay the missing call');
    expect(bodies).toHaveLength(4);
  });

  it.each([
    { stage: 'urgent', reads: 7, repeat: false, recovered: true },
    { stage: 'required', reads: 8, repeat: false, recovered: true },
    { stage: 'required', reads: 8, repeat: true, recovered: true },
    { stage: 'due', reads: 5, repeat: false, recovered: false },
  ])('handles a grammar failure at a $stage checkpoint (repeat: $repeat)', async ({ stage, reads, repeat, recovered }) => {
    let workCalls = 0;
    const failed: any[] = [];
    const resumed: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      if (generation(body) && !resumed.length) resumed.push(body);
      if (generation(body) && !repeat) return completion(res, { text: 'finished from the completed work.' });
      if (workCalls === reads * (generation(body) ? 2 : 1)) {
        failed.push(body);
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ error: { code: 500, message: 'Unexpected empty grammar stack after accepting piece: page (1734)' } })}\n\n`);
        return;
      }
      completion(res, { tool: { name: 'read', arguments: { path: `input-${workCalls++ % 12}.txt` } } });
    });
    f.config.policy.escalation.maxEscalations = 0;
    const views: CheckpointView[] = [];
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, {
      approve: async () => true, onCheckpoint: async view => { views.push(view); return { action: 'continue' }; },
    });
    expect(result).toMatchObject({ success: recovered && !repeat, attempts: recovered ? 2 : 1 });
    const log = await events(f.config);
    expect(log.filter(event => event.type === 'tool' && event.name === 'read')).toHaveLength(reads * (repeat ? 2 : 1));
    expect(failed).toHaveLength(repeat ? 2 : 1);
    expect(toolNames(failed[0])).toContain('checkpoint');
    expect(log.filter(event => event.type === 'checkpoint_due').at(-1)?.stage).toBe(stage === 'required' ? 'final' : stage);
    if (recovered) {
      expect(views.map(view => view.record.host)).toEqual([expect.objectContaining({ forced: true, attempts: 1, reason: 'tool_calls',
        last: { tool: 'read', ok: true, call: expect.stringContaining(`input-${reads - 1}.txt`) } })]);
      expect(sent(resumed[0])).toContain(`part ${reads - 1}`);
      expect(sent(resumed[0])).not.toMatch(/\[checkpoint (due|required)\]/);
      expect(latest(f.scratch)).toMatchObject({ generation: 1 });
      expect(log.filter(event => event.type === 'checkpoint_saved')).toEqual([expect.objectContaining({ forced: true, failure: 'empty_grammar_stack' })]);
    } else {
      expect(views).toHaveLength(0);
    }
  });

  it('renews limits in the same context, without spending the window on the checkpoint', async () => {
    const bodies: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      bodies.push(body);
      if (generation(body) === '1') return completion(res, { text: 'finished from the checkpoint.' });
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 'read input twice', next: 'summarise input.txt' } } });
      read(res, body);
    });
    const views: CheckpointView[] = [];
    const shown: any[] = [];
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, {
      approve: async () => true, onCheckpoint: async view => { views.push(view); return { action: 'continue' }; },
      // Surfaces see host events and telemetry alike; only the host's checkpoint event carries a card.
      onEvent: event => { shown.push(event); if (event.type === 'checkpoint') expect(event.lines).toEqual(expect.any(Array)); },
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(shown.find(event => event.type === 'tool_execution_end' && event.tool === 'checkpoint')).toMatchObject({ isError: false });
    expect(result.text).toContain('finished from the checkpoint.');
    expect(result.attempts).toBe(2);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ title: 'checkpoint 1 · out of tool calls', record: { handoff: { next: 'summarise input.txt' }, host: { forced: false, last: { tool: 'read', ok: true } } } });
    // The notice arrives with the tool; the orchestrator then carries on from what it read, without the answered notice.
    const due = bodies.find(body => toolNames(body).includes('checkpoint'));
    expect(sent(due)).toContain('[checkpoint due] 3 tool calls left in this window');
    const renewed = bodies.find(body => generation(body) === '1');
    expect(sent(renewed)).not.toContain('[checkpoint due]');
    expect(sent(renewed)).toContain('part 0');
    expect(sent(renewed)).toContain('your next step: summarise input.txt');
    expect(sent(renewed)).not.toContain('objective state (host-recorded)');
    expect(latest(f.scratch)).toMatchObject({ generation: 1, status: 'continued' });
    const tools = (await events(f.config)).filter(event => event.type === 'tool');
    expect(tools.map(event => event.name)).toEqual(['read', 'read', 'read', 'read', 'read']);
    expect((await events(f.config)).filter(event => event.type === 'checkpoint_decision')).toEqual([expect.objectContaining({ generation: 1, action: 'continue', forced: false })]);
  });

  it('forces a host checkpoint after three replies without one, and the next orchestrator still continues', async () => {
    let final = 0;
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      if (generation(body) === '1') return completion(res, { text: 'carried on without notes.' });
      if (sent(body).includes('[checkpoint required]')) final++;
      // A model that never checkpoints: it keeps reaching for read, even once only checkpoint is left.
      read(res, body);
    });
    const views: CheckpointView[] = [];
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, {
      approve: async () => true, onCheckpoint: async view => { views.push(view); return { action: 'continue' }; },
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(final).toBe(3);
    expect(views[0]?.record).toMatchObject({ host: { forced: true, attempts: 3, reason: 'tool_calls' } });
    expect(views[0]?.record.handoff).toBeUndefined();
    expect(views[0]?.lines).toContain('no handoff from the agent; the host wrote this one');
    expect((await events(f.config)).filter(event => event.type === 'tool' && event.name === 'read')).toHaveLength(8);
  });

  it('keeps the skills the orchestrator loaded, without loading them twice', async () => {
    const bodies: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      bodies.push(body);
      if (generation(body)) return completion(res, { text: 'done.' });
      if (!sent(body).includes('fixture instructions')) return completion(res, { tool: { name: 'skill', arguments: { id: 'example' } } });
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 's', next: 'n' } } });
      read(res, body);
    });
    const directory = join(f.cwd, 'skills'); await mkdir(join(directory, 'example'), { recursive: true });
    await writeFile(join(directory, 'example', 'SKILL.md'), '---\nname: example\ndescription: Read fixture evidence carefully.\n---\nfixture instructions\n');
    f.config.skills = { enabled: true, offline: true, directory };
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, { approve: async () => true, onCheckpoint: async () => ({ action: 'continue' }) });
    expect(result.success, JSON.stringify(result)).toBe(true);
    const renewed = sent(bodies.find(body => generation(body)));
    expect(renewed.match(/fixture instructions/g)).toHaveLength(1);
  });

  it('starts clean only when the context caused the handoff', async () => {
    const flow = new Workflow('r', 3);
    flow.skillLoaded('example');
    const full = await flow.checkpoint({ reason: 'context', forced: false, attempts: 1, handoff: { status: 's', next: 'n' } });
    expect(needsFreshContext(full)).toBe(true);
    expect(continuation(full)).toContain('skills carried over: example');
    for (const reason of ['tool_calls', 'time', 'model_calls', 'junior_calls', 'cancelled', 'search_unavailable'] as const)
      expect(needsFreshContext(await flow.checkpoint({ reason, forced: true, attempts: 0 }))).toBe(false);
    const steered = { ...await flow.checkpoint({ reason: 'search_unavailable', forced: true, attempts: 0 }), steer: 'use tabs' };
    expect(renewal(steered, ['web_search'])).toContain('withdrawn for this request: web_search');
    expect(renewal(steered)).toContain('the user steered at this checkpoint: use tabs');
    expect(renewal(steered)).toContain('web search is unavailable');
  });

  it('passes a steer to the next orchestrator', async () => {
    const bodies: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      bodies.push(body);
      if (generation(body)) return completion(res, { text: 'done.' });
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 's', next: 'n' } } });
      read(res, body);
    });
    const steer = async (): Promise<CheckpointDecision> => ({ action: 'steer', text: 'use tabs, not spaces' });
    await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, { approve: async () => true, onCheckpoint: steer });
    expect(sent(bodies.find(body => generation(body)))).toContain('the user steered at this checkpoint: use tabs, not spaces');
    expect(latest(f.scratch)?.steer).toBe('use tabs, not spaces');
  });

  it('parks on stop, and offers the parked workflow to the next request', async () => {
    const bodies: any[] = [];
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      bodies.push(body);
      if (sent(body).includes('that was parked')) return completion(res, { text: 'picked it back up.' });
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 'halfway', next: 'finish the summary' } } });
      read(res, body);
    });
    const parked = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, { approve: async () => true, onCheckpoint: async () => ({ action: 'stop' }) });
    expect(parked).toMatchObject({ success: false, status: 'parked' });
    // One line under the card that already shows the rest; replaying its steps must not invite another checkpoint call.
    expect(parked.text).toBe("parked at checkpoint 1. ask to continue it whenever you're ready.");
    expect(parked.steps?.some(step => step.role === 'toolResult' ? step.toolName === 'checkpoint' : step.role === 'assistant' && step.content.some(part => part.type === 'toolCall' && part.name === 'checkpoint'))).toBe(false);
    expect(latest(f.scratch)?.status).toBe('parked');
    const resumed = await runHost(f.config, { cwd: f.cwd, prompt: 'continue', scratch: f.scratch }, { approve: async () => true });
    expect(resumed.text).toContain('picked it back up.');
    expect(sent(bodies.at(-1))).toContain('next: finish the summary');
    expect(latest(f.scratch)?.status).toBe('resumed');
  });

  it('keeps the old hard limit when checkpoints are off', async () => {
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      expect(toolNames(body)).not.toContain('checkpoint');
      read(res, body);
    });
    f.config.policy.limits.maxCheckpoints = 0;
    const onCheckpoint = vi.fn();
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, { approve: async () => true, onCheckpoint });
    expect(result.status).toBe('tool_limit');
    expect(onCheckpoint).not.toHaveBeenCalled();
  });
});

describe('checkpoints that ask only on a concern', () => {
  const record = (host: Partial<CheckpointRecord['host']> = {}, extra: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
    version: 1, id: 'x', generation: 2, sequence: 2, at: 0, requestId: 'r', status: 'continued', juniors: [],
    host: { reason: 'tool_calls', forced: false, attempts: 1, tasks: [], failures: [], unknown: [], skills: [], ...host }, ...extra,
  });

  it.each([
    ['a routine handoff', record(), []],
    ['a forced handoff at the end of a window', record({ forced: true }), []],
    ['a first stall, which only nudges the agent', record({ stalled: 1 }), []],
    ['a second stall', record({ stalled: 2 }), ['stalled']],
    ['a failure the host handed off', record({ forced: true, reason: 'ineffective_calls' }), ['failure']],
    ['an unknown outcome', record({ unknown: [{ tool: 'bash', call: 'bash "npm publish"' }] }), ['unknown_outcome']],
    ['the same call failing twice', record({ failures: [{ tool: 'bash', call: 'bash "npm test"' }, { tool: 'bash', call: 'bash "npm test"' }] }), ['repeated_failure']],
    ['a junior that needs input', record({ tasks: [{ id: 't1', label: 'x', state: 'blocked', blocker: { reason: 'no key', needsInput: true } }] }), ['needs_input']],
  ] as const)('%s', (_name, value, kinds) => {
    expect(concerns(value).map(concern => concern.kind)).toEqual(kinds);
  });

  it('asks when a handoff repeats the last one, or at a configured cadence', () => {
    const handoff = { status: 'tests still fail in parser', next: 'fix the parser test in src/parse.ts' };
    const previous = record({}, { handoff, generation: 1 });
    // Without a repository a repeated handoff is the only sign; with one, it confirms a first stall.
    expect(concerns(record({}, { handoff }), previous).map(concern => concern.kind)).toEqual(['stalled']);
    expect(concerns(record({ stalled: 1 }, { handoff }), previous).map(concern => concern.kind)).toEqual(['stalled']);
    expect(concerns(record({ stalled: 0 }, { handoff }), previous)).toEqual([]);
    expect(concerns(record({}, { handoff: { status: 'parser fixed', next: 'add the docs page' } }), previous)).toEqual([]);
    expect(concerns(record(), undefined, { every: 2 }).map(concern => concern.kind)).toEqual(['cadence']);
    expect(checkpointCard(record({ stalled: 2 }), concerns(record({ stalled: 2 }))).lines[0]).toBe('⚠ no progress across 3 checkpoints');
  });

  it('counts checkpoints without progress, and nudges the agent at the first', async () => {
    const root = await folder();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    git('init', '-q', '-b', 'main'); await writeFile(join(root, 'a.txt'), 'a'); git('add', '-A'); git('commit', '-qm', 'start');
    const scratch = join(root, '.tmp-scratchpad');
    const flow = new Workflow('r', Infinity, scratch);
    await flow.useRoot(root);
    await writeFile(join(root, 'new.txt'), 'draft');
    const handoff = { status: 's', next: 'n' };
    expect((await flow.checkpoint({ reason: 'tool_calls', forced: false, attempts: 1, handoff })).host.stalled).toBe(0);
    const first = await flow.checkpoint({ reason: 'tool_calls', forced: false, attempts: 1, handoff });
    expect(first.host.stalled).toBe(1);
    expect(renewal(first)).toContain('no progress since checkpoint 1: no new commits, file or task changes.');
    expect((await flow.checkpoint({ reason: 'tool_calls', forced: false, attempts: 1, handoff })).host.stalled).toBe(2);
    // Writing to an untracked file is progress too.
    await writeFile(join(root, 'new.txt'), 'draft, longer');
    const moved = await flow.checkpoint({ reason: 'tool_calls', forced: false, attempts: 1, handoff });
    expect(moved.host.stalled).toBe(0);
    expect(renewal(moved)).not.toContain('no progress');
  });

  /** An orchestrator that reads, checkpoints when asked, then answers in the next generation. */
  const working = (bodies: any[]): Handler => (body, req, res) => {
    if (req.url === '/jev') return jev(res, 'coder.normal');
    if (req.url?.endsWith('/models')) { res.end('{}'); return; }
    bodies.push(body);
    if (generation(body)) return completion(res, { text: 'done.' });
    if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 's', next: 'n' } } });
    if (toolNames(body).length === 0) return completion(res, { text: 'wrapped up.' });
    read(res, body);
  };

  it('carries on past a routine checkpoint, unless policy asks at every one', async () => {
    for (const pause of ['concern', 'always'] as const) {
      const f = await setup(working([]));
      f.config.policy.checkpoints = { pause };
      const views: CheckpointView[] = [];
      await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, { approve: async () => true, onCheckpoint: async view => { views.push(view); return { action: 'continue' }; } });
      expect(views).toHaveLength(1);
      expect(views[0]).toMatchObject({ pause: pause === 'always', concerns: [], fallback: 'continue' });
      expect(views[0]!.until.aborted).toBe(true);
    }
  });

  it.skipIf(!browserBin)('hands a live tab to the next orchestrator and closes it on conversation clear', { timeout: 120_000 }, async () => {
    let opened = false, resumed = false;
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      if (generation(body)) {
        if (!resumed) {
          resumed = true;
          return completion(res, { tool: { name: 'page_act', arguments: { script: 'return window.state', screenshot: false } } });
        }
        return completion(res, { text: sent(body).includes('script returned: state from before handoff') ? 'same tab' : 'lost tab' });
      }
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 'page is ready', next: 'read page state' } } });
      if (!opened) {
        opened = true;
        return completion(res, { tool: { name: 'page_view', arguments: { path: 'index.html', script: "window.state = 'state from before handoff';" } } });
      }
      read(res, body);
    });
    cleanups.push(() => closePage(f.scratch));
    await writeFile(join(f.cwd, 'index.html'), '<title>checkpoint tab</title>');
    f.config.webReader = { mode: 'auto', agentBrowserBin: browserBin! };
    f.config.policy.limits.attemptTimeoutMs = 45_000;
    const timed = vi.spyOn(globalThis, 'setTimeout');
    const idleTimers = () => timed.mock.calls.filter(([, delay]) => delay === 15 * 60_000).length;
    let whileHandingOff: number | undefined;
    try {
      const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Keep working in the browser', scratch: f.scratch }, {
        approve: async () => true,
        onCheckpoint: async () => {
          whileHandingOff = idleTimers();
          return { action: 'continue' };
        },
      });
      expect(result).toMatchObject({ success: true, text: 'same tab', attempts: 2 });
      expect(whileHandingOff).toBe(0);
      expect(idleTimers()).toBe(1);
    } finally { timed.mockRestore(); }

    await runSession({
      request: { cwd: f.cwd, prompt: '/convo clear', scratch: f.scratch }, input: async () => '/exit', maxPromptChars: 4000,
      approve: async () => true, run: async () => { throw new Error('clear must not call the model'); },
    });
    const policy = new ExecutionPolicy(f.cwd, f.config, async () => false, undefined, f.scratch);
    const [, act] = pageTools({ policy, bin: browserBin!, stateDir: f.config.stateDir, scratch: f.scratch, vision: false });
    expect((await act!.execute('after-clear', {})).content[0]).toMatchObject({ text: expect.stringContaining('no page is open') });
  });

  it('delivers a steer sent while work runs, before the next model call', async () => {
    const bodies: any[] = [];
    const f = await setup(working(bodies));
    const steering = new Steering();
    let steered = false;
    await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch, steering }, {
      approve: async () => true,
      onEvent: event => { if (!steered && event.type === 'tool_execution_end') { steered = true; steering.steer('use tabs, not spaces'); } },
    });
    expect(bodies.findIndex(body => sent(body).includes('[steer] the user added: use tabs, not spaces'))).toBe(1);
    // Delivered once, and kept in the conversation from then on.
    expect(sent(bodies.at(-1)).match(/\[steer\] the user added/g)).toHaveLength(1);
  });

  it('pauses at the next checkpoint when asked, and parks without asking again', async () => {
    const bodies: any[] = [];
    const f = await setup(working(bodies));
    const steering = new Steering();
    const onCheckpoint = vi.fn(async (): Promise<CheckpointDecision> => ({ action: 'continue' }));
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch, steering }, {
      approve: async () => true, onCheckpoint,
      onEvent: event => { if (event.type === 'tool_execution_end') steering.stop(); },
    });
    expect(result).toMatchObject({ success: false, status: 'parked' });
    expect(onCheckpoint).not.toHaveBeenCalled();
    expect(sent(bodies.find(body => toolNames(body).includes('checkpoint')))).toContain('[checkpoint due] the user asked you to pause');
    expect(latest(f.scratch)).toMatchObject({ status: 'parked', host: { reason: 'user_stop' } });
  });

  it('wraps up on a stop where there are no checkpoints', async () => {
    const bodies: any[] = [];
    const f = await setup(working(bodies));
    f.config.policy.limits.maxCheckpoints = 0;
    const steering = new Steering();
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch, steering }, {
      approve: async () => true, onEvent: event => { if (event.type === 'tool_execution_end') steering.stop(); },
    });
    expect(result).toMatchObject({ success: true, text: expect.stringContaining('wrapped up.') });
    expect(sent(bodies.at(-1))).toContain('the user asked you to wrap up');
  });

  it('lets a late steer reach the work through a routine card', async () => {
    const f = await setup((body, req, res) => {
      if (req.url === '/jev') return jev(res, 'coder.normal');
      if (req.url?.endsWith('/models')) { res.end('{}'); return; }
      // The renewed orchestrator keeps reading until the steer reaches it.
      if (generation(body) && sent(body).includes('[steer] the user added: use tabs')) return completion(res, { text: 'done with tabs.' });
      if (toolNames(body).includes('checkpoint')) return completion(res, { tool: { name: 'checkpoint', arguments: { status: 's', next: 'n' } } });
      read(res, body);
    });
    f.config.policy.limits.maxToolCalls = 40;
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'Inspect code', scratch: f.scratch }, {
      approve: async () => true,
      onCheckpoint: async view => { expect(view.pause).toBe(false); view.later({ action: 'steer', text: 'use tabs' }); return { action: 'continue' }; },
    });
    expect(result.text).toContain('done with tabs.');
  });
});
