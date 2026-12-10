/**
 * OpenRouter specifics, for the `openrouter-env` provider (src/providers.ts).
 *
 * OpenRouter reserves each paid request's worst-case cost up front: the input plus the `max_tokens` pi sends (the model's
 * maxTokens, 128k). The total it holds at once, the in-flight budget, is a fraction of the key's remaining credit, so
 * parallel requests on a low-limit key get 402 `in_flight_budget_exhausted` with a Retry-After header, which no SDK
 * retries (openrouter.ai/docs/api/reference/limits.md, errors-and-debugging.md). Two things keep a run going:
 *
 * - `installInFlightRetry` wraps the global fetch: a 402 `in_flight_budget_exhausted` from openrouter.ai is retried after
 *   its Retry-After (default 5 s, at most 60 s), up to 5 times; any other response passes through unchanged.
 * - `openRouterConcurrency` reads the key's limit (GET /api/v1/key) before the run, warns when the stage budget is above
 *   what is left, and lowers the number of parallel sessions so that their worst-case holds fit in half of it.
 */
import { OPENROUTER_MAX_TOKENS, OPENROUTER_MODELS } from './providers.ts';

const HOST = 'https://openrouter.ai/';
const KEY_URL = 'https://openrouter.ai/api/v1/key';
export const RETRIES = 5;
const DEFAULT_WAIT_S = 5;
const MAX_WAIT_S = 60;
/** Context assumed in use when estimating a request's worst-case hold (tokens). */
export const CONTEXT_ESTIMATE = 100_000;

type Fetch = typeof fetch;
type Sleep = (ms: number, signal?: AbortSignal | null) => Promise<void>;

const sleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
});

/** Seconds to wait from a Retry-After header (seconds or an HTTP date); the default when absent or unreadable. */
export function retryAfterSeconds(header: string | null, now = Date.now()): number {
    if (!header) return DEFAULT_WAIT_S;
    const n = Number(header);
    const s = Number.isFinite(n) ? n : (Date.parse(header) - now) / 1000;
    if (!Number.isFinite(s)) return DEFAULT_WAIT_S;
    return Math.min(MAX_WAIT_S, Math.max(0, s));
}

const urlOf = (input: Parameters<Fetch>[0]): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** A fetch that retries OpenRouter's transient in-flight-budget 402; everything else goes straight to `inner`. */
export function withInFlightRetry(inner: Fetch, o: { sleep?: Sleep; log?: (line: string) => void } = {}): Fetch {
    const wait = o.sleep ?? sleep;
    const log = o.log ?? ((l: string) => console.log(l));
    return (async (input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
        if (!urlOf(input).startsWith(HOST)) return inner(input, init);
        for (let attempt = 0; ; attempt++) {
            const res = await inner(input, init);
            if (res.status !== 402 || attempt >= RETRIES) return res;
            const body = await res.clone().text().catch(() => '');
            if (!body.includes('in_flight_budget_exhausted')) return res;
            const s = retryAfterSeconds(res.headers.get('retry-after'));
            log(`openrouter: in-flight budget exhausted (402); retrying in ${s} s (${attempt + 1}/${RETRIES})`);
            await wait(s * 1000, init?.signal);
        }
    }) as Fetch;
}

const MARK = Symbol.for('tnil.openrouter.in-flight-retry');

/** Wraps globalThis.fetch once per process (pi's OpenAI client picks the global fetch up when it is created). */
export function installInFlightRetry(): void {
    const f = globalThis.fetch as any;
    if (f[MARK]) return;
    const wrapped = withInFlightRetry(f.bind(globalThis)) as any;
    wrapped[MARK] = true;
    globalThis.fetch = wrapped;
}

export interface KeyLimit { limit: number | null; remaining: number | null }

/** The key's credit limit and what is left of it; null when the key cannot be read (offline, an error). */
export async function readKeyLimit(key: string, f: Fetch = fetch): Promise<KeyLimit | null> {
    try {
        const res = await f(KEY_URL, { headers: { Authorization: `Bearer ${key}` } });
        if (!res.ok) return null;
        const d = ((await res.json()) as any)?.data ?? {};
        const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
        return { limit: num(d.limit), remaining: num(d.limit_remaining) };
    } catch {
        return null;
    }
}

/** The largest worst-case hold of one request among the OpenRouter models given, in dollars; 0 when none is OpenRouter's. */
export function worstHold(modelIds: string[]): number {
    let worst = 0;
    for (const id of modelIds) {
        if (!id.startsWith('openrouter-env/')) continue;
        const m = OPENROUTER_MODELS[id.slice('openrouter-env/'.length)];
        if (!m) continue;
        worst = Math.max(worst, (CONTEXT_ESTIMATE * m.input + OPENROUTER_MAX_TOKENS * m.output) / 1e6);
    }
    return worst;
}

/** Parallel sessions whose worst-case holds fit in half of what is left on the key, at least 1 and at most `requested`. */
export function clampToKey(requested: number, remaining: number | null, hold: number): number {
    if (remaining === null || hold <= 0) return requested;
    return Math.max(1, Math.min(requested, Math.floor((0.5 * remaining) / hold)));
}

const cache = new Map<string, Promise<KeyLimit | null>>();

/**
 * Concurrency for sessions on these models: `requested`, lowered to what the key's remaining limit holds when they use
 * OpenRouter. Logs a warning when the stage budget is above what is left on the key. No request without OPENROUTER_API_KEY.
 */
export async function openRouterConcurrency(modelIds: string[], requested: number, o: { budgetUsd?: number; log?: (line: string) => void; fetch?: Fetch } = {}): Promise<number> {
    const hold = worstHold(modelIds);
    const key = process.env.OPENROUTER_API_KEY;
    if (hold <= 0 || !key) return requested;
    const log = o.log ?? ((l: string) => console.log(l));
    if (!cache.has(key) || o.fetch) cache.set(key, readKeyLimit(key, o.fetch));
    const k = await cache.get(key)!;
    if (!k || k.remaining === null) return requested;
    if (o.budgetUsd !== undefined && o.budgetUsd > k.remaining) log(`warning: the budget of $${o.budgetUsd} is above what is left on the OpenRouter key ($${k.remaining.toFixed(2)})`);
    const n = clampToKey(requested, k.remaining, hold);
    if (n < requested) log(`openrouter: ${n} sessions at a time instead of ${requested}: $${k.remaining.toFixed(2)} left on the key, up to $${hold.toFixed(3)} held per request`);
    return n;
}
