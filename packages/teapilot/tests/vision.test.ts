import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { afterEach, expect, it } from 'vitest';
import { runAttempt } from '../src/agents/run.js';
import { turnSteps, withoutOldPictures } from '../src/agents/history.js';
import { canvasLibrary, imageInfo } from '../src/discord/images.js';
import { SpendGovernor } from '../src/inference/budget.js';
import { estimateValueTokens, IMAGE_SIDE, IMAGE_TOKENS, imageBytes } from '../src/inference/context.js';
import { piModel } from '../src/inference/providers.js';
import { provisionedOllama } from '../src/runtime/ollama.js';
import { endpointDriver } from '../src/runtime/index.js';
import { applyReports } from '../src/setup/draft.js';
import { Telemetry } from '../src/telemetry/outcome.js';
import { receiveFiles } from '../src/workspace/attach.js';
import { modelImage, workspaceImages } from '../src/workspace/images.js';
import { WorkspaceStore } from '../src/workspace/store.js';
import { completion, fixture, mockServer } from './helpers.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A PNG: red on the left half, blue on the right. */
async function png(width = 64, height = 64): Promise<Buffer> {
  const { createCanvas } = await canvasLibrary();
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ff0000'; context.fillRect(0, 0, width / 2, height);
  context.fillStyle = '#0000ff'; context.fillRect(width / 2, 0, width / 2, height);
  return canvas.encode('png');
}

async function setup(handler: Parameters<typeof mockServer>[0], vision = true) {
  const f = await fixture(); cleanups.push(f.cleanup);
  const server = await mockServer(handler); cleanups.push(server.close);
  Object.assign(f.config.models.capable, { provider: 'ollama', baseUrl: server.url, vision });
  const telemetry = new Telemetry(f.config.stateDir, 'vision-test');
  await telemetry.event('start', {});
  const budget = new SpendGovernor(join(f.config.stateDir, 'spend.jsonl'), 'vision-test', f.config.policy.budget);
  const folder = await mkdtemp(join(tmpdir(), 'teapilot-vision-')); cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const store = WorkspaceStore.at(folder);
  const workspace = { store, conversation: 'dm:1', delivery: 'post' as const, send: async () => undefined };
  return { ...f, budget, telemetry, store, workspace,
    base: { tier: 'normal' as const, workload: 'ask' as const, web: false, approve: async () => true } };
}

/** The pictures in a request's messages, as data URLs. */
const sentPictures = (body: { messages: unknown[] }) => [...JSON.stringify(body.messages).matchAll(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g)].map(match => match[0]);

it('declares a model as taking images only when it can see', async () => {
  const { config } = await fixture();
  expect(piModel({ ...config.models.capable, vision: true }).input).toEqual(['text', 'image']);
  expect(piModel({ ...config.models.capable, vision: false }).input).toEqual(['text']);
});

it('records what a runtime says about vision, and what a live check saw', async () => {
  const { config } = await fixture();
  const prepared = { id: 'a', source: 'a', context: 8192, tools: true, roles: ['capable' as const] };
  expect(provisionedOllama({ ...prepared, vision: true }).model.vision).toBe(true);
  expect(provisionedOllama(prepared).model.vision).toBe(false);
  const endpoint = await endpointDriver({ baseUrl: 'http://127.0.0.1:9/v1', id: 'served', contextTokens: 16384 }).provision({ ui: undefined as never, signal: new AbortController().signal });
  expect(endpoint[0]!.model.vision).toBe(false);
  // Images stay off until a check has seen one, as tool calls do.
  config.models.capable.vision = true;
  applyReports(config, ['capable'], new Map([['capable', { ask: true, tools: true, coding: true, spentUsd: 0, vision: true }]]));
  expect(config.models.capable.vision).toBe(true);
  applyReports(config, ['capable'], new Map([['capable', { ask: true, tools: true, coding: true, spentUsd: 0, vision: false }]]));
  expect(config.models.capable.vision).toBe(false);
  config.models.capable.vision = true;
  applyReports(config, ['capable'], new Map([['capable', undefined]]));
  expect(config.models.capable.vision).toBe(false);
  config.models.capable.vision = false;
  applyReports(config, ['capable'], new Map([['capable', { ask: true, tools: true, coding: true, spentUsd: 0, vision: true }]]));
  expect(config.models.capable.vision).toBe(false);
});

