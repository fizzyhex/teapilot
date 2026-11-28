export interface Steer { text: string; delivered?: () => void }

/**
 * What a person adds while a request runs: a direction delivered before the instructor's next model call, or a
 * request to pause it at the next checkpoint (or to wrap up, where there are no checkpoints). Surfaces write; the
 * instructor reads. Juniors never see it: their instructor decides what reaches them.
 */
export class Steering {
  private queue: Steer[] = [];
  stopRequested = false;
  /** Told of each steer and stop, so a surface can confirm it was heard. */
  onChange?: () => void;

  steer(text: string, delivered?: () => void): void {
    const value = text.trim().slice(0, 2000);
    if (!value) return;
    this.queue.push({ text: value, delivered });
    this.onChange?.();
  }
  stop(): void { this.stopRequested = true; this.onChange?.(); }
  get pending(): number { return this.queue.length; }
  /** Take the directions for the next model call. Put them back if that call cannot run. */
  drain(): Steer[] { return this.queue.splice(0); }
  restore(steers: Steer[]): void { this.queue.unshift(...steers); }
}

export const steerNotice = (texts: string[]): string => texts.map(text => `[steer] the user added: ${text}`).join('\n');
