/**
 * The run journal (src/journal.ts) and the review's resume (restoreReview in src/review.ts): what is written as it
 * happens, what a crash can tear, and what a resumed run gets back.
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkMeta, Journal } from '../src/journal.ts';
import { addLlmCall, addRejected, nextEvidenceId, recordRead, setRun, type LlmCall, type RunState } from '../src/run-state.ts';
import { restoreReview, unitRecord } from '../src/review.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'arch-agent-journal-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const call = (cost: number, sessionId = 's1'): LlmCall => ({ sessionId, agent: 'reviewer:a', model: 'p/m', input: 10, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 11, cost, ms: 1, at: '2026-12-10T00:00:00Z' });

function newRun(dir: string, budgetUsd = 1): RunState {
    const run = {
        mode: 'review', runId: 't', outDir: dir, analysis: {} as any, scope: 'server', part: 'server', modules: null, budget: { usd: budgetUsd, tokens: 1e9 }, startedAt: Date.now(),
        evidence: new Map(), findings: [], ruleResults: [], coverageTarget: 0, units: new Map(), compactions: [], parentSpans: new Map(), rejected: [], llmCalls: [],
        sessions: new Map(), openSubagentSpans: [], journal: new Journal(dir), journalScope: 'review',
    } as RunState;
    setRun(run);
    return run;
}

test('records come back by scope and type; a line torn by a crash is skipped and the next record starts a new line', () => {
    const dir = path.join(tmp, 'torn');
    const j = new Journal(dir);
    j.append({ t: 'llm', scope: 'map', call: call(0.1) });
    j.append({ t: 'unit', scope: 'map', id: 'g1', status: 'done', notes: 'notes/g1.json' });
    appendFileSync(j.file, '{"t":"llm","scope":"map","call":{"cost":');
    const reopened = new Journal(dir);
    reopened.append({ t: 'llm', scope: 'filter', call: call(0.2) });
    assert.deepEqual(reopened.records().map((r) => [r.t, r.scope]), [['llm', 'map'], ['unit', 'map'], ['llm', 'filter']]);
    assert.equal(reopened.records('map', 'llm').length, 1);
    assert.equal(reopened.spent('map'), 0.1);
    assert.equal(reopened.units('map').get('g1')?.notes, 'notes/g1.json');
});

test('reset drops one scope or everything; meta is written once and compared after', () => {
    const j = new Journal(path.join(tmp, 'reset'));
    j.append({ t: 'llm', scope: 'map', call: call(0.1) });
    j.append({ t: 'llm', scope: 'reduce', call: call(0.3) });
    j.reset('map');
    assert.deepEqual(j.records().map((r) => r.scope), ['reduce']);
    assert.deepEqual(checkMeta(j, 'review', { commit: 'c1', model: 'p/m' }), []);
    assert.deepEqual(checkMeta(j, 'review', { commit: 'c1', model: 'p/m' }), []);
    assert.deepEqual(checkMeta(j, 'review', { commit: 'c2', model: 'p/m' }), ['commit "c1" (now "c2")']);
    j.reset();
    assert.deepEqual(j.records(), []);
});

test('LLM calls, refused writes and reads go into the journal as they happen', () => {
    const run = newRun(path.join(tmp, 'live'));
    const reads: number[][] = [];
    recordRead(run, 'src/a.ts', 1, 9);
    run.coverage = { record: (_p: string, s: number, e: number) => reads.push([s, e]) } as any;
    recordRead(run, 'src/a.ts', 3, 7);
    addLlmCall(run, call(0.25));
    addRejected(run, { at: 'x', errors: ['bad'], input: {} });
    assert.deepEqual(reads, [[3, 7]], 'no coverage, no read');
    assert.deepEqual(run.journal!.records().map((r) => r.t), ['read', 'llm', 'rejected']);
    assert.equal(run.llmCalls.length, 1);
    assert.equal(run.journal!.spent('review'), 0.25);
});

test('evidence ids skip the ones a resume restored', () => {
    const run = newRun(path.join(tmp, 'ids'));
    for (const id of ['E1', 'E2', 'E4']) run.evidence.set(id, { id } as any);
    assert.equal(nextEvidenceId(run), 'E5');
    run.evidence.set('E5', { id: 'E5' } as any);
    run.evidence.delete('E1');
    assert.equal(nextEvidenceId(run), 'E6');
});

test('a resumed review gets back each finished unit, every call of the interrupted attempt, and stops when they used up the budget', () => {
    const dir = path.join(tmp, 'restore');
    const units = ['a', 'b'].map((id) => ({ id, module: id, layers: null, files: [], lines: 0 }));
    const dossier = () => ({ unit: 'a', module: 'a', candidates: [{ id: 'K1', key: 'a:K1', type: 'file', path: 'src/a/x.ts', signals: [], findings: [] }], byPath: new Map(), sample: [], freeReads: 6, own: new Set(), other: new Set<string>(), phase: 'verdicts', refused: 0 }) as any;

    // The interrupted attempt: unit a finished (a verdict, a finding, two evidence entries), unit b made one call.
    const first = newRun(dir);
    first.dossiers = new Map([['a', dossier()], ['b', { ...dossier(), unit: 'b', module: 'b' }]]);
    first.units.set('s-a', units[0]);
    first.evidence.set('E1', { id: 'E1', tool: 'dossier', args: {}, sessionId: 's-a', paths: new Set(['src/a/x.ts']), lines: new Set(['src/a/x.ts:3']), chars: 10 });
    first.evidence.set('E2', { id: 'E2', tool: 'read_file', args: {}, sessionId: 's-b', paths: new Set(), lines: new Set(), chars: 1 });
    first.findings.push({ id: 'R-1', origin: 'review', unit: 'a', locations: [] }, { id: 'D-1', origin: 'rule-check', unit: null });
    const d = first.dossiers.get('a')!;
    d.candidates[0].verdict = 'rejected';
    d.candidates[0].reason = 'fine as it is, for a reason';
    d.other.add('src/a/y.ts');
    d.phase = 'explore';
    addLlmCall(first, call(0.3, 's-a'));
    first.journal!.append(unitRecord(first, units[0], 's-a', d, 1));
    addLlmCall(first, call(0.3, 's-b'));
    assert.equal(JSON.parse(readFileSync(first.journal!.file, 'utf8').trim().split('\n')[1]).evidence.length, 1, "only the unit's own evidence");

    // The resume: a fresh run state, fresh dossiers, the journal on disk.
    const run = newRun(dir, 0.5);
    run.dossiers = new Map([['a', dossier()], ['b', { ...dossier(), unit: 'b', module: 'b' }]]);
    const done = restoreReview(run, units);
    assert.deepEqual([...done.keys()], ['a']);
    assert.equal(done.get('a')!.followUps, 1);
    assert.deepEqual(run.findings.map((f) => f.id), ['R-1']);
    assert.deepEqual([...run.evidence.keys()], ['E1']);
    assert.ok(run.evidence.get('E1')!.lines.has('src/a/x.ts:3'));
    const c = run.dossiers.get('a')!.candidates[0];
    assert.equal(c.verdict, 'rejected');
    assert.equal(c.reason, 'fine as it is, for a reason');
    assert.equal(run.dossiers.get('a')!.phase, 'explore');
    assert.deepEqual([...run.dossiers.get('a')!.other], ['src/a/y.ts']);
    assert.equal(run.dossiers.get('b')!.candidates[0].verdict, undefined);
    assert.equal(run.units.get('s-a')?.id, 'a');
    assert.equal(run.sessions.get('s-a')?.agent, 'reviewer:a');
    // Both calls count, unit b's too: $0.60 of a $0.50 budget.
    assert.equal(run.llmCalls.length, 2);
    assert.match(String(run.budgetExceeded), /reached the cap of \$0\.5/);
});
