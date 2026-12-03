import { expect, it } from 'vitest';
import { createBashTool, createLocalBashOperations } from '@earendil-works/pi-coding-agent';
import { jobOperations, ShellJobs, ShellTurn } from '../src/execution/jobs.js';
import { gitBash, msysPath, shellQuote } from '../src/execution/shell.js';

it('spells Windows paths the way Git Bash puts them on PATH', () => {
  expect(msysPath('C:\\Users\\me\\.teapilot\\tools\\pandoc')).toBe('/c/Users/me/.teapilot/tools/pandoc');
  expect(msysPath('D:/tools/bin/')).toBe('/d/tools/bin');
  expect(msysPath('C:\\')).toBe('/c');
  expect(msysPath('/usr/bin')).toBe('/usr/bin');
});

it('quotes any value as one shell word', () => {
  expect(shellQuote('C:/Users/o\'brien/work space')).toBe(`'C:/Users/o'\\''brien/work space'`);
  expect(shellQuote('$HOME `x`')).toBe(`'$HOME \`x\`'`);
});

it.skipIf(!gitBash())('moves a timed-out command without restarting it and keeps its output and exit status', async () => {
  const jobs = new ShellJobs();
  const turn = new ShellTurn(jobs);
  const shell = jobs.wrap(createBashTool(process.cwd(), { operations: jobOperations(createLocalBashOperations()) }), turn);
  try {
    const response = await shell.execute('call', { command: 'printf before; sleep 0.3; printf after; exit 7', timeout: 0.05 });
    expect(response.content[0]).toMatchObject({ text: expect.stringContaining('moved to the background') });
    const id = jobs.list().split(' ')[0]!;
    expect(jobs.list()).toContain('running');
    const waited = await jobs.tool().execute('wait', { action: 'wait', id });
    expect(waited.content[0]).toMatchObject({ text: expect.stringMatching(/\nbeforeafter$/) });
    expect(jobs.output(id)).toContain('failed (exit 7)');
    expect(jobs.output(id, 6)).toMatch(/\nafter$/);
    expect(jobs.output(id)).toMatch(/\nbeforeafter$/);
    expect(jobs.completed()).toEqual([expect.stringContaining(id)]);
    expect(jobs.completed()).toEqual([]);
    await expect(shell.execute('sleep', { command: 'sleep 10', timeout: 0.05 })).rejects.toThrow('timed out');
  } finally { await jobs.close(); }
});

it.skipIf(!gitBash())('keeps explicitly backgrounded commands across a turn abort and stops them at session close', async () => {
  const jobs = new ShellJobs();
  const turn = new ShellTurn(jobs);
  const shell = jobs.wrap(createBashTool(process.cwd(), { operations: jobOperations(createLocalBashOperations()) }), turn);
  const controller = new AbortController();
  try {
    const response = await shell.execute('call', { command: 'sleep 30', run_in_background: true }, controller.signal);
    expect(response.content[0]).toMatchObject({ text: expect.stringContaining('running in the background') });
    const id = jobs.list().split(' ')[0]!;
    const waiting = jobs.tool().execute('wait', { action: 'wait', id }, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(jobs.list()).toContain('running');
    expect(turn.background()).toBe(false);
  } finally { await jobs.close(); }
  expect(jobs.list()).toBe('no background commands.');
});
