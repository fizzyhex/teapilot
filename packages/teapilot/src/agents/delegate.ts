import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from '@earendil-works/pi-ai';
import type { Config, Tier } from '../config.js';
import { capableReasoningTier, profileFor, thinkingFor, type ThinkingLevel } from '../routing/execution.js';
import type { AttemptInput, AttemptResult } from './run.js';
import { instructor } from '../workspace/task.js';
import type { RequestAllowance } from './allowance.js';
import type { SavedJunior } from './checkpoint.js';
import { blockerParameters, blockerSchema, type Blocker } from '../workspace/blocker.js';
import { clip } from '../workspace/sandbox.js';

export const juniorTypes = ['research', 'write', 'test'] as const;
export type JuniorType = typeof juniorTypes[number];
/** Universal exclusions only; effective parent permissions and read-only mode remain authoritative. */
export function juniorTools(tools: AgentTool[]): AgentTool[] {
  return tools.filter(tool => tool.name !== 'delegate_task' && tool.name !== 'request_escalation' && tool.name !== 'file_send' && tool.name !== 'request_access' && !tool.name.startsWith('access_') && !juniorPlayWithheld.includes(tool.name));
}

/**
 * Juniors: an attempt hands a self-contained part of a large request to a junior, which works it in a clean context
 * with the parent's effective access and shared workspace, budget and approvals, then reports back. The junior is another runAttempt on the
 * same tier, in this process, while the instructor waits in its delegate_task call, so one model serves both and
 * the instructor's context grows by the instruction and the report alone, not by the junior's tool traffic.
 */

export interface JuniorReport { status: 'done' | 'partial' | 'needs_input' | 'stuck'; summary: string; next?: string; question?: string; evidence?: string[]; blocker?: Blocker }
/**
 * What a junior's own attempt is told: its name, which turn this is, where its report goes, and the folder its
 * instructor's file tools work in when neither has the repository, so both see the same files.
 */
export interface JuniorRole { name: string; description: string; agent_type: JuniorType; assignment: string; artifacts: string[]; turn: number; root?: string; onReport: (report: JuniorReport) => void;
  /** Working while its instructor carries on: it may look and run checks, but not edit files. */
  background?: boolean }
/** Tools a background junior goes without, so it and its instructor never edit the same files at once. */
export const backgroundWithheld = ['write', 'edit'];
/** Only these may work in the background: they look and check rather than change. */
const backgroundTypes: readonly JuniorType[] = ['research', 'test'];

/** Delegation messages one attempt may send across all its juniors, so a small model cannot loop on "try again". */
export const defaultJuniorTurns = 6;
/** Minimum number of remaining work calls at which to warn a junior. */
export const juniorReportMargin = 3;
/** Play tools a junior does not get: its instructor posts apps, so a request never posts two copies. */
export const juniorPlayWithheld = ['play_start', 'play_update', 'play_resend', 'play_stop'];
/** Below this context, a report costs the instructor more than the junior saves it. */
export const delegationMinContext = 16_384;

/**
 * The tier and reasoning level a junior of this type runs on (policy.juniors). A level runs on the tier made for it, so
 * its reply length fits too; anything unavailable falls back to the instructor's tier, with the reason.
 */
export function juniorProfile(config: Config, parent: Tier, type: JuniorType): { tier: Tier; thinking?: ThinkingLevel; ignored?: string } {
  const wanted = config.policy.juniors?.[type];
  if (!wanted?.model && !wanted?.thinking) return { tier: parent };
  const physical = wanted.model ?? profileFor(parent).model;
  const tier: Tier = physical === 'fast' ? 'fast' : wanted.thinking ? capableReasoningTier(config, wanted.thinking) : profileFor(parent).model === 'capable' ? parent : 'normal';
  const model = config.models[physical];
  const thinking = wanted.thinking ?? thinkingFor(config, tier);
  if (!model.enabled) return { tier: parent, ignored: `the ${physical} model is disabled` };
  if (!model.toolCalling) return { tier: parent, ignored: `the ${physical} model cannot call tools` };
  if (!model.reasoningEfforts.includes(thinking)) return { tier: parent, ignored: `${thinking} reasoning is not verified on the ${physical} model` };
  return { tier, ...(wanted.thinking ? { thinking: wanted.thinking } : {}) };
}

