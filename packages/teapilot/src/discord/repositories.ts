import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const workspaceChoice = 'workspace';

async function localFolder(root: string, name: string): Promise<string | undefined> {
  if (!name || isAbsolute(name) || /[:\x00-\x1f]/.test(name) || name.split(/[/\\]/).includes('..')) return undefined;
  const path = await realpath(resolve(root, name)).catch(() => undefined);
  if (!path) return undefined;
  const inside = relative(root, path);
  if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) return undefined;
  return path;
}

export async function localCheckout(root: string, name: string): Promise<string | undefined> {
  const path = await localFolder(root, name);
  if (!path) return undefined;
  const git = await stat(join(path, '.git')).catch(() => undefined);
  return git?.isDirectory() || git?.isFile() ? path : undefined;
}

export function checkoutName(root: string, checkout: string): string {
  const name = relative(root, checkout).split(sep).join('/') || '.';
  return name === workspaceChoice ? `./${name}` : name;
}

export async function suggestCheckouts(root: string, typed: string): Promise<string[]> {
  const input = typed.replaceAll('\\', '/');
  const slash = input.lastIndexOf('/');
  const folder = input.slice(0, slash + 1);
  const path = await localFolder(root, folder || '.');
  if (!path) return [];
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  const match = input.slice(slash + 1).toLowerCase();
  const names = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name.toLowerCase().includes(match))
    .map(entry => folder + entry.name).filter(name => name.length <= 100).sort();
  if (!folder && (!match || match === '.')) names.unshift('.');
  const result = !folder && workspaceChoice.includes(match) ? [workspaceChoice] : [];
  for (let offset = 0; offset < names.length && result.length < 25; offset += 32) {
    const batch = await Promise.all(names.slice(offset, offset + 32).map(name => localCheckout(root, name)));
    for (const checkout of batch) {
      if (!checkout) continue;
      const name = checkoutName(root, checkout);
      if (name.length <= 100 && !result.includes(name)) result.push(name);
    }
  }
  return result.slice(0, 25);
}
