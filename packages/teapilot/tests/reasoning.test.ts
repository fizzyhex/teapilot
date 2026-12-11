import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inklingModelId, inklingReasoning, loadConfig, ollamaReasoning, strataModelId, type Config, type ModelConfig } from '../src/config.js';
import { liveCheck } from '../src/diagnostics.js';
import { runHost } from '../src/host.js';
import { inferenceSchema, runInference } from '../src/integration/inference.js';
import { profileAvailable } from '../src/routing/execution.js';
import { applyProvisioned, applyReports, candidates, finishModels } from '../src/setup/draft.js';
import { endpointDriver } from '../src/runtime/endpoint.js';
import { completion, fixture, jev, mockServer, type Handler } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function local(handler: Handler) {
  const f = await fixture(); cleanups.push(f.cleanup);
  const server = await mockServer(handler); cleanups.push(server.close);
  f.config.routingMode = 'direct';
  f.config.models.fast.baseUrl = `${server.url}/v1`;
  f.config.models.capable.baseUrl = `${server.url}/v1`;
  f.config.policy.budget.requestUsd = 0; f.config.policy.budget.dailyUsd = 0;
  return f;
}

/** The reasoning-related fields of every chat request sent through the production adapter. */
async function payloads(reasoning: ModelConfig['reasoning'], change: (config: Config) => void = () => {}) {
  const bodies: any[] = [];
  const f = await local((body, _request, response) => { bodies.push(body); completion(response, { text: 'done' }); });
  f.config.models.fast.reasoning = reasoning;
  f.config.models.capable.reasoning = reasoning;
  change(f.config);
  for (const tier of ['fast', 'normal', 'reasoning', 'deep'] as const) {
    await runInference(f.config, inferenceSchema.parse({ model: tier, messages: [{ role: 'user', content: [{ type: 'text', text: 'reply' }] }] }), { approve: async () => true });
  }
  return bodies.map(body => Object.fromEntries(Object.entries(body).filter(([key]) => ['reasoning_effort', 'chat_template_kwargs', 'messages', 'temperature', 'top_p', 'top_k', 'min_p'].includes(key))));
}

it('builds exact reasoning payloads from the model protocol', async () => {
  const effort = await payloads(ollamaReasoning);
  expect(effort.map(body => body.reasoning_effort)).toEqual(['none', 'none', 'low', 'medium']);
  expect(effort.every(body => !('chat_template_kwargs' in body))).toBe(true);

  const template = await payloads({ type: 'chat_template_kwargs', values: { off: { enable_thinking: false }, low: { reasoning_effort: 'low' }, medium: { reasoning_effort: 'medium' }, xhigh: { reasoning_effort: 'xhigh' } } });
  expect(template.map(body => body.chat_template_kwargs)).toEqual([{ enable_thinking: false }, { enable_thinking: false }, { reasoning_effort: 'low' }, { reasoning_effort: 'medium' }]);
  expect(template.every(body => !('reasoning_effort' in body))).toBe(true);

  // No protocol: no reasoning field at all, whatever the tier.
  const none = await payloads(undefined);
  expect(none.every(body => !('reasoning_effort' in body) && !('chat_template_kwargs' in body))).toBe(true);
  // Nothing is appended to the prompt to switch reasoning off.
  expect(JSON.stringify(none.concat(effort, template).map(body => body.messages))).not.toContain('/no_think');

  // Deep runs xhigh only when the policy opts in, and only once xhigh is verified.
  const opted = await payloads(ollamaReasoning, config => {
    config.policy.reasoning = { deepEffort: 'xhigh' };
    config.models.capable.reasoningEfforts = ['off', 'low', 'medium', 'xhigh'];
  });
  expect(opted.at(-1)?.reasoning_effort).toBe('xhigh');
});

it('sends each reasoning level its own sampling, falling back to the model temperature', async () => {
  const bodies = await payloads(ollamaReasoning, config => {
    config.models.fast.temperature = 0.2; delete config.models.fast.sampling;
    config.models.capable.sampling = { off: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 }, low: { temperature: 0.6, top_p: 0.95 }, medium: { top_k: 20 } };
    config.models.capable.temperature = 0.3;
  });
  const sampling = bodies.map(({ temperature, top_p, top_k, min_p }) => ({ temperature, top_p, top_k, min_p }));
  expect(sampling).toEqual([
    { temperature: 0.2, top_p: undefined, top_k: undefined, min_p: undefined },
    { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 },
    { temperature: 0.6, top_p: 0.95, top_k: undefined, min_p: undefined },
    { temperature: 0.3, top_p: undefined, top_k: 20, min_p: undefined },
  ]);
  // Sampling never replaces the reasoning request.
  expect(bodies.map(body => body.reasoning_effort)).toEqual(['none', 'none', 'low', 'medium']);
});

