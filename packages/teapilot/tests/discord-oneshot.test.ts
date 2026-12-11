import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DiscordTransport } from '../src/discord/bridge.js';
import { AccessStore } from '../src/discord/access-store.js';
import type { connect, GatewayHandlers, GatewayReply } from '../src/discord/gateway.js';
import { grantView, type GrantPanel } from '../src/discord/grants-panel.js';
import { serveDiscord } from '../src/discord/index.js';
import { WorkspaceStore } from '../src/workspace/store.js';
import { completion, fixture, jev, mockServer } from './helpers.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** teapilot served against a fake gateway, where every /reply answers through its own interaction. */
async function oneShots() {
  const f = await fixture(); cleanups.push(f.cleanup);
  const prompts: string[] = [];
  const tools: string[][] = [];
  const server = await mockServer((body, request, response) => {
    if (request.url === '/jev') jev(response, 'ask.normal');
    else if (request.url?.endsWith('/models')) response.end(JSON.stringify({ data: [{ id: 'fast-test' }, { id: 'capable-test' }] }));
    else { prompts.push(JSON.stringify(body.messages)); tools.push(((body.tools ?? []) as Array<{ function?: { name?: string }; name?: string }>).map(tool => tool.function?.name ?? tool.name ?? '')); completion(response, { text: `answer ${prompts.length}` }); }
  });
  cleanups.push(server.close);
  f.config.router.endpoint = `${server.url}/jev`;
  for (const model of [f.config.models.fast, f.config.models.capable]) model.baseUrl = `${server.url}/v1`;

  let handlers: GatewayHandlers | undefined;
  const fake: typeof connect = async (_settings, given) => {
    handlers = given;
    return { botName: 'teapilot', username: async () => undefined, play: { post: async () => 'm', edit: async () => undefined, request: async () => undefined }, setStatus: async () => undefined, close: async () => undefined };
  };
  const controller = new AbortController();
  const member = '12345678901234567';
  const settings = { token: 'simulated-discord-token', allowedUserIds: ['op', 'friend', '12345678901234568'], channelIds: [], root: f.cwd, startMode: 'ask' as const };
  AccessStore.at(join(f.cwd, 'discord'), settings.allowedUserIds, f.config.policy.permissions).addUser(member, '12345678901234568');
  const done = serveDiscord({ config: f.config, settings, log: () => undefined, signal: controller.signal, connect: fake, stateDir: join(f.cwd, 'discord'), teachat: false });
  cleanups.push(async () => { controller.abort(); await done; });
  await vi.waitFor(() => expect(handlers).toBeDefined());

  let invocations = 0, typed = 0;
  const sent: string[] = [];
  const transport: DiscordTransport = { send: async text => { sent.push(text); return String(sent.length); }, edit: async () => undefined, card: async text => { sent.push(text); return 'card'; }, typing: () => { typed++; }, askApproval: async () => false };
  /** Switch notes shown so far; `pick` is the button pressed on the next one. */
  const notes: string[] = [];
  let pick = 0;
  const reply = (authorId: string, text: string, attachments: GatewayReply['attachments'] = []) => handlers!.reply({
    authorId, authorIsBot: false, authorName: authorId, guildId: 'guild', channelId: 'channel', ownThread: false, mentionsBot: false,
    content: text, title: text, id: `interaction-${++invocations}`, oneShot: true, answerOnly: false, setup: {}, yolo: false, attachments, side: text.startsWith('/btw'),
    transport: () => transport, startThread: () => Promise.reject(new Error('no threads')), respond: async () => undefined,
    choose: async note => { notes.push(note); return { choice: pick, settle: async settled => { notes.push(settled); }, transport: () => transport }; },
  } satisfies GatewayReply);
  const openRepo = (authorId: string, repository: string, text = '', thread = false) => new Promise<string | undefined>(resolve => handlers!.reply({
    authorId, authorIsBot: false, authorName: authorId, guildId: 'guild', channelId: thread ? 'thread' : 'channel', ownThread: thread, mentionsBot: false,
    content: text, title: text, id: `interaction-${++invocations}`, oneShot: !thread, answerOnly: false, setup: {}, yolo: false, attachments: [], side: false, repository,
    transport: () => transport, startThread: () => Promise.reject(new Error('already in a thread')), respond: async note => resolve(note),
    choose: async () => undefined,
  }));
  const results = (count: number) => vi.waitFor(() => expect(sent.filter(text => text.includes('Result: completed'))).toHaveLength(count), { timeout: 20_000 });
  /** Panels posted by /convo grants, oldest first. */
  const panels: GrantPanel[] = [];
  /** A slash command; resolves with its private note, or with the note its buttons settle on after `pick` is pressed. */
  const command = (authorId: string, text: string, oneShot = true, channelId = 'channel') => new Promise<string | undefined>(resolve => handlers!.command({
    authorId, authorIsBot: false, guildId: channelId.startsWith('dm-') ? undefined : 'guild', channelId, ownThread: channelId === 'thread', mentionsBot: false, text, oneShot, respond: async note => resolve(note),
    browse: async text => resolve(text),
    preview: async text => { resolve(text); return undefined; },
    grants: async panel => { panels.push(panel); resolve(grantView(panel).content); },
    choose: async note => { notes.push(note); return { choice: pick, settle: async settled => { notes.push(settled); resolve(settled); }, transport: () => transport }; },
  }));
  const complete = (authorId: string, text: string, typed: string) => new Promise<string[]>(resolve => handlers!.complete!({
    authorId, authorIsBot: false, guildId: 'guild', channelId: 'channel', ownThread: false, mentionsBot: false, text, typed, respond: async choices => resolve(choices),
  }));
  /** A direct message, which is its own conversation and answers in the channel. */
  const message = (authorId: string, text: string) => handlers!.message({
    authorId, authorIsBot: false, authorName: authorId, channelId: `dm-${authorId}`, ownThread: false, mentionsBot: false, content: text, attachments: [],
    transport: () => transport, replyTransport: () => { replies.push(text); return transport; },
    startThread: () => Promise.reject(new Error('no threads')), replyChain: async () => ({ messages: [], truncated: false }),
    react: async emoji => { reactions.push(`${text} ${emoji}`); },
  });
  /** Reactions teapilot added, each with the message text it went on. */
  const reactions: string[] = [];
  /** Messages answered as replies to them. */
  const replies: string[] = [];
  const asides = (count: number) => vi.waitFor(() => expect(sent.filter(text => /-# this is an aside/.test(text))).toHaveLength(count), { timeout: 20_000 });
  return { root: f.cwd, stateDir: join(f.cwd, 'discord'), member, openRepo, typed: () => typed, prompts, tools, sent, replies, reply, message, reactions, results, asides, command, complete, notes, panels, press: (index: number) => { pick = index; } };
}

it('opens a checkout for owners and keeps its history and workspace separate from workspace chat', async () => {
  const { root, member, openRepo, complete, reply, command, panels, prompts, results, notes } = await oneShots();
  await mkdir(join(root, 'oolong', '.git'), { recursive: true });
  await mkdir(join(root, 'oolong', 'leaves', '.git'), { recursive: true });
  await mkdir(join(root, 'oolong', 'kettle', '.git'), { recursive: true });

  expect(await complete('op', '/repo', 'oo')).toEqual(['oolong']);
  expect(await complete(member, '/repo', '')).toEqual([]);
  expect(await openRepo(member, 'oolong')).toContain('only teapilot owners');
  expect(await openRepo('op', '../oolong')).toContain('choose a local git checkout');
  expect(await command('op', '/collab join')).toContain('joined');
  expect(await openRepo('op', 'oolong')).toBe('opened repo `oolong`.');
  expect(prompts).toHaveLength(0);
  expect(await command('op', '/workspace name oolong files')).toContain('oolong files');
  await command('op', '/convo grants');
  expect(panels.at(-1)?.state()).toContainEqual({ permission: 'repository.read', granted: false });
  reply('op', 'remember oolong', [{ name: 'leaves.txt', size: 6, contentType: 'text/plain', download: async () => Buffer.from('oolong') }]);
  await results(1);

  expect(await openRepo('op', 'workspace')).toBe('opened the workspace conversation.');
  expect(await command('op', '/workspace tree')).toContain('no files yet');
  await command('op', '/convo grants');
  expect(panels.at(-1)?.state().map(permission => permission.permission)).not.toContain('repository.read');
  reply('op', 'what do you remember?');
  await results(2);
  expect(prompts[1]).not.toContain('remember oolong');

  await openRepo('op', 'oolong', 'what do you remember now?');
  await results(3);
  expect(prompts[2]).toContain('remember oolong');
  expect(await command('op', '/workspace tree')).toContain('oolong files');
  const choices = notes.length;
  expect(await command('op', '/workspace clear')).toBe('The workspace was already empty.');
  expect(notes).toHaveLength(choices);

  expect(await openRepo('op', 'oolong', '', true)).toBe('opened repo `oolong`.');
  expect(await command(member, '/new', false, 'thread')).toContain('only teapilot owners');
  await command('op', '/convo grants', false, 'thread');
  expect(await panels.at(-1)?.press('repository.read', member)).toContain('only teapilot owners');
}, 60_000);

it('continues one history per person per channel across one-shot replies, and /convo clear ends it', async () => {
  const { prompts, reply, results, command } = await oneShots();
  // Sent together: the second waits for the first, so it sees that turn.
  reply('op', 'my name is oolong');
  reply('op', 'what is my name?');
  await results(2);
  expect(prompts[1]).toContain('my name is oolong');

  reply('friend', 'what is my name?');
  await results(3);
  expect(prompts[2]).not.toContain('oolong');

  expect(await command('op', '/convo clear')).toBe('Cleared the conversation.');
  reply('op', 'what is my name?');
  await results(4);
  expect(prompts[3]).not.toContain('oolong');
}, 60_000);

it('shares a collab between everyone who joins it, and moves people between it and their own conversation', async () => {
  const { prompts, reply, results, command, notes, press } = await oneShots();
  reply('op', 'my name is oolong');
  await results(1);

  // Joining from their own conversation asks first; switching clears it, and prompts go to the collab from then on.
  expect(await command('op', '/collab join')).toBe('You joined this channel\'s collab. /prompt and /reply go to it until you /collab leave.');
  expect(notes[0]).toMatch(/Joining the collab clears it/);
  reply('op', 'the secret word is matcha');
  await results(2);
  expect(prompts[1]).not.toContain('oolong');
  expect(await command('friend', '/collab join')).toBe('You joined this channel\'s collab. /prompt and /reply go to it until you /collab leave.');
  reply('friend', 'what is the secret word?');
  await results(3);
  expect(prompts[2]).toContain('matcha');

  // Joining again offers to leave; staying keeps them in.
  press(1);
  expect(await command('friend', '/collab join')).toBe('You stayed in the collab.');
  press(0);

  // A fork takes the collab's conversation along, and the collab carries on without them.
  expect(await command('friend', '/collab fork')).toMatch(/^Forked the collab/);
  reply('friend', 'what was the secret word again?');
  await results(4);
  expect(prompts[3]).toContain('matcha');
  reply('op', 'and now?');
  await results(5);
  expect(prompts[4]).toContain('matcha');
  expect(prompts[4]).not.toContain('secret word again');

  expect(await command('friend', '/collab leave')).toBe('You are not in this channel\'s collab. /collab join joins it.');
  expect(await command('op', '/collab leave')).toBe('Left the collab. You were the last one in it, so its history was cleared.');
  expect(await command('op', '/collab join')).toMatch(/^You joined/);
  reply('op', 'what is the secret word?');
  await results(6);
  expect(prompts[5]).not.toContain('matcha');
}, 60_000);

it('points /collab at /prompt where teapilot can post', async () => {
  const { command } = await oneShots();
  expect(await command('op', '/collab join', false)).toMatch(/\/prompt starts a thread/);
}, 30_000);

it('clears the conversation and the workspace separately, and asks before clearing a collab\'s', async () => {
  const { stateDir, reply, results, command, complete, notes, press } = await oneShots();
  const data = Buffer.from('oolong\n');
  reply('op', 'keep this', [{ name: 'notes.txt', size: data.length, contentType: 'text/plain', download: async () => data }]);
  await results(1);
  expect(await command('op', '/workspace tree')).toMatch(/notes\.txt/);
  expect(await command('op', '/workspace name tea notes')).toBe('Workspace: tea notes');
  expect(await command('op', '/workspace tree')).toMatch(/^tea notes\n```py\n📂 workspace\/\n/);
  expect(await complete('op', '/workspace tree', '')).toEqual(['.tmp-scratchpad', '.tmp-scratchpad/user-attachments']);
  const store = WorkspaceStore.at(stateDir);
  await store.save('reply:channel:op', 'result.txt', Buffer.from('saved result'), 'teapilot');

  // Clearing the conversation takes attachments with the scratchpad, but offers to keep workspace results.
  press(1);
  expect(await command('op', '/convo clear')).toBe('Cleared the conversation. The workspace kept its files.');
  expect(notes.at(-2)).toMatch(/the workspace still contains 1 file\./);
  const tree = await command('op', '/workspace tree');
  expect(tree).toMatch(/result\.txt/);
  expect(tree).not.toMatch(/notes\.txt/);
  press(0);
  expect(await command('op', '/convo clear')).toBe('Cleared the conversation. Cleared the workspace too.');
  expect(await command('op', '/workspace tree')).toMatch(/no files yet\./);

  // In a collab, clearing what everyone shares asks first.
  await command('op', '/collab join');
  press(1);
  expect(await command('op', '/workspace clear')).toBe('Nothing was cleared.');
  expect(notes.at(-2)).toMatch(/for everyone in this channel's collab/);
  press(0);
  expect(await command('op', '/new')).toBe('Cleared the collab\'s conversation and workspace.');
}, 60_000);

it('keeps files attached to /prompt and tells teapilot about them', async () => {
  const { prompts, reply, results } = await oneShots();
  const data = Buffer.from('oolong is a partly oxidised tea\n');
  reply('op', 'what does notes.txt say?', [{ name: 'notes.txt', size: data.length, contentType: 'text/plain', download: async () => data }]);
  await results(1);
  expect(prompts[0]).toContain('notes.txt');
}, 30_000);

it('answers /btw from the conversation, with read-only tools, and keeps it out of the conversation', async () => {
  const { prompts, tools, sent, reply, results, asides } = await oneShots();
  reply('op', 'my name is oolong');
  await results(1);

  const before = sent.length;
  reply('op', '/btw what is my name?');
  await asides(1);
  expect(prompts[1]).toContain('oolong');
  expect(prompts[1]).toContain('Side question (/btw)');
  expect(tools[0]).toEqual(expect.arrayContaining(['write', 'file_send']));
  expect(tools[1]).toEqual(expect.arrayContaining(['read', 'file_send']));
  expect(tools[1]!.filter(name => ['write', 'edit', 'bash'].includes(name) || /^(play|access)_/.test(name))).toEqual([]);
  // One quiet answer: no status card or result line.
  expect(sent.slice(before)).toHaveLength(1);
  expect(sent.at(-1)).toMatch(/^answer 2\n-# this is an aside/);
  expect(sent.filter(text => text.includes('Result: completed'))).toHaveLength(1);

  reply('op', 'what did I ask last?');
  await results(2);
  expect(prompts[2]).toContain('oolong');
  expect(prompts[2]).not.toContain('what is my name');
  expect(prompts[2]).not.toContain('answer 2');
}, 60_000);

it('sends a /plan message to the conversation as a planning request', async () => {
  const { prompts, sent, message } = await oneShots();
  message('op', '/plan a tea timer');
  await vi.waitFor(() => expect(sent).toContain('answer 1'), { timeout: 20_000 });
  expect(prompts[0]).toContain('a tea timer');
  expect(prompts[0]).toContain('DO NOT MAKE ANY CHANGES');
  expect(prompts[0]).toContain('<plan>');
  message('op', 'go ahead');
  await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 20_000 });
  expect(prompts[1]).toContain('a tea timer');
}, 60_000);

it('sends an /rfc message to the conversation as a design proposal request', async () => {
  const { prompts, sent, message, reactions } = await oneShots();
  message('op', '/rfc a tea timer');
  await vi.waitFor(() => expect(sent).toContain('answer 1'), { timeout: 20_000 });
  expect(prompts[0]).toContain('<rfc>');
  expect(prompts[0]).not.toContain('<plan>');
  expect(reactions).toEqual(['/rfc a tea timer 💡']);
}, 60_000);

it('reacts with a light bulb to a /plan message that has an idea, and to nothing else', async () => {
  const { sent, message, reactions } = await oneShots();
  message('op', '/plan');
  message('op', 'hello');
  await vi.waitFor(() => expect(sent).toContain('answer 1'), { timeout: 20_000 });
  expect(reactions).toEqual([]);
  message('op', '/plan a tea timer');
  await vi.waitFor(() => expect(reactions).toEqual(['/plan a tea timer 💡']));
}, 60_000);

it('answers a /btw message in a DM publicly without adding it to the conversation', async () => {
  const { typed, prompts, sent, replies, message, asides } = await oneShots();
  message('op', 'the secret word is matcha');
  await vi.waitFor(() => expect(sent.some(text => text === 'answer 1')).toBe(true), { timeout: 20_000 });
  message('op', '/btw what is the secret word?');
  await asides(1);
  expect(prompts[1]).toContain('matcha');
  expect(replies).toEqual(['/btw what is the secret word?']);
  // Typed like any reply, though it shows no card.
  expect(typed()).toBeGreaterThanOrEqual(2);
  message('op', 'what did I just ask?');
  await vi.waitFor(() => expect(prompts).toHaveLength(3), { timeout: 20_000 });
  expect(prompts[2]).not.toContain('what is the secret word');
}, 60_000);

it('keeps a conversation\'s access under /convo grants, running or not, and on disk', async () => {
  const { message, reply, results, command, panels, stateDir } = await oneShots();
  // Before the first message, access can already be set.
  expect(await command('op', '/convo grants', false, 'dm-op')).toMatch(/^session access: green is granted/);
  const idle = panels[0]!;
  // A conversation with a workspace is offered its repository only in Code mode.
  expect(idle.state().map(entry => entry.permission)).toEqual(['inference', 'web.search', 'discord.play']);
  const held = (panel: typeof idle, permission: string) => panel.state().find(entry => entry.permission === permission)!.granted;
  expect(held(idle, 'web.search')).toBe(false);
  expect(await idle.press('web.search', 'op')).toBeUndefined();
  expect(await idle.press('web.search', 'stranger')).toBe("you can't use teapilot here.");
  expect(await idle.press('discord.play', 'friend')).toBeUndefined();
  expect(await idle.press('inference', 'friend')).toBeUndefined();
  expect(await idle.press('inference', 'friend')).toBeUndefined();
  const saved = () => JSON.parse(readFileSync(join(stateDir, 'discord-grants', 'dm_dm-op.json'), 'utf8')) as { granted: string[] };
  expect(saved().granted).toEqual(['inference', 'web.search', 'discord.play']);
  // The conversation starts with what was set, and a panel on it shows the same access.
  message('op', 'hello');
  await results(1);
  expect(await command('op', '/convo grants', false, 'dm-op')).toMatch(/^session access/);
  expect(await panels[1]!.press('discord.play', 'op')).toBeUndefined();
  expect(held(idle, 'discord.play')).toBe(false);
  expect(saved().granted).toEqual(['inference', 'web.search']);
  // Where teapilot answers through the command, the panel is for the history the person's prompts go to.
  expect(await command('op', '/convo grants')).toBe("you're not in a conversation with teapilot here.");
  reply('op', 'hi');
  await results(2);
  expect(await command('op', '/convo grants')).toMatch(/^session access/);
}, 60_000);