it('counts a picture by its size on screen, never by its bytes', async () => {
  const data = (await png(600, 600)).toString('base64');
  const piece = { type: 'image', data, mimeType: 'image/png' };
  const wire = { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } };
  expect(estimateValueTokens(piece)).toBe(IMAGE_TOKENS);
  expect(estimateValueTokens([wire, wire])).toBe(2 * IMAGE_TOKENS + 4);
  // The words around it count as before.
  expect(estimateValueTokens([{ role: 'user', content: [{ type: 'text', text: 'hello there' }, wire] }])).toBeLessThan(IMAGE_TOKENS + 60);
  expect(imageBytes(JSON.stringify({ messages: [wire, { content: 'data:text/plain;base64,AAAA' }] }))).toBe(wire.image_url.url.length);
});

it('keeps a picture that arrived once, for the next request only', async () => {
  const f = await setup(() => undefined);
  const result = await receiveFiles(f.store, 'dm:1', [
    { name: 'tree.png', size: 100, type: 'image/png', data: async () => png() },
    { name: 'notes.txt', size: 5, data: async () => Buffer.from('hello') },
  ], 'op', 10_000);
  expect(result).toContain('tree.png (PNG image 64×64');
  const images = f.store.takeImages('dm:1');
  expect(images).toEqual(['.tmp-scratchpad/user-attachments/tree.png']);
  expect(await workspaceImages(f.store, 'dm:1', images)).toHaveLength(1);
  expect(f.store.takeImages('dm:1')).toEqual([]);
  expect(f.store.takeImages('dm:2')).toEqual([]);
});

it('sends a large picture scaled down, a small PNG as it is, and nothing for what is not a picture', async () => {
  const big = await modelImage(await png(3000, 1500), 'image/png');
  expect(big!.mimeType).toBe('image/png');
  expect(await imageInfo(Buffer.from(big!.data, 'base64'))).toMatchObject({ width: IMAGE_SIDE, height: IMAGE_SIDE / 2 });
  const small = await png(64, 64);
  expect((await modelImage(small, 'image/png'))!.data).toBe(small.toString('base64'));
  expect(await modelImage(Buffer.from('not an image'), 'image/png')).toBeUndefined();
  const f = await setup(() => undefined);
  await f.store.save('dm:1', 'tree.png', small, 'op');
  await f.store.save('dm:1', 'notes.txt', Buffer.from('hello'), 'op');
  expect(await workspaceImages(f.store, 'dm:1', ['tree.png', 'notes.txt', 'missing.png'])).toHaveLength(1);
});

it('shows a model that can see the pictures attached to its request, and keeps their bytes out of what is saved', async () => {
  const bodies: any[] = [];
  const steps = [{ tool: { name: 'read', arguments: { path: 'tree.png' } } }, { text: 'a red and blue picture' }];
  const f = await setup((body, _req, res) => { bodies.push(body); completion(res, steps[bodies.length - 1]!); });
  await f.store.save('dm:1', 'tree.png', await png(), 'op');
  const result = await runAttempt({ ...f, ...f.base, prompt: 'what is in tree.png?', activePermissions: ['inference'], workspace: f.workspace, scratch: f.store.scratch('dm:1'), images: ['tree.png'] });
  expect(result.success, JSON.stringify(result)).toBe(true);
  // The picture goes with the first message, and the instructions say the model can see it.
  expect(sentPictures(bodies[0])).toHaveLength(1);
  expect(JSON.stringify(bodies[0].messages)).toContain('You can see images, not hear audio');
  // read gives a picture back as one, and the next call shows the model both.
  expect(sentPictures(bodies[1]).length).toBeGreaterThanOrEqual(2);
  // What is saved for later turns has a note where the read's picture was.
  expect(JSON.stringify(result.steps)).not.toContain('base64');
  expect(JSON.stringify(result.steps)).toContain('picture not kept in history');
  // So does the session's transcript.
  const transcripts = (await readdir(f.store.scratch('dm:1'), { recursive: true })).filter(name => name.endsWith('.jsonl'));
  expect(transcripts).not.toHaveLength(0);
  for (const name of transcripts) expect(await readFile(join(f.store.scratch('dm:1'), name), 'utf8')).not.toContain('base64,');
});

