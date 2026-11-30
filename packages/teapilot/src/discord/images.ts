import { extname } from 'node:path';

type Canvas = typeof import('@napi-rs/canvas');
let loaded: Promise<Canvas> | undefined;
/** Generic CSS families, which the canvas library otherwise draws in one fallback face, mapped to fonts that exist here. */
const generic: Record<string, string[]> = {
  serif: ['Times New Roman', 'Georgia', 'Cambria', 'DejaVu Serif', 'Liberation Serif', 'Noto Serif', 'Times'],
  'sans-serif': ['Arial', 'Segoe UI', 'Helvetica', 'DejaVu Sans', 'Liberation Sans', 'Noto Sans'],
  monospace: ['Consolas', 'Courier New', 'DejaVu Sans Mono', 'Liberation Mono', 'Noto Sans Mono', 'Menlo'],
  cursive: ['Segoe Script', 'Comic Sans MS', 'URW Chancery L'],
  'system-ui': ['Segoe UI', 'Arial', 'DejaVu Sans', 'Noto Sans'],
};
/** The native canvas library, loaded on first use so only Discord work that touches images pays for it. */
export function canvasLibrary(): Promise<Canvas> {
  return loaded ??= import('@napi-rs/canvas').then(library => {
    const families = new Set(library.GlobalFonts.families.map(entry => entry.family));
    for (const [alias, fonts] of Object.entries(generic)) {
      const font = fonts.find(name => families.has(name));
      if (font) library.GlobalFonts.setAlias(font, alias);
    }
    return library;
  });
}

const signatures: Array<[string, (data: Buffer) => boolean]> = [
  ['image/png', data => data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/jpeg', data => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff],
  ['image/gif', data => data.subarray(0, 4).toString('latin1') === 'GIF8'],
  ['image/webp', data => data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP'],
  ['image/bmp', data => data.subarray(0, 2).toString('latin1') === 'BM'],
];
/** The type of a PNG, JPEG, GIF or WebP, from the first bytes of a file: the formats a vision model's tools read. */
export function sniffImage(head: Buffer): string | undefined {
  return signatures.find(([type, test]) => type !== 'image/bmp' && test(head))?.[0];
}

const gifColorTableBytes = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;

/** Counts GIF image blocks without scanning the compressed pixels or extension payloads for markers. */
function gifFrames(data: Buffer): number {
  if (data.length < 13) return 0;
  let offset = 13 + gifColorTableBytes(data[10]!);
  let frames = 0;
  while (offset < data.length) {
    const block = data[offset++];
    if (block === 0x3b) return frames;
    if (block === 0x2c && offset + 9 < data.length) {
      offset += 9 + gifColorTableBytes(data[offset + 8]!) + 1; // Descriptor, local color table, LZW code size.
      frames++;
    } else if (block === 0x21) {
      offset++; // Extension label.
    } else {
      return 0;
    }
    while (offset < data.length) {
      const size = data[offset++]!;
      if (!size) break;
      offset += size;
    }
  }
  return 0;
}

/** Counts top-level WebP animation frames, including RIFF padding when advancing past each chunk. */
function webpFrames(data: Buffer): number {
  const end = 8 + data.readUInt32LE(4);
  if (end > data.length || end < 12) return 0;
  let offset = 12;
  let frames = 0;
  while (offset + 8 <= end) {
    const size = data.readUInt32LE(offset + 4);
    if (size >= 16 && data.toString('ascii', offset, offset + 4) === 'ANMF') frames++;
    offset += 8 + size + (size % 2);
  }
  return offset === end ? frames : 0;
}

/** Frame count from the original file, before the model's preview is resized or converted. */
export function imageAnimation(data: Buffer): { format: 'gif' | 'webp'; frames: number } | undefined {
  const type = sniffImage(data);
  if (type !== 'image/gif' && type !== 'image/webp') return undefined;
  const format = type === 'image/gif' ? 'gif' : 'webp';
  const frames = format === 'gif' ? gifFrames(data) : webpFrames(data);
  return frames > 1 ? { format, frames } : undefined;
}

/** An image's type and size, read from its bytes; undefined for anything that is not a readable image. */
export async function imageInfo(data: Buffer): Promise<{ type: string; width: number; height: number } | undefined> {
  const type = signatures.find(([, test]) => test(data))?.[0];
  if (!type) return undefined;
  try {
    const image = await (await canvasLibrary()).loadImage(data);
    return { type, width: image.width, height: image.height };
  } catch { return undefined; }
}

export type ImageFormat = 'png' | 'jpeg' | 'webp';
/** The format a file name asks for, by extension. */
export function formatOf(name: string): ImageFormat | undefined {
  const extension = extname(name).toLowerCase();
  return extension === '.png' ? 'png' : extension === '.jpg' || extension === '.jpeg' ? 'jpeg' : extension === '.webp' ? 'webp' : undefined;
}
/** Quality as a percentage from 0–1 or 0–100, as models write it either way. */
export function percent(quality: number | undefined, fallback: number): number {
  if (quality === undefined || !Number.isFinite(quality)) return fallback;
  return Math.round(Math.min(100, Math.max(1, quality <= 1 ? quality * 100 : quality)));
}

/** A picture() as the runtime shows it; render.ts checks the fields. */
export interface PictureSpec { file: string; rotate: number; flip?: 'horizontal' | 'vertical' | 'both'; filter?: string; width?: number; name: string }

/** Draws `data` rotated, flipped, filtered and scaled into the format `spec.name` names. */
export async function renderPicture(data: Buffer, spec: Omit<PictureSpec, 'file'>): Promise<Buffer> {
  const { createCanvas, loadImage } = await canvasLibrary();
  const image = await loadImage(data);
  const scale = spec.width ? spec.width / image.width : Math.min(1, 1600 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  const radians = spec.rotate * Math.PI / 180;
  const cos = Math.abs(Math.cos(radians)), sin = Math.abs(Math.sin(radians));
  // Round away float noise so quarter turns swap the sides exactly.
  const canvas = createCanvas(Math.round(width * cos + height * sin) || 1, Math.round(width * sin + height * cos) || 1);
  const context = canvas.getContext('2d');
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate(radians);
  context.scale(spec.flip === 'horizontal' || spec.flip === 'both' ? -1 : 1, spec.flip === 'vertical' || spec.flip === 'both' ? -1 : 1);
  if (spec.filter) context.filter = spec.filter;
  context.drawImage(image, -width / 2, -height / 2, width, height);
  return encode(canvas, formatOf(spec.name) ?? 'png');
}

/** Encodes a canvas; JPEG and WebP default to 90% quality. */
export async function encode(canvas: import('@napi-rs/canvas').Canvas, format: ImageFormat, quality?: number): Promise<Buffer> {
  return format === 'png' ? canvas.encode('png') : canvas.encode(format, percent(quality, 90));
}
