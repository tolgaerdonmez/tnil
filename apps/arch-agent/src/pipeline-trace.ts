/**
 * Pipeline trace: append-only JSONL events of one run (schema: apps/pipeline-replay/README.md, "Event log").
 *
 * Off unless PIPELINE_TRACE_FILE names the log; PIPELINE_TRACE=0 turns it off even then. The pipeline runner
 * (apps/pipeline-replay) sets PIPELINE_TRACE_FILE, PIPELINE_RUN_ID, PIPELINE_TRACE_ID and PIPELINE_PARENT_SPAN_ID so that
 * every component writes into one log under one run id.
 *
 * arch-agent already exports OpenTelemetry spans to Phoenix (tracing.ts, recorder.ts). Its events reuse those
 * spans' ids, so a span in the event log and the same span in Phoenix have one id, and with PIPELINE_TRACE_ID the
 * agent's spans join the pipeline's trace (rootContext). pi may load the extensions as separate module instances,
 * so the writer lives on globalThis like the run state.
 */
import { closeSync, openSync, writeSync } from 'node:fs';
import { context, ROOT_CONTEXT, trace, TraceFlags, type Context, type Span } from '@opentelemetry/api';

export const COMPONENT = 'arch-agent';
type Json = Record<string, unknown>;

export interface TraceEvent {
    kind: 'start' | 'end' | 'point';
    phase: string;
    action: string;
    span_id?: string;
    parent_id?: string | null;
    target?: string;
    target_kind?: string;
    args?: Json;
    result?: Json;
    status?: string;
    duration_ms?: number;
    agent?: string;
    llm?: Json;
    trace_id?: string;
}

interface Writer { fd: number | null; runId: string; parent: string | null; traceId: string | null; component: string }
const KEY = Symbol.for('hackatum26.arch-agent.pipeline-trace');

function writer(): Writer {
    const g = globalThis as any;
    if (!g[KEY]) {
        const env = process.env;
        const file = env.PIPELINE_TRACE === '0' ? null : env.PIPELINE_TRACE_FILE || null;
        g[KEY] = { fd: file ? openSync(file, 'a') : null, runId: env.PIPELINE_RUN_ID || '', parent: env.PIPELINE_PARENT_SPAN_ID || null, traceId: env.PIPELINE_TRACE_ID || null, component: COMPONENT } satisfies Writer;
    }
    return g[KEY];
}

export const traceEnabled = (): boolean => writer().fd !== null;

/** The component events are written for: arch-agent, or arch-reference when the reference swarm uses this code. */
export function setTraceComponent(component: string): void { writer().component = component; }

/** Sets the run id events carry when the pipeline runner gave none (the arch-agent run id). */
export function setTraceRunId(runId: string): void { const w = writer(); if (!w.runId) w.runId = runId; }

/** The span the pipeline runner opened for this process (PIPELINE_PARENT_SPAN_ID), or null. */
export const pipelineParent = (): string | null => writer().parent;

export function emit(e: TraceEvent): void {
    const w = writer();
    if (w.fd === null) return;
    const out: Json = { v: 1, ts: new Date().toISOString(), run_id: w.runId, component: w.component };
    for (const [k, v] of Object.entries(e)) if (v !== undefined && v !== null) out[k] = v;
    writeSync(w.fd, JSON.stringify(out) + '\n');
}

export function closeTrace(): void {
    const w = writer();
    if (w.fd !== null) { closeSync(w.fd); w.fd = null; }
}

/** OpenTelemetry context the run's root span starts in: the pipeline's span when the runner gave one, else none. */
export function rootContext(): Context {
    const w = writer();
    if (!w.traceId || !w.parent || !/^[0-9a-f]{32}$/.test(w.traceId) || !/^[0-9a-f]{16}$/.test(w.parent)) return context.active();
    return trace.setSpanContext(ROOT_CONTEXT, { traceId: w.traceId, spanId: w.parent, traceFlags: TraceFlags.SAMPLED, isRemote: true });
}

export const spanId = (s: Span | undefined): string | undefined => s?.spanContext().spanId;
/** The parent span id OpenTelemetry recorded for a span (SDK spans keep it), or the fallback. */
export const parentOf = (s: Span | undefined, fallback: string | null = null): string | null =>
    (s as any)?.parentSpanContext?.spanId ?? (s as any)?.parentSpanId ?? fallback;

const MAX = 160;
/** A short, flat summary of tool arguments: long strings clipped, arrays and objects shortened. */
export function summarise(args: unknown): Json | undefined {
    if (!args || typeof args !== 'object') return undefined;
    const out: Json = {};
    for (const [k, v] of Object.entries(args as Json)) {
        if (typeof v === 'string') out[k] = v.length > MAX ? v.slice(0, MAX) + '…' : v;
        else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
        else if (Array.isArray(v)) out[k] = v.length <= 3 && v.every((x) => typeof x !== 'object') ? v : `[${v.length} items]`;
        else if (v && typeof v === 'object') out[k] = '{…}';
    }
    return out;
}

/** The file or thing a tool call is about, for the replay: a path, a candidate, a query. */
export function toolTarget(tool: string, args: any): { target?: string; target_kind?: string } {
    if (!args || typeof args !== 'object') return {};
    const p = args.path ?? args.file ?? args.target_path ?? args.locations?.[0]?.path;
    if (typeof p === 'string' && p) return { target: p, target_kind: 'file' };
    if (typeof args.candidate === 'string') return { target: args.candidate, target_kind: 'candidate' };
    if (typeof args.module === 'string') return { target: args.module, target_kind: 'module' };
    const q = args.query ?? args.pattern ?? args.rule_id;
    if (typeof q === 'string') return { target: q.slice(0, MAX), target_kind: tool === 'check_rule' ? 'rule' : 'query' };
    return {};
}

/**
 * A pipeline phase: an OpenTelemetry CHAIN span (so Phoenix shows the non-LLM steps) and its start and end events.
 * fn may fill the result object.
 */
export async function phase<T>(name: string, action: string, parent: Span | undefined, runId: string, fn: (result: Json, span: Span) => T | Promise<T>, args?: Json): Promise<T> {
    const tracer = trace.getTracer('arch-agent');
    const span = tracer.startSpan(`phase:${name}`, { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': runId, 'input.value': JSON.stringify(args ?? {}) } }, parent ? trace.setSpan(context.active(), parent) : context.active());
    const t0 = performance.now();
    emit({ kind: 'start', phase: name, action, span_id: spanId(span), parent_id: spanId(parent) ?? pipelineParent(), args });
    const result: Json = {};
    let status = 'ok';
    try {
        return await context.with(trace.setSpan(context.active(), span), () => fn(result, span));
    } catch (e) {
        status = 'error';
        result.error = String((e as Error)?.message ?? e);
        throw e;
    } finally {
        span.setAttribute('output.value', JSON.stringify(result));
        span.end();
        emit({ kind: 'end', phase: name, action, span_id: spanId(span), parent_id: spanId(parent) ?? pipelineParent(), status, result, duration_ms: Math.round((performance.now() - t0) * 10) / 10 });
    }
}
