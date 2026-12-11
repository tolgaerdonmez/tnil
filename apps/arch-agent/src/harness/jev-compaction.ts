/**
 * Jev-guided compaction for pi-durable sessions (--compact-at): pi-durable's beforeCompact hook hands the summarized
 * span to fast-jev-compaction's engine (the pinned fast-jev-compaction-pi package, used as a library: its pi-coding-agent
 * extension cannot load into pi-durable). Jev decides which tool calls and results of the span to drop or truncate and
 * the rest stays verbatim, rendered as the compaction's summary. Without TYPESAFE_API_KEY, or when Jev declines or
 * fails, the hook declines and pi-durable's own summary runs on the session's model. Settings: .pi/fast-jev-compaction.json.
 * Each compaction is recorded in the run (compaction.json, its Jev cost in cost.json).
 */
import { loadConfigFiles, resolveApiKey } from 'fast-jev-compaction-pi/lib/config.js';
import { createJevAsker, describeOutcome, runFastJevCompaction } from 'fast-jev-compaction-pi/lib/handler.js';
import { addLlmCall, getRun } from '../run-state.ts';
import { APP } from '../app.ts';

const textOf = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((p: any) => (typeof p === 'string' ? p : p?.type === 'text' ? String(p.text ?? '') : p?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
};

/** pi-ai messages (pi-durable's model context) in fast-jev's shape: tool results become user messages, as in its engine. */
function toFastJev(messages: readonly any[]): any[] {
    const out: any[] = [];
    for (const m of messages) {
        if (m.role === 'user') out.push({ role: 'user', text: textOf(m.content), toolUses: [] });
        else if (m.role === 'assistant') {
            const text = (m.content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n');
            const toolUses = (m.content ?? []).filter((b: any) => b?.type === 'toolCall' && typeof b.id === 'string').map((b: any) => ({ tool_use_id: b.id, tool: b.name, input: b.arguments && typeof b.arguments === 'object' ? b.arguments : {} }));
            out.push({ role: 'assistant', text, toolUses });
        } else if (m.role === 'toolResult') {
            out.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: String(m.toolCallId ?? ''), text: textOf(m.content), isError: m.isError === true }] });
        }
    }
    return out;
}

/** Jev's catalogue price per 1M input tokens (jev-axi config, 2026-11-28); output is free. */
const JEV_INPUT_PER_M = 0.042;

export async function jevCompaction(key: string, c: { reason: string; messages: readonly unknown[]; firstKept: string; instructions?: string }): Promise<{ kind: 'decline' } | { kind: 'summary'; summary: string }> {
    const run = getRun();
    const agent = run.sessions.get(key)?.agent ?? key;
    const at = new Date().toISOString();
    const record = (engine: string, extra: Record<string, unknown> = {}) => run.compactions.push({ sessionId: key, agent, reason: c.reason, engine, at, ...extra });
    let config: any;
    try { config = loadConfigFiles(APP).config; } catch { record('builtin-summary', { why: 'invalid fast-jev config' }); return { kind: 'decline' }; }
    const apiKey = resolveApiKey(config);
    if (!apiKey || (c.instructions && c.instructions.trim())) { record('builtin-summary'); return { kind: 'decline' }; }
    try {
        const outcome: any = await runFastJevCompaction({
            spanMessages: toFastJev(c.messages as any[]), firstKeptEntryId: c.firstKept, tokensBefore: 0, config,
            asker: createJevAsker({ ...config, apiKey, gateway: config.gateway === true }, undefined),
        } as any);
        const u = outcome.usage;
        if (u?.input) {
            addLlmCall(run, { sessionId: key, agent: `${agent} (compaction)`, model: 'typesafe/jev-latest', input: u.input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
                totalTokens: u.input, cost: (u.input * JEV_INPUT_PER_M) / 1e6, ms: 0, at });
        }
        if (!outcome.ok || !outcome.entry?.summary) { record('builtin-summary', { why: describeOutcome(outcome) }); return { kind: 'decline' }; }
        record('jev', { stats: outcome.result?.stats ?? null });
        console.log(`  [${agent}] compaction (jev): ${describeOutcome(outcome)}`);
        return { kind: 'summary', summary: outcome.entry.summary };
    } catch (e) {
        record('builtin-summary', { why: (e as Error).message });
        return { kind: 'decline' };
    }
}
