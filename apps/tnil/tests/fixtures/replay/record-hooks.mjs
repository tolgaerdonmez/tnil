/** Resolution hook of record.mjs: the Claude Agent SDK is the recording wrapper. */
export async function resolve(specifier, context, next) {
    if (specifier === '@anthropic-ai/claude-agent-sdk') {
        return { url: new URL('./record-claude-sdk.mjs', import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
}
