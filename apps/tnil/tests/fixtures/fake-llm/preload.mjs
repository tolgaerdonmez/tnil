/**
 * Loaded with `node --import` (through NODE_OPTIONS) into every Node process of a tnil run in the resume tests
 * (tests/resume.test.ts), so no real model is called:
 * - OpenRouter: requests to https://openrouter.ai/ go to the test's fake server at FAKE_OPENROUTER_URL instead;
 * - claude-code: @anthropic-ai/claude-agent-sdk resolves to fake-claude-sdk.mjs (hooks.mjs).
 */
import { register } from 'node:module';

register('./hooks.mjs', import.meta.url);

const target = process.env.FAKE_OPENROUTER_URL;
if (target) {
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith('https://openrouter.ai/')) return real(input, init);
        const to = target.replace(/\/$/, '') + url.slice('https://openrouter.ai'.length);
        return typeof input === 'string' || input instanceof URL ? real(to, init) : real(new Request(to, input), init);
    };
}
