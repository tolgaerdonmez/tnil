/**
 * Extra model providers for pi.
 *
 * `openrouter-env` (registered when OPENROUTER_API_KEY is set) sends requests to OpenRouter (chat completions; pi detects
 * OpenRouter's reasoning and routing format from the base URL). The key is read from OPENROUTER_API_KEY at request time
 * (pi resolves "$VAR"), so it is never written anywhere. Model ids are OpenRouter's, e.g. openrouter-env/openai/gpt-6-luna,
 * the default model of every LLM stage. Prices are OpenRouter's model list (openrouter.ai/api/v1/models, 2026-11-28);
 * OpenRouter bills no cache writes for these models. A 402 for OpenRouter's in-flight budget is retried after its
 * Retry-After (src/openrouter.ts).
 *
 * `anthropic-env` (registered when ANTHROPIC_BASE_URL is set) is any Anthropic-compatible endpoint from the environment,
 * for example a local gateway, with ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY read at request time. Its prices are
 * estimates (cacheRead = 0.1 x input, cacheWrite = 1.25 x input, the vendors' usual ratios).
 *
 * Claude through the Claude Agent SDK (`claude-code/<model>`) is not a pi provider: src/session.ts sends those
 * sessions to src/backends/claude.ts.
 */
import { env } from 'node:process';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const EFFORT = { off: 'none', minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

const cost = (input: number, output: number) => ({ input, output, cacheRead: +(input * 0.1).toFixed(4), cacheWrite: +(input * 1.25).toFixed(4) });
const chat = (id: string, name: string, input: number, output: number, contextWindow: number, extra: Record<string, unknown> = {}) => ({
    type: 'chat', id, name, reasoning: true, input: ['text', 'image'], cost: cost(input, output), contextWindow, maxTokens: 128000, ...extra,
});

/** Claude's $ per 1M tokens by model family, for the anthropic-env provider and the running cost of claude-code turns. */
export const CLAUDE_PRICES = { haiku: cost(0.12, 0.59), sonnet: cost(2.0, 10.0), opus: cost(4.0, 20.0) };

/** The OpenRouter models tnil prices itself: id -> input and output $ per 1M tokens (also the preflight's worst case). */
export const OPENROUTER_MODELS: Record<string, { name: string; input: number; output: number; cacheRead: number }> = {
    'openai/gpt-6-luna': { name: 'GPT-6 Luna (OpenRouter)', input: 0.1, output: 0.5, cacheRead: 0.01 },
    'anthropic/claude-haiku-5.5': { name: 'Claude Haiku 5.5 (OpenRouter)', input: 0.1, output: 0.5, cacheRead: 0.01 },
    'openai/gpt-6-sol': { name: 'GPT-6 Sol (OpenRouter)', input: 2.0, output: 10.0, cacheRead: 0.2 },
};
/** Output tokens every OpenRouter request may use (pi sends it as max_tokens, which OpenRouter reserves in-flight budget for). */
export const OPENROUTER_MAX_TOKENS = 128000;

/** Registers the providers on a pi extension API or directly on a ModelRuntime (both have registerProvider). */
export default function extraProviders(pi: Pick<ExtensionAPI, 'registerProvider'> | { registerProvider(id: string, config: any): void }) {
    if (env.OPENROUTER_API_KEY) {
        (pi as any).registerProvider('openrouter-env', {
            name: 'OpenRouter',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: '$OPENROUTER_API_KEY',
            api: 'openai-completions',
            models: Object.entries(OPENROUTER_MODELS).map(([id, m]) => ({
                ...chat(id, m.name, m.input, m.output, 1000000, { thinkingLevelMap: EFFORT, maxTokens: OPENROUTER_MAX_TOKENS }),
                cost: { input: m.input, output: m.output, cacheRead: m.cacheRead, cacheWrite: 0 },
            })),
        } as any);
    }
    if (process.env.ANTHROPIC_BASE_URL) {
        (pi as any).registerProvider('anthropic-env', {
            name: `Anthropic-compatible endpoint (${process.env.ANTHROPIC_BASE_URL})`,
            baseUrl: process.env.ANTHROPIC_BASE_URL.replace(/\/+$/, ''),
            apiKey: process.env.ANTHROPIC_AUTH_TOKEN ? '$ANTHROPIC_AUTH_TOKEN' : '$ANTHROPIC_API_KEY',
            api: 'anthropic-messages',
            models: [
                chat('claude-haiku-5-5', 'Claude Haiku 5.5', CLAUDE_PRICES.haiku.input, CLAUDE_PRICES.haiku.output, 200000),
                chat('claude-sonnet-5-5', 'Claude Sonnet 5.5', CLAUDE_PRICES.sonnet.input, CLAUDE_PRICES.sonnet.output, 200000),
                chat('claude-opus-5-5', 'Claude Opus 5.5', CLAUDE_PRICES.opus.input, CLAUDE_PRICES.opus.output, 200000),
            ],
        } as any);
    }
}
