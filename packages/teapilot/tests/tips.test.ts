import { expect, it } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { emptyPageTipActivity, nextPageTipActivity, pickTip, shownTips, tipText, TIPS, type TipCall } from '../src/agents/tips.js';

const call = (fields: Partial<TipCall>): TipCall => ({ tool: 'write', succeeded: true, scratch: false, tools: new Set(['write', 'edit', 'request_capabilities', 'delegate_task']), pressure: false, ...fields });
const pick = (fields: Partial<TipCall>, shown: string[] = []) => pickTip(call(fields), text => TIPS.filter(tip => shown.includes(tip.name)).map(tipText).includes(text))?.name;
const code = (lines: number) => Array.from({ length: lines }, (_, index) => `const a${index} = ${index};`).join('\n');

it('answers each call with the first tip that fits', () => {
  expect(pick({ path: 'bot.py', content: 'import discord\n' })).toBe('useJavascript');
  expect(pick({ tool: 'edit', path: 'bot.py', content: 'from discord.ext import commands' })).toBe('useJavascript');
  expect(pick({ path: 'bot.py', content: 'import discord\n', tools: new Set(['write']) })).toBeUndefined();
  expect(pick({ path: 'main.py', content: 'print(1)' })).toBeUndefined();
  expect(pick({ path: 'plan.md', content: '# plan' })).toBeUndefined();
  expect(pick({ path: 'app.ts', content: code(21) })).toBeUndefined();
  expect(pick({ tool: 'read', path: 'app.ts', pressure: true })).toBe('takeNotes');
});

it('leaves workspace and delegation workflow advice to skills and project instructions', () => {
  expect(pick({ path: 'plan.md', content: '# plan', tools: new Set(['write']), repository: true })).toBeUndefined();
  expect(pick({ path: 'notes.md', scratch: true, tools: new Set(['write']), repository: true })).toBeUndefined();
  expect(pick({ tool: 'bash', succeeded: false, repository: true })).toBeUndefined();
  expect(pick({ tool: 'bash', succeeded: false })).toBeUndefined();
  expect(pick({ tool: 'delegate_task', repository: true })).toBeUndefined();
});

it('asks for a multi-angle check once blender runs', () => {
  expect(pick({ tool: 'bash', command: '"/c/Program Files/Blender Foundation/Blender 5.2/blender.exe" -b --python scene.py' })).toBe('checkModel');
  expect(pick({ tool: 'bash', command: 'blender --background castle.blend --python render.py 2>&1 | tail' })).toBe('checkModel');
  expect(pick({ tool: 'bash', command: 'blender -b --python scene.py', succeeded: false })).toBeUndefined();
  expect(pick({ tool: 'bash', command: 'ls ~/blender-notes && cat blender_tips.md' })).toBeUndefined();
  expect(pick({ tool: 'bash', command: 'blender -b --python scene.py' }, ['checkModel'])).toBeUndefined();
});

it('suggests a local visual check after three mouse-look actions', () => {
  const tools = new Set(['bash', 'write', 'page_act']);
  const pageAct = { tool: 'page_act', tools };
  const page = { ...emptyPageTipActivity, lookStreak: 3, lookedAround: true };
  expect(pick({ ...pageAct, page: { ...page, lookStreak: 2 } })).toBeUndefined();
  expect(pick({ ...pageAct, page })).toBe('checkPageViews');
  expect(pick({ ...pageAct, page }, ['checkPageViews'])).toBeUndefined();
  for (const missing of ['bash', 'write']) {
    expect(pick({ ...pageAct, page, tools: new Set([...tools].filter(tool => tool !== missing)) })).toBeUndefined();
  }
});

it('tracks inline camera actions and resets when the agent switches approaches', () => {
  const motion = { script: 'await moveBy(30, 0)' };
  let page = emptyPageTipActivity;
  for (const dx of [30, 60, -90]) {
    page = nextPageTipActivity(page, 'page_act', { script: `await moveBy(${dx}, 0)` }, true, true);
  }
  expect(page).toMatchObject({ lookStreak: 3, lookedAround: true });
  expect(nextPageTipActivity(page, 'read', {}, true)).toBe(page);
  for (const args of [{ ...motion, save: 'view.png' }, { script: 'await click()' }, {}]) {
    expect(nextPageTipActivity(page, 'page_act', args, true, true).lookStreak).toBe(0);
  }
  expect(nextPageTipActivity(page, 'page_act', motion, true, false).lookStreak).toBe(0);
  expect(nextPageTipActivity(page, 'page_act', motion, false, true).lookStreak).toBe(0);
  expect(nextPageTipActivity(page, 'page_view', motion, true)).toBe(emptyPageTipActivity);
  expect(nextPageTipActivity(page, 'bash', {}, true).lookStreak).toBe(0);
});

