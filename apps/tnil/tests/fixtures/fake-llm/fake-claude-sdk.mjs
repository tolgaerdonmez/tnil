/**
 * A fake @anthropic-ai/claude-agent-sdk for the resume tests: no process, no login, no plan usage. Each session is a
 * reviewer that rejects every candidate of its dossier in its first turn and answers "done" to every other prompt; each
 * turn is one model request of 1M input tokens ($0.12 at Haiku's price).
 *
 * FAKE_CLAUDE_LOG: file that gets one JSON line per finished turn ({ unit, turn }) and per hang ({ unit, hang: true }).
 * FAKE_CLAUDE_HANG_UNIT: the review unit whose first turn never ends, so the test can interrupt the run there.
 */
import { appendFileSync } from 'node:fs';

const LOG = process.env.FAKE_CLAUDE_LOG;
const HANG = process.env.FAKE_CLAUDE_HANG_UNIT;
const log = (r) => { if (LOG) appendFileSync(LOG, JSON.stringify(r) + '\n'); };

export const tool = (name, description, shape, handler) => ({ name, description, shape, handler });
export const createSdkMcpServer = (o) => ({ type: 'sdk', name: o.name, tools: o.tools });

export function query({ prompt, options }) {
    const tools = new Map(options.mcpServers.tnil.tools.map((t) => [t.name, t]));
    const model = options.model;
    const out = [];
    const totals = {};
    let wake = null;
    let done = false;
    let unit = null;
    const emit = (m) => { out.push(m); wake?.(); };
    (async () => {
        let turn = 0;
        for await (const m of prompt) {
            const text = String(m.message.content);
            unit ??= /Dossier of review unit (\S+?):/.exec(text)?.[1] ?? null;
            turn++;
            if (HANG && unit === HANG) { log({ unit, hang: true }); await new Promise(() => setInterval(() => {}, 60_000)); }
            if (turn === 1) {
                for (const id of new Set([...text.matchAll(/^(K\d+)\s/gm)].map((x) => x[1]))) {
                    await tools.get('record_verdict')?.handler({ candidate: id, verdict: 'rejected', reason: 'The fake reviewer of the resume tests rejects every candidate.' }, {});
                }
            }
            const usage = { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
            emit({ type: 'stream_event', event: { type: 'message_start', message: { model, usage } } });
            emit({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } } });
            const t = (totals[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
            t.inputTokens += usage.input_tokens;
            t.costUSD += 0.12;
            emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
            emit({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1, modelUsage: structuredClone(totals) });
            log({ unit, turn });
        }
        done = true;
        wake?.();
    })();
    return {
        interrupt: async () => {},
        close: () => { done = true; wake?.(); },
        accountInfo: async () => ({ subscriptionType: 'test' }),
        async *[Symbol.asyncIterator]() {
            for (;;) {
                if (out.length) { yield out.shift(); continue; }
                if (done) return;
                await new Promise((r) => { wake = r; });
                wake = null;
            }
        },
    };
}
