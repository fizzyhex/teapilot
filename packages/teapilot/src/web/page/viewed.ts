/** The local page most recently viewed under each root, so a surface can offer it to people (Discord's live preview). */
const viewed = new Map<string, { path: string; at: number }>();

export function noteViewed(root: string, path: string): void {
  viewed.delete(root); viewed.set(root, { path, at: Date.now() });
  while (viewed.size > 500) viewed.delete(viewed.keys().next().value!);
}
/** The page last viewed under `root`, if any, and when. */
export const lastViewed = (root: string): { path: string; at: number } | undefined => viewed.get(root);
