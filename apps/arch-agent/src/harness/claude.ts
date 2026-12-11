/**
 * The Claude implementation of the harness interface, on the Claude Agent SDK: `claude-code/<model>` sessions with the
 * Claude Code login of this machine (`claude auth login`); tnil never reads or stores a Claude credential.
 *
 * Each session runs one SDK query() in streaming-input mode, isolated from the user's Claude Code setup: no built-in
 * tools (tools: []), only tnil's own tools as an in-process MCP server, no settings files, no CLAUDE.md, no auto memory,
 * tnil's own system prompt. Durability:
 * - the session is persisted by Claude Code (persistSession) under a session id tnil chooses up front and writes into
 *   its journal before the first prompt, so the session of a key is always found again. The transcripts stay where
 *   Claude Code keeps them and belong to the user: tnil never deletes them and never touches CLAUDE_CONFIG_DIR. The
 *   sessions run in <analysed repo>/.tnil/, so Claude Code lists them in their own entry beside the project's, each
 *   titled "tnil · <stage> · <unit> · <run>" and tagged "tnil" (listSessions, claude --resume). A transcript Claude Code
 *   has removed since (cleanupPeriodDays) cannot be resumed: that session's work starts over, and tnil says so;
 * - every prompt is journaled as sent and as done under its stable request id: a done prompt is not sent again, and a
 *   prompt the process died during continues on the resumed session (`resume`) with a continuation message and its text;
 * - tool calls run through tnil's durable tool layer (src/harness/common.ts) by the call's tool_use id, so a call the
 *   resumed turn repeats gets its stored result.
 *
 * Cost: every model request counts as soon as it ends, from the final usage of its message_delta stream event, priced
 * from its tokens (CLAUDE_PRICES); the SDK's result carries running totals per model, and what their sum holds beyond
 * the sum already counted is added. Once the stage budget is reached, every Claude session of the process is
 * interrupted and none starts another turn.
 *
 * Plan limits: a rate-limit event that announces paid extra usage trips the usage gate (src/backends/usage-gate.ts),
 * which pauses every Claude session and asks; a plan limit reached with no extra usage stops the stage with a pause
 * record in the journal, and a resume after the limit resets continues it.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { APP } from '../app.ts';
import { getRun } from '../run-state.ts';
import { zodShape } from '../backends/tool-bridge.ts';
import { CLAUDE_PROVIDER, COST_BASIS, EFFORT, checkClaudeModel, describeAuth, loadSdk, requestUsage, sumUsage, usageDelta, type Usage } from '../backends/claude.ts';
import { DECLINED, readRateLimit, usageGate, type Interruptible } from '../backends/usage-gate.ts';
import { crashPoint } from '../crash.ts';
import { CONTINUE, llmStarted, rec, runTool, scopeOf, sessionRecord, toolContext, toolsOf } from './common.ts';
import type { Harness, HarnessSession, SessionSpec } from './types.ts';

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

let authLogged = false;
/** Session tags still being written (src/harness/claude.ts dispose); close() waits for them. */
const tagging = new Set<Promise<unknown>>();

/** Where the sessions run: <analysed repo>/.tnil/ (created empty when missing; git does not list an empty directory). */
function claudeCwd(): string {
    const repo = (getRun() as any).analysis?.repoDir;
    if (!repo) return APP;
    const dir = path.join(repo, '.tnil');
    try { mkdirSync(dir, { recursive: true }); return dir; } catch { return APP; }
}