it('provisions the running Strata alias and sends each tier its native thinking switches', async () => {
  const alias = `${strataModelId}-uncensored`;
  const efforts: unknown[] = [];
  const f = await local((body, request, response) => {
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ data: [{ id: alias, limit: { context: 262144 } }] }));
      return;
    }
    if (request.url === `/props?model=${alias}`) {
      response.end(JSON.stringify({ default_generation_settings: { n_ctx: 131072 }, total_slots: 1, modalities: { vision: true } }));
      return;
    }
    expect(body.model).toBe(alias);
    expect(body.reasoning_effort).toBeUndefined();
    efforts.push(body.chat_template_kwargs);
    completion(response, { text: 'done' });
  });
  const { config } = f;
  const driver = endpointDriver({ baseUrl: config.models.capable.baseUrl, id: strataModelId, contextTokens: 262144 });
  const provisioned = await driver.provision({ ui: {} as never, signal: AbortSignal.timeout(5000) });
  const { roles } = applyProvisioned(config, {}, driver, provisioned);
  finishModels(config, {}, roles);
  expect(roles).toEqual(['fast', 'capable']);
  expect(config.models.capable).toMatchObject({ contextTokens: 131072, concurrency: 1, vision: true });
  config.models.capable.reasoningEfforts = ['off', 'low', 'high', 'xhigh'];
  for (const tier of ['fast', 'reasoning', 'auto', 'deep'] as const) {
    await runInference(config, inferenceSchema.parse({ model: tier, messages: [{ role: 'user', content: [{ type: 'text', text: 'reply' }] }] }), { approve: async () => true });
  }
  expect(efforts).toEqual([
    { enable_thinking: false },
    { enable_thinking: true, reasoning_effort: 'low' },
    { enable_thinking: true, reasoning_effort: 'high' },
    { enable_thinking: true, reasoning_effort: 'xhigh' },
  ]);
});

it('loads saved configurations without a protocol with unchanged behaviour', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'teapilot-reasoning-')); cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(); cleanups.push(f.cleanup);
  const saved = (model: ModelConfig, provider: string) => { const copy: Partial<ModelConfig> = { ...model, provider }; delete copy.reasoning; return copy; };
  await writeFile(join(directory, 'models.json'), JSON.stringify({ fast: saved(f.config.models.fast, 'local'), capable: saved(f.config.models.capable, 'ollama') }));
  const config = await loadConfig(directory, {});
  // Ollama models keep sending exactly the reasoning_effort they sent before; other endpoints send none.
  expect(config.models.capable.reasoning).toEqual(ollamaReasoning);
  expect(config.models.capable.reasoningEfforts).toEqual(['off', 'low', 'medium']);
  expect(config.models.fast.reasoning).toBeUndefined();
  // A verified level the protocol cannot express is rejected rather than silently sent as nothing.
  await writeFile(join(directory, 'models.json'), JSON.stringify({ ...config.models, capable: { ...config.models.capable, reasoning: { type: 'reasoning_effort', values: { off: 'none' } } } }));
  await expect(loadConfig(directory, {})).rejects.toThrow('reasoning protocol');
});

