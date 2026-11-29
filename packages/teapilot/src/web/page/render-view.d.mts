import type { Canvas, Image } from '@napi-rs/canvas';
import type { Point } from './controls.js';

export type ViewMode = 'default' | 'before_vs_after' | 'diff' | 'contact-sheet';
export type ViewPointer = Point & { from?: Point; viewport?: Point };
export interface ViewFrame { png: Buffer; label?: string; pointer?: ViewPointer }
export interface ScreenComparison {
  changed: number;
  box?: { x: number; y: number; width: number; height: number };
  resized?: { from: string; to: string };
}
export function compareScreens(before: Image, after: Image, scale?: number): ScreenComparison & { canvas?: Canvas };
export function renderView(mode: ViewMode, frames: ViewFrame[]): Promise<{ png: Buffer; changed?: number; resized?: ScreenComparison['resized'] }>;