export async function openClaudeHarness(_o: { dir: string; resume: boolean }): Promise<Harness> {

    const session = async (spec: SessionSpec): Promise<HarnessSession> => {
        checkClaudeModel(spec.model.id);
        // Read at each session: a later stage of the process (or a test) may replace the SDK or the usage gate.
        const sdk = await loadSdk();
        const gate = usageGate();
        const run = getRun();
        const scope = scopeOf(run);
        const key = spec.key;
        const modelId = spec.model.id;
        const cwd = claudeCwd();
        const prev = run.journal?.session(scope, key);
        let sessionId: string = prev?.harness === 'claude-agent-sdk' ? prev.id : randomUUID();
        if (!prev) sessionRecord(key, 'claude-agent-sdk', sessionId, spec.state);
        // Each restart of the session's work (its transcript was removed) numbers its prompts anew.
        let gen = Math.max(0, (run.journal?.records(scope, 'session').filter((r) => r.key === key).length ?? 1) - 1);
        const exists = async () => !!(await (sdk as any).getSessionInfo?.(sessionId, { dir: cwd }).catch(() => undefined));
        const sent = run.journal?.records(scope, 'prompt').some((r) => r.key === key && String(r.id).endsWith(gen ? `@${gen}` : '')) ?? false;
        if (prev && sent && !(await exists())) {
            console.log(`claude: the session of ${key} (${sessionId}) is no longer in Claude Code's history (removed after cleanupPeriodDays?); its work starts over`);
            sessionId = randomUUID();
            run.journal?.append({ t: 'session', scope, key, harness: 'claude-agent-sdk', id: sessionId, state: spec.state ?? {}, restarted: true });
            gen++;
        }
        const runId = process.env.TNIL_RUN_ID || run.runId;
        const title = `tnil · ${scope} · ${key.startsWith(`${scope}:`) ? key.slice(scope.length + 1) : key} · ${runId}`;
        const { tools, hooks } = toolsOf(spec.extensions);
        const names = spec.tools.filter((n) => tools.has(n));
        const subscribers = new Set<(e: any) => void>();
        const fire = (e: any) => { for (const f of subscribers) { try { f(e); } catch { /* a logger must not stop the session */ } } };
        let abort = new AbortController();
        let interrupted = false;
        let answered = false;
        let q: any = null;
        let inbox: Inbox | null = null;
        let loop: Promise<void> | null = null;
        const handle: Interruptible & { interrupt(): Promise<void> } = {
            async interrupt() {
                if (!pending) return;
                interrupted = true;
                try { await q?.interrupt?.(); } catch { /* the turn ended already */ }
            },
        };
        const ctx = toolContext(key, () => { void handle.interrupt(); }, { provider: CLAUDE_PROVIDER, id: modelId });
        // Tool calls without a tool_use id (an SDK that does not pass one) are numbered after the session's journaled calls.
        const own = run.journal?.records(scope, 'tool').filter((r) => r.session === key && !r.name.startsWith('@')) ?? [];
        let calls = own.length;
        // The session's last journaled call: when the process died before Claude Code stored its result, the resumed
        // model makes it again under a new tool_use id. That repeat gets the stored result instead of running twice.
        let dangling = own.at(-1);

        const running = new Set<Promise<unknown>>();
        const sdkTools = names.map((name) => {
            const t = tools.get(name)!;
            return sdk.tool(name, t.description, zodShape(t.parameters) as any, (args: any, extra: any) => {
                let callId = String(extra?._meta?.['claudecode/toolUseId'] ?? extra?._meta?.toolUseId ?? `${sessionId}:${++calls}`);
                if (dangling && !getRun().journal?.tool(scope, callId) && dangling.name === name && JSON.stringify(dangling.args) === JSON.stringify(args)) callId = dangling.callId;
                dangling = undefined;
                const p = runTool({ key, callId, name, args, tool: t, hooks, signal: abort.signal, ctx, fire }).then((r) => ({
                    content: (r.content ?? []).length ? r.content : [{ type: 'text', text: '' }], ...(r.isError ? { isError: true } : {}),
                }) as any);
                running.add(p);
                const done = () => { running.delete(p); };
                void p.then(done, done);
                return p;
            });
        });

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
            const r = getRun();
            const resets = info?.resetsAt ? `; it resets at ${new Date(info.resetsAt * 1000).toISOString()}` : '';
            r.budgetExceeded ??= `the Claude plan's ${info?.rateLimitType ?? 'usage'} limit is reached${resets}`;
            r.journal?.append({ t: 'pause', scope: scopeOf(r), why: 'plan-limit', resetsAt: info?.resetsAt ?? null, at: new Date().toISOString() });
            gate.interruptAll();
        };

        const startCall = (messages: any[]) => {
            rec.llmStart(key, { provider: CLAUDE_PROVIDER, modelId, thinking: spec.thinking, messages });
            callOpen = true;
        };

        const record = (r: ReturnType<typeof usageDelta>[number], stopReason: string, request: boolean, errorMessage?: string) => {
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
            const exceeded = rec.llmEnd(key, {
                provider: CLAUDE_PROVIDER, model: r.model, stopReason, errorMessage, content,
                usage: { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, reasoning: r.reasoning, totalTokens: r.input + r.output + r.cacheRead + r.cacheWrite, cost: { total: r.cost } },
            } as any, { costBasis: COST_BASIS, request });
            if (exceeded) gate.interruptAll();
            if (request) crashPoint('llm_end');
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
                llmStarted(key);
                if (!callOpen) startCall([]);
            } else if (e?.type === 'message_delta' && request) {
                const final = Object.fromEntries(Object.entries(e.usage ?? {}).filter(([, v]) => v != null));
                const { model } = request;
                const [row] = usageDelta({}, { [model]: requestUsage(model, { ...request.usage, ...final }) });
                request = null;
                answered = e.delta?.stop_reason === 'end_turn';
                record(row ?? { model, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, e.delta?.stop_reason === 'tool_use' ? 'toolUse' : 'stop', true);
            }
        };

        const onResult = (m: any) => {
            const rows = usageDelta({ [modelId]: counted }, { [modelId]: sumUsage(m.modelUsage ?? {}) });
            const stopReason = m.subtype === 'success' ? (m.is_error ? 'error' : 'stop') : m.subtype;
            const errorMessage = m.is_error ? String(m.result ?? m.errors?.join('; ') ?? '') : undefined;
            if (!rows.length && callOpen) rows.push({ model: modelId, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
            for (const r of rows) record(r, stopReason, false, errorMessage);
            const p = pending;
            pending = null;
            p?.resolve(m);
        };

        /** Opens the session's query: a new persisted session under sessionId, or the existing one resumed. */
        const open = async () => {
            const resume = await exists();
            inbox = new Inbox();
            abort = new AbortController();
            ended = null;
            // Claude Code's own environment, with the isolation flags (the title one stops its extra session-naming
            // requests); never its retry watchdog, which would wait out a plan limit.
            const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'tnil' };
            delete env.CLAUDE_CODE_RETRY_WATCHDOG;
            q = sdk.query({
                prompt: inbox,
                options: {
                    model: modelId,
                    systemPrompt: spec.systemPrompt,
                    tools: [],
                    mcpServers: { tnil: sdk.createSdkMcpServer({ name: 'tnil', version: '1.0.0', tools: sdkTools, alwaysLoad: true } as any) },
                    allowedTools: names.map((n) => `mcp__tnil__${n}`),
                    permissionMode: 'dontAsk',
                    settingSources: [],
                    strictMcpConfig: true,
                    persistSession: true,
                    ...(resume ? { resume: sessionId } : { sessionId, title }),
                    includePartialMessages: true,
                    effort: EFFORT[spec.thinking] ?? 'medium',
                    abortController: abort,
                    cwd,
                    env,
                } as any,
            });
            if (!authLogged) {
                authLogged = true;
                if (process.env.ANTHROPIC_API_KEY) console.log('claude: ANTHROPIC_API_KEY is set, so Claude Code bills that API key, not a Claude plan');
                void Promise.resolve().then(() => q.accountInfo?.()).then((a: any) => { if (a) console.log(`claude: signed in with ${describeAuth(a)}; tnil pauses and asks before paid extra usage`); }, () => {});
            }
            loop = (async () => {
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
            // A resumed session's totals continue from what its transcript saved (nothing, if the process was killed):
            // that usage was counted when it was spent.
            if (resume) {
                const { session } = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skip_behaviors: true });
                Object.assign(counted, sumUsage(session.model_usage));
            }
        };

        const turn = (text: string): Promise<any> => new Promise((resolve, reject) => {
            if (ended) { reject(ended); return; }
            pending = { resolve, reject };
            replyText = '';
            callText = '';
            callTools = [];
            request = null;
            interrupted = false;
            answered = false;
            inbox!.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
        });

        gate.sessions.add(handle);
        const stopDeclined = () => { getRun().budgetExceeded ??= DECLINED; };
        let n = 0;

        return {
            sessionId: key,
            subscribe(fn: (e: any) => void) { subscribers.add(fn); return () => subscribers.delete(fn); },
            async prompt(text: string, id?: string): Promise<void> {
                const rid = `${key}#${id ?? ++n}${gen ? `@${gen}` : ''}`;
                const j = getRun().journal;
                const status = j?.prompt(scope, rid);
                if (status === 'done') return;
                if (!(await gate.wait())) { stopDeclined(); return; }
                if (getRun().budgetExceeded) return;
                if (!q) await open();
                // A prompt sent before the interruption continues on the resumed session. Its text goes along: the process
                // may have died before Claude Code stored it.
                let message = status === 'sent' ? `${CONTINUE}\n\nThe task you were working on:\n\n${text}` : text;
                if (!status) j?.append({ t: 'prompt', scope, key, id: rid, status: 'sent', at: new Date().toISOString() });
                for (;;) {
                    rec.agentStart(key, message);
                    startCall([{ role: 'user', content: message }]);
                    let r: any;
                    // An interrupt ends the SDK's turn but not a tool still running in this process.
                    try { r = await turn(message); } finally {
                        await Promise.allSettled(running);
                        rec.settled(key, replyText);
                    }
                    const finished = answered && r.subtype === 'success' && !r.is_error;
                    const paused = !finished && (interrupted || gate.asking);
                    if (!paused) {
                        if (r.subtype === 'error_during_execution' || (r.subtype === 'success' && r.is_error)) {
                            if (getRun().budgetExceeded) return;
                            throw new Error(`Claude session failed: ${String(r.result ?? r.errors?.join('; ') ?? r.subtype)}`);
                        }
                        j?.append({ t: 'prompt', scope, key, id: rid, status: 'done', at: new Date().toISOString() });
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
                inbox?.close();
                try { q?.close?.(); } catch { /* already closed */ }
                // The tag goes last: Claude Code reads a session's tag from the end of its transcript, so it is written
                // once the session's query has ended (again after a resume added to it).
                if (q && loop) {
                    const tag = loop.then(() => (sdk as any).tagSession?.(sessionId, 'tnil', { dir: cwd }))
                        .catch((e: Error) => console.log(`claude: could not tag session ${sessionId}: ${e.message}`));
                    tagging.add(tag);
                }
            },
        };
    };

    return {
        id: 'claude-agent-sdk',
        session,
        async close() { await Promise.allSettled([...tagging]); tagging.clear(); },
    };
}
