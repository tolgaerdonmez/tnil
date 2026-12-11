/**
 * Backend-neutral recording of agent sessions: OpenInference spans (Phoenix), the run's LLM calls with cost and the
 * budget, and the pipeline trace (pipeline-trace.ts). Both session backends feed it: pi sessions through the tracing
 * extension (tracing-extension.ts), Claude Agent SDK sessions through src/backends/claude.ts. So cost.json, the budget
 * stop, the Phoenix tree and the replay are the same whichever backend ran.
 *
 * Span tree:
 *   run (CHAIN, created by the CLI)
 *     └ agent:<name> (AGENT, one per session run)
 *         ├ llm:<model> (LLM, one per model request: input messages, output, tokens, cost)
 *         └ tool:<name> (TOOL, one per tool call: arguments, result, evidence id)
 *             └ agent:rule-checker (AGENT, a subagent session started by the `subagent` tool)
 * Child sessions run inside the parent process, so a child's agent span is parented to the most
 * recently opened `subagent` tool span.
 */
import { context, trace, SpanStatusCode, type Span } from '@opentelemetry/api';
import { getRun, checkBudget, addLlmCall, type RunState } from './run-state.ts';
import { emit, spanId, summarise, toolTarget } from './pipeline-trace.ts';

const MAX = 6000;
const clip = (s: unknown) => { const t = typeof s === 'string' ? s : JSON.stringify(s); return t && t.length > MAX ? t.slice(0, MAX) + `... [${t.length} chars]` : t ?? ''; };

/** The text of a pi message content (a string or text, tool call and thinking blocks). */
export function textOf(content: any): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((c: any) => (c.type === 'text' ? c.text : c.type === 'toolCall' ? `[tool call ${c.name} ${JSON.stringify(c.arguments)}]` : c.type === 'thinking' ? '' : '')).filter(Boolean).join('\n');
}

/** An assistant message in pi's shape: what one model request returned. */
export interface AssistantMessage {
    provider?: string;
    model?: string;
    usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; totalTokens?: number; cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number } };
    stopReason?: string;
    errorMessage?: string;
    content?: any[];
}

/** A tool result in pi's shape. */
export interface ToolResult { content?: any; details?: Record<string, any> }

interface SessionSpans { agent?: Span; agentStart?: number; llm?: Span; llmStart?: number; tools: Map<string, Span> }

/** Pipeline trace (pipeline-trace.ts): the phase of a session's events. */
const phaseOf = (run: RunState) => (run as any).tracePhase ?? (run.mode === 'rules' ? 'rules' : 'review');
const clip160 = (s: unknown) => (typeof s === 'string' && s.length > 160 ? s.slice(0, 160) + '…' : s);

export type Recorder = ReturnType<typeof createRecorder>;

