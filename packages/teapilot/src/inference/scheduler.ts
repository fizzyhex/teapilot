/**
 * One queue per model server, so requests that share it take turns instead of overlapping. A local server with one
 * slot serves one request at a time anyway; queued here, the instructor goes first, then juniors, then background
 * chatter, each in the order it asked. A reply already being generated is never interrupted.
 */
export type Priority = 0 | 1 | 2;
interface Waiter { priority: Priority; order: number; start: () => void }

export class ModelGate {
  private running = 0;
  private queue: Waiter[] = [];
  private order = 0;
  constructor(readonly concurrency: number) {}

  get waiting(): number { return this.queue.length; }
  get idle(): boolean { return !this.running && !this.queue.length; }

  /** Resolves with a release once this request may go; a queued request whose signal aborts leaves the queue. */
  acquire(priority: Priority, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      let released = false;
      const release = () => { if (released) return; released = true; this.running--; this.next(); };
      const waiter: Waiter = { priority, order: this.order++, start: () => { signal?.removeEventListener('abort', abort); this.running++; resolve(release); } };
      const abort = () => { this.queue = this.queue.filter(item => item !== waiter); reject(signal!.reason ?? new DOMException('Aborted', 'AbortError')); };
      signal?.addEventListener('abort', abort, { once: true });
      this.queue.push(waiter);
      this.queue.sort((a, b) => a.priority - b.priority || a.order - b.order);
      this.next();
    });
  }
  private next(): void {
    while (this.running < this.concurrency && this.queue.length) this.queue.shift()!.start();
  }
}

const gates = new Map<string, ModelGate>();
/** The queue for one model on one server, sized by the model's `concurrency`. */
export function gateFor(model: { baseUrl: string; id: string; concurrency?: number }): ModelGate {
  const key = `${model.baseUrl}\n${model.id}`;
  const concurrency = Math.max(1, model.concurrency ?? 1);
  let gate = gates.get(key);
  // A changed setting takes effect once nothing is running or waiting on the old queue.
  if (!gate || (gate.concurrency !== concurrency && gate.idle)) gates.set(key, gate = new ModelGate(concurrency));
  return gate;
}
