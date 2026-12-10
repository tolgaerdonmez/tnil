/**
 * Creates the agent sessions of every LLM stage, with the app's tools and tracing.
 *
 * Two backends behind one interface (sessionId, prompt, subscribe, dispose):
 * - pi (SDK, no TUI) for every pi provider, by default `openrouter-env/openai/gpt-6-luna` (src/providers.ts). Sessions keep
 *   everything in memory; pi's agent directory is the app-private .pi-agent/ so the user's global pi packages,
 *   extensions and settings stay out.
 * - the Claude Agent SDK for `claude-code/<model>` (src/backends/claude.ts), with the Claude Code login of this machine.
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import archAgentExtension from './extension.ts';
import tracingExtension from './tracing-extension.ts';
import extraProviders from './providers.ts';
import { installInFlightRetry } from './openrouter.ts';
import { CLAUDE_PROVIDER, claudeModel, newClaudeSession } from './backends/claude.ts';
import { APP } from './app.ts';
// Jev-guided verbatim compaction (fast-jev-compaction-pi, pinned): when pi compacts, Jev decides which old tool calls and
// results to drop or truncate; everything kept stays verbatim. Needs TYPESAFE_API_KEY; when Jev declines or fails, pi's
// built-in summary runs on the session's own model. Settings: .pi/fast-jev-compaction.json.
import fastJevCompaction from 'fast-jev-compaction-pi';
import { getRun } from './run-state.ts';

export { APP };
const AGENT_DIR = path.join(APP, '.pi-agent');
const USER_AGENT_DIR = path.join(homedir(), '.pi', 'agent');

/** Environment variable pi reads a provider's API key from, for providers whose name does not give it. */
const PROVIDER_ENV: Record<string, string> = { 'openrouter-env': 'OPENROUTER_API_KEY', 'opencode-go': 'OPENCODE_API_KEY', opencode: 'OPENCODE_API_KEY', google: 'GEMINI_API_KEY', 'anthropic-env': process.env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY' };

/** The default model of every LLM stage. */
export const DEFAULT_MODEL = 'openrouter-env/openai/gpt-6-luna';

/**
 * The runtime and model of a model id `<provider>/<id>`. `claude-code/<model>` needs no pi runtime (null): its sessions
 * run on the Claude Agent SDK.
 */
export async function modelRuntime(modelId: string): Promise<{ runtime: any; model: any }> {
    const [provider, ...rest] = modelId.split('/');
    if (provider === CLAUDE_PROVIDER) return { runtime: null, model: claudeModel(rest.join('/')) };
    mkdirSync(AGENT_DIR, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
    const envVar = PROVIDER_ENV[provider] ?? `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`;
    if (provider === 'openrouter-env') {
        if (!process.env.OPENROUTER_API_KEY) throw new Error(`${modelId} needs OPENROUTER_API_KEY in the environment`);
        installInFlightRetry();
    } else if (!process.env[envVar]) {
        // A key the user stored with pi for this provider: kept in this process's environment only, never written.
        try {
            const key = execFileSync('pi', ['auth', 'print-api-key', '--provider', provider], {
                env: { ...process.env, PI_CODING_AGENT_DIR: USER_AGENT_DIR }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            if (key) process.env[envVar] = key;
        } catch { /* pi reports the missing key itself */ }
    }
    const runtime = await ModelRuntime.create({ authPath: path.join(USER_AGENT_DIR, 'auth.json'), modelsPath: null });
    extraProviders(runtime);
    const model = runtime.getModel(provider, rest.join('/'));
    if (!model) throw new Error(`model ${modelId} not found in pi's catalog`);
    return { runtime, model };
}

/** Compaction settings: compactAt > 0 compacts once the context passes that many tokens, keeping keepRecent tokens verbatim. */
export interface CompactionOptions { compactAt: number; keepRecent: number }

/** A session of either backend, as the callers use it. */
export interface AgentSession {
    sessionId: string;
    prompt(text: string): Promise<void>;
    subscribe(fn: (e: any) => void): unknown;
    dispose(): void;
}

/**
 * extensions: the pi extensions that provide the session's tools (default: arch-agent's own); providers and tracing are
 * always loaded. maxTurns caps a Claude session's model round trips per prompt (pi sessions ignore it); compaction is
 * pi's (a Claude session compacts on its own).
 */
export async function newSession(opts: { runtime: any; model: any; thinking: string; systemPrompt: string; tools: string[]; compaction?: CompactionOptions; extensions?: any[]; maxTurns?: number }): Promise<AgentSession> {
    if (opts.model?.provider === CLAUDE_PROVIDER) {
        return newClaudeSession({ modelId: opts.model.id, thinking: opts.thinking, systemPrompt: opts.systemPrompt, tools: opts.tools, extensions: opts.extensions ?? [archAgentExtension], maxTurns: opts.maxTurns });
    }
    const settingsManager = SettingsManager.create(APP, AGENT_DIR, { projectTrusted: true });
    const c = opts.compaction;
    const on = !!c && c.compactAt > 0 && c.compactAt < opts.model.contextWindow;
    settingsManager.applyOverrides({ compaction: on ? { enabled: true, reserveTokens: opts.model.contextWindow - c!.compactAt, keepRecentTokens: c!.keepRecent } : { enabled: false } } as any);
    const resourceLoader = new DefaultResourceLoader({
        cwd: APP, agentDir: AGENT_DIR, settingsManager,
        noContextFiles: true, noSkills: true, noPromptTemplates: true, noExtensions: true,
        extensionFactories: [extraProviders, ...(opts.extensions ?? [archAgentExtension]), tracingExtension, ...(on ? [fastJevCompaction as any] : [])],
        systemPrompt: opts.systemPrompt,
    });
    await resourceLoader.reload({ resolveProjectTrust: async () => true });
    const errors = resourceLoader.getExtensions().errors;
    if (errors.length) console.error('extension errors:', errors);
    const { session } = await createAgentSession({
        cwd: APP, agentDir: AGENT_DIR, model: opts.model, thinkingLevel: opts.thinking as any, modelRuntime: opts.runtime,
        resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(APP), tools: opts.tools,
    });
    await (session as any).bindExtensions?.({});
    // createAgentSession reloads settings from disk, so the compaction settings are applied to the session's own manager.
    const sm = (session as any).settingsManager ?? settingsManager;
    sm.applyOverrides({ compaction: on ? { enabled: true, reserveTokens: opts.model.contextWindow - c!.compactAt, keepRecentTokens: c!.keepRecent } : { enabled: false } });
    const got = sm.getCompactionSettings(opts.model);
    if (got.enabled !== on || (on && got.reserveTokens !== opts.model.contextWindow - c!.compactAt)) throw new Error(`compaction settings did not apply: ${JSON.stringify(got)}`);
    if (on) session.subscribe((e: any) => { if (e.type === 'compaction_end') recordCompaction(session.sessionId, e); });
    return session as unknown as AgentSession;
}

/** Jev's catalogue price per 1M input tokens (jev-axi config, 2026-11-28); output is free. */
const JEV_INPUT_PER_M = 0.042;

/** Records one compaction: which engine ran, the context before and after, and its cost (Jev or the built-in summary). */
function recordCompaction(sessionId: string, e: any) {
    const run = getRun();
    const r = e.result ?? {};
    const jev = r.details?.fastJev;
    const agent = run.sessions.get(sessionId)?.agent ?? 'unknown';
    const u = r.usage ?? {};
    const entry = {
        sessionId, agent, reason: e.reason, aborted: !!e.aborted, engine: jev ? 'jev' : e.aborted || !r.summary ? 'none' : 'builtin-summary',
        tokensBefore: r.tokensBefore ?? null, estimatedTokensAfter: r.estimatedTokensAfter ?? null,
        stats: jev?.stats ?? null, usage: { input: u.input ?? 0, output: u.output ?? 0 }, at: new Date().toISOString(),
    };
    run.compactions.push(entry);
    if (u.input || u.output) {
        const cost = jev ? ((u.input ?? 0) * JEV_INPUT_PER_M) / 1e6 : (u.cost?.total ?? 0);
        run.llmCalls.push({ sessionId, agent: `${agent} (compaction)`, model: jev ? 'typesafe/jev-latest' : 'compaction-summary', input: u.input ?? 0, output: u.output ?? 0,
            cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, reasoning: 0, totalTokens: u.totalTokens ?? (u.input ?? 0) + (u.output ?? 0), cost, ms: 0, at: entry.at });
    }
    console.log(`  [${agent}] compaction (${entry.engine}): ${entry.tokensBefore} -> ~${entry.estimatedTokensAfter} tokens${jev ? `, ${jev.stats?.kept ?? 0} kept, ${jev.stats?.resultsDropped ?? 0} results truncated, ${jev.stats?.callsDropped ?? 0} calls dropped` : ''}`);
}
