/**
 * Loaded with `node --import` (through NODE_OPTIONS) into every Node process of a tnil run in the resume tests
 * (tests/resume.test.ts), so no real model is called:
 * - OpenRouter: requests to https://openrouter.ai/ go to the test's fake server at FAKE_OPENROUTER_URL instead;
 * - Anthropic: requests to https://api.anthropic.com/ go to the test's fake server at FAKE_ANTHROPIC_URL instead;
 * - claude-code: @anthropic-ai/claude-agent-sdk resolves to fake-claude-sdk.mjs (hooks.mjs).
 */
import { register } from 'node:module';

register('./hooks.mjs', import.meta.url);

const routes = [['https://openrouter.ai', process.env.FAKE_OPENROUTER_URL], ['https://api.anthropic.com', process.env.FAKE_ANTHROPIC_URL]].filter(([, to]) => to);
if (routes.length) {
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const route = routes.find(([host]) => url.startsWith(`${host}/`));
        if (!route) return real(input, init);
        const to = route[1].replace(/\/$/, '') + url.slice(route[0].length);
        return typeof input === 'string' || input instanceof URL ? real(to, init) : real(new Request(to, input), init);
    };
}
