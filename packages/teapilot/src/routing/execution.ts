import { isInkling, isStrataQwen, type Config, type ModelConfig, type PhysicalModel, type ReasoningLevel, type Tier, type Workload } from '../config.js';

export type ThinkingLevel = ReasoningLevel;
/** How each level is requested on the wire belongs to the model's reasoning protocol. */
export interface ExecutionProfile {
  tier: Tier; model: PhysicalModel; contextTokens: number; maxOutputTokens: number; thinking: ThinkingLevel;
}
export const executionProfiles: Record<Tier, ExecutionProfile> = {
  fast: { tier: 'fast', model: 'fast', contextTokens: 8192, maxOutputTokens: 2048, thinking: 'off' },
  normal: { tier: 'normal', model: 'capable', contextTokens: 16384, maxOutputTokens: 4096, thinking: 'off' },
  // Qwen3.8's xhigh effort thinks for tens of thousands of tokens; low and medium answer the same tasks
  // in a fraction of that. Deep runs xhigh only when the policy opts in (reasoning.deepEffort).
  reasoning: { tier: 'reasoning', model: 'capable', contextTokens: 24576, maxOutputTokens: 8192, thinking: 'low' },
  deep: { tier: 'deep', model: 'capable', contextTokens: 32768, maxOutputTokens: 16384, thinking: 'medium' },
};
/** The tier that runs a reasoning level on the capable model. */
export const reasoningTier: Record<ThinkingLevel, Tier> = { off: 'normal', low: 'reasoning', medium: 'deep', high: 'deep', xhigh: 'deep' };
export const escalationOrder: Tier[] = ['fast', 'normal', 'reasoning', 'deep'];
export const inklingEffortTiers = { low: 'reasoning', medium: 'normal', high: 'deep' } as const;
export const strataEffortTiers = { off: 'fast', low: 'reasoning', high: 'normal', xhigh: 'deep' } as const;
const thinkingOrder: Tier[] = ['fast', 'reasoning', 'normal', 'deep'];
export const usesInkling = (config: Config): boolean => config.models.capable.enabled && isInkling(config.models.capable);
export const usesStrata = (config: Config): boolean => config.models.capable.enabled && isStrataQwen(config.models.capable);
export const tierOrder = (config: Config): Tier[] => usesInkling(config) || usesStrata(config) ? thinkingOrder : escalationOrder;

export function defaultThinkingTier(config: Config): Tier | undefined {
  if (usesInkling(config)) return inklingEffortTiers.medium;
  if (usesStrata(config) && config.models.capable.reasoningEfforts.includes('high')) return strataEffortTiers.high;
}

/** Capable-model tier for a probe or explicit junior effort. */
export function capableReasoningTier(config: Config, level: ThinkingLevel): Tier {
  if (usesInkling(config) && level === 'medium') return inklingEffortTiers.medium;
  if (usesStrata(config) && level === 'high') return strataEffortTiers.high;
  return reasoningTier[level];
}

export function profileFor(tier: Tier): ExecutionProfile { return executionProfiles[tier]; }
/** The reasoning level a tier runs with under this configuration. */
export function thinkingFor(config: Config, tier: Tier): ThinkingLevel {
  if (usesInkling(config)) {
    if (tier === inklingEffortTiers.medium) return 'medium';
    if (tier === inklingEffortTiers.high) return 'high';
  }
  if (usesStrata(config)) {
    if (tier === 'normal') return config.models.capable.reasoningEfforts.includes('high') ? 'high' : 'off';
    if (tier === 'deep') return 'xhigh';
  }
  return tier === 'deep' ? config.policy.reasoning?.deepEffort ?? profileFor(tier).thinking : profileFor(tier).thinking;
}
export function effectiveProfile(config: Config, tier: Tier): ExecutionProfile {
  const profile = { ...profileFor(tier), thinking: thinkingFor(config, tier) }; const model = modelFor(config, tier);
  const order = tierOrder(config);
  const maxOutputTokens = order === thinkingOrder && (tier === 'normal' || tier === 'reasoning')
    ? profileFor(tier === 'normal' ? 'reasoning' : 'normal').maxOutputTokens : profile.maxOutputTokens;
  // With no higher tier able to run on this model (e.g. local models without native
  // reasoning), this tier is the ceiling: use the model's configured limits in full.
  const ceiling = !order.slice(order.indexOf(tier) + 1)
    .some(next => profileFor(next).model === profile.model && profileAvailable(config, next).available);
  if (ceiling) return { ...profile, contextTokens: model.contextTokens, maxOutputTokens: model.maxOutputTokens };
  // Tiers on one model share the context its server holds anyway; a tier sets reasoning and reply length.
  return { ...profile, contextTokens: model.contextTokens, maxOutputTokens: Math.min(maxOutputTokens, model.maxOutputTokens) };
}
export function modelFor(config: Config, tier: Tier): ModelConfig { return config.models[profileFor(tier).model]; }
export function profileAvailable(config: Config, tier: Tier): { available: boolean; reason?: string } {
  const thinking = thinkingFor(config, tier); const model = modelFor(config, tier);
  if (!model.enabled) return { available: false, reason: 'Physical model is disabled' };
  if (model.contextTokens < 4096) return { available: false, reason: 'Model context is too small' };
  if (!model.reasoningEfforts.includes(thinking)) return { available: false, reason: `Native ${thinking} reasoning is not verified` };
  return { available: true };
}
export function tierSupportsWorkload(tier: Tier, workload: Workload, explicit = false): boolean {
  if (tier !== 'fast') return true;
  // Fast is allowed for a genuinely tiny isolated coding request only when the
  // caller explicitly selects it. Automatic agentic/repository work stays capable.
  return workload === 'ask' || explicit;
}
export function nextTier(tier: Tier): Tier | undefined { return escalationOrder[escalationOrder.indexOf(tier) + 1]; }
const deepSignals = /\b(architecture|repository[- ]wide|root cause across|long[- ]horizon|complex debugging|migration strategy)\b/i;
const reasoningSignals = /\b(debug|diagnos|plan|ambigu|trade[- ]?off|investigat|coordinate|several dependent|substantial context)\b/i;
const fastSignals = /^(?:\s*)(?:define|classify|translate|rewrite|summarize|convert|what is|who is|when is|list\b|explain briefly|fix (?:this )?(?:typo|spelling))\b/i;

/** Conservative local selection shared by the CLI host and service inference. */
export function directTier(workload: Workload, explicit?: Tier, request = '', relatedLock?: Tier, hasTools = false): Tier {
  if (explicit) return explicit;
  if (relatedLock && relatedLock !== 'fast') {
    if (deepSignals.test(request)) return 'deep';
    if (reasoningSignals.test(request)) return 'reasoning';
    return 'normal';
  }
  if (deepSignals.test(request)) return 'deep';
  if (reasoningSignals.test(request)) return 'reasoning';
  if (workload === 'ask' && !hasTools && request.length <= 500 && fastSignals.test(request)) return 'fast';
  return 'normal';
}
