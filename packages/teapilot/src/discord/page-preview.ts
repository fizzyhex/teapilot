import { renderPicture } from './images.js';
import { throttle } from './render.js';

export const pagePreviewName = 'page-preview.webp';
export const encodePagePreview = (frame: Buffer): Promise<Buffer> => renderPicture(frame, { rotate: 0, name: pagePreviewName });
export type PostPagePreview = (frame: Buffer, id?: string, onPosted?: (id: string) => void) => Promise<string>;

interface PreviewCopy {
  id: Promise<string>;
  frame: Buffer;
  post?: PostPagePreview;
  updating?: boolean;
  expires: number;
}

/** The clipboard and pasted messages follow the last frame published by the same turn. */
export class SharedPagePreview {
  private frame?: Buffer;
  private source?: { channel: string; id: string };
  private readonly copies = new Map<string, PreviewCopy>();
  private finished = false;

  constructor(private readonly failed: (error: unknown) => void) {}

  publish(frame: Buffer): void {
    this.frame = frame;
    for (const [channel, copy] of this.copies) void this.update(channel, copy);
  }

  rememberSource(channel: string, id: string): void {
    this.source = { channel, id };
  }

  async paste(channel: string, post: PostPagePreview, expires = Infinity): Promise<{ id: string; alreadyPosted: boolean }> {
    if (this.source?.channel === channel) return { id: this.source.id, alreadyPosted: true };
    const existing = this.copies.get(channel);
    if (existing && Date.now() < existing.expires) return { id: await existing.id, alreadyPosted: true };
    const frame = this.frame;
    if (!frame) throw new Error('this page preview is not available yet.');
    const copy: PreviewCopy = { id: post(frame), frame, post: this.finished ? undefined : post, expires };
    this.copies.set(channel, copy);
    try {
      const id = await copy.id;
      void this.update(channel, copy);
      return { id, alreadyPosted: false };
    } catch (error) {
      if (this.copies.get(channel) === copy) this.copies.delete(channel);
      throw error;
    }
  }

  finish(): void {
    this.finished = true;
    for (const [channel, copy] of this.copies) void this.update(channel, copy);
  }

  private async update(channel: string, copy: PreviewCopy): Promise<void> {
    if (copy.updating || !copy.post) return;
    copy.updating = true;
    try {
      const id = await copy.id;
      while (this.copies.get(channel) === copy && this.frame && copy.frame !== this.frame) {
        const frame = this.frame;
        await copy.post(frame, id);
        copy.frame = frame;
      }
    } catch (error) {
      if (this.copies.get(channel) === copy) this.copies.delete(channel);
      this.failed(error);
    } finally {
      copy.updating = false;
      if (this.finished) copy.post = undefined;
    }
  }
}

/** One silent message per turn, with the newest viewport replacing its previous attachment. */
export class PagePreview {
  enabled = false;
  private frame?: Buffer;
  private postedFrame?: Buffer;
  private id?: string;
  private readonly update;
  readonly shared: SharedPagePreview;

  constructor(post: PostPagePreview, failed: (error: unknown) => void, onPost?: (id: string, shared: SharedPagePreview) => void) {
    this.shared = new SharedPagePreview(failed);
    this.update = throttle(async () => {
      const frame = this.frame;
      if (!this.enabled || !frame || this.postedFrame?.equals(frame)) return;
      try {
        const webp = await encodePagePreview(frame);
        if (!this.enabled) return;
        this.shared.publish(webp);
        this.id = await post(webp, this.id, onPost && (id => onPost(id, this.shared)));
        this.postedFrame = frame;
      } catch (error) { failed(error); }
    }, 2500);
  }

  capture(frame: Buffer): void {
    this.frame = frame;
    if (this.enabled) this.update.request();
  }

  toggle(): void {
    this.enabled = !this.enabled;
    if (this.enabled) this.update.request();
  }

  async finish(): Promise<void> {
    await this.update.flush();
    this.shared.finish();
    this.frame = this.postedFrame = undefined;
  }
}
