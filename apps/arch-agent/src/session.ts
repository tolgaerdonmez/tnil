/**
 * Creates the agent sessions of every LLM stage, with the app's tools and tracing, on a durable harness
 * (src/harness/types.ts):
 * - pi-durable (src/harness/pi-durable.ts) for every pi provider, by default `openrouter-env/openai/gpt-6-luna`
 *   (src/providers.ts): conversations, model turns and tool calls are committed to the stage's SQLite store
 *   (<out>/sessions.sqlite) before anything is shown, so a crashed or interrupted stage continues mid-session.
 *   pi comes from this package's own dependencies (@earendil-works/pi-durable, pi-ai), never from a pi installation.
 * - the Claude Agent SDK (src/harness/claude.ts) for `claude-code/<model>`, with the Claude Code login of this machine
 *   and a persisted session per key, resumed after an interruption.
 *
 * Every session has a stable key (`review:<unit>`, `map:mapper:<group>`, ...): the same key on a resume reopens the
 * same durable session, and tnil's journal (src/journal.ts) maps it to the harness's own session id.
 */
import { createModels, createProvider, envApiKeyAuth, type MutableModels } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import archAgentExtension from './extension.ts';
import { installInFlightRetry } from './openrouter.ts';
import { OPENROUTER_MAX_TOKENS, OPENROUTER_MODELS } from './providers.ts';
import { ANTHROPIC_API, ANTHROPIC_PROVIDER, anthropicBaseUrl, anthropicKeyAuth, anthropicKeyProblem } from './anthropic.ts';
import { CLAUDE_PROVIDER, claudeModel } from './backends/claude.ts';
import { getRun } from './run-state.ts';
import { scopeOf } from './harness/common.ts';
import type { Harness, HarnessSession } from './harness/types.ts';
import { APP } from './app.ts';

export { APP };

/** The default model of every LLM stage. */
export const DEFAULT_MODEL = 'openrouter-env/openai/gpt-6-luna';

