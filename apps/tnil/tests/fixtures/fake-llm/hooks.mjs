/** Module resolution hook of preload.mjs: the Claude Agent SDK is the fake one. */
export async function resolve(specifier, context, next) {
    if (specifier === '@anthropic-ai/claude-agent-sdk') return { url: new URL('./fake-claude-sdk.mjs', import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
}