it('shows nothing to a model that cannot see, and says so', async () => {
  const bodies: any[] = [];
  const f = await setup((body, _req, res) => { bodies.push(body); completion(res, { text: 'I cannot see it' }); }, false);
  await f.store.save('dm:1', 'tree.png', await png(), 'op');
  const result = await runAttempt({ ...f, ...f.base, prompt: 'what is in tree.png?', activePermissions: ['inference'], workspace: f.workspace, scratch: f.store.scratch('dm:1'), images: ['tree.png'] });
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(sentPictures(bodies[0])).toEqual([]);
  expect(JSON.stringify(bodies[0].messages)).toContain('You cannot see images or hear audio');
});

it.each([
  { format: 'webp', frames: 2, width: 8 },
  { format: 'webp', frames: 1, width: 8 },
  { format: 'gif', frames: 3, width: 8 },
  { format: 'gif', frames: 1, width: 8 },
  { format: 'gif', frames: 2, width: IMAGE_SIDE + 16 },
] as const)('reads a $format with $frames frame(s) at $width px', async ({ format, frames, width }) => {
  const { createCanvas, GifEncoder, loadImage } = await canvasLibrary();
  const canvas = createCanvas(width, 8);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ff0000';
  context.fillRect(0, 0, width, 8);
  let original: Buffer;
  if (format === 'gif') {
    using encoder = new GifEncoder(width, 8, { repeat: 0 });
    encoder.addFrame(Buffer.from(context.getImageData(0, 0, width, 8).data), width, 8, { delay: 100 });
    for (const color of ['#0000ff', '#00ff00'].slice(0, frames - 1)) {
      context.fillStyle = color;
      context.fillRect(0, 0, width, 8);
      encoder.addFrame(Buffer.from(context.getImageData(0, 0, width, 8).data), width, 8, { delay: 100 });
    }
    original = encoder.finish();
  } else {
    // Two lossless WebP frames, red then blue.
    original = frames === 1 ? await canvas.encode('webp') : Buffer.from('UklGRoQAAABXRUJQVlA4WAoAAAACAAAABwAABwAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAcAAAcAAPQBAAJWUDhMDwAAAC8HwAEABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAcAAAcAAPQBAABWUDhMDwAAAC8HwAEABxDR//4HIqL/AQA=', 'base64');
  }
  const name = `emoji.${format}`;
  const bodies: any[] = [];
  const f = await setup((body, _req, res) => {
    bodies.push(body);
    if (bodies.length === 1) return completion(res, { tool: { name: 'read', arguments: { path: `.tmp-scratchpad/${name}` } } });
    if (sentPictures(body).some(picture => /^data:image\/(webp|gif);/.test(picture))) { res.writeHead(400).end(); return; }
    completion(res, { text: 'the preview is red' });
  });
  const scratch = f.store.scratch('dm:1');
  await mkdir(scratch, { recursive: true });
  const imagePath = join(scratch, name);
  await writeFile(imagePath, original);
  const result = await runAttempt({ ...f, ...f.base, prompt: `describe ${name}`, activePermissions: ['inference'], workspace: f.workspace, scratch });
  expect(result).toMatchObject({ success: true, toolCalls: 1, turns: 2 });
  const pictures = sentPictures(bodies[1]);
  expect(pictures).toHaveLength(1);
  expect(pictures[0]).toMatch(/^data:image\/(png|jpeg);base64,/);
  const sent = JSON.stringify(bodies[1].messages);
  if (frames > 1) {
    expect(sent).toContain(`<tip> this ${format} has ${frames} frames - render it out as a contact sheet if you need to compare multiple frames, or study its motion.</tip>`);
  } else {
    expect(sent).not.toContain('<tip>');
  }
  const image = await loadImage(Buffer.from(pictures[0]!.split(',')[1]!, 'base64'));
  expect(image.width).toBeLessThanOrEqual(IMAGE_SIDE);
  const preview = createCanvas(image.width, image.height).getContext('2d');
  preview.drawImage(image, 0, 0);
  const [red, green, blue, alpha] = preview.getImageData(0, 0, 1, 1).data;
  expect(red).toBeGreaterThan(240);
  expect(green).toBeLessThan(16);
  expect(blue).toBeLessThan(16);
  expect(alpha).toBe(255);
  expect(await readFile(imagePath)).toEqual(original);
});

