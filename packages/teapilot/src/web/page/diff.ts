import { canvasLibrary, encode } from '../../discord/images.js';
import type { ScreenComparison } from './render-view.mjs';

/** The share and bounds of changed pixels, with a red overlay if anything changed. */
export interface ScreenDiff extends ScreenComparison { image?: Buffer }

export async function diffScreens(before: Buffer, after: Buffer, scale = 1): Promise<ScreenDiff> {
  const [{ loadImage }, { compareScreens }] = await Promise.all([canvasLibrary(), import('./render-view.mjs')]);
  const [old, now] = await Promise.all([loadImage(before), loadImage(after)]);
  const { canvas, ...diff } = compareScreens(old, now, scale);
  return { ...diff, ...(diff.changed && canvas ? { image: await encode(canvas, 'png') } : {}) };
}
