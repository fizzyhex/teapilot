import WebSocket from 'ws';

type Listener = (params: Record<string, unknown>, sessionId?: string) => void;

export class CdpTimeout extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Chrome did not answer ${method} within ${timeoutMs / 1000}s`);
  }
}

/** The Chrome DevTools protocol over one browser connection, with flattened target sessions. */
export class Cdp {
  private next = 0;
  private readonly pending = new Map<number, (error?: Error, value?: unknown) => void>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private closed = false;

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', raw => {
      let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.id !== undefined) this.pending.get(message.id)?.(
        message.error ? new Error(message.error.message ?? 'protocol error') : undefined, message.result ?? {},
      );
      else if (message.method) for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {}, message.sessionId);
    });
    socket.on('close', () => this.fail(new Error('The browser closed')));
    socket.on('error', () => this.fail(new Error('The browser connection failed')));
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024, handshakeTimeout: timeoutMs });
    await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
    return new Cdp(socket);
  }

  get open(): boolean { return !this.closed; }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The browser closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.next;
    const message = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    return new Promise<T>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value as T);
      };
      const abort = () => finish(new Error('The browser command was cancelled'));
      const timer = setTimeout(() => finish(new CdpTimeout(method, timeoutMs)), timeoutMs);
      this.pending.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      this.socket.send(message, error => { if (error) finish(error); });
    });
  }

  on(method: string, listener: Listener): () => void {
    const set = this.listeners.get(method) ?? new Set<Listener>();
    set.add(listener); this.listeners.set(method, set);
    return () => set.delete(listener);
  }

  close(): void { this.fail(new Error('The browser connection was closed')); this.socket.terminate(); }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const finish of this.pending.values()) finish(error);
  }
}