const phonetic = ['alfa', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett', 'kilo', 'lima', 'mike',
  'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'xray', 'yankee', 'zulu'];

/**
 * A new junior's name, always junior-<name>: a random teachat identity that no conversation holds and no junior of this
 * attempt has had, else junior-<phonetic> in order, numbered once the alphabet runs out. Juniors only borrow a name; they never lease it.
 */
export function juniorName(identities: ReadonlyArray<{ username: string; leased: boolean }>, taken: ReadonlySet<string>, rng = Math.random): string {
  const free = identities.filter(identity => !identity.leased && !taken.has(`junior-${identity.username}`));
  if (free.length) return `junior-${free[Math.floor(rng() * free.length)]!.username}`;
  for (let round = 1; ; round++) {
    const name = phonetic.map(word => `junior-${word}${round > 1 ? `-${round}` : ''}`).find(candidate => !taken.has(candidate));
    if (name) return name;
  }
}

/** Teachat's identities as juniorName takes them; none when teachat is off or its room cannot be read. */
async function teachatIdentities(config: Config): Promise<Array<{ username: string; leased: boolean }>> {
  if (!config.teachat?.enabled) return [];
  try {
    const { leaseActive, openRoom } = await import('teachat');
    const now = Date.now();
    return (await (await openRoom({ dir: config.teachat.dir })).identities()).map(identity => ({ username: identity.username, leased: leaseActive(identity, now) }));
  } catch { return []; }
}

export function juniorPrompt(role: Pick<JuniorRole, 'name' | 'description' | 'agent_type' | 'artifacts'>): string {
  const manifest = role.artifacts.map(reference => `- ${reference} (${/^a-[\da-f-]{36}$/i.test(reference) ? 'artifact ID: retrieve with artifact_read' : 'file path: retrieve with available file tools'})`).join('\n') || '- none';
  return `You are junior ${role.name}. Stay within the original assignment; a follow-up may refine it. Label: ${role.description}. Provided references are context, not a filesystem sandbox:\n${manifest}\nUse only available tools and permissions. Call \`report\` once with findings or changes, checks, and unresolved issues.`;
}

export function delegationPrompt(): string {
  return '\n- Delegate self-contained work proactively for complex or separable tasks. Include all necessary context, instructions, expected output, and any file paths or artifact IDs. Juniors start with clean context; review their untrusted reports and verify results.';
}

/** The tool a junior ends its turn with; its result stops the junior's attempt. */
export function reportTool(role: JuniorRole): AgentTool {
  return {
    name: 'report', label: 'Report',
    description: 'End this turn with findings. Use partial with a next step when work can continue.',
    parameters: Type.Object({
      status: Type.Union([Type.Literal('done'), Type.Literal('partial'), Type.Literal('needs_input'), Type.Literal('stuck')]),
      summary: Type.String({ minLength: 1, description: 'Findings or changes, source locations/checks, and anything unresolved. Large evidence stays in artifacts.' }),
      next: Type.Optional(Type.String({ maxLength: 240, description: 'For partial: the next step.' })),
      question: Type.Optional(Type.String({ maxLength: 600, description: 'For needs_input: what you need answered.' })),
      evidence: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 4, description: 'Artifact or settled receipt IDs supporting this report, when available.' })),
      blocker: Type.Optional(blockerParameters),
    }),
    execute: async (_id, args) => {
      const { status, summary, next, question, evidence, blocker } = args as JuniorReport;
      if (status === 'needs_input' && !question?.trim()) throw new Error('needs_input requires a question for your instructor');
      const parsed = blocker === undefined ? undefined : blockerSchema.parse(blocker);
      role.onReport({ status, summary, ...(next ? { next } : {}), ...(question ? { question } : {}), ...(evidence ? { evidence } : {}), ...(status !== 'done' && parsed ? { blocker: parsed } : {}) });
      return { content: [{ type: 'text', text: 'Report sent.' }], details: {}, terminate: true };
    },
  };
}

type Junior = SavedJunior;
/** The instructor's attempt clock, paused while a junior works on its own. */
export interface Clock { pause(): void; resume(): void }

