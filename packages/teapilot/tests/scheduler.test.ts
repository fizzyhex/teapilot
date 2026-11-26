import { expect, it } from 'vitest';
import { gateFor, ModelGate } from '../src/inference/scheduler.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

it('runs one request at a time, the instructor first, then in the order asked', async () => {
  const gate = new ModelGate(1);
  const order: string[] = [];
  const first = await gate.acquire(1);
  const queued = [
    gate.acquire(2).then(release => { order.push('chatter'); release(); }),
    gate.acquire(1).then(release => { order.push('junior a'); release(); }),
    gate.acquire(1).then(release => { order.push('junior b'); release(); }),
    gate.acquire(0).then(release => { order.push('instructor'); release(); }),
  ];
  await tick();
  expect(order).toEqual([]);
  first();
  await Promise.all(queued);
  expect(order).toEqual(['instructor', 'junior a', 'junior b', 'chatter']);
});

it('lets as many run as the server takes', async () => {
  const gate = new ModelGate(2);
  const a = await gate.acquire(0), b = await gate.acquire(1);
  let third = false;
  const waiting = gate.acquire(0).then(release => { third = true; return release; });
  await tick();
  expect(third).toBe(false);
  a();
  (await waiting)(); b();
  expect(gate.idle).toBe(true);
});

it('drops a queued request whose signal aborts, and a release counts once', async () => {
  const gate = new ModelGate(1);
  const held = await gate.acquire(0);
  const controller = new AbortController();
  const abandoned = gate.acquire(1, controller.signal);
  controller.abort(new Error('stopped'));
  await expect(abandoned).rejects.toThrow('stopped');
  expect(gate.waiting).toBe(0);
  held(); held();
  const next = await gate.acquire(0);
  let blocked = true;
  void gate.acquire(0).then(() => { blocked = false; });
  await tick();
  expect(blocked).toBe(true);
  next();
});

it('keeps one queue per model on a server', () => {
  const model = { baseUrl: 'http://127.0.0.1:5310/v1', id: 'qwen' };
  expect(gateFor(model)).toBe(gateFor({ ...model }));
  expect(gateFor(model)).not.toBe(gateFor({ ...model, id: 'other' }));
  expect(gateFor({ ...model, id: 'wide', concurrency: 4 }).concurrency).toBe(4);
});