it('suggests checking repeated submissions even when browser actions intervene', () => {
  const tools = new Set(['write', 'page_act']);
  const submit = { script: "await type('a command'); await press('Enter')" };
  let page = emptyPageTipActivity;
  for (const [index, script] of [submit.script, 'await fill("#input", "another command"); await press("Return")', submit.script].entries()) {
    page = nextPageTipActivity(page, 'page_act', { script }, true);
    expect(pick({ tool: 'page_act', tools, page })).toBe(index === 2 ? 'checkPageSubmissions' : undefined);
    page = nextPageTipActivity(page, 'page_act', { script: 'await click()' }, true);
    expect(pick({ tool: 'page_act', tools, page })).toBeUndefined();
  }
  expect(nextPageTipActivity(page, 'page_act', submit, false).submissions).toBe(3);
  expect(nextPageTipActivity(page, 'page_view', {}, true).submissions).toBe(0);
});

it('suggests an offline preview when submissions follow repeated camera movement', () => {
  const tools = new Set(['bash', 'write', 'page_act']);
  const submit = { script: "await type('edit layout'); await press('Enter')" };
  const pageAct = { tool: 'page_act', tools };
  const ordinary = nextPageTipActivity(emptyPageTipActivity, 'page_act', submit, true);
  expect(pick({ ...pageAct, page: ordinary })).toBeUndefined();
  let page = emptyPageTipActivity;
  for (const dx of [20, 40, 60]) {
    page = nextPageTipActivity(page, 'page_act', { script: `await moveBy(${dx}, 0)` }, true, true);
  }
  page = nextPageTipActivity(page, 'page_act', submit, true);
  expect(pick({ ...pageAct, page })).toBe('previewPageChanges');
  expect(pick({ ...pageAct, page }, ['previewPageChanges'])).toBeUndefined();
  expect(pick({ ...pageAct, page, tools: new Set(['write', 'page_act']) })).toBeUndefined();
});

it('suggests aiming a camera when its angles are set by hand', () => {
  expect(pick({ tool: 'edit', path: 'scene.py', content: 'cam.rotation_euler = (math.radians(85), 0, 0)' })).toBe('aimCamera');
  expect(pick({ path: 'scene.py', content: 'camera.rotation_euler[0] = 1.2' })).toBe('aimCamera');
  expect(pick({ path: 'scene.py', content: 'sun.rotation_euler = (1, 0, 0)' })).toBeUndefined();
  expect(pick({ path: 'scene.py', content: 'cam.rotation_euler = (1, 0, 0)' }, ['aimCamera'])).toBeUndefined();
});

it('points local images at read rather than the browser', () => {
  const tools = new Set(['read', 'page_view']);
  expect(pick({ tool: 'page_view', path: 'C:/work/render.png', tools })).toBe('readImage');
  expect(pick({ tool: 'page_view', path: 'index.html', tools })).toBeUndefined();
  expect(pick({ tool: 'page_view', path: 'https://example.com/a.png', tools })).toBeUndefined();
  expect(pick({ tool: 'page_view', path: 'render.png', tools: new Set(['page_view']) })).toBeUndefined();
});

it('uses bounded task state for pressure and never asks a read-only model to write notes', () => {
  const state = pickTip(call({ tool: 'read', pressure: true, tools: new Set(['read', 'task_state']) }), () => false);
  expect(state?.content).toContain('task_state');
  expect(state?.content).not.toContain('markdown');
  expect(pickTip(call({ tool: 'read', pressure: true, tools: new Set(['read']) }), () => false)).toBeUndefined();
});

it('gives nothing for failed calls, reads, or scratchpad notes', () => {
  expect(pick({ path: 'main.py', succeeded: false })).toBeUndefined();
  expect(pick({ tool: 'read', path: 'main.py' })).toBeUndefined();
  expect(pick({ path: 'notes.txt', scratch: true, tools: new Set(['write']) })).toBeUndefined();
  expect(pick({ tool: 'edit', path: 'app.ts', content: code(40) })).toBeUndefined();
});

it('skips tips already given, falling to the next that fits', () => {
  expect(pick({ path: 'bot.py', content: 'import discord', pressure: true }, ['useJavascript'])).toBe('takeNotes');
  expect(pick({ path: 'bot.py', content: 'import discord', pressure: true }, ['useJavascript', 'takeNotes'])).toBeUndefined();
});

it('finds tips in what the model was sent, so one summarised away is given again', () => {
  const given = tipText(TIPS.find(tip => tip.name === 'useJavascript')!);
  const result = (texts: string[]): Message => ({ role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: texts.map(text => ({ type: 'text', text })), isError: false, timestamp: 0 });
  expect(shownTips([{ role: 'user', content: given, timestamp: 0 }, result(['Wrote a.ts', given])])).toEqual(new Set([given]));
  // After a compaction the result is gone; only its summary remains.
  expect(shownTips([{ role: 'user', content: 'summary of earlier work', timestamp: 0 }])).toEqual(new Set());
  expect(shownTips([result([`Wrote a.ts\n${given}`])])).toEqual(new Set());
});
