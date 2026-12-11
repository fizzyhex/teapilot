import { isStrataModelId, strataModelId, type ReasoningProtocol } from '../config.js';
import { RuntimeError, type RuntimeDriver } from './types.js';

const label = 'Strata (Qwen4 35B A3B GSQ-RCO IQ3_XXS)';
const defaultUrl = 'http://127.0.0.1:18451/v1';

interface ModelRow {
  id: string;
  limit?: { context?: number; output?: number };
  architecture?: { input_modalities?: string[] };
}
interface Props {
  default_generation_settings?: { n_ctx?: number };
  total_slots?: number;
  modalities?: { vision?: boolean };
}

export function strataDriver(baseUrl = defaultUrl, key?: string, requestedId = strataModelId, contextTokens?: number): RuntimeDriver {
  baseUrl = baseUrl.replace(/\/$/, '');
  async function get<T>(url: string, signal: AbortSignal): Promise<T | undefined> {
    try {
      const response = await fetch(url, {
        headers: key ? { Authorization: `Bearer ${key}` } : {}, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      });
      if (response.ok) return await response.json() as T;
      await response.body?.cancel();
    } catch { signal.throwIfAborted(); }
  }
  async function find(signal: AbortSignal): Promise<ModelRow | undefined> {
    const listing = await get<{ data?: ModelRow[] }>(`${baseUrl}/models`, signal);
    if (!Array.isArray(listing?.data)) return undefined;
    return listing.data.find(row => row?.id === requestedId)
      ?? listing.data.find(row => typeof row?.id === 'string' && isStrataModelId(row.id));
  }
  const unavailable = `start Strata with the Qwen4 GSQ-RCO IQ3_XXS model at ${baseUrl}`;
  return {
    id: 'strata', label, ownership: 'unmanaged',
    async suitability(signal) {
      const model = await find(signal);
      return model ? { suitable: true, summary: `connects to ${model.id} at ${baseUrl}` }
        : { suitable: false, kind: 'not-ready', reason: unavailable };
    },
    async inspect(signal) { return { ownership: 'unmanaged', baseUrl, ready: Boolean(await find(signal)) }; },
    async ensure({ signal }) {
      if (!await find(signal)) throw new RuntimeError('not-ready', unavailable);
    },
    async provision({ signal }) {
      const row = await find(signal);
      if (!row) throw new RuntimeError('model-missing', unavailable);
      const propsUrl = new URL(`${baseUrl.replace(/\/v1$/, '')}/props`);
      propsUrl.searchParams.set('model', row.id);
      const props = await get<Props>(propsUrl.href, signal);
      const runningContext = props?.default_generation_settings?.n_ctx ?? row.limit?.context ?? contextTokens;
      if (runningContext === undefined || !Number.isInteger(runningContext) || runningContext < 4096) {
        throw new RuntimeError('api', 'Strata did not report a usable context window');
      }
      const context = Math.min(runningContext, contextTokens ?? Infinity, 2_000_000);
      const reasoning: ReasoningProtocol = {
        type: 'chat_template_kwargs',
        values: {
          off: { enable_thinking: false },
          low: { enable_thinking: true, reasoning_effort: 'low' },
          high: { enable_thinking: true, reasoning_effort: 'high' },
          xhigh: { enable_thinking: true, reasoning_effort: 'xhigh' },
        },
      };
      return [{
        roles: ['fast', 'capable'], source: row.id, apiKeyEnv: 'STRATA_API_KEY', apiKey: key || null,
        model: {
          id: row.id, provider: 'strata', baseUrl, contextTokens: context,
          maxOutputTokens: Math.min(16384, Math.floor(context / 4), row.limit?.output ?? Infinity),
          vision: props?.modalities?.vision ?? row.architecture?.input_modalities?.includes('image') ?? false,
          toolCalling: true, supportsUsage: true, supportsDeveloperRole: false, compatibility: false,
          concurrency: Math.min(64, props?.total_slots || 1), temperature: undefined, reasoning,
        },
      }];
    },
  };
}
