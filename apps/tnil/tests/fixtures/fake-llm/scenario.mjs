/**
 * The scripted model of the durability tests, shared by every fake (the fake OpenRouter server of the pi harness, the fake
 * Claude Agent SDK, the fake harness): a reviewer that gives one candidate of its dossier a verdict per model request
 * (rejected, with a fixed reason), then answers "done" to every prompt. One verdict per request gives a run many model
 * and tool boundaries to crash at. A verdict counts as given only when its tool call has a result that is not an error,
 * so a call an interruption cut off is made again. The reviewer of the unit named by FAKE_FINDING_UNIT first reads one
 * of its files and records a finding there.
 *
 * It also plays the reference swarm (--reference): the orchestrator dispatches nothing (tnil then dispatches the mappers
 * itself), each mapper records one note, the reducer, finder and synthesizer one answer each.
 *
 * A conversation is a list of { role: 'user', text } | { role: 'assistant', text, calls: [{ id, name, args }] } |
 * { role: 'tool', id, text, isError }.
 *
 * Every request of a reviewer costs 1M input tokens ($0.10 at gpt-6-luna's price, $0.12 at claude-haiku-5-5's), one of
 * the swarm a thousandth of that.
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

const okResults = (history) => new Map(history.filter((m) => m.role === 'tool' && !m.isError && !/^blocked|interrupted/i.test(m.text ?? '')).map((m) => [m.id, m.text ?? '']));

/** The result of the first call of `name` that has one, or undefined. */
function resultOf(history, name) {
    const ok = okResults(history);
    const call = history.filter((m) => m.role === 'assistant').flatMap((m) => m.calls ?? []).find((c) => c.name === name && ok.has(c.id));
    return call && ok.get(call.id);
}

const firstFile = (module) => `src/${module}/${module[0]}1.ts`;
const WHY = 'The module reaches into its neighbour, so neither can change on its own.';
const FIX = 'Move the shared function into a module both of them may depend on.';

function mapper(history, module) {
    const path = firstFile(module);
    if (!resultOf(history, 'read_file')) return { name: 'read_file', args: { path } };
    if (!resultOf(history, 'record_notes')) return { name: 'record_notes', args: { items: [{ category: 'responsibility', module, title: `What ${module} is for`, detail: WHY, evidence: [{ path, line: 1 }] }] } };
    return null;
}

function reducer(history, text) {
    if (resultOf(history, 'record_reference')) return null;
    const [, note, module] = /^- (\S+-N\d+) \(responsibility, ([^)]+)\)/m.exec(text);
    const modules = ['alpha', 'beta', 'gamma'];
    return { name: 'record_reference', args: {
        paradigm: 'modular monolith', summary: 'Three feature modules.', principles: [], layers: [], externals: [], rules: [], rationale: WHY,
        modules: modules.map((name) => ({ name, kind: 'feature', responsibility: `Owns everything about ${name}.`, owns: [], public_interface: [], may_depend_on: [], current: [name] })),
        mapping: modules.map((name) => ({ current: name, target: [name], action: 'keep', detail: 'stays' })),
        gaps: [{ title: 'Modules depend on each other', kind: 'cycle', modules: [module], current: WHY, target: 'acyclic', fix: FIX, severity: 'high', notes: [note], locations: [{ path: firstFile(module), start_line: 1 }] }],
    } };
}

function finder(history, text) {
    if (resultOf(history, 'record_findings')) return null;
    const [, note, module] = /^- (\S+-N\d+) \(responsibility, ([^)]+)\)/m.exec(text);
    return { name: 'record_findings', args: { findings: [{ title: 'Modules depend on each other', kind: 'cycle', severity: 'high', explanation: WHY, suggested_fix: FIX, confidence: 0.9, gap_ids: ['G1'], note_ids: [note], locations: [{ path: firstFile(module), start_line: 1 }] }] } };
}

function synthesizer(history, text) {
    if (resultOf(history, 'record_ranking')) return null;
    const ids = (re) => [...text.matchAll(re)].map((x) => x[1]);
    return { name: 'record_ranking', args: { dropped: [], items: [{
        title: 'Break the module cycle', kind: 'cycle', arch_agent_ids: ids(/^- (\S+) \(.*\[must answer\]$/gm), gap_ids: ids(/^- (F-\w+) \(/gm),
        explanation: WHY, fix: FIX, impact: 'high', effort: 'small', confidence: 0.9,
    }] } };
}

/** The swarm's answer, or null for a conversation that is not one of its sessions. */
function swarm(history) {
    const text = history.find((m) => m.role === 'user')?.text ?? '';
    const group = /^Your group \S+: modules ([\w-]+)/.exec(text)?.[1];
    const [unit, call] = group ? [`mapper-${group}`, mapper(history, group)]
        : /Dispatch the \d+ map subagents/.test(text) ? ['orchestrator', null]
            : /record it with record_reference/.test(text) ? ['reducer', reducer(history, text)]
                : /Record the findings with record_findings/.test(text) ? ['finder', finder(history, text)]
                    : /Merge both lists into the final ranked list/.test(text) ? ['synthesizer', synthesizer(history, text)]
                        : [null, null];
    if (!unit) return null;
    return { unit, usage: { input: INPUT_TOKENS / 1000 }, ...(call ? { calls: [call] } : { text: 'done' }) };
}

/** The finding of FAKE_FINDING_UNIT's reviewer: a read, then the finding citing it. */
function finding(history, unit) {
    const path = firstFile(unit);
    const read = resultOf(history, 'read_file');
    if (!read) return { name: 'read_file', args: { path } };
    if (resultOf(history, 'record_finding')) return null;
    return { name: 'record_finding', args: { kind: 'other', title: `A problem in ${unit}`, explanation: WHY, suggested_fix: FIX, confidence: 0.9, locations: [{ path, start_line: 1 }], modules: [unit], evidence: [/evidence_id: (E\d+)/.exec(read)[1]], static_gap: 'needs reading' } };
}

/** The next answer of the model: { unit, calls: [{ name, args }] } or { unit, text }. */
export function respond(history) {
    const swarmed = swarm(history);
    if (swarmed) return swarmed;
    const unit = unitOf(history);
    const found = unit && unit === process.env.FAKE_FINDING_UNIT && finding(history, unit);
    if (found) return { unit, calls: [found] };
    const dossier = history.find((m) => m.role === 'user' && /Dossier of review unit/.test(m.text ?? ''));
    const candidates = dossier ? [...new Set([...dossier.text.matchAll(/^(K\d+)\s/gm)].map((x) => x[1]))] : [];
    const ok = okResults(history);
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