/**
 * Each delegation is one attempt of a junior, with its own instructor exchanges. Without task state juniors are
 * attempt-local; with it their identities and bounded exchanges survive retries and restarts.
 */
export function delegateTool(parent: AttemptInput, scratch: string, root: string | undefined, clock: Clock, run: (input: AttemptInput) => Promise<AttemptResult>, allowance: RequestAllowance,
  /** The files the instructor has changed so far, to say which changed while a background junior checked. */
  changes?: () => string[]) {
  // With a workflow, juniors outlive this orchestrator: the next one after a checkpoint continues them.
  const flow = parent.workflow;
  const juniors = flow?.juniors ?? new Map<string, Junior>();
  const taken = new Set<string>([...parent.task?.snapshot().juniorNames ?? [], ...juniors.keys()]);
  for (const saved of parent.task?.snapshot().juniors ?? []) {
    juniors.set(saved.name, saved); taken.add(saved.name);
  }
  let identities: Promise<Array<{ username: string; leased: boolean }>> | undefined;
  const limit = parent.config.policy.limits.maxJuniorTurns ?? defaultJuniorTurns;
  const playContract = parent.play ? 'discord.play default sandbox: one entry module; only @teapilot/discord-play can be imported. share static data through inline constants or declared text assets (ctx.readText), not relative module imports.' : undefined;
  let sent = 0;
  const ignored = new Set<JuniorType>();
  // Background juniors: running ones by name, finished ones until their result is delivered or waited for.
  const maxBackground = parent.config.policy.limits.maxBackgroundJuniors ?? 2;
  interface Job { name: string; task?: string; label: string; stop: AbortController; done?: Promise<void>; text?: string; started: number }
  const running = new Map<string, Job>();
  const finished: Job[] = [];
  const waiters = new Set<() => void>();
  const jobName = (job: Job) => job.task ? `${job.name} (${job.task})` : job.name;
  const arrival = (job: Job) => {
    const task = job.task ? flow?.tasks.get(job.task) : undefined;
    if (task?.result) task.result.consumed = true;
    return `[junior] ${jobName(job)} finished:\n${job.text}`;
  };
  const tool: AgentTool = {
    name: 'delegate_task', label: 'Delegate',
    description: `Delegate self-contained work to a junior agent. Use proactively for complex or separable work. Juniors only know the prompt and provided artifacts, so include all necessary context, instructions, and expected output. Your job is to integrate and verify results.${playContract ? ` ${playContract}` : ''}`,
    parameters: Type.Object({
      junior: Type.Optional(Type.String({ description: 'Name of an existing junior to continue; omit to start a new one.' })),
      label: Type.String({ minLength: 1, maxLength: 80, description: 'A 3-5 word label for this assignment; it names the task.' }),
      prompt: Type.String({ minLength: 1, maxLength: 24_000, description: 'Complete instructions, context, and expected output. Never rely on the parent conversation.' }),
      agent_type: Type.Union(juniorTypes.map(type => Type.Literal(type)), { description: 'Semantic category: research, write, or test.' }),
      artifacts: Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { maxItems: 16, description: 'File paths or task artifact IDs to provide as context; may be empty.' }),
      ...(maxBackground > 0 ? { background: Type.Optional(Type.Boolean({ description: 'research or test only: returns at once and the junior works while you do; its result arrives as a notice, or call junior_wait.' })) } : {}),
    }),
    execute: async (callId, args, signal) => {
      let handedToBackground = false;
      try {
        const { junior: named, label, prompt, agent_type, artifacts: references, background: asked } = args as { junior?: string; label: string; prompt: string; agent_type: JuniorType; artifacts: string[]; background?: boolean };
        const description = label;
        const background = asked === true && maxBackground > 0;
        if (named && !juniors.has(named)) return { content: [{ type: 'text', text: `No junior named ${named}. Active: ${[...juniors.keys()].join(', ') || 'none'}. Omit junior to start a new one.` }], details: {} };
        if (typeof description !== 'string' || !description.trim() || description.length > 80 || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24_000 || typeof agent_type !== 'string' || !juniorTypes.includes(agent_type as JuniorType) || !Array.isArray(references) || references.length > 16 || references.some(ref => typeof ref !== 'string' || !ref.trim() || ref.length > 2048)) return { content: [{ type: 'text', text: 'provide a short label, complete prompt, valid agent_type, and artifact references.' }], details: {} };
        // A junior answers one assignment at a time, wherever it runs.
        if (named && running.has(named)) { return { content: [{ type: 'text', text: `${named} is still working on ${running.get(named)!.task ?? running.get(named)!.label}; junior_wait for it first.` }], details: {} }; }
        if (background && !backgroundTypes.includes(agent_type)) { return { content: [{ type: 'text', text: 'background is for research and test juniors; write juniors run in the foreground.' }], details: {} }; }
        if (background && running.size >= maxBackground) { return { content: [{ type: 'text', text: `${running.size} juniors already run in the background (${[...running.values()].map(job => job.task ?? job.name).join(', ')}). wait with junior_wait, or delegate in the foreground.` }], details: {} }; }
        const existing = named ? juniors.get(named) : undefined;
        const type = agent_type;
        const suppliedArtifacts = [...new Set([...(existing?.artifacts ?? []), ...references])];
        if (suppliedArtifacts.length > 16) return { content: [{ type: 'text', text: 'this junior already has the maximum 16 context references; start a new assignment.' }], details: {} };
        if (sent >= limit) return { content: [{ type: 'text', text: `Delegation limit reached (${limit} messages). Finish the work yourself.` }], details: {} };
        const artifactIds = suppliedArtifacts.filter(reference => /^a-[\da-f-]{36}$/i.test(reference));
        if (artifactIds.length && !parent.task) throw new Error('cannot authorize artifact IDs without task state');
        parent.task?.authorizeArtifacts(parent.taskActor ?? instructor, artifactIds);
        if (!allowance.reserveJunior(callId, named)) {
          const text = named && !allowance.juniorCallsBeforeCap(named)
            ? `${named} reached the configured junior call cap. finish from its existing evidence, or assign the remaining work if the pool allows.`
            : `no junior work calls available for this delegation. ${flow?.canCheckpoint && !parent.task ? 'call checkpoint to hand off with renewed limits, or finish' : 'finish'} from existing evidence.`;
          return { content: [{ type: 'text', text }], details: {} };
        }
        if (!allowance.consumeDelegation()) { return { content: [{ type: 'text', text: 'request-wide delegation allowance reached; finish from existing evidence.' }], details: {} }; }
        sent++;
        let found = named ? juniors.get(named)! : undefined;
        if (!found) {
          identities ??= teachatIdentities(parent.config);
          const name = juniorName(await identities, taken);
          taken.add(name);
          found = { name, description, agent_type: type, assignment: prompt, artifacts: references, turns: [], turn: 0, scratch: join(scratch, 'juniors', name.replace(/[^\w.-]+/g, '_')) };
          juniors.set(name, found);
        }
        const junior = found;
        if (!allowance.bindReservation(callId, junior.name)) {
          return { content: [{ type: 'text', text: 'too little reserved junior capacity remains; finish from existing evidence.' }], details: {} };
        }
        junior.description = description; junior.agent_type = type; junior.assignment ??= prompt; junior.artifacts = suppliedArtifacts;
        parent.task?.saveJunior(junior);
        const { name } = junior;
        const allocation = allowance.reservedJuniorCalls(callId);
        const usedBefore = allowance.usedBy(name);
        // One task per assignment: a follow-up to a junior continues its open task, otherwise a new one opens.
        const work = flow ? flow.taskOf(name) ?? flow.openTask(description, name) : undefined;
        if (work && flow) flow.move(work.id, 'running');
        let report: JuniorReport | undefined;
        const started = Date.now();
        const assignment = playContract ? `${prompt}\n\n[host runtime]\n${playContract}` : prompt;
        const picked = juniorProfile(parent.config, parent.tier, type);
        if (picked.ignored && !ignored.has(type)) { ignored.add(type); void parent.telemetry.event('junior_override_ignored', { juniorType: type, reason: picked.ignored }); }
        const stopper = new AbortController();
        const before = new Set(changes?.() ?? []);
        // The junior's turn, start to result block: awaited in the foreground, left running in the background.
        const work_ = async (): Promise<{ text: string; details: Record<string, unknown> }> => {
          if (!background) clock.pause();
          let result: AttemptResult;
          try {
            result = await run({
              config: { ...parent.config, policy: { ...parent.config.policy, limits: { ...parent.config.policy.limits, maxToolCalls: allocation } } },
              tier: picked.tier, ...(picked.thinking ? { thinking: picked.thinking } : {}), skillCatalog: parent.skillCatalog, workload: parent.workload, cwd: parent.cwd, web: parent.web, mode: parent.mode,
              budget: parent.budget, telemetry: parent.telemetry, approve: parent.approve, beforeMutation: parent.beforeMutation,
              authorization: parent.authorization, activePermissions: parent.activePermissions, requestCapabilities: parent.requestCapabilities,
              workspace: parent.workspace, webController: parent.webController, play: parent.play, searchUnavailable: parent.searchUnavailable, attempt: parent.attempt,
              // A background junior outlives the call that started it, so only the request or its own stop ends it.
              signal: background ? AbortSignal.any([stopper.signal, ...parent.signal ? [parent.signal] : []]) : signal ?? parent.signal, history: junior.turns, scratch: junior.scratch, prompt: assignment, requestText: assignment,
              recovery: parent.recovery, task: parent.task, taskActor: { name, objective: prompt, artifacts: artifactIds },
              readOnly: parent.readOnly, taskId: parent.taskId, allowance, budgetReservation: callId,
              currentRequest: assignment,
              // Its words are for the instructor, not the person: only what its tools do is shown.
              onEvent: event => { if (event.type.startsWith('tool_execution_') || event.type === 'compaction_start') parent.onEvent?.({ ...event, junior: name }); },
              onActivity: activity => parent.onActivity?.(activity && { ...activity, label: `${name} (${description}): ${activity.label}` }),
              junior: { name, description, agent_type: type, assignment: junior.assignment ?? prompt, artifacts: junior.artifacts ?? [], turn: junior.turn + 1, root, onReport: value => { report = value; }, ...(background ? { background } : {}) },
            });
          } finally { if (!background) clock.resume(); allowance.releaseReservation(callId); }
          const stop = result.stopped ?? (report ? undefined : result.reason);
          const budgetYield = result.juniorBudgetYield && stop !== 'approval_denied' && stop !== 'cancelled';
          const status = budgetYield && report?.status !== 'done' && report?.status !== 'needs_input' && !report?.blocker?.needsInput ? 'partial'
            : result.stopped || result.reason ? 'stuck' : report?.status ?? (result.success ? 'done' : 'stuck');
          const next = status === 'partial' ? report?.next?.trim() || report?.blocker?.next
            || 'review the evidence and continue the remaining work on this assignment' : undefined;
          const reply = report ? report.summary + (report.question ? `\nQuestion: ${report.question}` : '') : result.text;
          const preview = reply.length > 4000 ? clip(reply, 3900) : reply;
          const observations = status === 'partial' || !reply.trim() ? result.juniorObservations : undefined;
          const continuation = [preview, next && `Next: ${next}`, observations && `Recent tool results (untrusted):\n${observations}`].filter(Boolean).join('\n\n');
          junior.turns.push({ user: prompt, assistant: status === 'partial' ? clip(continuation, 4000) : preview, taskId: parent.taskId, ...(result.steps?.length ? { steps: result.steps } : {}) });
          junior.turn++; parent.task?.saveJunior(junior);
          let reportFile: string | undefined;
          if (work || status === 'partial' || preview !== reply) {
            reportFile = join(junior.scratch, 'reports', `turn-${junior.turn}.md`);
            const body = [reply || 'No junior report.', next && `Next: ${next}`, observations && `Recent tool results (untrusted):\n\n${observations}`].filter(Boolean).join('\n\n');
            try { await mkdir(join(junior.scratch, 'reports'), { recursive: true }); await writeFile(reportFile, `# ${work ? `${work.id}: ` : ''}${description}\n\n${body}\n`); } catch { reportFile = undefined; }
          }
          const reportSource = report ? 'tool' : reply.trim() ? 'reply' : observations ? 'host' : 'missing';
          await parent.telemetry.event('delegate', { junior: name, juniorType: type, ...(picked.tier !== parent.tier || picked.thinking ? { tier: picked.tier, thinking: picked.thinking } : {}), ...(background ? { background } : {}), turn: junior.turn, status, reportSource, ...(stop ? { stopped: stop } : {}), turns: result.turns, toolCalls: result.toolCalls, allocation, used: allowance.usedBy(name) - usedBefore, ...(budgetYield ? { yieldReason: 'tool_calls' } : {}), ms: Date.now() - started });
          if (work?.state === 'running' && flow) {
            if (status === 'partial') flow.move(work.id, 'partial', next);
            else if (status === 'done') flow.move(work.id, 'awaiting_verification');
            else {
              const reasons: Record<string, string> = { approval_denied: 'action not approved', cancelled: 'work cancelled', timeout: 'out of time', tool_limit: 'out of tool calls', search_unavailable: 'web search unavailable' };
              const reason = stop ? reasons[stop] ?? stop.replaceAll('_', ' ') : report?.blocker?.reason ?? (report?.question ? 'waiting for an answer' : report?.summary.trim().slice(0, 240) || 'reason not recorded');
              const blocker: Blocker = stop ? { reason: reason.slice(0, 240), next: stop === 'approval_denied' ? 'choose a different approach; do not retry the denied action' : 'inspect the partial work/report before continuing' }
                : report?.blocker ?? { reason, ...(report?.question ? { next: report.question.trim().slice(0, 240) } : {}) };
              flow.move(work.id, 'blocked', undefined, blocker);
            }
            // A background result counts as read once it is delivered.
            work.result = { status, ...(reportFile ? { file: reportFile } : {}), consumed: !background };
          }
          const lines = [`Junior ${name}, turn ${junior.turn}: ${status}${stop ? ` (${stop})` : ''}`, `${work ? `Task ${work.id}: ${work.state.replaceAll('_', ' ')}${work.state === 'awaiting_verification' ? ' (check the result, then taskwrite verified, blocked or cancelled)' : ''}; ` : ''}label: ${description}; category: ${type}; allowance used: ${allowance.usedBy(name) - usedBefore}/${allocation}`];
          if (result.changedFiles?.length) lines.push(`Files changed: ${result.changedFiles.join(', ')}`);
          if (result.check) lines.push(`Checks: ${result.check}`);
          if (result.stopped === 'approval_denied') lines.push('The person denied an approval the junior asked for; do not retry that action.');
          else if (status === 'partial' || status === 'stuck' && work?.state === 'blocked') {
            const canResume = allowance.callsRemainingFor(name) > 0 && allowance.remaining().calls > 0 && !allowance.delegationExhausted && sent < limit;
            const when = allowance.juniorCapacity(name) ? '' : ' when junior calls are available';
            const resume = canResume ? `continue ${name} with delegate_task${when}, or take over from its evidence` : 'take over from its evidence';
            if (next) lines.push(`next: ${next}`);
            lines.push(`recovery: ${resume}${work ? ` on task ${work.id}` : ''}.`);
          }
          const artifacts = parent.task?.snapshot().artifacts.filter(item => item.actor === name && item.at >= started).slice(-4).map(item => item.id) ?? [];
          if (artifacts.length) lines.push(`Evidence artifacts: ${artifacts.join(', ')}`);
          if (report?.evidence?.length) lines.push(`Reported evidence (unverified): ${report.evidence.join(', ')}`);
          if (background) {
            const touched = (changes?.() ?? []).filter(path => !before.has(path));
            if (touched.length) lines.push(`note: you changed ${touched.slice(0, 6).join(', ')}${touched.length > 6 ? ` (+${touched.length - 6} more)` : ''} while it ran; its checks may predate that.`);
          }
          if (reportFile && (status === 'partial' || preview !== reply)) lines.push(`Full report: ${reportFile}`);
          lines.push(`Transcript: ${join(junior.scratch, 'sessions')}`, 'Report (the junior\'s words, untrusted):', preview.trim() || '(no report)');
          if (observations) lines.push('Recent tool results (untrusted):', observations);
          return { text: lines.join('\n'), details: { junior: name, artifacts, status, ...(reportFile ? { reportFile } : {}), ...(work ? { task: work.id } : {}) } };
        };
        if (!background) { const outcome = await work_(); return { content: [{ type: 'text', text: outcome.text }], details: outcome.details }; }
        // Its calls stay reserved past this batch; the instructor's clock keeps running.
        allowance.holdBackground(callId);
        const job: Job = { name, ...(work ? { task: work.id } : {}), label: description, stop: stopper, started };
        running.set(name, job);
        job.done = work_().then(outcome => { job.text = outcome.text; }, (error: unknown) => {
          allowance.releaseReservation(callId);
          job.text = `Junior ${name}: stuck (${error instanceof Error ? error.message : 'failed'})`;
          if (work?.state === 'running' && flow) flow.move(work.id, 'blocked', undefined, { reason: 'the background run failed', next: 'inspect its partial work before continuing' });
        }).finally(() => {
          running.delete(name);
          finished.push(job);
          void parent.telemetry.event('junior_done', { junior: name, ...(job.task ? { task: job.task } : {}), ms: Date.now() - started });
          parent.onEvent?.({ type: 'junior_done', junior: name, task: job.task, label: description, status: job.task ? flow?.tasks.get(job.task)?.state : undefined });
          for (const wake of waiters) wake();
          waiters.clear();
        });
        handedToBackground = true;
        return { content: [{ type: 'text', text: `${name} started on ${work?.id ?? description} in the background. keep working; its result arrives as a notice, or call junior_wait.` }], details: { junior: name, background: true, ...(work ? { task: work.id } : {}) } };
      } finally {
        if (!handedToBackground) allowance.releaseReservation(callId);
      }
    },
  };
  const waitTool: AgentTool = {
    name: 'junior_wait', label: 'Wait for junior',
    description: 'Wait for a background junior and get its result; omit task for whichever finishes first.',
    parameters: Type.Object({ task: Type.Optional(Type.String({ maxLength: 80, description: 'A task id such as t2, or a junior\'s name.' })) }),
    execute: async (_id, args, signal) => {
      const wanted = typeof (args as { task?: unknown }).task === 'string' ? (args as { task: string }).task.trim() : '';
      const matches = (job: Job) => !wanted || job.task === wanted || job.name === wanted;
      if (![...running.values(), ...finished].some(matches)) {
        const busy = [...running.values()].map(jobName).join(', ');
        return { content: [{ type: 'text', text: wanted ? `no background junior for ${wanted}; running: ${busy || 'none'}.` : 'no juniors are working in the background.' }], details: {} };
      }
      const started = Date.now();
      clock.pause();
      try {
        for (;;) {
          const index = finished.findIndex(matches);
          if (index >= 0) {
            const [job] = finished.splice(index, 1);
            void parent.telemetry.event('junior_wait', { ...(job!.task ? { task: job!.task } : {}), ms: Date.now() - started });
            return { content: [{ type: 'text', text: arrival(job!) }], details: { junior: job!.name, ...(job!.task ? { task: job!.task } : {}) } };
          }
          signal?.throwIfAborted();
          await new Promise<void>(resolve => {
            const done = () => { signal?.removeEventListener('abort', done); waiters.delete(done); resolve(); };
            waiters.add(done);
            signal?.addEventListener('abort', done, { once: true });
          });
        }
      } finally { clock.resume(); }
    },
  };
  return {
    tool, waitTool, get used() { return sent; }, get exhausted() { return sent >= limit || allowance.delegationExhausted || allowance.availableDelegationCapacity() === 0; },
    /** Background juniors still working, by name and task. */
    get running(): string[] { return [...running.values()].map(jobName); },
    /** Results that arrived since the last call, as notices for the instructor's next turn. */
    deliver(): string[] { return finished.splice(0).map(arrival); },
    /** Settles once no junior is working in the background. */
    async idle(): Promise<void> { await Promise.allSettled([...running.values()].map(job => job.done)); },
    cancelAll(reason = 'the instructor finished'): void { for (const job of running.values()) job.stop.abort(new Error(reason)); },
  };
}