it('migrates Inkling’s off payload and uses medium for an unpinned request', async () => {
  const efforts: unknown[] = [];
  const f = await local((body, request, response) => {
    if (request.url === '/jev') { jev(response, 'ask.fast', 0.1); return; }
    if (request.url?.endsWith('/models')) { response.end(JSON.stringify({ data: [{ id: inklingModelId }] })); return; }
    efforts.push(body.chat_template_kwargs?.reasoning_effort);
    completion(response, { text: 'done' });
  });
  const directory = await mkdtemp(join(tmpdir(), 'teapilot-inkling-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const legacy = { type: 'chat_template_kwargs', values: { ...inklingReasoning.values, off: { reasoning_effort: 'none' } } };
  const { high: _high, ...values } = legacy.values;
  const model = { ...f.config.models.capable, id: inklingModelId, provider: 'llamacpp', reasoning: { ...legacy, values } };
  await writeFile(join(directory, 'models.json'), JSON.stringify({
    fast: { ...model, reasoningEfforts: ['off'] },
    capable: { ...model, reasoningEfforts: ['off', 'low', 'medium', 'xhigh'] },
  }));
  const { models } = await loadConfig(directory, {});
  f.config.models = models;
  f.config.skills = { enabled: false };
  for (const tier of [undefined, 'reasoning', 'normal', 'deep', 'fast'] as const) {
    const result = await runHost(f.config, { cwd: f.cwd, prompt: 'What is tea?', workload: 'ask', tier }, { approve: async () => true });
    expect(result.status).toBe('completed');
  }
  await runInference(f.config, inferenceSchema.parse({ model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'What is tea?' }] }] }), { approve: async () => true });
  f.config.routingMode = 'hosted';
  f.config.router.endpoint = new URL('/jev', f.config.models.capable.baseUrl).href;
  f.config.policy.budget.requestUsd = 1; f.config.policy.budget.dailyUsd = 1;
  const attempts: unknown[] = [];
  const routed = await runHost(f.config, { cwd: f.cwd, prompt: 'What is tea?' }, {
    approve: async () => true, onEvent: event => { if (event.type === 'attempt_start') attempts.push(event.effort); },
  });
  expect(routed).toMatchObject({ status: 'completed', capability: 'ask.normal' });
  expect(attempts).toEqual(['medium']);
  expect(efforts).toEqual(['medium', 'low', 'medium', 'high', 0, 'medium', 'medium']);
});

it('enables only the reasoning tiers whose own live check passes', async () => {
  const efforts: unknown[] = [];
  const f = await local((body, request, response) => {
    if (request.url?.endsWith('/models')) { response.end(JSON.stringify({ data: [{ id: 'capable-test' }] })); return; }
    efforts.push(body.reasoning_effort);
    // This server cannot run xhigh.
    if (body.reasoning_effort === 'xhigh') { response.writeHead(400); response.end('{"error":"unsupported reasoning_effort"}'); return; }
    completion(response, { text: 'TEAPILOT_OK' });
  });
  const model = f.config.models.capable;
  Object.assign(model, { toolCalling: false, reasoningEfforts: ['off'] });
  expect(candidates(f.config, 'capable')).toEqual(['low', 'medium', 'xhigh']);
  const report = await liveCheck(f.config, 'normal', undefined, undefined, candidates(f.config, 'capable'));
  expect(report).toMatchObject({ ask: true, reasoning: ['low', 'medium'] });
  expect(efforts).toEqual(['none', 'low', 'medium', 'xhigh']);
  // The probe leaves the caller's configuration alone.
  expect(model.reasoningEfforts).toEqual(['off']);
  expect(f.config.policy.reasoning).toEqual({ deepEffort: 'medium' });
  applyReports(f.config, ['capable'], new Map([['capable', report]]));
  expect(model.reasoningEfforts).toEqual(['off', 'low', 'medium']);
  expect(profileAvailable(f.config, 'reasoning').available).toBe(true);
  expect(profileAvailable(f.config, 'deep').available).toBe(true);
  // Opting deep into xhigh needs xhigh to have passed its own check.
  f.config.policy.reasoning = { deepEffort: 'xhigh' };
  expect(profileAvailable(f.config, 'deep')).toMatchObject({ available: false, reason: 'Native xhigh reasoning is not verified' });
  // Coding was never verified, so no capable tier may code.
  expect(f.config.policy.disabledCapabilities).toEqual(expect.arrayContaining(['coder.normal', 'coder.reasoning', 'coder.deep']));

  // Failed or skipped checks leave both tiers unavailable.
  applyReports(f.config, ['capable'], new Map([['capable', undefined]]));
  expect(model.reasoningEfforts).toEqual(['off']);
  expect(profileAvailable(f.config, 'reasoning').available).toBe(false);
});

it('reports the layer a live check failed at without matching message text', async () => {
  const incompatible = await local((_body, _request, response) => { response.writeHead(422); response.end('{}'); });
  expect(await liveCheck(incompatible.config, 'normal')).toMatchObject({ ask: false, failure: 'api' });
  const unloadable = await local((_body, _request, response) => { response.writeHead(500); response.end('{"error":"out of memory"}'); });
  expect(await liveCheck(unloadable.config, 'normal')).toMatchObject({ ask: false, failure: 'load' });
  const silent = await local((_body, _request, response) => completion(response, { text: 'something else' }));
  expect(await liveCheck(silent.config, 'normal')).toMatchObject({ ask: false, failure: 'answer' });
  const noTools = await local((_body, _request, response) => completion(response, { text: 'TEAPILOT_OK' }));
  expect(await liveCheck(noTools.config, 'normal')).toMatchObject({ ask: true, tools: false, failure: 'tools' });
});