it('admits a request with pictures that would be far over the limit counted as text', async () => {
  const bodies: any[] = [];
  const f = await setup((body, _req, res) => { bodies.push(body); completion(res, { text: 'ok' }); });
  // Noisy pictures do not compress, so their bytes are many times a 32k context if counted as words.
  const { createCanvas } = await canvasLibrary();
  const canvas = createCanvas(600, 600);
  const context = canvas.getContext('2d');
  const pixels = context.createImageData(600, 600);
  pixels.data.set(randomBytes(600 * 600 * 4));
  context.putImageData(pixels, 0, 0);
  const noisy = await canvas.encode('png');
  expect(noisy.length * 4 / 3 / 3).toBeGreaterThan(32768);
  await f.store.save('dm:1', 'noise.png', noisy, 'op');
  const result = await runAttempt({ ...f, ...f.base, prompt: 'describe noise.png', activePermissions: ['inference'], workspace: f.workspace, scratch: f.store.scratch('dm:1'), images: ['noise.png'] });
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(sentPictures(bodies[0])).toHaveLength(1);
});

it('keeps uploads and the three newest tool pictures, including within a single result', () => {
  const picture = (id: string) => ({ type: 'image' as const, data: `data-${id}`, mimeType: 'image/png' });
  const result = (id: string, toolCallId: string): Extract<Message, { role: 'toolResult' }> => ({ role: 'toolResult', toolCallId, toolName: 'read', content: [{ type: 'text', text: `read ${id}` }, picture(id)], isError: false, timestamp: 0 });
  const call = (id: string): Message => ({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: id } }], api: 'openai-completions', provider: 'p', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'toolUse', timestamp: 0 });
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'look' }, picture('attached')], timestamp: 0 };
  const batch = result('b', 'b');
  batch.content.push(picture('c'), picture('d'), { type: 'text', text: 'still here' }, picture('e'));
  const messages = [user, call('a'), result('a', 'a'), call('b'), batch];
  const kept = withoutOldPictures(messages);
  expect(kept[0]).toBe(user);
  expect(kept.at(-1)).toMatchObject({ content: [
    { type: 'text', text: 'read b' }, { type: 'text', text: expect.stringContaining('pruned to save context') },
    picture('c'), picture('d'), { type: 'text', text: 'still here' }, picture('e'),
  ] });
  expect(kept[2]).toMatchObject({ content: [
    { type: 'text', text: 'read a' }, { type: 'text', text: expect.stringContaining('pruned to save context') },
  ] });
  // The same array comes back when nothing is cut, and the originals are never changed.
  expect(withoutOldPictures(kept)).toBe(kept);
  expect(JSON.stringify(messages)).toContain('data-attached');
  const steps = turnSteps(messages);
  expect(JSON.stringify(steps)).not.toContain('data-');
  expect(JSON.stringify(steps)).toContain('picture not kept in history');
});

