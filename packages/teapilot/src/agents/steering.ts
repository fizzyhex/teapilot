/**
 * What a person adds while a request runs: a direction delivered before the instructor's next model call, or a
 * request to pause it at the next checkpoint (or to wrap up, where there are no checkpoints). Surfaces write; the
 * instructor reads. Juniors never see it: their instructor decides what reaches them.
 */
export class Steering {
  private queue: string[] = [];
  stopRequested = false;
  /** Told of each steer and stop, so a surface can confirm it was heard. */
  onChange?: () => void;

  steer(text: string): void {
    const value = text.trim().slice(0, 2000);
    if (!value) return;
    this.queue.push(value);
    this.onChange?.();
  }
  stop(): void { this.stopRequested = true; this.onChange?.(); }
  get pending(): number { return this.queue.length; }
  /** The steers not yet delivered, in order; each is delivered once. */
  drain(): string[] { return this.queue.splice(0); }
}

export const steerNotice = (texts: string[]): string => texts.map(text => `[steer] the user added: ${text}`).join('\n');
