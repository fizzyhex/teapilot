import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { contentType } from '../../web/page/host.js';
import { internal, type WorkspaceStore } from '../../workspace/store.js';

interface Link { conversation: string; until: number }
interface Bound { conversation: string; page: string; until: number }
const linkMs = 12 * 60 * 60_000, boundMs = 7 * 24 * 60 * 60_000, maxEntries = 1000;

/**
 * Sandboxed documents have an opaque origin, where the storage APIs throw; games keep high scores there, so they get
 * an in-memory stand-in that lasts as long as the page.
 */
const storageShim = `<script>(()=>{for(const name of['localStorage','sessionStorage']){try{window[name].length}catch{const items=new Map();Object.defineProperty(window,name,{configurable:true,value:{getItem:key=>items.has(String(key))?items.get(String(key)):null,setItem:(key,value)=>{items.set(String(key),String(value))},removeItem:key=>{items.delete(String(key))},clear:()=>items.clear(),key:index=>[...items.keys()][index]??null,get length(){return items.size}}})}}})()</script>`;

/** Whether a workspace file is part of what a site link serves: never the scratchpad's working files or internal folders. */
export function servedName(name: string): boolean {
  if (name.startsWith('.tmp-scratchpad/')) return name.startsWith('.tmp-scratchpad/user-attachments/') && !name.slice('.tmp-scratchpad/user-attachments/'.length).split('/').some(part => part.startsWith('.'));
  return !internal(name);
}

/**
 * Live links to the web pages in a conversation's workspace, for people to open in their own browser. A link is a
 * capability: its unguessable token names the workspace, and it expires. Pages are served as files, fresh on every
 * request, under a sandbox policy, so their scripts run at an opaque origin and cannot act on the play host's own
 * pages, cookies or editor.
 */
export class WorkspaceSites {
  private readonly links = new Map<string, Link>();
  private readonly messages = new Map<string, Bound>();
  constructor(private readonly store: WorkspaceStore) {}

  /** A link to `page` in `conversation`'s workspace, or undefined when there is no such page. */
  link(origin: string, conversation: string, page: string): string | undefined {
    const name = this.page(conversation, page);
    if (!name) return undefined;
    this.sweep();
    if (this.links.size >= maxEntries) this.links.delete(this.links.keys().next().value!);
    const token = randomBytes(24).toString('base64url');
    this.links.set(token, { conversation, until: Date.now() + linkMs });
    return `${origin}/site/${token}/${name.split('/').map(encodeURIComponent).join('/')}`;
  }

  /** Remembers that a Discord message shows `page`, so Open In Browser on it opens the page. */
  bindMessage(message: string, conversation: string, page: string): void {
    this.messages.delete(message);
    this.messages.set(message, { conversation, page, until: Date.now() + boundMs });
    while (this.messages.size > maxEntries) this.messages.delete(this.messages.keys().next().value!);
  }
  hasMessage(message: string): boolean { return this.messages.has(message); }
  linkForMessage(origin: string, message: string): string | undefined {
    const bound = this.messages.get(message);
    if (!bound || bound.until <= Date.now()) { this.messages.delete(message); return undefined; }
    return this.link(origin, bound.conversation, bound.page);
  }

  /** The page's own file name, its folder's index.html for a folder, or undefined. */
  private page(conversation: string, page: string): string | undefined {
    const name = page.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '');
    for (const candidate of name ? [name, `${name}/index.html`] : ['index.html']) if (servedName(candidate) && this.store.safePath(conversation, candidate)) return candidate;
    return undefined;
  }

  private sweep(): void { for (const [token, link] of this.links) if (link.until <= Date.now()) this.links.delete(token); }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const route = /^\/site\/([\w-]{32})(\/.*)?$/.exec((req.url ?? '').split('?')[0]!);
    if (!route) return false;
    // A sandboxed page's own requests come from an opaque origin; they carry no credentials, so any origin may read.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock');
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return true; }
    const link = this.links.get(route[1]!);
    if (!link || link.until <= Date.now()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('this link expired. ask for a new one from discord.'); return true; }
    let name: string;
    try { name = decodeURIComponent(route[2] ?? '/').slice(1); } catch { res.writeHead(400).end(); return true; }
    if (!route[2]) { res.writeHead(302, { Location: `/site/${route[1]}/` }).end(); return true; }
    let path = servedName(name || 'index.html') ? this.store.safePath(link.conversation, name || 'index.html') : undefined;
    if (!path && name && !name.endsWith('/')) {
      // A folder: its index.html, at an address ending in a slash so its relative links resolve inside it.
      if (servedName(`${name}/index.html`) && this.store.safePath(link.conversation, `${name}/index.html`)) { res.writeHead(302, { Location: `${route[0]}/` }).end(); return true; }
    } else if (!path && name.endsWith('/') && servedName(`${name}index.html`)) path = this.store.safePath(link.conversation, `${name}index.html`);
    if (!path || (await stat(path)).size > 50 * 1024 * 1024) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return true; }
    const served = path.endsWith('index.html') && !name.endsWith('.html') ? 'index.html' : name;
    const type = contentType(served);
    let data = await readFile(path);
    if (type.startsWith('text/html')) {
      const html = data.toString('utf8');
      const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
      data = Buffer.from(`${doctype}${storageShim}${html.slice(doctype.length)}`);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
    return true;
  }

  close(): void { this.links.clear(); this.messages.clear(); }
}
