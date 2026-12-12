import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampToKey, openRouterConcurrency, readKeyLimit, retryAfterSeconds, RETRIES, withInFlightRetry, worstHold } from '../src/openrouter.ts';

const res = (status: number, body = '', headers: Record<string, string> = {}) => new Response(body, { status, headers });
const inFlight = (after?: string) => res(402, JSON.stringify({ error: { code: 402, message: 'in_flight_budget_exhausted' } }), after ? { 'retry-after': after } : {});

test('Retry-After: seconds or an HTTP date, 5 s when absent, at most 60 s', () => {
    assert.equal(retryAfterSeconds('3'), 3);
    assert.equal(retryAfterSeconds(null), 5);
    assert.equal(retryAfterSeconds('soon'), 5);
    assert.equal(retryAfterSeconds('600'), 60);
    assert.equal(retryAfterSeconds(new Date(Date.UTC(2026, 0, 1, 0, 0, 10)).toUTCString(), Date.UTC(2026, 0, 1)), 10);
});

test("a 402 for OpenRouter's in-flight budget is retried after Retry-After; other responses pass through", async () => {
    const waits: number[] = [];
    const answers = [inFlight('2'), inFlight(), res(200, 'ok')];
    const urls: string[] = [];
    const f = withInFlightRetry((async (u: any) => { urls.push(String(u)); return answers.shift()!; }) as any, { sleep: async (ms) => { waits.push(ms); }, log: () => {} });
    const r = await f('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body: '{}' });
    assert.equal(r.status, 200);
    assert.deepEqual(waits, [2000, 5000]);
    assert.equal(urls.length, 3);

    // A 402 for another reason (credits used up) and a request to another host are not retried.
    const other = withInFlightRetry((async () => res(402, '{"error":{"message":"Insufficient credits"}}')) as any, { sleep: async () => { throw new Error('no wait'); }, log: () => {} });
    assert.equal((await other('https://openrouter.ai/api/v1/chat/completions')).status, 402);
    let n = 0;
    const elsewhere = withInFlightRetry((async () => { n++; return inFlight(); }) as any, { sleep: async () => {}, log: () => {} });
    assert.equal((await elsewhere('https://example.org/v1')).status, 402);
    assert.equal(n, 1);
});

test('the retries stop after RETRIES attempts and hand back the 402', async () => {
    let n = 0;
    const f = withInFlightRetry((async () => { n++; return inFlight('0'); }) as any, { sleep: async () => {}, log: () => {} });
    assert.equal((await f('https://openrouter.ai/api/v1/chat/completions')).status, 402);
    assert.equal(n, RETRIES + 1);
});

test('the key preflight: worst-case hold per request and the concurrency that fits in half of what is left', async () => {
    // Luna: 100k input x $0.1/M + 128k output x $0.5/M; Sol: x $2/M and $10/M.
    assert.equal(+worstHold(['openrouter-env/openai/gpt-6-luna']).toFixed(4), 0.074);
    assert.equal(+worstHold(['openrouter-env/openai/gpt-6-sol', 'openrouter-env/openai/gpt-6-luna']).toFixed(4), 1.48);
    assert.equal(worstHold(['claude-code/claude-haiku-5-5']), 0);
    assert.equal(clampToKey(15, 2, 0.074), 13);
    assert.equal(clampToKey(15, 2, 1.48), 1);
    assert.equal(clampToKey(6, 100, 0.074), 6);
    assert.equal(clampToKey(6, null, 0.074), 6, 'a key without a limit');

    const key = (data: unknown) => (async () => res(200, JSON.stringify({ data }))) as any;
    assert.deepEqual(await readKeyLimit('k', key({ limit: 10, limit_remaining: 2 })), { limit: 10, remaining: 2 });
    assert.equal(await readKeyLimit('k', (async () => res(401)) as any), null);
    assert.equal(await readKeyLimit('k', (async () => { throw new Error('offline'); }) as any), null);

    const saved = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'test-key';
    try {
        const lines: string[] = [];
        const n = await openRouterConcurrency(['openrouter-env/openai/gpt-6-sol'], 15, { budgetUsd: 5, log: (l) => lines.push(l), fetch: key({ limit: 2, limit_remaining: 2 }) });
        assert.equal(n, 1);
        assert.match(lines.join('\n'), /budget of \$5 is above what is left on the OpenRouter key/);
        assert.match(lines.join('\n'), /1 sessions at a time instead of 15/);
        assert.equal(await openRouterConcurrency(['claude-code/claude-haiku-5-5'], 15, { fetch: key({ limit_remaining: 0.01 }) }), 15);
    } finally { if (saved === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = saved; }
});
