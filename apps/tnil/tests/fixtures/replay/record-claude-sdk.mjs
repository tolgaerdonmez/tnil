/**
 * The real @anthropic-ai/claude-agent-sdk (arch-agent's own dependency) with query() wrapped: each model answer of a
 * session is appended to <TNIL_RECORD>/claude.jsonl (see record.mjs). The other functions arch-agent uses are the real ones.
 */
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const req = createRequire(new URL('../../../../arch-agent/package.json', import.meta.url));
const sdk = await import(pathToFileURL(req.resolve('@anthropic-ai/claude-agent-sdk')).href);
export const { tool, createSdkMcpServer, getSessionInfo, getSessionMessages, listSessions, tagSession, renameSession } = sdk;

const FILE = path.join(process.env.TNIL_RECORD ?? '.', 'claude.jsonl');

export function query(args) {
    let unit = null;
    let turn = 0;
    const prompt = (async function* () {
        for await (const m of args.prompt) {
            unit ??= /Dossier of review unit (\S+?):/.exec(String(m?.message?.content ?? ''))?.[1] ?? null;
            yield m;
        }
    })();
    const q = sdk.query({ ...args, prompt });
    let cur = null;
    const flush = () => {
        if (!cur) return;
        appendFileSync(FILE, JSON.stringify({ provider: 'claude', model: args.options?.model, unit, turn: turn++, text: cur.text, calls: cur.calls, finish: cur.finish, usage: cur.usage }) + '\n');
        cur = null;
    };
    const wrapped = (async function* () {
        for await (const m of q) {
            if (m.type === 'stream_event' && m.event?.type === 'message_start') {
                flush();
                const u = m.event.message?.usage ?? {};
                cur = { text: '', calls: [], finish: null, usage: { input: u.input_tokens ?? 0, output: 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 } };
            } else if (m.type === 'stream_event' && m.event?.type === 'message_delta' && cur) {
                cur.usage.output = m.event.usage?.output_tokens ?? cur.usage.output;
                cur.finish = m.event.delta?.stop_reason ?? cur.finish;
            } else if (m.type === 'assistant' && cur && !m.parent_tool_use_id) {
                for (const c of m.message?.content ?? []) {
                    if (c.type === 'text') cur.text += c.text;
                    if (c.type === 'tool_use') cur.calls.push({ name: String(c.name).replace(/^mcp__tnil__/, ''), args: c.input ?? {} });
                }
            } else if (m.type === 'result') flush();
            yield m;
        }
        flush();
    })();
    return new Proxy(q, { get: (t, k) => (k === Symbol.asyncIterator ? () => wrapped[Symbol.asyncIterator]() : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
}
