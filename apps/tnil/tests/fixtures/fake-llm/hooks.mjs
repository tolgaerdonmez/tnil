/**
 * Module resolution hook of preload.mjs: the Claude Agent SDK is the fake one, and with FAKE_HARNESS=1 the pi-durable
 * harness of arch-agent is the fake harness (fake-harness.mjs).
 */
export async function resolve(specifier, context, next) {
    if (specifier === '@anthropic-ai/claude-agent-sdk') return { url: new URL('./fake-claude-sdk.mjs', import.meta.url).href, shortCircuit: true };
    const r = await next(specifier, context);
    if (process.env.FAKE_HARNESS === '1' && r.url.endsWith('/arch-agent/src/harness/pi-durable.ts')) {
        return { url: new URL('./fake-harness.mjs', import.meta.url).href, shortCircuit: true };
    }
    return r;
}