export function createRecorder() {
    const tracer = trace.getTracer('arch-agent');
    const spans = new Map<string, SessionSpans>();
    const S = (id: string) => spans.get(id) ?? spans.set(id, { tools: new Map() }).get(id)!;
    const toolStarts = new Map<string, { t0: number; args: any }>();

    /** The open `subagent` tool call that started a child session: the one whose task text the child's prompt contains. */
    const parentCall = (run: RunState, prompt: string) =>
        [...run.openSubagentSpans].reverse().find((x) => x.task && prompt.includes(x.task.slice(0, 200))) ?? run.openSubagentSpans.at(-1);

    const label = (run: RunState, id: string, prompt = ''): string => {
        const known = run.sessions.get(id);
        if (known) return known.agent;
        const parent = parentCall(run, prompt);
        const n = [...run.sessions.values()].filter((s) => s.agent !== 'orchestrator').length + 1;
        const agent = id === run.rootSessionId ? 'orchestrator' : `${parent?.agentName ?? 'subagent'}#${n}`;
        run.sessions.set(id, { agent, parentToolCallId: parent?.toolCallId });
        return agent;
    };

    /** The file a tool call is about: a dossier candidate's file (candidate, record_verdict) or the path in its arguments. */
    const targetOf = (run: RunState, id: string, tool: string, args: any) => {
        const key = tool === 'candidate' ? args?.id : tool === 'record_verdict' ? args?.candidate : undefined;
        const unit = key !== undefined ? run.units.get(id) : undefined;
        const c = unit ? run.dossiers?.get(unit.id)?.candidates.find((x) => x.id.toLowerCase() === String(key).trim().toLowerCase()) : undefined;
        if (c?.path) return { target: c.path, target_kind: 'file' };
        if (c?.pair) return { target: c.pair.join('|'), target_kind: 'module-pair' };
        return toolTarget(tool, args);
    };

    /** Pipeline trace: the tool call's end, then the verdict or finding it recorded. */
    const traceToolEnd = (run: RunState, id: string, toolName: string, toolCallId: string, result: ToolResult | undefined, isError: boolean, span: Span, agentSpan: Span | undefined, out: string) => {
        const st = toolStarts.get(toolCallId);
        toolStarts.delete(toolCallId);
        const d = result?.details ?? {};
        const agent = label(run, id);
        emit({
            kind: 'end', phase: phaseOf(run), action: 'tool.call', span_id: spanId(span), parent_id: spanId(agentSpan) ?? null, agent, ...targetOf(run, id, toolName, st?.args),
            status: isError ? 'error' : d.rejected ? 'rejected' : 'ok', duration_ms: st ? Math.round((performance.now() - st.t0) * 10) / 10 : undefined,
            result: { tool: toolName, chars: out.length, evidence_id: d.evidenceId, rejected: d.rejected ? true : undefined, finding_id: d.findingId },
        });
        if (isError || d.rejected || !st) return;
        const a = st.args ?? {};
        if (toolName === 'record_verdict') {
            const unit = run.units.get(id);
            const c = unit ? run.dossiers?.get(unit.id)?.candidates.find((x) => x.id.toLowerCase() === String(a.candidate ?? '').trim().toLowerCase()) : undefined;
            emit({
                kind: 'point', phase: 'review', action: 'verdict', parent_id: spanId(span), agent,
                target: c?.path ?? c?.pair?.join('|') ?? a.locations?.[0]?.path, target_kind: c?.path ? 'file' : c?.pair ? 'module-pair' : 'file',
                result: { candidate: c?.key ?? a.candidate, verdict: a.verdict, finding_id: d.findingId, kind: a.kind, title: clip160(a.title), reason: clip160(a.reason), signals: c?.signals.map((x) => x.name), unit: unit?.id },
            });
        } else if (toolName === 'record_finding' && d.findingId) {
            const f = run.findings.find((x) => x.id === d.findingId);
            emit({
                kind: 'point', phase: 'review', action: 'finding', parent_id: spanId(span), agent, target: f?.locations?.[0]?.path, target_kind: 'file',
                result: { id: d.findingId, origin: f?.origin, kind: f?.kind, title: clip160(f?.title), candidate: f?.candidate, pointed_by: f?.pointed_by, unit: f?.unit },
            });
        } else if (toolName === 'record_registry') {
            emit({ kind: 'point', phase: 'rules', action: 'registry.recorded', parent_id: spanId(span), agent, result: { rules: run.registry?.rules.length, styles: run.registry?.styles.length } });
        }
    };

    return {
        label: (id: string) => label(getRun(), id),

        /** A session starts working on a prompt (a continuation of a traced run is ignored). */
        agentStart(id: string, prompt: string): void {
            const run = getRun();
            const s = S(id);
            if (s.agent) return;
            const agent = label(run, id, prompt);
            const parentSpan = run.parentSpans.get(id) ?? (id === run.rootSessionId ? run.rootSpan : parentCall(run, prompt)?.span ?? run.rootSpan);
            const parentCtx = parentSpan ? trace.setSpan(context.active(), parentSpan) : context.active();
            s.agent = tracer.startSpan(`agent:${agent}`, {
                attributes: {
                    'openinference.span.kind': 'AGENT', 'agent.name': agent, 'session.id': run.runId,
                    'arch.session_id': id, 'input.value': clip(prompt),
                },
            }, parentCtx);
            s.agentStart = performance.now();
            const unit = run.units.get(id);
            emit({
                kind: 'start', phase: phaseOf(run), action: 'agent.session', span_id: spanId(s.agent), parent_id: spanId(parentSpan) ?? null, agent,
                target: unit?.id ?? agent, target_kind: unit ? 'unit' : 'agent',
                args: unit ? { module: unit.module, files: unit.files.length, lines: unit.lines, layers: unit.layers } : undefined,
            });
        },

        /** A model request starts; `messages` are the request's messages in pi's shape (role, content). */
        llmStart(id: string, o: { provider: string; modelId: string; thinking?: string; messages: any[] }): void {
            const s = S(id);
            const parentCtx = s.agent ? trace.setSpan(context.active(), s.agent) : context.active();
            const attrs: Record<string, any> = {
                'openinference.span.kind': 'LLM', 'llm.provider': o.provider, 'llm.system': o.provider,
                'llm.model_name': o.modelId, 'llm.invocation_parameters': JSON.stringify({ thinking: o.thinking }),
                'session.id': getRun().runId,
            };
            const tail = o.messages.slice(-8);
            tail.forEach((m: any, k: number) => {
                attrs[`llm.input_messages.${k}.message.role`] = m.role === 'toolResult' ? 'tool' : m.role;
                attrs[`llm.input_messages.${k}.message.content`] = clip(textOf(m.content));
            });
            attrs['input.value'] = clip(tail.map((m: any) => `${m.role}: ${textOf(m.content)}`).join('\n\n'));
            s.llm?.end();
            s.llm = tracer.startSpan(`llm:${o.modelId || 'model'}`, { attributes: attrs }, parentCtx);
            s.llmStart = Date.now();
            emit({ kind: 'start', phase: phaseOf(getRun()), action: 'llm.call', span_id: spanId(s.llm), parent_id: spanId(s.agent) ?? null, agent: label(getRun(), id), target: `${o.provider}/${o.modelId}`, target_kind: 'model', args: { messages: o.messages.length } });
        },

        /** A model request ended: its tokens and cost go into the run. Returns the budget stop reason once it is exceeded. */
        llmEnd(id: string, m: AssistantMessage, extra: { costBasis?: string; request?: boolean } = {}): string | undefined {
            const run = getRun();
            const s = S(id);
            const u = m.usage ?? {};
            const cost = u.cost?.total ?? 0;
            const ms = s.llmStart ? Date.now() - s.llmStart : 0;
            addLlmCall(run, {
                sessionId: id, agent: label(run, id), model: `${m.provider ?? ''}/${m.model ?? ''}`,
                input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, reasoning: u.reasoning ?? 0,
                totalTokens: u.totalTokens ?? 0, cost, ms, at: new Date().toISOString(), ...(extra.costBasis ? { costBasis: extra.costBasis } : {}),
            }, !!extra.request);
            emit({
                kind: s.llm ? 'end' : 'point', phase: phaseOf(run), action: 'llm.call', span_id: spanId(s.llm), parent_id: spanId(s.agent) ?? null, agent: label(run, id),
                target: `${m.provider ?? ''}/${m.model ?? ''}`, target_kind: 'model', status: m.stopReason === 'error' ? 'error' : 'ok', duration_ms: ms,
                result: { stop_reason: m.stopReason ?? null, tool_calls: (m.content ?? []).filter((c: any) => c.type === 'toolCall').map((c: any) => c.name) },
                llm: { model: `${m.provider ?? ''}/${m.model ?? ''}`, input_tokens: u.input ?? 0, output_tokens: u.output ?? 0, cache_read_tokens: u.cacheRead ?? 0, cache_write_tokens: u.cacheWrite ?? 0, reasoning_tokens: u.reasoning ?? 0, total_tokens: u.totalTokens ?? 0, cost_usd: cost, ...(extra.costBasis ? { cost_basis: extra.costBasis } : {}) },
            });
            const span = s.llm;
            if (span) {
                const toolCalls = (m.content ?? []).filter((c: any) => c.type === 'toolCall');
                span.setAttributes({
                    'llm.output_messages.0.message.role': 'assistant',
                    'llm.output_messages.0.message.content': clip(textOf((m.content ?? []).filter((c: any) => c.type === 'text'))),
                    'output.value': clip(textOf(m.content)),
                    // Phoenix prices tokens itself from its model table: prompt must include cache reads and writes (with their
                    // details), or it derives completion = total - prompt and prices cache writes as output.
                    'llm.token_count.prompt': (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), 'llm.token_count.completion': u.output ?? 0,
                    'llm.token_count.total': u.totalTokens ?? 0, 'llm.token_count.prompt_details.cache_read': u.cacheRead ?? 0,
                    'llm.token_count.prompt_details.cache_write': u.cacheWrite ?? 0, 'llm.token_count.completion_details.reasoning': u.reasoning ?? 0,
                    'llm.cost.prompt': (u.cost?.input ?? 0) + (u.cost?.cacheRead ?? 0) + (u.cost?.cacheWrite ?? 0), 'llm.cost.completion': u.cost?.output ?? 0, 'llm.cost.total': cost,
                    'llm.stop_reason': m.stopReason ?? '',
                });
                toolCalls.forEach((c: any, k: number) => {
                    span.setAttribute(`llm.output_messages.0.message.tool_calls.${k}.tool_call.function.name`, c.name);
                    span.setAttribute(`llm.output_messages.0.message.tool_calls.${k}.tool_call.function.arguments`, clip(c.arguments));
                });
                if (m.stopReason === 'error') span.setStatus({ code: SpanStatusCode.ERROR, message: clip(m.errorMessage ?? 'error') });
                span.end();
                s.llm = undefined;
            }
            const exceeded = checkBudget(run);
            if (exceeded) run.rootSpan?.setAttribute('arch.budget_exceeded', exceeded);
            return exceeded;
        },

        /** Why a tool call must not run: the budget is used up (record_registry may still save the rules work). */
        blocked(toolName: string): string | undefined {
            const run = getRun();
            if (run.budgetExceeded && toolName !== 'record_registry') return `budget exhausted: ${run.budgetExceeded}`;
            return undefined;
        },

        toolStart(id: string, toolCallId: string, toolName: string, args: any): void {
            const run = getRun();
            const s = S(id);
            const parentCtx = s.agent ? trace.setSpan(context.active(), s.agent) : context.active();
            const span = tracer.startSpan(`tool:${toolName}`, {
                attributes: {
                    'openinference.span.kind': 'TOOL', 'tool.name': toolName, 'tool.parameters': clip(args),
                    'input.value': clip(args), 'session.id': run.runId,
                },
            }, parentCtx);
            s.tools.set(toolCallId, span);
            toolStarts.set(toolCallId, { t0: performance.now(), args });
            emit({ kind: 'start', phase: phaseOf(run), action: 'tool.call', span_id: spanId(span), parent_id: spanId(s.agent) ?? null, agent: label(run, id), ...targetOf(run, id, toolName, args), args: { tool: toolName, ...summarise(args) } });
            if (toolName === 'subagent') {
                const a = args ?? {};
                // A single launch ({agent, task}) or the named parallel workflow ({workflow: "parallel", args: {tasks: [...]}}).
                const tasks: any[] = a.task ? [{ agent: a.agent, task: a.task }] : a.args?.tasks ?? a.tasks ?? [];
                for (const t of tasks.length ? tasks : [{}]) {
                    run.openSubagentSpans.push({ toolCallId, span, agentName: t.agent ?? a.agent ?? 'subagent', task: typeof t.task === 'string' ? t.task : undefined });
                }
            }
        },

        toolEnd(id: string, toolCallId: string, toolName: string, result: ToolResult | undefined, isError: boolean): void {
            const run = getRun();
            const s = S(id);
            const span = s.tools.get(toolCallId);
            if (!span) return;
            const out = textOf(result?.content);
            span.setAttribute('output.value', clip(out));
            const ev = result?.details?.evidenceId;
            if (ev) span.setAttribute('arch.evidence_id', ev);
            if (result?.details?.rejected) span.setAttribute('arch.rejected', true);
            if (isError) span.setStatus({ code: SpanStatusCode.ERROR, message: clip(out).slice(0, 500) });
            span.end();
            traceToolEnd(run, id, toolName, toolCallId, result, isError, span, s.agent, out);
            s.tools.delete(toolCallId);
            run.openSubagentSpans = run.openSubagentSpans.filter((x) => x.toolCallId !== toolCallId);
        },

        /** The session finished its prompt: closes its agent span with the roll-ups and its last reply. */
        settled(id: string, lastText: string): void {
            const run = getRun();
            const s = S(id);
            const calls = run.llmCalls.filter((c) => c.sessionId === id);
            s.llm?.end(); s.llm = undefined;
            if (!s.agent) return;
            s.agent.setAttributes({
                'output.value': clip(lastText),
                // Roll-ups use arch.* names: Phoenix sums llm.* cost and tokens over a trace, so llm.* on parent spans would double-count.
                'arch.tokens_total': calls.reduce((t, c) => t + c.totalTokens, 0),
                'arch.cost_total': calls.reduce((t, c) => t + c.cost, 0),
                'arch.llm_calls': calls.length,
            });
            s.agent.end();
            const unit = run.units.get(id);
            emit({
                kind: 'end', phase: phaseOf(run), action: 'agent.session', span_id: spanId(s.agent), agent: label(run, id), target: unit?.id ?? label(run, id), target_kind: unit ? 'unit' : 'agent',
                duration_ms: s.agentStart ? Math.round(performance.now() - s.agentStart) : undefined,
                result: { llm_calls: calls.length, tokens: calls.reduce((t, c) => t + c.totalTokens, 0), cost_usd: calls.reduce((t, c) => t + c.cost, 0) },
            });
            s.agent = undefined;
        },
    };
}
