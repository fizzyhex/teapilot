import { afterEach, expect, it, vi } from 'vitest';
import type { CheckpointDecision } from '../src/agents/checkpoint.js';
import { checkpointRow, checkpointSession } from '../src/discord/checkpoint.js';

afterEach(() => { vi.useRealTimers(); });
const card = (pause: boolean, fallback: 'continue' | 'stop' = 'continue') => {
  const verdicts: string[] = [], late: CheckpointDecision[] = [];
  const until = new AbortController(), request = new AbortController();
  let ended = 0;
  const session = checkpointSession('**checkpoint 1**', 200_000, { pause, fallback, later: decision => late.push(decision), until: until.signal }, request.signal, verdict => verdicts.push(verdict), () => ended++);
  return { session, verdicts, late, until, request, ended: () => ended };
};

it('carries on at once past a routine card, which stays open to a late steer', async () => {
  const { session, verdicts, late } = card(false);
  expect(session.content).toBe('**checkpoint 1**\n-# carrying on · steer or stop any time');
  expect(checkpointRow('n', session.live).components.map(button => button.label)).toEqual(['steer', 'stop', 'details']);
  expect(await session.decided).toEqual({ action: 'continue' });
  expect(session.steering()).toBe(true);
  session.resolve({ action: 'steer', text: 'use tabs' }, 'u1');
  expect(late).toEqual([{ action: 'steer', text: 'use tabs' }]);
  expect(verdicts).toEqual(['-# steer sent by <@u1>: use tabs']);
  expect(session.steering()).toBe(false);
});

it('closes a routine card quietly when the work moves on', () => {
  const { session, verdicts, until, late, ended } = card(false);
  until.abort();
  expect(verdicts).toEqual(['-# carried on']);
  session.resolve({ action: 'stop' }, 'u1');
  expect(late).toEqual([]);
  expect(ended()).toBe(1);
});

it('waits on a card with a concern, then takes its fallback', async () => {
  vi.useFakeTimers();
  const parks = card(true, 'stop');
  expect(parks.session.content).toBe('**checkpoint 1**\n-# parking in 200s unless you continue, steer or stop');
  expect(checkpointRow('n', parks.session.live).components.map(button => button.label)).toContain('continue');
  vi.advanceTimersByTime(200_000);
  expect(await parks.session.decided).toEqual({ action: 'stop' });
  expect(parks.verdicts).toEqual(['-# stopped and parked (no answer)']);
  const answered = card(true);
  answered.session.resolve({ action: 'continue' }, 'u2');
  expect(await answered.session.decided).toEqual({ action: 'continue' });
  expect(answered.verdicts).toEqual(['-# continued by <@u2>']);
});
