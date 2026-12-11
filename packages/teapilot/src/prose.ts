import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileSync } from './replace.js';

function isEnabled(stateDir: string): boolean {
  try { return readFileSync(join(stateDir, 'prose-mode'), 'utf8').trim() === 'on'; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function prosePrompt(stateDir: string): string | undefined {
  if (isEnabled(stateDir)) return readFileSync(new URL('./agents/prose.txt', import.meta.url), 'utf8');
}

export function proseCommand(stateDir: string, action: string): string {
  if (!action || action === 'status') return `prose mode is ${isEnabled(stateDir) ? 'on' : 'off'} for everyone.`;
  if (action !== 'on' && action !== 'off') throw new Error('use prose status|on|off.');
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, 'prose-mode');
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${action}\n`, { flag: 'wx', mode: 0o600 });
    replaceFileSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
  return `prose mode is ${action} for everyone.`;
}
