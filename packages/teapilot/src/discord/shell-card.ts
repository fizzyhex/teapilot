import type { ShellJob } from '../execution/jobs.js';
import { escapeMarkdown, type CardReply } from './render.js';

type Action = 'output' | 'stop';
export const shellCardPrefix = 'teapilot-shell:';
export interface ShellCard {
  embed: { title: string; description: string; color: number; footer: { text: string } };
  running: boolean;
  press(action: Action, userId: string): CardReply;
}

export const shellCardPayload = (card: ShellCard) => ({
  embeds: [card.embed],
  components: [{ type: 1 as const, components: [
    { type: 2 as const, style: 2 as const, label: 'View output', custom_id: `${shellCardPrefix}output` },
    ...card.running ? [{ type: 2 as const, style: 4 as const, label: 'Stop command', custom_id: `${shellCardPrefix}stop` }] : [],
  ] }],
});

const status = {
  running: { title: 'running in the background', color: 0x5865f2 },
  stopping: { title: 'stopping shell command', color: 0xfee75c },
  finished: { title: 'shell command finished', color: 0x57f287 },
  failed: { title: 'shell command failed', color: 0xed4245 },
  stopped: { title: 'shell command stopped', color: 0x747f8d },
};
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const clean = (text: string) => text.replace(ansi, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

export function shellCard(job: ShellJob, allowed: (userId: string) => boolean, redact: (text: string) => string): ShellCard {
  const elapsed = Math.max(0, Math.round(((job.ended ?? Date.now()) - job.started) / 1000));
  const duration = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
  const command = escapeMarkdown(clean(redact(job.command)).replace(/\s+/g, ' ').slice(0, 180));
  return {
    embed: {
      ...status[job.status],
      description: [command, job.reason && `-# ${job.reason}`].filter(Boolean).join('\n') || 'shell command',
      footer: { text: `shell · ${job.id} · ${duration}` },
    },
    running: job.status === 'running',
    press(action, userId) {
      if (!allowed(userId)) return { text: 'only the person who started this command, or an operator, can manage it.' };
      if (!job.available) return { text: 'this shell job is no longer available.' };
      if (action === 'stop') return { text: job.stop() ? 'stopping the shell command…' : `this command is ${job.summary}.` };
      const { text, from } = job.output(undefined, 96 * 1024);
      const output = clean(redact(text));
      const heading = `**shell ${job.id}** · ${job.summary}`;
      if (!output.trim()) return { text: `${heading}\nno output yet.` };
      if (output.length > 1500 || from) return {
        text: `${heading}\n${from ? 'attached the latest 96 KiB.' : 'output attached.'}`,
        file: { name: `shell-${job.id}.log`, content: output },
      };
      return { text: `${heading}\n\`\`\`text\n${output.replace(/\x60(?=\x60)/g, '\x60\u200b')}\n\`\`\`` };
    },
  };
}
