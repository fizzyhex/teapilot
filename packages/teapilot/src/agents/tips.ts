/**
 * Tips: a line of guidance appended to the tool result that called for it (run.ts, afterToolCall), rather than
 * advice in the instructions every request pays for. A tip is given only while its text is not already in what the
 * model was sent, so it shows once per context and comes back once a compaction (or history trimming) drops it.
 * Each one given is a `tip` telemetry event, which the terminal and Discord show as `💡 name`.
 */
import type { Message } from '@earendil-works/pi-ai';

/** The tool call a tip may answer, with what the host knows around it. */
export interface TipCall {
  tool: string;
  path?: string;
  /** What the call wrote: a write's content, or an edit's replacement text. */
  content?: string;
  /** A shell call's command. */
  command?: string;
  succeeded: boolean;
  /** The path is in the session's scratchpad. */
  scratch: boolean;
  /** The tools the model has right now. */
  tools: ReadonlySet<string>;
  /** The context is close to being compacted. */
  pressure: boolean;
  /** The files are in a workspace that is a git repository (workspace/git.ts). */
  repository?: boolean;
  page?: PageTipActivity;
}
export interface Tip { name: string; content: string; when: (call: TipCall) => boolean }

interface PageTipActivity {
  lookStreak: number;
  lookedAround: boolean;
  submissions: number;
  submitted: boolean;
}

const repeatedPageActions = 3;
export const emptyPageTipActivity: Readonly<PageTipActivity> = { lookStreak: 0, lookedAround: false, submissions: 0, submitted: false };

export function nextPageTipActivity(previous: PageTipActivity, tool: string, args: { script?: unknown; save?: unknown }, succeeded: boolean, pointerLocked = false): PageTipActivity {
  if (tool === 'page_view') return emptyPageTipActivity;
  if (tool === 'bash') return { ...previous, lookStreak: 0, submitted: false };
  if (tool !== 'page_act') return previous;
  const script = succeeded && typeof args.script === 'string' ? args.script : '';
  const lookStreak = pointerLocked && !args.save && /\b(?:moveBy|look)\s*\(/.test(script) ? previous.lookStreak + 1 : 0;
  const submitted = /\b(?:type|fill)\s*\(/.test(script) && /\bpress\s*\(\s*(['"`])(?:enter|return)\1/i.test(script);
  return {
    lookStreak,
    lookedAround: previous.lookedAround || lookStreak >= repeatedPageActions,
    submissions: previous.submissions + Number(submitted),
    submitted,
  };
}

const extension = (path: string | undefined) => /\.([a-z0-9]+)$/i.exec(path ?? '')?.[1]?.toLowerCase();
const changes = (call: TipCall) => call.succeeded && (call.tool === 'write' || call.tool === 'edit');
const canScriptLocally = (call: TipCall) => call.tools.has('bash') && call.tools.has('write');
const images = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
/** A shell call that runs Blender (blender, blender.exe, or a quoted path ending in either). */
const runsBlender = (call: TipCall) => call.tool === 'bash' && call.succeeded && /(^|[\s/\\"'])blender(\.exe)?["']?(\s|$)/i.test(call.command ?? '');

/** In priority order: a call gets the first tip that fits and has not been given. */
export const TIPS: readonly Tip[] = [
  {
    name: 'useJavascript', content: 'discord is not available through python - request `discord.play` and use js `@teapilot/discord-play`',
    when: call => changes(call) && extension(call.path) === 'py' && /^\s*(import|from)\s+discord\b/m.test(call.content ?? '')
      && (call.tools.has('request_capabilities') || [...call.tools].some(tool => tool.startsWith('play_'))),
  },
  {
    name: 'checkPage', content: '`page_view` shows the page in a real browser, with its errors; `page_act` runs js in it with real input. look before saying it works.',
    when: call => changes(call) && ['html', 'htm', 'css'].includes(extension(call.path) ?? '') && call.tools.has('page_view'),
  },
  {
    name: 'checkPageViews', content: 'save small steps with `page_act.save` and script a cue check or contact sheet. use a fixed landmark or place a temporary marker and remove it afterward.',
    when: call => call.tool === 'page_act' && call.succeeded && (call.page?.lookStreak ?? 0) >= repeatedPageActions && canScriptLocally(call),
  },
  {
    name: 'checkPageSubmissions', content: 'script repeated inputs and check the app’s reply or state after each submission. batch once one works and stop on unexpected feedback.',
    when: call => call.tool === 'page_act' && call.succeeded && call.page?.submitted === true
      && call.page.submissions >= repeatedPageActions && call.tools.has('write'),
  },
  {
    name: 'previewPageChanges', content: 'if the layout is hard to inspect, generate a small offline preview and live commands from the same plan, then check the preview before applying and verify the live result.',
    when: call => call.tool === 'page_act' && call.succeeded && call.page?.submitted === true
      && call.page.lookedAround && canScriptLocally(call),
  },
  {
    name: 'checkModel', content: 'blender is z-up. models get missed from one angle: render small labelled views (front, side, back, top, below) into one contact sheet and read it before calling the work done.',
    when: runsBlender,
  },
  {
    name: 'aimCamera', content: 'aim a camera at its subject (a `TRACK_TO` constraint on an empty) rather than guessing rotation angles.',
    when: call => changes(call) && extension(call.path) === 'py' && /\bcam\w*\.rotation_euler\b/i.test(call.content ?? ''),
  },
  {
    name: 'readImage', content: '`read` opens a local image directly; `page_view` is for web pages.',
    when: call => call.tool === 'page_view' && call.succeeded && images.includes(extension(call.path) ?? '') && !/^https?:/i.test(call.path ?? '') && call.tools.has('read'),
  },
  { name: 'takeNotes', content: 'context is nearly full: keep only unresolved steps and source-backed findings in `task_state`; retrieve older evidence by ID rather than replaying transcripts.', when: call => call.pressure && call.tools.has('task_state') },
  { name: 'takeNotes', content: 'your context window is nearly full: maintain a brief `markdown` document for yourself to keep track of tasks, blockers and further work.', when: call => call.pressure && !call.tools.has('task_state') && call.tools.has('write') },
];

export const tipText = (tip: Tip) => `[tip] ${tip.content}`;

/** The first tip that fits the call and whose text `shown` has not seen. */
export function pickTip(call: TipCall, shown: (text: string) => boolean, tips: readonly Tip[] = TIPS): Tip | undefined {
  return tips.find(tip => !shown(tipText(tip)) && tip.when(call));
}

/** Tip texts already in `messages`, as tool result parts. */
export function shownTips(messages: readonly unknown[]): Set<string> {
  const texts = new Set(TIPS.map(tipText));
  const found = new Set<string>();
  for (const message of messages as Message[]) {
    if (message?.role !== 'toolResult') continue;
    for (const part of message.content) if (part.type === 'text' && texts.has(part.text)) found.add(part.text);
  }
  return found;
}
