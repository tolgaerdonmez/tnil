/**
 * The anthropic-env provider (src/anthropic.ts, src/session.ts): Claude through pi on Anthropic's API with
 * ANTHROPIC_API_KEY only, at Anthropic's prices, and pi's own anthropic provider (a Claude subscription's OAuth) out.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANTHROPIC_API, anthropicBaseUrl, anthropicKeyAuth, anthropicKeyProblem } from '../src/anthropic.ts';
import { modelRuntime, piModels } from '../src/session.ts';

const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T> | T): Promise<T> {
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, vars);
    try { return await fn(); } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
}

/** What the provider's auth resolves with these variables (and a stored credential, which it must ignore). */
const resolve = (env: Record<string, string>) => anthropicKeyAuth().resolve({
    ctx: { env: async (name: string) => env[name] },
    signal: new AbortController().signal,
    ...({ credential: { type: 'api_key', key: 'sk-ant-api03-stored' } } as object),
} as any);

test("the catalog has anthropic-env on Anthropic's API at pi's Anthropic prices, and no pi anthropic provider", () => {
    const m = piModels();
    assert.equal(m.getProvider('anthropic'), undefined, "pi's own anthropic provider (with its OAuth login) is left out");
    const haiku = m.getModel('anthropic-env', 'claude-haiku-5-5') as any;
    assert.equal(haiku.provider, 'anthropic-env');
    assert.equal(haiku.api, 'anthropic-messages');
    assert.equal(haiku.baseUrl, ANTHROPIC_API);
    assert.deepEqual([haiku.cost.input, haiku.cost.output], [0.1, 0.5]);
    for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5']) assert.ok(m.getModel('anthropic-env', id), id);
});

test('modelRuntime: anthropic-env needs an API key, refuses an OAuth token, and pi\'s anthropic/<model> is refused', async () => {
    await withEnv({}, async () => {
        await assert.rejects(modelRuntime('anthropic-env/claude-haiku-5-5'), /ANTHROPIC_API_KEY is not set/);
        await assert.rejects(modelRuntime('anthropic/claude-haiku-5-5'), /pi's own anthropic provider is not offered.*anthropic-env\/claude-haiku-5-5/);
    });
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-oat01-test-only' }, () => assert.rejects(modelRuntime('anthropic-env/claude-haiku-5-5'), /OAuth token/));
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-api03-test-only' }, async () => {
        const { model } = await modelRuntime('anthropic-env/claude-sonnet-5-5');
        assert.deepEqual([model.provider, model.id], ['anthropic-env', 'claude-sonnet-5-5']);
        await assert.rejects(modelRuntime('anthropic/claude-sonnet-5-5'), /not offered/);
    });
});

test('the key is ANTHROPIC_API_KEY from the environment only: no stored credential, no OAuth token', async () => {
    await withEnv({}, async () => {
        assert.deepEqual(await resolve({ ANTHROPIC_API_KEY: 'sk-ant-api03-env' }), { auth: { apiKey: 'sk-ant-api03-env' }, source: 'ANTHROPIC_API_KEY' });
        assert.equal(await resolve({}), undefined, 'a stored credential is not used');
        assert.equal(await resolve({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-api03-env', ANTHROPIC_OAUTH_TOKEN: 'sk-ant-oat01-x' }), undefined, "Anthropic's API takes ANTHROPIC_API_KEY only");
        await assert.rejects(resolve({ ANTHROPIC_API_KEY: 'sk-ant-oat01-test-only' }), /Claude subscription OAuth token/);
    });
    // Another endpoint: ANTHROPIC_AUTH_TOKEN first, an OAuth token refused there too.
    await withEnv({ ANTHROPIC_BASE_URL: 'https://llm-gateway.example/v1/' }, async () => {
        assert.equal(anthropicBaseUrl(), 'https://llm-gateway.example/v1');
        assert.deepEqual(await resolve({ ANTHROPIC_AUTH_TOKEN: 'gw', ANTHROPIC_API_KEY: 'sk-ant-api03-env' }), { auth: { apiKey: 'gw' }, source: 'ANTHROPIC_AUTH_TOKEN' });
        await assert.rejects(resolve({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-x' }), /ANTHROPIC_AUTH_TOKEN holds a Claude subscription OAuth token/);
    });
    assert.equal(anthropicKeyProblem({ ANTHROPIC_API_KEY: 'sk-ant-api03-env' }), null);
    assert.match(anthropicKeyProblem({ ANTHROPIC_BASE_URL: 'https://gw.example' }) ?? '', /ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY is not set/);
});
