/**
 * A fake OpenRouter (OpenAI chat completions, streamed) for the pi harness's tests: every request to openrouter.ai is
 * sent here by preload.mjs (FAKE_OPENROUTER_URL). It answers with a responder (scenario.mjs's respond, or a recording's
 * through replay.mjs) and logs each answered request to the log file of the moment ({ by: 'pi', unit }).
 * Options of the moment: log, respond, stallAt (the n-th request gets headers and no data), hangUnit (never answered).
 */
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { INPUT_TOKENS, respond as scripted } from './scenario.mjs';

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p?.text ?? '').join('') : '');

/** OpenAI messages as the responders' conversation. */
function conversation(messages) {
    const out = [];
    for (const m of messages) {
        if (m.role === 'user') out.push({ role: 'user', text: textOf(m.content) });
        else if (m.role === 'assistant') out.push({ role: 'assistant', text: textOf(m.content), calls: (m.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function?.name, args: JSON.parse(c.function?.arguments || '{}') })) });
        else if (m.role === 'tool') out.push({ role: 'tool', id: m.tool_call_id, text: textOf(m.content), isError: /^(blocked|interrupted)/i.test(textOf(m.content)) });
    }
    return out;
}

export function startFakeOpenRouter() {
    const state = { log: '', respond: scripted, stallAt: 0, hangUnit: '', count: 0 };
    const handle = async (req, res) => {
        if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { limit: null, limit_remaining: null } })); return; }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || '{}');
        const history = conversation(body.messages ?? []);
        const r = state.respond(history);
        if (state.hangUnit && r.unit === state.hangUnit) return;
        const n = ++state.count;
        if (state.log) appendFileSync(state.log, JSON.stringify({ by: 'pi', unit: r.unit, ...(r.divergence ? { divergence: true } : {}) }) + '\n');
        if (state.stallAt && n === state.stallAt) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': stalled\n\n'); return; }
        const id = `gen-${n}`;
        const chunk = (choices, extra = {}) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: body.model, choices, ...extra })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const k = history.filter((m) => m.role === 'assistant').length;
        const delta = { role: 'assistant', ...(r.text ? { content: r.text } : {}) };
        if (r.calls?.length) delta.tool_calls = r.calls.map((c, j) => ({ index: j, id: `call_${r.unit}_${k}_${j}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
        res.write(chunk([{ index: 0, delta, finish_reason: null }]));
        res.write(chunk([{ index: 0, delta: {}, finish_reason: r.calls?.length ? 'tool_calls' : 'stop' }]));
        const u = r.usage ?? { input: INPUT_TOKENS, output: 0 };
        res.write(chunk([], { usage: { prompt_tokens: u.input ?? 0, completion_tokens: u.output ?? 0, total_tokens: (u.input ?? 0) + (u.output ?? 0), ...(u.cacheRead ? { prompt_tokens_details: { cached_tokens: u.cacheRead } } : {}) } }));
        res.end('data: [DONE]\n\n');
    };
    const server = createServer((req, res) => { handle(req, res).catch((e) => { res.writeHead(500).end(String(e)); }); });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}
