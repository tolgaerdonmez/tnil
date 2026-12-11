/**
 * The fake harness of the durability tests: the reference implementation of the harness interface
 * (arch-agent's src/harness/types.ts), with the scripted reviewer (scenario.mjs) as its model and a JSON-lines store
 * (fake-harness.jsonl in the stage's output directory) as its durable conversation store. hooks.mjs loads it in place
 * of src/harness/pi-durable.ts when FAKE_HARNESS=1.
 *
 * Like pi-durable it commits each model answer before running its tool calls, runs a call the process died during
 * again under the same call id (tnil's tool layer then returns the stored result if the call had finished), and
 * continues an interrupted prompt without a continuation message. A request it died during is sent again.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { INPUT_TOKENS, hangs, logRequest, never, respond } from './scenario.mjs';

const SRC = new URL('../../../../arch-agent/src/', import.meta.url);
const { getRun } = await import(new URL('run-state.ts', SRC).href);
const { crashPoint } = await import(new URL('crash.ts', SRC).href);
const { llmStarted, rec, runTool, sessionRecord, toolContext, toolsOf } = await import(new URL('harness/common.ts', SRC).href);

export const STORE = 'fake-harness.jsonl';

export async function openPiDurable(o) {
    const file = path.join(o.dir, STORE);
    if (!o.resume) rmSync(file, { force: true });
    const recs = [];
    if (existsSync(file)) for (const l of readFileSync(file, 'utf8').split('\n')) { try { if (l.trim()) recs.push(JSON.parse(l)); } catch { /* a torn line */ } }
    const append = (r) => { appendFileSync(file, JSON.stringify(r) + '\n'); recs.push(r); };
    const stopped = new Set();

    const session = async (spec) => {
        const key = spec.key;
        const { tools, hooks } = toolsOf(spec.extensions);
        sessionRecord(key, 'fake', key, spec.state);
        const model = spec.model;
        const subscribers = new Set();
        const fire = (e) => { for (const f of subscribers) { try { f(e); } catch { /* a logger */ } } };
        const history = () => recs.filter((r) => r.t === 'msg' && r.key === key).map((r) => r.msg);
        let n = 0;
        return {
            sessionId: key,
            subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
            async prompt(text, id) {
                const rid = `${key}#${id ?? ++n}`;
                if (recs.some((r) => r.t === 'done' && r.rid === rid)) return;
                if (getRun().budgetExceeded) return;
                stopped.delete(key);
                if (!recs.some((r) => r.t === 'sub' && r.rid === rid)) { append({ t: 'sub', key, rid }); append({ t: 'msg', key, msg: { role: 'user', text } }); }
                rec.agentStart(key, text);
                let reply = '';
                for (let step = 0; step < 100; step++) {
                    const h = history();
                    const last = h.at(-1);
                    // Tool calls of the last committed answer that have no result yet: run them (again) under their ids.
                    if (last?.role === 'assistant' && last.calls?.length) {
                        for (const c of last.calls) {
                            if (h.some((m) => m.role === 'tool' && m.id === c.id)) continue;
                            const r = await runTool({ key, callId: c.id, name: c.name, args: c.args, tool: tools.get(c.name), hooks, ctx: toolContext(key, () => stopped.add(key), model), fire });
                            append({ t: 'msg', key, msg: { role: 'tool', id: c.id, text: String(r.content?.[0]?.text ?? ''), isError: !!r.isError } });
                        }
                        continue;
                    }
                    if (last?.role === 'assistant') { reply = last.text; break; }
                    if (getRun().budgetExceeded || stopped.has(key)) { rec.settled(key, ''); return; }
                    llmStarted(key);
                    rec.llmStart(key, { provider: model.provider, modelId: model.id, thinking: spec.thinking, messages: [] });
                    const r = respond(h);
                    if (hangs(r.unit)) await never();
                    logRequest('fake', r.unit);
                    const calls = (r.calls ?? []).map((c, k) => ({ id: `fake_${r.unit}_${h.length}_${k}`, ...c }));
                    const cost = (INPUT_TOKENS * 0.1) / 1e6;
                    const exceeded = rec.llmEnd(key, {
                        provider: model.provider, model: model.id, stopReason: calls.length ? 'toolUse' : 'stop',
                        content: [{ type: 'text', text: r.text ?? '' }, ...calls.map((c) => ({ type: 'toolCall', name: c.name, arguments: c.args }))],
                        usage: { input: INPUT_TOKENS, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: INPUT_TOKENS, cost: { total: cost } },
                    }, { request: true });
                    append({ t: 'msg', key, msg: { role: 'assistant', text: r.text ?? '', calls } });
                    crashPoint('llm_end');
                    if (exceeded) { rec.settled(key, ''); return; }
                }
                append({ t: 'done', rid });
                rec.settled(key, reply);
            },
            dispose() {},
        };
    };

    return {
        id: 'fake',
        capabilities: { ownCompaction: false, retriesInFlightRequest: true, resumesTurnsSilently: true },
        session,
        interruptAll() { for (const r of recs) if (r.key) stopped.add(r.key); },
        async close() {},
    };
}
