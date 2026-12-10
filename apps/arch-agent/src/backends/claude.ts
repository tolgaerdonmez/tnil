/**
 * Claude Agent SDK sessions: the `claude-code/<model>` backend of newSession() (src/session.ts).
 *
 * A ClaudeSession has the four members callers use on a pi session (sessionId, prompt, subscribe, dispose) and runs one
 * SDK query() in streaming-input mode: prompt() sends a user message and resolves on the turn's result message.
 * The session uses the Claude Code login of this machine (`claude auth login`); tnil never reads or stores a Claude
 * credential. It is isolated from the user's Claude Code setup: no built-in tools (tools: []), only tnil's own tools as
 * an in-process MCP server, no settings files, no CLAUDE.md, no auto memory, no saved transcript, tnil's own system prompt.
 *
 * Cost: every model request counts as soon as it ends, from the final usage of its message_delta stream event (the
 * assistant messages' usage is not final), priced from its tokens (CLAUDE_PRICES). The SDK's result then carries
 * running token and cost totals per model (modelUsage, cumulative across the turns of a streaming-input session), and
 * what their sum holds beyond the sum already counted is added. All of it is an API-equivalent estimate (costBasis "api-equivalent estimate"): on a plan a weight, not a bill. Once the stage budget
 * is reached, every Claude session of the process is interrupted and none starts another turn.
 *
 * Plan limits: a rate-limit event that announces paid extra usage trips the usage gate (usage-gate.ts), which pauses
 * every Claude session and asks; a plan limit reached with no extra usage stops the run. Model ids must be full
 * (claude-haiku-5-5, not haiku or fable), and no fallback model is set, so a run never bills a model it did not name.
 */
import { randomUUID } from 'node:crypto';
import { APP } from '../app.ts';
import { getRun } from '../run-state.ts';
import { CLAUDE_PRICES } from '../providers.ts';
import { createRecorder } from '../recorder.ts';
import { blockedByHooks, collectTools, zodShape } from './tool-bridge.ts';
import { DECLINED, readRateLimit, usageGate, type Interruptible } from './usage-gate.ts';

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

async function loadSdk(): Promise<Sdk> {
    if (sdkOverride) return sdkOverride;
    try {
        return await import('@anthropic-ai/claude-agent-sdk');
    } catch (e) {
        throw new Error(`the claude-code provider needs @anthropic-ai/claude-agent-sdk; run npm ci in ${APP} (${(e as Error).message})`);
    }
}

const EFFORT: Record<string, 'low' | 'medium' | 'high' | 'xhigh' | 'max'> = { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

/** Feeds user messages into a streaming-input query. */
class Inbox implements AsyncIterable<any> {
    private queue: any[] = [];
    private waiting: ((r: IteratorResult<any>) => void) | null = null;
    private closed = false;
    push(m: any): void {
        if (this.closed) return;
        if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: m, done: false }); } else this.queue.push(m);
    }
    close(): void {
        this.closed = true;
        if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: undefined, done: true }); }
    }
    [Symbol.asyncIterator](): AsyncIterator<any> {
        return {
            next: () => {
                if (this.queue.length) return Promise.resolve({ value: this.queue.shift(), done: false });
                if (this.closed) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => { this.waiting = resolve; });
            },
        };
    }
}

const rec = createRecorder();
let authLogged = false;

function describeAuth(a: any): string {
    if (a?.apiProvider && a.apiProvider !== 'firstParty') return `${a.apiProvider} credentials`;
    if (a?.apiKeySource) return `API key (${a.apiKeySource})`;
    if (a?.subscriptionType) return `Claude plan (${a.subscriptionType})`;
    return a?.tokenSource ? `login (${a.tokenSource})` : 'unknown login';
}

