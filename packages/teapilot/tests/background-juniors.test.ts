import { afterEach, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { completion, events, fixture, mockServer } from './helpers.js';
import { runAttempt } from '../src/agents/run.js';
import { juniorProfile } from '../src/agents/delegate.js';
import { SpendGovernor } from '../src/inference/budget.js';
import { Telemetry } from '../src/telemetry/outcome.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(handler: Parameters<typeof mockServer>[0]) {
  const f = await fixture(); cleanups.push(f.cleanup);
  const server = await mockServer(handler); cleanups.push(server.close);
  for (const model of [f.config.models.capable, f.config.models.fast]) Object.assign(model, { provider: 'ollama', baseUrl: server.url });
  for (let index = 0; index < 20; index++) await writeFile(join(f.cwd, `part-${index}.txt`), `part ${index}`);
  const telemetry = new Telemetry(f.config.stateDir, 'background-test');
  const budget = new SpendGovernor(join(f.config.stateDir, 'spend.jsonl'), 'background-test', f.config.policy.budget);
  return { ...f, budget, telemetry, scratch: join(f.cwd, '.tmp-scratchpad') };
}
const names = (body: any): string[] => (body.tools ?? []).map((tool: any) => tool.function.name);
const isJunior = (body: any) => names(body).includes('report');
const sent = (body: any) => JSON.stringify(body.messages);
const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const run = (f: Awaited<ReturnType<typeof setup>>) =>
  runAttempt({ ...f, tier: 'normal', workload: 'coder', web: false, approve: async () => true, prompt: 'Survey the parts', scratch: f.scratch });
const research = (extra: Record<string, unknown> = {}) => ({ tool: { name: 'delegate_task', arguments: { label: 'Survey parts', prompt: 'Read the part files and summarise them.', agent_type: 'research', artifacts: [], background: true, ...extra } } });

it('starts a background junior at once and hands its result over through junior_wait', async () => {
  const instructor: any[] = [], junior: any[] = [];
  const f = await setup(async (body, _req, res) => {
    if (isJunior(body)) {
      junior.push(body);
      await later(50);
      return completion(res, { tool: { name: 'report', arguments: { status: 'done', summary: 'twenty parts, all short.' } } });
    }
    instructor.push(body);
    completion(res, instructor.length === 1 ? research() : instructor.length === 2 ? { tool: { name: 'junior_wait', arguments: {} } } : { text: 'All done.' });
  });
  const result = await run(f);
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(sent(instructor[1])).toMatch(/junior-\S+ started on Survey parts in the background/);
  // It may look and check, never edit what its instructor is editing.
  expect(names(junior[0])).not.toContain('write');
  expect(names(junior[0])).not.toContain('edit');
  expect(names(junior[0])).toContain('read');
  expect(sent(instructor[2])).toMatch(/\[junior\] junior-\S+ finished:/);
  expect(sent(instructor[2])).toContain('twenty parts, all short.');
  // Delivered once: through the wait, not again as a notice.
  expect(sent(instructor[2]).match(/\[junior\] junior-/g)).toHaveLength(1);
  expect((await events(f.config)).find(event => event.type === 'delegate')).toMatchObject({ background: true, status: 'done' });
});

it('delivers a finished background result as a notice while the instructor works', async () => {
  const instructor: any[] = [];
  const f = await setup(async (body, _req, res) => {
    if (isJunior(body)) return completion(res, { tool: { name: 'report', arguments: { status: 'done', summary: 'found the answer in part-3.' } } });
    instructor.push(body);
    const count = instructor.length;
    if (count === 1) return completion(res, research());
    // It keeps reading until the result reaches it, then answers.
    if (sent(body).includes('[junior] junior-')) return completion(res, { text: 'All done.' });
    completion(res, { tool: { name: 'read', arguments: { path: `part-${count % 20}.txt` } } });
  });
  const result = await run(f);
  expect(result.success, JSON.stringify(result)).toBe(true);
  const notice = instructor.findIndex(body => body.messages.some((message: any) => message.role === 'user' && JSON.stringify(message.content).includes('[junior] junior-')));
  expect(notice).toBeGreaterThan(1);
  expect(sent(instructor.at(-1))).toContain('found the answer in part-3.');
  expect(names(instructor[1])).toContain('read');
});

