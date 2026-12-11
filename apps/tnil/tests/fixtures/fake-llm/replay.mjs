/**
 * Answers from a recording (tests/fixtures/replay/recordings/*.jsonl, written by ../replay/record.mjs) instead of the
 * scripted reviewer: the answer of a session is the recorded one at the same review unit and position (the number of
 * answers the conversation already has). An answer the recording does not have is a divergence: it is logged to
 * FAKE_LLM_LOG ({ divergence: true }) and answered with "done", so the run ends and the test sees it.
 */
import { readFileSync } from 'node:fs';

const unitOf = (history) => {
    for (const m of history) {
        const u = m.role === 'user' && /Dossier of review unit (\S+?):/.exec(m.text ?? '')?.[1];
        if (u) return u;
    }
    return null;
};

/** tnil's continuation message (arch-agent's src/harness/common.ts CONTINUE), sent to a Claude session it resumes mid-prompt. */
const CONTINUE = /^Your work was interrupted\. Continue your task where you stopped/;
/** The answer to a continuation after a finished answer: the recording has none, so it is marked and not counted. */
export const NOTHING_LEFT = 'Nothing is left to do: the last answer stands.';

/**
 * A respond(history) like scenario.mjs's, over a recording; each answer carries its recorded usage. A continuation that
 * follows a final answer (the process died after the answer was stored) gets NOTHING_LEFT, and such answers are left
 * out of the position, so the recorded answers that follow still line up.
 */
export function replayResponder(file) {
    const turns = new Map();
    for (const l of readFileSync(file, 'utf8').split('\n')) {
        if (!l.trim()) continue;
        const r = JSON.parse(l);
        turns.set(`${r.unit}#${r.turn}`, r);
    }
    return (history) => {
        const unit = unitOf(history);
        const last = history.at(-1), before = history.at(-2);
        if (last?.role === 'user' && CONTINUE.test(last.text ?? '') && before?.role === 'assistant' && !before.calls?.length) {
            return { unit, text: NOTHING_LEFT, continuation: true };
        }
        const turn = history.filter((m) => m.role === 'assistant' && m.text !== NOTHING_LEFT).length;
        const r = turns.get(`${unit}#${turn}`);
        if (!r) return { unit, text: 'done', divergence: true };
        return { unit, ...(r.calls?.length ? { calls: r.calls } : {}), text: r.text ?? '', usage: r.usage };
    };
}
