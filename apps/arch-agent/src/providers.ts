/**
 * tnil's model prices (src/session.ts builds the providers from them).
 *
 * `openrouter-env` sends requests to OpenRouter (chat completions) with OPENROUTER_API_KEY, read at request time and
 * never written; model ids are OpenRouter's, e.g. openrouter-env/openai/gpt-6-luna, the default model of every LLM stage.
 * Prices are OpenRouter's model list (openrouter.ai/api/v1/models, 2026-11-28); OpenRouter bills no cache writes for
 * these models. `anthropic-env` (src/anthropic.ts) takes its models and prices from pi-ai's catalog of Anthropic's models.
 * CLAUDE_PRICES are estimates for the running cost of claude-code turns (cacheRead = 0.1 x input, cacheWrite = 1.25 x
 * input, the vendors' usual ratios).
 */

const cost = (input: number, output: number) => ({ input, output, cacheRead: +(input * 0.1).toFixed(4), cacheWrite: +(input * 1.25).toFixed(4) });
/** Claude's $ per 1M tokens by model family, for the running cost of claude-code turns. */
export const CLAUDE_PRICES = { haiku: cost(0.12, 0.59), sonnet: cost(2.0, 10.0), opus: cost(4.0, 20.0) };

/** The OpenRouter models tnil prices itself: id -> input and output $ per 1M tokens (also the preflight's worst case). */
export const OPENROUTER_MODELS: Record<string, { name: string; input: number; output: number; cacheRead: number }> = {
    'openai/gpt-6-luna': { name: 'GPT-6 Luna (OpenRouter)', input: 0.1, output: 0.5, cacheRead: 0.01 },
    'anthropic/claude-haiku-5.5': { name: 'Claude Haiku 5.5 (OpenRouter)', input: 0.1, output: 0.5, cacheRead: 0.01 },
    'openai/gpt-6-sol': { name: 'GPT-6 Sol (OpenRouter)', input: 2.0, output: 10.0, cacheRead: 0.2 },
};
/** Output tokens every OpenRouter request may use (pi sends it as max_tokens, which OpenRouter reserves in-flight budget for). */
export const OPENROUTER_MAX_TOKENS = 128000;