it('asks once before answering over a working junior, then cancels it', async () => {
  const instructor: any[] = [];
  let reads = 0;
  const f = await setup(async (body, _req, res) => {
    if (isJunior(body)) { await later(150); return completion(res, { tool: { name: 'read', arguments: { path: `part-${reads++ % 20}.txt` } } }); }
    instructor.push(body);
    completion(res, instructor.length === 1 ? research() : { text: instructor.length === 2 ? 'Done, I think.' : 'Done without it.' });
  });
  const result = await run(f);
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(instructor).toHaveLength(3);
  expect(sent(instructor[2])).toMatch(/junior-\S+ is still working in the background\. call junior_wait for its result, or answer again to cancel it\./);
  expect(result.text).toContain('Done without it.');
  expect((await events(f.config)).filter(event => event.type === 'junior_done')).toHaveLength(1);
});

it('keeps write juniors in the foreground and caps how many work in the background', async () => {
  const instructor: any[] = [];
  const f = await setup(async (body, _req, res) => {
    if (isJunior(body)) { await later(100); return completion(res, { tool: { name: 'report', arguments: { status: 'done', summary: 'ok' } } }); }
    instructor.push(body);
    const count = instructor.length;
    completion(res, count === 1 ? research({ agent_type: 'write' }) : count === 2 ? research() : count === 3 ? research({ label: 'Second survey' }) : count === 4 ? { tool: { name: 'junior_wait', arguments: {} } } : { text: 'All done.' });
  });
  f.config.policy.limits.maxBackgroundJuniors = 1;
  const result = await run(f);
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(sent(instructor[1])).toContain('background is for research and test juniors; write juniors run in the foreground.');
  expect(sent(instructor[3])).toMatch(/1 juniors already run in the background \(junior-\S+\)\. wait with junior_wait, or delegate in the foreground\./);
});

it('offers no background option when it is turned off', async () => {
  const bodies: any[] = [];
  const f = await setup((body, _req, res) => { bodies.push(body); completion(res, { text: 'Fine.' }); });
  f.config.policy.limits.maxBackgroundJuniors = 0;
  await run(f);
  const delegate = bodies[0].tools.find((tool: any) => tool.function.name === 'delegate_task');
  expect(delegate.function.parameters.properties.background).toBeUndefined();
  expect(names(bodies[0])).not.toContain('junior_wait');
});

it('runs each junior type on its configured model and reasoning level, when available', async () => {
  const f = await fixture(); cleanups.push(f.cleanup);
  expect(juniorProfile(f.config, 'normal', 'research')).toEqual({ tier: 'normal' });
  f.config.policy.juniors = { research: { thinking: 'low' }, test: { model: 'fast' }, write: { thinking: 'xhigh' } };
  expect(juniorProfile(f.config, 'normal', 'research')).toEqual({ tier: 'reasoning', thinking: 'low' });
  // The fast model only reasons off here, and xhigh is not verified on the capable one: both fall back to the instructor.
  f.config.models.fast.enabled = false;
  expect(juniorProfile(f.config, 'deep', 'test')).toMatchObject({ tier: 'deep', ignored: 'the fast model is disabled' });
  f.config.models.fast.enabled = true;
  expect(juniorProfile(f.config, 'deep', 'test')).toEqual({ tier: 'fast' });
  expect(juniorProfile(f.config, 'normal', 'write')).toMatchObject({ tier: 'normal', ignored: 'xhigh reasoning is not verified on the capable model' });
});

it('sends a junior its own reasoning level', async () => {
  const junior: any[] = [];
  let instructorCalls = 0;
  const f = await setup((body, _req, res) => {
    if (isJunior(body)) { junior.push(body); return completion(res, { tool: { name: 'report', arguments: { status: 'done', summary: 'ok' } } }); }
    completion(res, ++instructorCalls === 1 ? research({ background: false }) : { text: 'All done.' });
  });
  Object.assign(f.config.models.capable, { reasoning: { type: 'reasoning_effort', values: { off: 'none', low: 'low', medium: 'medium' } } });
  f.config.policy.juniors = { research: { thinking: 'low' } };
  const result = await run(f);
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(junior[0].reasoning_effort).toBe('low');
  expect((await events(f.config)).find(event => event.type === 'delegate')).toMatchObject({ tier: 'reasoning', thinking: 'low' });
});
