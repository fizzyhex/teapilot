import { canvasLibrary, encode } from '../../discord/images.js';

/** How two screenshots differ: the share of pixels that changed, where, and a picture marking them. */
export interface ScreenDiff {
  /** Changed pixels as a share of all of them, 0 to 1. */
  changed: number;
  /** The smallest box holding every changed pixel, in CSS pixels. */
  box?: { x: number; y: number; width: number; height: number };
  /** The new screenshot greyed out, with changed pixels in red; only when something changed. */
  image?: Buffer;
  /** Set instead of the rest when the two are different sizes. */
  resized?: { from: string; to: string };
}

/** A pixel counts as changed when its colour moved by more than this, summed over red, green and blue. */
const tolerance = 48;

/** Compares two PNG screenshots taken at the same scale; `scale` turns image pixels back into CSS pixels. */
export async function diffScreens(before: Buffer, after: Buffer, scale = 1): Promise<ScreenDiff> {
  const { createCanvas, loadImage } = await canvasLibrary();
  const [old, now] = await Promise.all([loadImage(before), loadImage(after)]);
  if (old.width !== now.width || old.height !== now.height) {
    const size = (image: { width: number; height: number }) => `${Math.round(image.width / scale)}×${Math.round(image.height / scale)}`;
    return { changed: 1, resized: { from: size(old), to: size(now) } };
  }
  const { width, height } = now;
  const pixels = (image: typeof now) => {
    const canvas = createCanvas(width, height), context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return { canvas, context, data: context.getImageData(0, 0, width, height) };
  };
  const a = pixels(old).data.data, current = pixels(now);
  const b = current.data.data;
  let count = 0, left = width, top = height, right = -1, bottom = -1;
  const marks = new Uint8Array(width * height);
  for (let index = 0, pixel = 0; index < b.length; index += 4, pixel++) {
    if (Math.abs(a[index]! - b[index]!) + Math.abs(a[index + 1]! - b[index + 1]!) + Math.abs(a[index + 2]! - b[index + 2]!) <= tolerance) continue;
    count++; marks[pixel] = 1;
    const x = pixel % width, y = (pixel - x) / width;
    if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
  }
  if (!count) return { changed: 0 };
  // Grey the new screenshot so the red marks stand out.
  for (let index = 0, pixel = 0; index < b.length; index += 4, pixel++) {
    if (marks[pixel]) { b[index] = 230; b[index + 1] = 30; b[index + 2] = 60; b[index + 3] = 255; continue; }
    const grey = Math.round((b[index]! * 0.3 + b[index + 1]! * 0.59 + b[index + 2]! * 0.11) * 0.35 + 255 * 0.65);
    b[index] = b[index + 1] = b[index + 2] = grey;
  }
  current.context.putImageData(current.data, 0, 0);
  const css = (value: number) => Math.round(value / scale);
  return {
    changed: count / (width * height),
    box: { x: css(left), y: css(top), width: css(right - left + 1), height: css(bottom - top + 1) },
    image: await encode(current.canvas, 'png'),
  };
}
