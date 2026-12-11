import type { CheckpointDecision } from '../agents/checkpoint.js';

/**
 * A checkpoint on Discord: a short card that continues by itself, with steer (a form), stop and private details.
 * The gateway and the simulated Discord both build it from here, so the simulator shows what Discord would.
 */
export const checkpointPrefix = 'teapilot-checkpoint:';
export const checkpointModalPrefix = 'teapilot-checkpoint-modal:';
export type CheckpointButton = 'continue' | 'steer' | 'stop' | 'details';

/** Buttons as Discord's raw component JSON: success, primary, danger, secondary. A card the work has moved past has no continue. */
export function checkpointRow(nonce: string, live = false) {
  const button = (action: CheckpointButton, style: number) => ({ type: 2, style, label: action, custom_id: `${checkpointPrefix}${nonce}:${action}` });
  return { type: 1, components: [...live ? [] : [button('continue', 3)], button('steer', 1), button('stop', 4), button('details', 2)] };
}

/** How the host wants a checkpoint asked: see CheckpointView. */
export interface CheckpointAsk { pause: boolean; fallback: 'continue' | 'stop'; later?: (decision: CheckpointDecision) => void; until?: AbortSignal; mayControl?: (actor: string) => boolean }
/** How a card is asked when nothing says otherwise: it waits, then continues. */
export const pausedCheckpoint: CheckpointAsk = { pause: true, fallback: 'continue' };

/**
 * One card's life, the same on Discord and in the simulator. A paused card waits for an answer, or its fallback; a
 * routine one answers continue at once and stays open to a late steer or stop until the next checkpoint.
 */
export function checkpointSession(text: string, timeoutMs: number, ask: CheckpointAsk, signal: AbortSignal, revise: (verdict: string) => void, ended: () => void) {
  const live = !ask.pause;
  let settled = false, answer: (decision: CheckpointDecision) => void = () => undefined;
  const decided = new Promise<CheckpointDecision>(resolve => { answer = resolve; });
  let timer: NodeJS.Timeout | undefined;
  const end = (verdict: string, decision: CheckpointDecision) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', quiet); ask.until?.removeEventListener('abort', quiet);
    ended();
    revise(verdict);
    answer(decision);
  };
  // Nothing more can reach the work: the request ended, or a newer checkpoint took over.
  const quiet = () => end(live ? '-# carried on' : checkpointVerdict({ action: 'continue' }), { action: 'continue' });
  const resolve = (decision: CheckpointDecision, actor?: string) => {
    if (settled || (ask.mayControl && (!actor || !ask.mayControl(actor)))) return;
    if (!live) return end(checkpointVerdict(decision, actor), decision);
    if (decision.action === 'continue') return;
    ask.later?.(decision);
    end(lateVerdict(decision, actor), { action: 'continue' });
  };
  if (live) answer({ action: 'continue' });
  else timer = setTimeout(() => end(checkpointVerdict({ action: ask.fallback }, undefined, true), { action: ask.fallback }), timeoutMs);
  signal.addEventListener('abort', quiet, { once: true });
  ask.until?.addEventListener('abort', quiet, { once: true });
  if (signal.aborted || ask.until?.aborted) queueMicrotask(quiet);
  return {
    content: live ? `${text}\n-# carrying on · steer or stop any time` : checkpointWaiting(text, timeoutMs, ask.fallback),
    live, decided, resolve,
    /** Ends the card as if the work had moved on; for a card that could not be shown. */
    close: () => quiet(),
    /** A steer form is opening: a paused card holds for it, a live one only needs to still be open. */
    steering: (actor?: string) => {
      if (settled || (ask.mayControl && (!actor || !ask.mayControl(actor)))) return false;
      if (!live) { clearTimeout(timer); timer = setTimeout(() => end(checkpointVerdict({ action: ask.fallback }, undefined, true), { action: ask.fallback }), steerHoldMs); }
      return true;
    },
  };
}

const lateVerdict = (decision: CheckpointDecision, actor?: string) => decision.action === 'steer'
  ? `-# steer sent${actor ? ` by <@${actor}>` : ''}: ${decision.text.replace(/\s+/g, ' ').slice(0, 300)}`
  : `-# pausing at the next checkpoint${actor ? `, asked by <@${actor}>` : ''}`;

export function checkpointModal(nonce: string) {
  return { custom_id: `${checkpointModalPrefix}${nonce}`, title: 'steer teapilot', components: [{ type: 1, components: [
    { type: 4, custom_id: 'steer', label: 'what should change from here?', style: 2, required: true, max_length: 2000 }] }] };
}

export const checkpointWaiting = (text: string, timeoutMs: number, fallback: 'continue' | 'stop' = 'continue') => `${text}\n-# ${fallback === 'stop' ? 'parking' : 'continuing'} in ${Math.round(timeoutMs / 1000)}s unless you ${fallback === 'stop' ? 'continue, steer' : 'steer'} or stop`;

const verdicts = { continue: 'continued', steer: 'steered', stop: 'stopped and parked' } as const;
export function checkpointVerdict(decision: CheckpointDecision, actor?: string, unanswered = false): string {
  return `-# ${verdicts[decision.action]}${actor ? ` by <@${actor}>` : unanswered ? ' (no answer)' : ''}${decision.action === 'steer' ? `: ${decision.text.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`;
}

/** Details are private and stay inside one message. */
export const checkpointDetailsText = (details: string, limit: number) => `\`\`\`\n${details.slice(0, limit - 8)}\n\`\`\``;

/** How long a card waits before the work continues by itself. */
export const checkpointWaitMs = 200_000;

/** Writing a direction takes longer than the card waits: steering holds it, though never for more than this. */
export const steerHoldMs = 5 * 60_000;
