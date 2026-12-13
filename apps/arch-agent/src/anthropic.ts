/**
 * The `anthropic-env` provider (src/session.ts builds it): Claude through pi on Anthropic's API, with an Anthropic API key.
 *
 * - The key is ANTHROPIC_API_KEY from the environment, read at request time and never written; no pi login or stored
 *   credential is consulted. Requests bill the Claude Console organization the key belongs to. Its models and prices
 *   are those of pi-ai's catalog of Anthropic's models (Anthropic's list prices), which also price cost.json.
 * - pi's own `anthropic` provider is not in tnil's catalog, and a Claude subscription OAuth token (`sk-ant-oat...`) is
 *   refused: pi's Anthropic client sends such a token as Claude Code, which draws on a Claude plan (and its paid extra
 *   usage) instead of an API key. tnil uses a Claude plan only through its claude-code provider (the Claude Agent SDK).
 * - ANTHROPIC_BASE_URL sends the requests to an Anthropic-compatible endpoint (a proxy or gateway) instead; there
 *   ANTHROPIC_AUTH_TOKEN, if set, is the key.
 */

export const ANTHROPIC_PROVIDER = 'anthropic-env';
export const ANTHROPIC_API = 'https://api.anthropic.com';
/** The prefix of a Claude subscription's OAuth token. */
const OAUTH_TOKEN = 'sk-ant-oat';

type Env = Record<string, string | undefined>;

/** Where anthropic-env sends its requests: ANTHROPIC_BASE_URL, else Anthropic's API. */
export function anthropicBaseUrl(env: Env = process.env): string {
    return env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '') || ANTHROPIC_API;
}

/** The variables that may hold the key, in order: ANTHROPIC_API_KEY, after ANTHROPIC_AUTH_TOKEN for another endpoint. */
export function anthropicKeyVars(env: Env = process.env): string[] {
    return anthropicBaseUrl(env) === ANTHROPIC_API ? ['ANTHROPIC_API_KEY'] : ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];
}

const oauthRefused = (name: string) =>
    `${name} holds a Claude subscription OAuth token (sk-ant-oat...), which tnil does not use; set an API key of a Claude Console organization (sk-ant-api...), or run on the Claude plan with the claude-code provider`;

/** Why anthropic-env cannot run with this environment's key (none set, or an OAuth token), or null. */
export function anthropicKeyProblem(env: Env = process.env): string | null {
    const vars = anthropicKeyVars(env);
    const name = vars.find((v) => env[v]);
    if (!name) return `${vars.join(' or ')} is not set in the environment (an API key of a Claude Console organization)`;
    return env[name]!.includes(OAUTH_TOKEN) ? oauthRefused(name) : null;
}

/** pi-ai's api-key auth of anthropic-env: the environment's key only, never a stored credential or a login. */
export function anthropicKeyAuth() {
    return {
        name: 'Anthropic API key (ANTHROPIC_API_KEY)',
        resolve: async ({ ctx, signal }: { ctx: { env(name: string): Promise<string | undefined> }; signal: AbortSignal }) => {
            for (const name of anthropicKeyVars()) {
                const key = await ctx.env(name);
                signal.throwIfAborted();
                if (!key) continue;
                if (key.includes(OAUTH_TOKEN)) throw new Error(oauthRefused(name));
                return { auth: { apiKey: key }, source: name };
            }
            return undefined;
        },
    };
}
