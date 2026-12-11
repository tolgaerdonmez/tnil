/**
 * What every harness shares, so that all of them keep the same durable state above the conversation:
 *
 * - runTool: the durable tool layer. A call runs at most once per call id: its result is journaled (record `tool`)
 *   before the harness gets it, and a call a harness delivers again after a restart (pi-durable reruns a call it had
 *   not committed; a resumed Claude turn may repeat one) gets the stored result back without running again.
 * - replayJournal: rebuilds a resumed stage's state (evidence, reads, verdicts, findings, notes, spend) by running the
 *   journaled tool calls again, in journal order, with the journal muted. Every tool is a deterministic function of the
 *   run state and its arguments, so the replay ends in the state the interrupted run had, evidence ids included.
 * - the session and prompt records that tie a stable session key to the harness's own session, and the lost requests
 *   (a request started and never finished: its cost never reached tnil).
 */
import { getRun, checkBudget, type RunState } from '../run-state.ts';
import { createRecorder } from '../recorder.ts';
import { crashPoint } from '../crash.ts';
import { blockedByHooks, collectTools, type PiTool, type ToolCallHook } from '../backends/tool-bridge.ts';

/** One recorder per process: every harness feeds the same spans, LLM calls, budget and pipeline trace. */
export const rec = createRecorder();

export const scopeOf = (run: RunState): string => run.journalScope ?? run.mode;

/** The message a harness that cannot continue a turn on its own sends to a session it resumes mid-prompt. */
export const CONTINUE = 'Your work was interrupted. Continue your task where you stopped; do not redo what you already recorded.';

export interface ToolResult { content?: any[]; details?: Record<string, any>; isError?: boolean }

/** The context a tool handler gets: the session's stable key as its session id. */
export function toolContext(key: string, abort: () => void = () => {}, model?: { provider: string; id: string }) {
    return { sessionManager: { getSessionId: () => key }, abort, model };
}

/** The tools and tool_call hooks of a set of pi extensions. */
export function toolsOf(extensions: ((pi: any) => void)[]): { tools: Map<string, PiTool>; hooks: ToolCallHook[] } {
    return collectTools(extensions);
}

/**
 * Runs one tool call of a session durably (see the module comment). `fire` gets tool_execution_start/end events for the
 * session's subscribers. A blocked call (budget, a role's hook) is not journaled: it changed nothing.
 */
export async function runTool(o: {
    key: string; callId: string; name: string; args: any; tool: PiTool | undefined; hooks: ToolCallHook[];
    signal?: AbortSignal; ctx: any; fire?: (e: any) => void;
}): Promise<ToolResult & { isError: boolean }> {
    const run = getRun();
    const scope = scopeOf(run);
    const prior = run.journal?.tool(scope, o.callId);
    if (prior) return { ...prior.result, isError: !!prior.isError };
    if (!o.tool) return { content: [{ type: 'text', text: `unknown tool ${o.name}` }], isError: true };
    const blocked = rec.blocked(o.name) ?? (await blockedByHooks(o.hooks, { toolName: o.name, toolCallId: o.callId, input: o.args }, o.ctx));
    if (blocked) return { content: [{ type: 'text', text: `blocked: ${blocked}` }], isError: true };
    crashPoint('tool_start');
    o.fire?.({ type: 'tool_execution_start', toolName: o.name, toolCallId: o.callId, args: o.args });
    rec.toolStart(o.key, o.callId, o.name, o.args);
    let result: ToolResult;
    let isError = false;
    try {
        result = await o.tool.execute(o.callId, o.args, o.signal, undefined, o.ctx);
    } catch (e) {
        isError = true;
        result = { content: [{ type: 'text', text: (e as Error).message }], details: {} };
    }
    // The effect is in memory, not on disk yet: a crash here loses it with the process, and the call runs again.
    crashPoint('tool_effect');
    const stored = { content: (result.content ?? []).filter((c: any) => c.type === 'text' || c.type === 'image'), details: result.details ?? {} };
    run.journal?.append({ t: 'tool', scope, session: o.key, callId: o.callId, name: o.name, args: o.args, result: stored, isError });
    rec.toolEnd(o.key, o.callId, o.name, result, isError);
    o.fire?.({ type: 'tool_execution_end', toolName: o.name, toolCallId: o.callId, result, isError });
    crashPoint('tool_end');
    return { ...stored, isError };
}

/**
 * Journals a session opened under `key` (once per key): the harness's own id for it and the stage's state. Returns the
 * earlier record when the key was opened before (a resume).
 */
export function sessionRecord(key: string, harness: string, id: string, state?: Record<string, unknown>) {
    const run = getRun();
    const scope = scopeOf(run);
    const prev = run.journal?.session(scope, key);
    if (prev) return prev;
    const r = { t: 'session' as const, scope, key, harness, id, state: state ?? {} };
    run.journal?.append(r);
    return undefined;
}

/** A model request starts: journaled, so a request that never ends is counted as lost (D5). */
export function llmStarted(key: string): void {
    const run = getRun();
    run.journal?.append({ t: 'llm-start', scope: scopeOf(run), session: key, at: new Date().toISOString() });
    crashPoint('llm_start');
}

/** Requests of earlier attempts of the stage that started and never finished: billed, perhaps, but never seen. */
export function lostRequests(run: RunState): number {
    const j = run.journal;
    if (!j) return 0;
    const scope = scopeOf(run);
    return Math.max(0, j.records(scope, 'llm-start').length - j.records(scope, 'llm').filter((r) => r.req).length);
}

export interface Restored {
    /** Finished units by id (their journal records). */
    units: Map<string, any>;
    sessions: number;
    toolCalls: number;
    spentBefore: number;
    lost: number;
}

/**
 * Rebuilds a resumed stage from the journal: the LLM spend, the sessions (`onSession` restores a session's
 * stage-specific state from its record) and every tool call that ran, run again in order. Call it once the stage's
 * deterministic state (analysis, dossiers, coverage) exists and before any session starts.
 */
export async function replayJournal(run: RunState, extensions: ((pi: any) => void)[], onSession: (r: any) => void, o: { llm?: boolean } = {}): Promise<Restored> {
    const j = run.journal;
    const out: Restored = { units: new Map(), sessions: 0, toolCalls: 0, spentBefore: 0, lost: lostRequests(run) };
    if (!j) return out;
    const scope = scopeOf(run);
    const { tools } = toolsOf(extensions);
    j.muted = true;
    try {
        for (const r of j.records(scope)) {
            if (r.t === 'llm') { if (o.llm !== false) run.llmCalls.push(r.call); }
            else if (r.t === 'session') { onSession(r); out.sessions++; }
            else if (r.t === 'tool') {
                const t = tools.get(r.name);
                if (!t || (t as any).replay === false) continue;
                try { await t.execute(r.callId, r.args, undefined, undefined, toolContext(r.session)); } catch { /* it failed the first time too */ }
                out.toolCalls++;
            } else if (r.t === 'unit') out.units.set(String(r.id), r);
        }
    } finally {
        j.muted = false;
    }
    out.spentBefore = run.llmCalls.reduce((s, c) => s + c.cost, 0);
    checkBudget(run);
    j.append({ t: 'resume', scope, at: new Date().toISOString(), sessions: out.sessions, toolCalls: out.toolCalls, spentBefore: out.spentBefore, lost: out.lost });
    return out;
}
