/**
 * Claude Agent SDK helpers of the `claude-code/<model>` harness (src/harness/claude.ts): model ids, the SDK, pricing.
 * Model ids must be full (claude-haiku-5-5, not haiku or fable), and no fallback model is set, so a run never bills a
 * model it did not name. Costs are API-equivalent estimates from the tokens (CLAUDE_PRICES): on a plan a weight, not a bill.
 */
import { APP } from '../app.ts';
import { CLAUDE_PRICES } from '../providers.ts';

export const CLAUDE_PROVIDER = 'claude-code';
export const COST_BASIS = 'api-equivalent estimate';
const MODEL_ID = /^claude-(haiku|sonnet|opus)-\d+(-\d+)*$/;

/** Throws unless `id` is a full Claude model id (claude-haiku-5-5); aliases and Fable are refused. */
export function checkClaudeModel(id: string): void {
    if (!MODEL_ID.test(id)) {
        throw new Error(`${CLAUDE_PROVIDER}/${id}: give a full Claude model id such as claude-haiku-5-5, claude-sonnet-5-5 or claude-opus-5-5; aliases (haiku, sonnet, opus, best, default) and Fable are refused, so a run never bills a model it did not name`);
    }
}

/** The model object newSession() and the callers read (provider, id, contextWindow). */
export function claudeModel(id: string) {
    checkClaudeModel(id);
    return { provider: CLAUDE_PROVIDER, id, name: id, contextWindow: 200000 };
}

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');
let sdkOverride: Sdk | undefined;

/** Replaces the SDK (tests: a fake query() that spends nothing). */
export function setClaudeSdk(sdk: Sdk | undefined): void {
    sdkOverride = sdk;
}

export async function loadSdk(): Promise<Sdk> {
    if (sdkOverride) return sdkOverride;
    try {
        return await import('@anthropic-ai/claude-agent-sdk');
    } catch (e) {
        throw new Error(`the claude-code provider needs @anthropic-ai/claude-agent-sdk; run npm ci in ${APP} (${(e as Error).message})`);
    }
}

export function describeAuth(a: any): string {
    if (a?.apiProvider && a.apiProvider !== 'firstParty') return `${a.apiProvider} credentials`;
    if (a?.apiKeySource) return `API key (${a.apiKeySource})`;
    if (a?.subscriptionType) return `Claude plan (${a.subscriptionType})`;
    return a?.tokenSource ? `login (${a.tokenSource})` : 'unknown login';
}

export const EFFORT: Record<string, 'low' | 'medium' | 'high' | 'xhigh' | 'max'> = { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

export interface Usage { inputTokens?: number; outputTokens?: number; thinkingTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; costUSD?: number }

/** The per-key increase of running totals: what `cur` holds beyond `prev`. */
export function usageDelta(prev: Record<string, Usage>, cur: Record<string, Usage>): { model: string; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number }[] {
    const out = [];
    for (const [model, u] of Object.entries(cur ?? {})) {
        const p = prev[model] ?? {};
        const d = (k: keyof Usage) => Math.max(0, (u[k] ?? 0) - (p[k] ?? 0));
        const row = { model, input: d('inputTokens'), output: d('outputTokens'), reasoning: d('thinkingTokens'), cacheRead: d('cacheReadInputTokens'), cacheWrite: d('cacheCreationInputTokens'), cost: d('costUSD') };
        if (row.input || row.output || row.cacheRead || row.cacheWrite || row.cost) out.push(row);
    }
    return out;
}

/** The sum of the per-model totals. */
export function sumUsage(byModel: Record<string, Usage>): Usage {
    const sum: Usage = {};
    for (const u of Object.values(byModel)) {
        for (const k of ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'costUSD'] as const) sum[k] = (sum[k] ?? 0) + (u[k] ?? 0);
    }
    return sum;
}

/** One request's usage as its stream events report it, priced by the model's family (an unknown one as Opus). */
export function requestUsage(model: string, u: any): Usage {
    const price = CLAUDE_PRICES[(/haiku|sonnet|opus/.exec(model)?.[0] ?? 'opus') as keyof typeof CLAUDE_PRICES];
    const inputTokens = u.input_tokens ?? 0, outputTokens = u.output_tokens ?? 0;
    const cacheReadInputTokens = u.cache_read_input_tokens ?? 0, cacheCreationInputTokens = u.cache_creation_input_tokens ?? 0;
    const costUSD = (inputTokens * price.input + outputTokens * price.output + cacheReadInputTokens * price.cacheRead + cacheCreationInputTokens * price.cacheWrite) / 1e6;
    return { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, costUSD };
}