export interface ClaudeSessionOptions {
    modelId: string;
    thinking: string;
    systemPrompt: string;
    /** Tool names the session may call. */
    tools: string[];
    /** The pi extension factories that define the tools. */
    extensions: ((pi: any) => void)[];
}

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
function sumUsage(byModel: Record<string, Usage>): Usage {
    const sum: Usage = {};
    for (const u of Object.values(byModel)) {
        for (const k of ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'costUSD'] as const) sum[k] = (sum[k] ?? 0) + (u[k] ?? 0);
    }
    return sum;
}

/** One request's usage as its stream events report it, priced by the model's family (an unknown one as Opus). */
function requestUsage(model: string, u: any): Usage {
    const price = CLAUDE_PRICES[(/haiku|sonnet|opus/.exec(model)?.[0] ?? 'opus') as keyof typeof CLAUDE_PRICES];
    const inputTokens = u.input_tokens ?? 0, outputTokens = u.output_tokens ?? 0;
    const cacheReadInputTokens = u.cache_read_input_tokens ?? 0, cacheCreationInputTokens = u.cache_creation_input_tokens ?? 0;
    const costUSD = (inputTokens * price.input + outputTokens * price.output + cacheReadInputTokens * price.cacheRead + cacheCreationInputTokens * price.cacheWrite) / 1e6;
    return { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, costUSD };
}