it('prunes every 25 tool calls and keeps subsequent reads between passes', async () => {
  const pictures: string[][] = [];
  const read = (path: string) => ({ name: 'read', arguments: { path } });
  const notes = (count: number) => Array.from({ length: count }, () => read('notes.txt'));
  const f = await setup((body, _req, res) => {
    pictures.push(sentPictures(body));
    if (pictures.length === 1) completion(res, { tools: [...notes(20), ...Array.from({ length: 4 }, () => read('tree.png'))] });
    else if (pictures.length <= 3) completion(res, { tool: read('tree.png') });
    else if (pictures.length === 4) completion(res, { tools: notes(24) });
    else completion(res, { text: 'done' });
  });
  f.config.compaction = { enabled: false };
  Object.assign(f.config.models.capable, { contextTokens: 65536 });
  const attached = await png(32, 32), tree = await png();
  await f.store.save('dm:1', 'attachment.png', attached, 'op');
  await f.store.save('dm:1', 'tree.png', tree, 'op');
  await f.store.save('dm:1', 'notes.txt', Buffer.from('notes'), 'op');
  const result = await runAttempt({ ...f, ...f.base, prompt: 'compare the images', activePermissions: ['inference'],
    workspace: f.workspace, scratch: f.store.scratch('dm:1'), images: ['attachment.png'] });
  expect(result).toMatchObject({ success: true, toolCalls: 50 });
  const attachment = `data:image/png;base64,${attached.toString('base64')}`;
  const treeImage = `data:image/png;base64,${tree.toString('base64')}`;
  expect(pictures.map(images => images.filter(image => image === attachment).length)).toEqual([1, 1, 1, 1, 1]);
  expect(pictures.map(images => images.filter(image => image === treeImage).length)).toEqual([0, 4, 3, 4, 3]);
});

it('prunes after 25 model turns when fewer tools have run', async () => {
  const counts: number[] = [];
  const f = await setup((body, _req, res) => {
    counts.push(sentPictures(body).length);
    if (counts.length === 1) completion(res, { tools: Array.from({ length: 4 }, () => ({ name: 'read', arguments: { path: 'tree.png' } })) });
    else if (counts.length <= 25) completion(res, { tool: { name: 'unavailable_tool', arguments: {} } });
    else completion(res, { text: 'done' });
  });
  f.config.compaction = { enabled: false };
  Object.assign(f.config.models.capable, { contextTokens: 65536 });
  await f.store.save('dm:1', 'tree.png', await png(), 'op');
  const result = await runAttempt({ ...f, ...f.base, prompt: 'compare the images', activePermissions: ['inference'],
    workspace: f.workspace, scratch: f.store.scratch('dm:1') });
  expect(result).toMatchObject({ success: true, turns: 26, toolCalls: 4 });
  expect(counts).toEqual([0, ...Array(24).fill(4), 3]);
});

it('preserves the llama.cpp prompt between batched history trims', async () => {
  const requests: Array<{ messages: unknown[] }> = [];
  const f = await setup((body, _req, res) => {
    requests.push(body);
    const turn = requests.length;
    completion(res, turn <= 13
      ? { reasoning: `reasoning for call [${turn}]`, tool: { name: 'read', arguments: { path: 'tree.png' } } }
      : { text: 'done' });
  });
  Object.assign(f.config.models.capable, { provider: 'llamacpp', contextTokens: 131072 });
  await f.store.save('dm:1', 'tree.png', await png(), 'op');
  const result = await runAttempt({ ...f, ...f.base, prompt: 'compare the images', activePermissions: ['inference'],
    workspace: f.workspace, scratch: f.store.scratch('dm:1') });
  expect(result).toMatchObject({ success: true, toolCalls: 13 });

  const rewrites = requests.slice(1).flatMap((request, index) => {
    const previous = requests[index]!;
    return JSON.stringify(request.messages.slice(0, previous.messages.length)) === JSON.stringify(previous.messages) ? [] : [index + 1];
  });
  expect(rewrites).toHaveLength(1);
  const trim = rewrites[0]!;
  expect(sentPictures(requests[trim - 1]!)).toHaveLength(trim - 1);
  expect(sentPictures(requests[trim]!)).toHaveLength(3);
  expect(JSON.stringify(requests[trim - 1])).toContain('reasoning for call [1]');
  expect(JSON.stringify(requests[trim])).not.toContain('reasoning for call [1]');
  expect(JSON.stringify(requests[trim + 1])).toContain(`reasoning for call [${trim + 1}]`);
});
