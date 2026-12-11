/**
 * The scripted model of the durability tests, shared by every fake (the fake OpenRouter server of the pi harness, the fake
 * Claude Agent SDK, the fake harness): a reviewer that gives one candidate of its dossier a verdict per model request
 * (rejected, with a fixed reason), then answers "done" to every prompt. One verdict per request gives a run many model
 * and tool boundaries to crash at. A verdict counts as given only when its tool call has a result that is not an error,
 * so a call an interruption cut off is made again.
 *
 * A conversation is a list of { role: 'user', text } | { role: 'assistant', text, calls: [{ id, name, args }] } |
 * { role: 'tool', id, text, isError }.
 *
 * Every model request costs 1M input tokens ($0.10 at gpt-6-luna's price, $0.12 at claude-haiku-5-5's).
 */
import { appendFileSync } from 'node:fs';

export const INPUT_TOKENS = 1_000_000;
export const REASON = 'The fake reviewer of the durability tests rejects every candidate.';

const unitOf = (history) => {
    for (const m of history) {
        const u = m.role === 'user' && /Dossier of review unit (\S+?):/.exec(m.text ?? '')?.[1];
        if (u) return u;
    }
    return null;
};

/** The next answer of the model: { unit, calls: [{ name, args }] } or { unit, text }. */
export function respond(history) {
    const unit = unitOf(history);
    const dossier = history.find((m) => m.role === 'user' && /Dossier of review unit/.test(m.text ?? ''));
    const candidates = dossier ? [...new Set([...dossier.text.matchAll(/^(K\d+)\s/gm)].map((x) => x[1]))] : [];
    const ok = new Set(history.filter((m) => m.role === 'tool' && !m.isError && !/^blocked|interrupted/i.test(m.text ?? '')).map((m) => m.id));
    const given = new Set(history.filter((m) => m.role === 'assistant').flatMap((m) => m.calls ?? []).filter((c) => c.name === 'record_verdict' && ok.has(c.id)).map((c) => c.args?.candidate));
    const open = candidates.filter((k) => !given.has(k));
    if (open.length) return { unit, calls: [{ name: 'record_verdict', args: { candidate: open[0], verdict: 'rejected', reason: REASON } }] };
    return { unit, text: 'done' };
}

/** FAKE_HANG_UNIT: the review unit whose first request never gets an answer (a run held open for the tests). */
export const hangs = (unit) => !!unit && process.env.FAKE_HANG_UNIT === unit;
export const never = () => new Promise(() => setInterval(() => {}, 60_000));

/** One answered request in FAKE_LLM_LOG: { by, unit }. */
export function logRequest(by, unit, extra = {}) {
    if (process.env.FAKE_LLM_LOG) appendFileSync(process.env.FAKE_LLM_LOG, JSON.stringify({ by, unit, ...extra }) + '\n');
}
