/**
 * A fake @anthropic-ai/claude-agent-sdk for the durability tests: no process, no login, no plan usage. It answers with
 * the scripted reviewer (scenario.mjs) and persists each session's transcript under FAKE_CLAUDE_STORE (one JSON file per
 * session id, as Claude Code keeps its transcripts), message by message, so `resume` continues a session another
 * process started. Each file also keeps the session's title, tag and cwd (getSessionInfo, listSessions, tagSession). Tool calls reach tnil's MCP handlers with their tool_use id in _meta, as Claude Code passes it.
 * As Claude Code does, a closed query saves its usage totals and a resumed one continues from them (a killed process
 * saves none).
 *
 * FAKE_PLAN_LIMIT_AT=n: the n-th request of this process is refused by the plan limit (a rejected rate-limit event).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { INPUT_TOKENS, hangs, logRequest, never, respond as scripted } from './scenario.mjs';
import { replayResponder } from './replay.mjs';

// FAKE_REPLAY: answer from a recording (replay.mjs) instead of the scripted reviewer.
const respond = process.env.FAKE_REPLAY ? replayResponder(process.env.FAKE_REPLAY) : scripted;

const STORE = process.env.FAKE_CLAUDE_STORE;
const PLAN_LIMIT_AT = Number(process.env.FAKE_PLAN_LIMIT_AT || 0);
let requests = 0;

export const tool = (name, description, shape, handler) => ({ name, description, shape, handler });
export const createSdkMcpServer = (o) => ({ type: 'sdk', name: o.name, tools: o.tools });
const file = (id) => path.join(STORE, `${id}.json`);
const load = (id) => (STORE && existsSync(file(id)) ? JSON.parse(readFileSync(file(id), 'utf8')) : null);
const info = (id, s) => ({ sessionId: id, customTitle: s.title, tag: s.tag, cwd: s.cwd });
export async function getSessionInfo(id, o = {}) { const s = load(id); return s && (!o.dir || s.cwd === o.dir) ? info(id, s) : undefined; }
export async function listSessions(o = {}) {
    if (!STORE || !existsSync(STORE)) return [];
    return readdirSync(STORE).map((f) => [f.replace(/\.json$/, ''), load(f.replace(/\.json$/, ''))]).filter(([, s]) => s && (!o.dir || s.cwd === o.dir)).map(([id, s]) => info(id, s));
}
export async function tagSession(id, tag) { const s = load(id); if (!s) throw new Error(`no session ${id}`); s.tag = tag; writeFileSync(file(id), JSON.stringify(s)); }

export function query({ prompt, options }) {
    const id = options.resume ?? options.sessionId;
    const tools = new Map(options.mcpServers.tnil.tools.map((t) => [t.name, t]));
    const model = options.model;
    const prior = options.resume ? load(id) : null;
    const meta = prior ? { title: prior.title, tag: prior.tag, cwd: prior.cwd } : { title: options.title, tag: undefined, cwd: options.cwd };
    const history = prior?.history ?? [];
    const save = () => {
        if (!STORE) return;
        mkdirSync(STORE, { recursive: true });
        const tag = load(id)?.tag ?? meta.tag;
        writeFileSync(file(id), JSON.stringify({ ...meta, tag, history, totals: load(id)?.totals }));
    };
    // A resumed session whose last turn was cut off in a tool call: the call gets an error result, as Claude Code closes it.
    const lastCalls = history.at(-1)?.role === 'assistant' ? history.at(-1).calls ?? [] : [];
    for (const c of lastCalls) history.push({ role: 'tool', id: c.id, text: 'interrupted', isError: true });
    const out = [];
    const totals = prior?.totals ?? {};
    let wake = null;
    let done = false;
    let interrupted = false;
    const emit = (m) => { out.push(m); wake?.(); };
    (async () => {
        for await (const m of prompt) {
            history.push({ role: 'user', text: String(m.message.content) });
            save();
            interrupted = false;
            let stop = 'success';
            let answered = false;
            for (let step = 0; step < 100 && !interrupted; step++) {
                const r = respond(history);
                if (hangs(r.unit)) await never();
                requests++;
                logRequest('claude', r.unit, r.divergence ? { divergence: true } : {});
                if (PLAN_LIMIT_AT && requests === PLAN_LIMIT_AT) {
                    emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', overageStatus: 'rejected', rateLimitType: 'five_hour', resetsAt: 2000000000 } });
                    stop = 'error_during_execution';
                    break;
                }
                const u = r.usage ?? { input: INPUT_TOKENS, output: 0, cacheRead: 0, cacheWrite: 0 };
                emit({ type: 'stream_event', event: { type: 'message_start', message: { model, usage: { input_tokens: u.input ?? 0, output_tokens: 0, cache_read_input_tokens: u.cacheRead ?? 0, cache_creation_input_tokens: u.cacheWrite ?? 0 } } } });
                await new Promise((res) => setImmediate(res));
                const calls = (r.calls ?? []).map((c, k) => ({ id: `toolu_${r.unit}_${history.length}_${k}`, ...c }));
                history.push({ role: 'assistant', text: r.text ?? '', calls });
                save();
                const t = (totals[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
                t.inputTokens += u.input ?? 0;
                t.outputTokens += u.output ?? 0;
                t.cacheReadInputTokens += u.cacheRead ?? 0;
                t.cacheCreationInputTokens += u.cacheWrite ?? 0;
                emit({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: u.output ?? 0 } } });
                emit({ type: 'assistant', message: { content: [...(r.text ? [{ type: 'text', text: r.text }] : []), ...calls.map((c) => ({ type: 'tool_use', id: c.id, name: `mcp__tnil__${c.name}`, input: c.args }))] } });
                await new Promise((res) => setImmediate(res));
                if (!calls.length) { answered = true; break; }
                for (const c of calls) {
                    const res = await tools.get(c.name).handler(c.args, { _meta: { 'claudecode/toolUseId': c.id } });
                    history.push({ role: 'tool', id: c.id, text: String(res?.content?.[0]?.text ?? ''), isError: !!res?.isError });
                    save();
                }
            }
            emit({ type: 'result', subtype: interrupted && !answered ? 'error_during_execution' : stop, is_error: stop !== 'success', result: 'done', num_turns: 1, modelUsage: structuredClone(totals) });
        }
        done = true;
        wake?.();
    })();
    return {
        interrupt: async () => { interrupted = true; },
        close: () => { const s = load(id); if (s) writeFileSync(file(id), JSON.stringify({ ...s, totals })); done = true; wake?.(); },
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ session: { model_usage: structuredClone(totals) } }),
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
