/**
 * A fake Anthropic Messages API (POST /v1/messages, streamed) for the anthropic provider's tests: every request to
 * api.anthropic.com is sent here by preload.mjs (FAKE_ANTHROPIC_URL). Like openrouter-server.mjs it answers with a
 * responder (scenario.mjs's respond) and logs each answered request to the log file of the moment ({ by: 'pi', unit,
 * model }). It also keeps what authenticated each request (seen: the API key, an Authorization header, the betas and
 * the user agent), so the tests can check that only the API key went out.
 * It keeps message threads (the message-threads beta pi uses on api.anthropic.com): a `thread: { type: 'create' }`
 * request starts one, a `continue` sends only the new messages after its previous reply, and a continue of an unknown
 * reply is refused with `thread_not_found`, on which pi resends the whole conversation as a new thread.
 * Options of the moment: log, respond, stallAt (the n-th request gets headers and no data), hangUnit (never answered),
 * rateLimitAt (the n-th request is refused with a 429 and Retry-After: 0, and not counted as answered).
 */
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { INPUT_TOKENS, respond as scripted } from './scenario.mjs';

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p?.type === 'text' ? p.text ?? '' : '')).join('') : '');
const blocks = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : []);

/** Anthropic messages as the responders' conversation. */
function conversation(messages) {
    const out = [];
    for (const m of messages) {
        if (m.role === 'system') continue;
        const bs = blocks(m.content);
        if (m.role === 'assistant') {
            out.push({ role: 'assistant', text: textOf(bs), calls: bs.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} })) });
            continue;
        }
        for (const b of bs.filter((x) => x.type === 'tool_result')) {
            const text = textOf(b.content);
            out.push({ role: 'tool', id: b.tool_use_id, text, isError: !!b.is_error || /^(blocked|interrupted)/i.test(text) });
        }
        const text = textOf(bs);
        if (text || !bs.some((b) => b.type === 'tool_result')) out.push({ role: 'user', text });
    }
    return out;
}

export function startFakeAnthropic() {
    const state = { log: '', respond: scripted, stallAt: 0, hangUnit: '', rateLimitAt: 0, count: 0, attempts: 0, rateLimited: 0, seen: [] };
    /** Reply id -> the thread's conversation up to and with that reply. */
    const threads = new Map();
    const handle = async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const h = req.headers;
        state.seen.push({ path: req.url, apiKey: h['x-api-key'] ?? null, authorization: h.authorization ?? null, beta: h['anthropic-beta'] ?? '', userAgent: h['user-agent'] ?? '' });
        if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
        if (state.rateLimitAt && ++state.attempts === state.rateLimitAt) {
            state.rateLimited++;
            res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed the rate limit for your organization' } }));
            return;
        }
        const body = JSON.parse(raw || '{}');
        const prev = body.thread?.type === 'continue' ? body.thread.previous_message_id : null;
        if (prev && !threads.has(prev)) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `thread of ${prev} not found`, details: { error_code: 'thread_not_found' } } }));
            return;
        }
        const messages = [...(prev ? threads.get(prev) : []), ...(body.messages ?? [])];
        const history = conversation(messages);
        const r = state.respond(history);
        if (state.hangUnit && r.unit === state.hangUnit) return;
        const n = ++state.count;
        if (state.log) appendFileSync(state.log, JSON.stringify({ by: 'pi', unit: r.unit, model: body.model, ...(r.divergence ? { divergence: true } : {}) }) + '\n');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (state.stallAt && n === state.stallAt) { res.write(': stalled\n\n'); return; }
        const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        const u = r.usage ?? { input: INPUT_TOKENS, output: 0 };
        const k = history.filter((m) => m.role === 'assistant').length;
        send('message_start', { message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: u.input ?? 0, output_tokens: 0, cache_read_input_tokens: u.cacheRead ?? 0, cache_creation_input_tokens: 0 } } });
        let i = 0;
        if (r.text) {
            send('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
            send('content_block_delta', { index: i, delta: { type: 'text_delta', text: r.text } });
            send('content_block_stop', { index: i++ });
        }
        for (const [j, c] of (r.calls ?? []).entries()) {
            send('content_block_start', { index: i, content_block: { type: 'tool_use', id: `toolu_${r.unit}_${k}_${j}`, name: c.name, input: {} } });
            send('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.args) } });
            send('content_block_stop', { index: i++ });
        }
        const id = `msg_${n}`;
        if (body.thread) threads.set(id, [...messages, { role: 'assistant', content: [
            ...(r.text ? [{ type: 'text', text: r.text }] : []),
            ...(r.calls ?? []).map((c, j) => ({ type: 'tool_use', id: `toolu_${r.unit}_${k}_${j}`, name: c.name, input: c.args })),
        ] }]);
        send('message_delta', { delta: { stop_reason: r.calls?.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: u.output ?? 0 } });
        send('message_stop', {});
        res.end();
    };
    const server = createServer((req, res) => { handle(req, res).catch((e) => { res.writeHead(500).end(String(e)); }); });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}
