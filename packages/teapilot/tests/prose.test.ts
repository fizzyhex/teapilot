import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { channelId, people, World } from '../scripts/discord-sim/world.js';
import { AccessStore } from '../src/discord/access-store.js';
import { commandText } from '../src/discord/commands.js';
import { serveDiscord } from '../src/discord/index.js';
import { runHost, type HostRequest } from '../src/host.js';
import { proseCommand } from '../src/prose.js';
import { completion, fixture, mockServer } from './helpers.js';

it('applies the shared prose setting to the next main-agent system prompt', async () => {
  const { config, cwd, cleanup } = await fixture();
  const systems: string[] = [];
  const server = await mockServer((body, request, response) => {
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ data: [{ id: config.models.capable.id }] }));
      return;
    }
    systems.push(body.messages.find((message: { role: string }) => message.role === 'system').content);
    completion(response, { text: 'ready' });
  });
  try {
    config.routingMode = 'direct';
    config.models.fast.enabled = false;
    config.models.capable.baseUrl = `${server.url}/v1`;
    config.models.capable.toolCalling = false;
    const request = async (extra: Partial<HostRequest> = {}) => {
      const { success } = await runHost(config, { cwd, prompt: 'What is tea?', workload: 'ask', tier: 'normal', ...extra }, { approve: async () => false });
      expect(success).toBe(true);
    };
    expect(proseCommand(config.stateDir, 'status')).toBe('prose mode is off for everyone.');
    await request();
    proseCommand(config.stateDir, 'on');
    await request();
    await request({ side: true });
    await request({ internal: true });
    proseCommand(config.stateDir, 'off');
    await request();

    const prompt = await readFile(new URL('../src/agents/prose.txt', import.meta.url), 'utf8');
    expect(systems).toHaveLength(5);
    expect(systems[1]).toContain('\n\n' + prompt);
    expect(systems[1]!.split('<agent_behavior>')).toHaveLength(2);
    for (const index of [0, 2, 3, 4]) expect(systems[index]).not.toContain('<agent_behavior>');
  } finally { await server.close(); await cleanup(); }
});

it('maps the Discord prose settings to their management commands', () => {
  for (const action of ['status', 'on', 'off']) expect(commandText('prose', action)).toBe(`/prose ${action}`);
  expect(commandText('prose', 'invalid')).toBeUndefined();
});

it('lets only a Discord operator change the shared setting', async () => {
  const { config, cwd, cleanup } = await fixture();
  const world = new World(join(cwd, 'attachments'));
  const settings = { token: 'simulated-discord-token', allowedUserIds: [people.op.id], channelIds: [channelId], root: cwd, startMode: 'ask' as const };
  AccessStore.at(config.stateDir, settings.allowedUserIds, config.policy.permissions).addUser(people.user.id, people.op.id);
  const controller = new AbortController();
  const done = serveDiscord({ config, settings, log: world.log, signal: controller.signal, connect: world.connect, teachat: false });
  try {
    await vi.waitFor(() => expect(world.connected).toBe(true));
    await expect(world.slash('user', '/prose on')).resolves.toContain('only teapilot operators');
    await expect(world.slash('op', '/prose status')).resolves.toContain('off for everyone');
    await expect(world.slash('op', '/prose on')).resolves.toContain('on for everyone');
    await expect(world.slash('user', '/prose off')).resolves.toContain('only teapilot operators');
    expect(proseCommand(config.stateDir, 'status')).toContain('on for everyone');
    await expect(world.slash('op', '/prose off')).resolves.toContain('off for everyone');
  } finally { controller.abort(); await done; await cleanup(); }
});
