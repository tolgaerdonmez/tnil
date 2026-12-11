/**
 * Records the model traffic of a real tnil run for the replay tests (tests/replay-e2e.test.ts). Loaded with
 * `node --import` through NODE_OPTIONS into every Node process of the run, with TNIL_RECORD=<directory>:
 * - OpenRouter: every chat completion of openrouter.ai, read from a copy of its response stream;
 * - claude-code: @anthropic-ai/claude-agent-sdk resolves to record-claude-sdk.mjs, which wraps the real SDK's query().
 * Each model answer becomes one line of <directory>/<provider>.jsonl, normalized: the review unit, the answer's position
 * in its session (turn), its text, its tool calls (name and arguments), its token usage and how it ended. Nothing else is
 * kept: no request headers, keys, prompts or tool results.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';

const DIR = process.env.TNIL_RECORD;
if (DIR) {
    mkdirSync(DIR, { recursive: true });
    register('./record-hooks.mjs', import.meta.url);
    const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p?.text ?? '').join('') : '');
    const unitOf = (messages) => {
        for (const m of messages) { const u = m.role === 'user' && /Dossier of review unit (\S+?):/.exec(textOf(m.content))?.[1]; if (u) return u; }
        return null;
    };
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const res = await real(input, init);
        if (!/^https:\/\/openrouter\.ai\/api\/v1\/chat\/completions/.test(url) || !res.ok) return res;
        let body = {};
        try { body = JSON.parse(typeof init?.body === 'string' ? init.body : ''); } catch { /* not JSON */ }
        const messages = body.messages ?? [];
        const unit = unitOf(messages);
        const turn = messages.filter((m) => m.role === 'assistant').length;
        void res.clone().text().then((sse) => {
            let text = '', finish = null, usage = null;
            const calls = [];
            for (const line of sse.split('\n')) {
                if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
                let chunk;
                try { chunk = JSON.parse(line.slice(6)); } catch { continue; }
                if (chunk.usage) usage = chunk.usage;
                for (const ch of chunk.choices ?? []) {
                    if (ch.delta?.content) text += ch.delta.content;
                    for (const tc of ch.delta?.tool_calls ?? []) {
                        const c = (calls[tc.index ?? 0] ??= { name: '', args: '' });
                        if (tc.function?.name) c.name += tc.function.name;
                        if (tc.function?.arguments) c.args += tc.function.arguments;
                    }
                    if (ch.finish_reason) finish = ch.finish_reason;
                }
            }
            const parsed = calls.filter(Boolean).map((c) => { try { return { name: c.name, args: JSON.parse(c.args || '{}') }; } catch { return { name: c.name, args: {} }; } });
            appendFileSync(path.join(DIR, 'openrouter.jsonl'), JSON.stringify({ provider: 'openrouter', model: body.model, unit, turn, text, calls: parsed, finish,
                usage: usage ? { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0, cacheRead: usage.prompt_tokens_details?.cached_tokens ?? 0, reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0 } : null }) + '\n');
        }, () => {});
        return res;
    };
}