export async function newClaudeSession(opts: ClaudeSessionOptions) {
    checkClaudeModel(opts.modelId);
    const sdk = await loadSdk();
    const gate = usageGate();
    const sessionId = randomUUID();
    const modelId = opts.modelId;
    const { tools, hooks } = collectTools(opts.extensions);
    const names = opts.tools.filter((n) => tools.has(n));
    const subscribers = new Set<(e: any) => void>();
    const fire = (e: any) => { for (const f of subscribers) { try { f(e); } catch { /* a logger must not stop the session */ } } };
    const abort = new AbortController();
    let interrupted = false;
    let calls = 0;
    const ctx = { sessionManager: { getSessionId: () => sessionId }, abort: () => { void handle.interrupt(); }, model: { provider: CLAUDE_PROVIDER, id: modelId } };

    const running = new Set<Promise<unknown>>();
    const sdkTools = names.map((name) => {
        const t = tools.get(name)!;
        const call = async (args: any) => {
            const toolCallId = `${sessionId}:${++calls}`;
            const blocked = rec.blocked(name) ?? (await blockedByHooks(hooks, { toolName: name, toolCallId, input: args }, ctx));
            if (blocked) return { content: [{ type: 'text', text: `blocked: ${blocked}` }], isError: true };
            fire({ type: 'tool_execution_start', toolName: name, toolCallId, args });
            rec.toolStart(sessionId, toolCallId, name, args);
            let result: { content?: any[]; details?: Record<string, any> };
            let isError = false;
            try {
                result = await t.execute(toolCallId, args, abort.signal, undefined, ctx);
            } catch (e) {
                isError = true;
                result = { content: [{ type: 'text', text: (e as Error).message }], details: {} };
            }
            rec.toolEnd(sessionId, toolCallId, name, result, isError);
            fire({ type: 'tool_execution_end', toolName: name, toolCallId, result, isError });
            const content = (result.content ?? []).filter((c: any) => c.type === 'text' || c.type === 'image');
            return { content: content.length ? content : [{ type: 'text', text: '' }], ...(isError ? { isError: true } : {}) } as any;
        };
        return sdk.tool(name, t.description, zodShape(t.parameters) as any, (args: any) => {
            const p = call(args);
            running.add(p);
            const done = () => { running.delete(p); };
            void p.then(done, done);
            return p;
        });
    });

    const inbox = new Inbox();
    // Claude Code's own environment, with the isolation flags (the title one stops its extra session-naming requests);
    // never its retry watchdog, which would wait out a plan limit.
    const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'tnil' };
    delete env.CLAUDE_CODE_RETRY_WATCHDOG;
    const q = sdk.query({
        prompt: inbox,
        options: {
            model: modelId,
            systemPrompt: opts.systemPrompt,
            tools: [],
            mcpServers: { tnil: sdk.createSdkMcpServer({ name: 'tnil', version: '1.0.0', tools: sdkTools, alwaysLoad: true }) },
            allowedTools: names.map((n) => `mcp__tnil__${n}`),
            permissionMode: 'dontAsk',
            settingSources: [],
            strictMcpConfig: true,
            persistSession: false,
            includePartialMessages: true,
            effort: EFFORT[opts.thinking] ?? 'medium',
            abortController: abort,
            cwd: APP,
            env,
        } as any,
    });

    if (!authLogged) {
        authLogged = true;
        if (process.env.ANTHROPIC_API_KEY) console.log('claude: ANTHROPIC_API_KEY is set, so Claude Code bills that API key, not a Claude plan');
        void Promise.resolve().then(() => (q as any).accountInfo?.()).then((a: any) => { if (a) console.log(`claude: signed in with ${describeAuth(a)}; tnil pauses and asks before paid extra usage`); }, () => {});
    }

    type Pending = { resolve: (r: any) => void; reject: (e: Error) => void };
    let pending = null as Pending | null;
    let ended: Error | null = null;
    const end = (e: Error) => { ended = e; const p = pending; pending = null; p?.reject(e); };
    const counted: Usage = {};
    let request = null as { model: string; usage: any } | null;
    let callOpen = false;
    let replyText = '';
    let callText = '';
    let callTools: string[] = [];

    const stopForPlanLimit = (info: any) => {
        const run = getRun();
        const resets = info?.resetsAt ? `; it resets at ${new Date(info.resetsAt * 1000).toISOString()}` : '';
        run.budgetExceeded ??= `the Claude plan's ${info?.rateLimitType ?? 'usage'} limit is reached${resets}`;
        gate.interruptAll();
    };

    const startCall = (messages: any[]) => {
        rec.llmStart(sessionId, { provider: CLAUDE_PROVIDER, modelId, thinking: opts.thinking, messages });
        callOpen = true;
    };

    const record = (r: ReturnType<typeof usageDelta>[number], stopReason: string, errorMessage?: string) => {
        if (!callOpen) startCall([]);
        const content = [{ type: 'text', text: callText }, ...callTools.map((n) => ({ type: 'toolCall', name: n, arguments: {} }))];
        callOpen = false;
        callText = '';
        callTools = [];
        counted.inputTokens = (counted.inputTokens ?? 0) + r.input;
        counted.outputTokens = (counted.outputTokens ?? 0) + r.output;
        counted.thinkingTokens = (counted.thinkingTokens ?? 0) + r.reasoning;
        counted.cacheReadInputTokens = (counted.cacheReadInputTokens ?? 0) + r.cacheRead;
        counted.cacheCreationInputTokens = (counted.cacheCreationInputTokens ?? 0) + r.cacheWrite;
        counted.costUSD = (counted.costUSD ?? 0) + r.cost;
        const exceeded = rec.llmEnd(sessionId, {
            provider: CLAUDE_PROVIDER, model: r.model, stopReason, errorMessage, content,
            usage: { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, reasoning: r.reasoning, totalTokens: r.input + r.output + r.cacheRead + r.cacheWrite, cost: { total: r.cost } },
        }, { costBasis: COST_BASIS });
        if (exceeded) gate.interruptAll();
    };

    const onAssistant = (message: any) => {
        for (const c of message?.content ?? []) {
            if (c.type === 'text' && c.text) replyText = callText = c.text;
            if (c.type === 'tool_use') callTools.push(String(c.name).replace(/^mcp__tnil__/, ''));
        }
    };

    // A request opens with message_start (input and cache tokens) and closes with message_delta (its final output tokens).
    const onStream = (e: any) => {
        if (e?.type === 'message_start') {
            request = { model: e.message?.model ?? modelId, usage: e.message?.usage ?? {} };
            if (!callOpen) startCall([]);
        } else if (e?.type === 'message_delta' && request) {
            const final = Object.fromEntries(Object.entries(e.usage ?? {}).filter(([, v]) => v != null));
            const { model } = request;
            const [row] = usageDelta({}, { [model]: requestUsage(model, { ...request.usage, ...final }) });
            request = null;
            if (row) record(row, e.delta?.stop_reason === 'tool_use' ? 'toolUse' : 'stop');
        }
    };

    const onResult = (m: any) => {
        const rows = usageDelta({ [modelId]: counted }, { [modelId]: sumUsage(m.modelUsage ?? {}) });
        const stopReason = m.subtype === 'success' ? (m.is_error ? 'error' : 'stop') : m.subtype;
        const errorMessage = m.is_error ? String(m.result ?? m.errors?.join('; ') ?? '') : undefined;
        if (!rows.length && callOpen) rows.push({ model: modelId, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
        for (const r of rows) record(r, stopReason, errorMessage);
        const p = pending;
        pending = null;
        p?.resolve(m);
    };

    const loop = (async () => {
        try {
            for await (const m of q as AsyncIterable<any>) {
                if (m.type === 'assistant') onAssistant(m.message);
                else if (m.type === 'stream_event') onStream(m.event);
                else if (m.type === 'rate_limit_event') {
                    const what = readRateLimit(m.rate_limit_info);
                    if (what === 'extra-usage') void gate.trip();
                    else if (what === 'plan-limit') stopForPlanLimit(m.rate_limit_info);
                } else if (m.type === 'result') onResult(m);
            }
            end(new Error('the Claude session ended before its turn finished'));
        } catch (e) {
            end(e instanceof Error ? e : new Error(String(e)));
        }
    })();

    const turn = (text: string): Promise<any> => new Promise((resolve, reject) => {
        if (ended) { reject(ended); return; }
        pending = { resolve, reject };
        replyText = '';
        callText = '';
        callTools = [];
        request = null;
        interrupted = false;
        inbox.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    });

    const handle: Interruptible & { interrupt(): Promise<void> } = {
        async interrupt() {
            if (!pending) return;
            interrupted = true;
            try { await (q as any).interrupt?.(); } catch { /* the turn ended already */ }
        },
    };
    gate.sessions.add(handle);

    const stopDeclined = () => { getRun().budgetExceeded ??= DECLINED; };

    return {
        sessionId,
        subscribe(fn: (e: any) => void) { subscribers.add(fn); return () => subscribers.delete(fn); },
        async prompt(text: string): Promise<void> {
            if (!(await gate.wait())) { stopDeclined(); return; }
            if (getRun().budgetExceeded) return;
            let message = text;
            for (;;) {
                rec.agentStart(sessionId, message);
                startCall([{ role: 'user', content: message }]);
                let r: any;
                // An interrupt ends the SDK's turn but not a tool still running in this process.
                try { r = await turn(message); } finally {
                    await Promise.allSettled(running);
                    rec.settled(sessionId, replyText);
                }
                const paused = interrupted || gate.asking;
                if (!paused) {
                    if (r.subtype === 'error_during_execution' || (r.subtype === 'success' && r.is_error)) {
                        if (getRun().budgetExceeded) return;
                        throw new Error(`Claude session failed: ${String(r.result ?? r.errors?.join('; ') ?? r.subtype)}`);
                    }
                    return;
                }
                // Interrupted by the usage gate, the plan limit or the budget: wait for the answer, then pick up where it stopped.
                if (!(await gate.wait())) { stopDeclined(); return; }
                if (getRun().budgetExceeded) return;
                message = 'You were paused for a moment. Continue your task where you stopped.';
            }
        },
        dispose(): void {
            gate.sessions.delete(handle);
            inbox.close();
            try { (q as any).close?.(); } catch { /* already closed */ }
            void loop;
        },
    };
}
