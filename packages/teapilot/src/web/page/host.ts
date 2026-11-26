import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { LookupFunction } from 'node:net';
import { extname } from 'node:path';
import { checkUrl, hostOf, vetHost, WebRefusal, type AddressPolicy } from '../policy.js';

/** Media types for files a page loads; anything else is sent as bytes. */
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
};
export const contentType = (name: string): string => types[extname(name).toLowerCase()] ?? 'application/octet-stream';

/** A file of the site, by its path from the site's root ('' is the root itself); undefined when it is not served. */
export type SiteFiles = (path: string) => Promise<{ data: Buffer; name: string } | undefined>;

/** Why a request did not leave the page, as the page's report lists it. */
export interface Refusal { url: string; reason: string }

/** Requests a page may make: these methods, which only read. */
export const readingMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The only way the page browser reaches anything. Chrome sends every request here, loopback included, and this
 * serves the site itself at its own address (so the page is a secure context at a stable origin, and root-relative
 * links work) and passes the rest to the public internet, checked as web_read checks it: no private, loopback or
 * link-local address, standard ports only, each name resolved once and connected to by that address.
 */
export class PageHost {
  readonly refused: Refusal[] = [];
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private port = 0;
  constructor(private readonly files: SiteFiles, private readonly policy: AddressPolicy = {}) {}

  /** The site's origin, such as http://127.0.0.1:51234, which is also the proxy's address. */
  get origin(): string { return `http://127.0.0.1:${this.port}`; }

  async start(): Promise<void> {
    const server = this.server = createServer((request, response) => void this.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(502); response.end();
    }));
    server.on('connect', (request: IncomingMessage, socket: Socket, head: Buffer) => void this.tunnel(request, socket, head));
    server.on('connection', socket => { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)); });
    server.on('clientError', (_error, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The page host has no address');
    this.port = address.port;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
  }

  /** Refusals since the last call, each once. */
  takeRefused(): Refusal[] { return this.refused.splice(0); }

  private refuse(url: string, reason: string): void {
    if (this.refused.length < 50 && !this.refused.some(entry => entry.url === url && entry.reason === reason)) this.refused.push({ url, reason });
  }

  private ownHost(host: string | undefined): boolean { return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`; }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const raw = request.url ?? '/';
    // A browser using a proxy names the whole URL; a path alone is someone talking to this port directly.
    let url: URL;
    try { url = new URL(raw); } catch { response.writeHead(400).end(); return; }
    if (this.ownHost(url.host)) return await this.serve(url, request, response);
    // Refusals allow any origin, so the page logs the refusal rather than a CORS error on top of it.
    const refused = { 'access-control-allow-origin': '*', 'content-type': 'text/plain' };
    if (!readingMethods.has(request.method ?? '')) { this.refuse(`${request.method} ${url.href}`, 'only requests that read leave the page'); response.writeHead(403, refused).end(); return; }
    let target: URL, vetted: { address: string; family: 4 | 6 };
    try { target = checkUrl(url.href, this.policy.allowPort); vetted = await vetHost(hostOf(target), this.policy); }
    catch (error) { this.refuse(url.href, error instanceof WebRefusal ? error.message : 'not reachable'); response.writeHead(403, refused).end(); return; }
    const lookup: LookupFunction = (_host, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as unknown as (error: null, list: Array<{ address: string; family: number }>) => void)(null, [vetted]);
      else callback(null, vetted.address, vetted.family);
    };
    const headers = { ...request.headers };
    delete headers['proxy-connection']; delete headers['proxy-authorization'];
    const upstream = httpRequest(target, { method: request.method, headers, lookup, agent: false }, answer => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    upstream.setTimeout(20_000, () => upstream.destroy());
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  }

  private async serve(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET' && request.method !== 'HEAD') { this.refuse(`${request.method} ${url.href}`, 'the site is served as files, which only read'); response.writeHead(405).end(); return; }
    let path: string;
    try { path = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { response.writeHead(400).end(); return; }
    const found = path.split('/').includes('..') ? undefined : await this.files(path);
    if (!found) { response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'); return; }
    response.writeHead(200, { 'content-type': contentType(found.name), 'content-length': found.data.length, 'cache-control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : found.data);
  }

  private async tunnel(request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const answer = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\n\r\n`); };
    const authority = request.url ?? '';
    let target: URL;
    try { target = new URL(`https://${authority}/`); } catch { answer('400 Bad Request'); return; }
    // The browser never tunnels to the site, which it fetches in plain HTTP.
    if (this.ownHost(target.host)) { answer('403 Forbidden'); return; }
    const port = target.port || '443';
    let vetted: { address: string; family: 4 | 6 };
    try {
      checkUrl(`${port === '80' ? 'http' : 'https'}://${target.host}/`, this.policy.allowPort);
      vetted = await vetHost(hostOf(target), this.policy);
    } catch (error) { this.refuse(`https://${authority}`, error instanceof WebRefusal ? error.message : 'not reachable'); answer('403 Forbidden'); return; }
    const upstream = connect({ host: vetted.address, port: Number(port), family: vetted.family });
    upstream.setTimeout(30_000, () => upstream.destroy());
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    upstream.on('error', () => { if (!socket.destroyed) answer('502 Bad Gateway'); });
    socket.on('close', () => upstream.destroy());
    this.sockets.add(upstream); upstream.on('close', () => this.sockets.delete(upstream));
  }
}