const EFFORT = { off: 'none', minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
const chat = (provider: string, baseUrl: string, api: string, id: string, name: string, cost: { input: number; output: number; cacheRead: number; cacheWrite: number }, contextWindow: number, maxTokens: number, extra: Record<string, unknown> = {}) => ({
    type: 'chat', provider, baseUrl, api, id, name, reasoning: true, input: ['text', 'image'], cost, contextWindow, maxTokens, ...extra,
});

let catalog: MutableModels | undefined;

/**
 * The model catalog of this process: pi-ai's built-in providers (each reads its API key from the environment, e.g.
 * GEMINI_API_KEY), and tnil's own `openrouter-env` (OPENROUTER_API_KEY, tnil's prices, OpenRouter's in-flight 402
 * retried) and `anthropic-env` (src/anthropic.ts: Anthropic's API with ANTHROPIC_API_KEY, Anthropic's prices). pi's own
 * `anthropic` provider is left out, so its Claude subscription login (OAuth) is never used. Keys are read at request time
 * and never written.
 */
export function piModels(): MutableModels {
    if (catalog) return catalog;
    const m = createModels();
    for (const p of builtinProviders()) m.setProvider(p);
    const or = 'https://openrouter.ai/api/v1';
    m.setProvider(createProvider({
        id: 'openrouter-env', name: 'OpenRouter', baseUrl: or,
        auth: { apiKey: envApiKeyAuth('OpenRouter API key', ['OPENROUTER_API_KEY']) },
        models: Object.entries(OPENROUTER_MODELS).map(([id, x]) => chat('openrouter-env', or, 'openai-completions', id, x.name,
            { input: x.input, output: x.output, cacheRead: x.cacheRead, cacheWrite: 0 }, 1000000, OPENROUTER_MAX_TOKENS, { thinkingLevelMap: EFFORT })) as any,
        api: openAICompletionsApi(),
    }) as any);
    const base = anthropicBaseUrl();
    m.setProvider(createProvider({
        id: ANTHROPIC_PROVIDER, name: base === ANTHROPIC_API ? 'Anthropic API' : `Anthropic-compatible endpoint (${base})`, baseUrl: base,
        auth: { apiKey: anthropicKeyAuth() },
        models: m.getModels('anthropic').map((x: any) => ({ ...x, provider: ANTHROPIC_PROVIDER, baseUrl: base })) as any,
        api: anthropicMessagesApi(),
    }) as any);
    m.deleteProvider('anthropic');
    catalog = m;
    return m;
}

/**
 * The runtime and model of a model id `<provider>/<id>`. `claude-code/<model>` needs no pi runtime (null): its sessions
 * run on the Claude Agent SDK.
 */
export async function modelRuntime(modelId: string): Promise<{ runtime: any; model: any }> {
    const [provider, ...rest] = modelId.split('/');
    if (provider === CLAUDE_PROVIDER) return { runtime: null, model: claudeModel(rest.join('/')) };
    if (provider === 'openrouter-env') {
        if (!process.env.OPENROUTER_API_KEY) throw new Error(`${modelId} needs OPENROUTER_API_KEY in the environment`);
        installInFlightRetry();
    }
    if (provider === ANTHROPIC_PROVIDER) {
        const problem = anthropicKeyProblem();
        if (problem) throw new Error(`${modelId}: ${problem}`);
    }
    if (provider === 'anthropic') throw new Error(`${modelId}: pi's own anthropic provider is not offered, so that its Claude subscription login (OAuth) is never used; run ${ANTHROPIC_PROVIDER}/${rest.join('/')} with ANTHROPIC_API_KEY instead`);
    const runtime = piModels();
    const model = runtime.getModel(provider, rest.join('/'));
    if (!model) throw new Error(`model ${modelId} not found in pi's catalog`);
    return { runtime, model };
}

/** Compaction settings: compactAt > 0 compacts once the context passes that many tokens, keeping keepRecent tokens verbatim. */
export interface CompactionOptions { compactAt: number; keepRecent: number }

/** A session of either harness, as the stages use it. */
export type AgentSession = HarnessSession;

const harnesses = new Map<string, Promise<Harness>>();

/** The harness of this process for a model: pi-durable, or the Claude Agent SDK for claude-code models. */
function harnessFor(model: any): Promise<Harness> {
    const kind = model?.provider === CLAUDE_PROVIDER ? 'claude' : 'pi';
    let h = harnesses.get(kind);
    if (!h) {
        const run = getRun();
        const o = { dir: run.outDir, resume: !!run.resumed };
        h = kind === 'claude'
            ? import('./harness/claude.ts').then((m) => m.openClaudeHarness(o))
            : import('./harness/pi-durable.ts').then((m) => m.openPiDurable({ ...o, models: piModels() }));
        harnesses.set(kind, h);
    }
    return h;
}

/** Closes the harnesses this process opened (their stores stay on disk for a resume). */
export async function closeHarnesses(): Promise<void> {
    const hs = [...harnesses.values()];
    harnesses.clear();
    for (const h of hs) { try { await (await h).close(); } catch { /* closing a failed harness */ } }
}

/**
 * Opens (or, on a resume, reopens) the session `key`. extensions: the pi extensions that provide the session's tools
 * (default: arch-agent's own). state: what the stage needs to rebuild this session's state on a resume.
 */
export async function newSession(opts: { key: string; state?: Record<string, unknown>; runtime: any; model: any; thinking: string; systemPrompt: string; tools: string[]; compaction?: CompactionOptions; extensions?: any[] }): Promise<AgentSession> {
    const h = await harnessFor(opts.model);
    return journaledPrompts(await h.session({ key: opts.key, state: opts.state, model: opts.model, runtime: opts.runtime, thinking: opts.thinking, systemPrompt: opts.systemPrompt, tools: opts.tools, extensions: opts.extensions ?? [archAgentExtension], compaction: opts.compaction }));
}

/**
 * Journals every prompt before the harness gets it. A reopened session first gets its earlier prompts again, in order (the
 * harness answers a finished one at once and continues an interrupted one), so a stage whose restored state no longer
 * calls for a follow-up still waits for the one the interruption cut off.
 */
function journaledPrompts(s: HarnessSession): HarnessSession {
    const run = getRun();
    const scope = scopeOf(run);
    const key = s.sessionId;
    const earlier = run.journal?.records(scope, 'ask').filter((r) => r.key === key) ?? [];
    const repeated = new Set<string>();
    let n = 0;
    return {
        sessionId: key,
        subscribe: (fn) => s.subscribe(fn),
        dispose: () => s.dispose(),
        async prompt(text: string, id?: string) {
            const pid = id ?? String(++n);
            for (const r of earlier.splice(0)) {
                repeated.add(r.id);
                await s.prompt(r.text, r.id);
            }
            if (repeated.has(pid)) return;
            run.journal?.append({ t: 'ask', scope, key, id: pid, text });
            await s.prompt(text, pid);
        },
    };
}
