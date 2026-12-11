/**
 * The swarm's resume: the filter phase asks Jev only about the notes it has no journaled answer for.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { runFilter, type JevAnswer } from '../src/filter.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'arch-reference-resume-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const item = (id: string, title: string) => ({ id, category: 'responsibility', module: 'quiz', title, detail: 'The quiz module schedules exercises for every course.', evidence: [{ path: 'src/quiz/Q.java', line: 3 }] });
const answer = (relevant: number): JevAnswer => ({ relevant, why: 'structure', whyConfidence: 0.9, cost: 0.001, cached: false, input: 100 });

test('a resumed filter keeps the Jev answers from before the interruption and asks only about the other notes', async () => {
    const notes = path.join(tmp, 'notes'), out = path.join(tmp, 'filtered');
    mkdirSync(notes, { recursive: true });
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(notes, 'g1.json'), JSON.stringify({ group: 'g1', modules: ['quiz'], brief: '', items: [item('N1', 'kept from before'), item('N2', 'asked now'), item('N3', 'dropped from before')], proposals: [] }));
    const asked: string[] = [];
    const called: string[] = [];
    const res = await runFilter(notes, out, {
        min: 0.5, concurrency: 2,
        known: new Map([['N1', answer(0.9)], ['N3', answer(0.1)]]),
        ask: async (stateFile) => { asked.push(path.basename(stateFile, '.json')); return answer(0.8); },
        onCall: (it) => { called.push(it.id); },
    });
    assert.deepEqual(asked, ['N2']);
    assert.deepEqual(called, ['N2'], 'only a new answer is a new call (and a new cost)');
    assert.equal(res.before, 3);
    assert.equal(res.after, 2);
    assert.equal(res.dropped, 1);
    const kept = JSON.parse(readFileSync(path.join(out, 'g1.json'), 'utf8')).items.map((x: any) => [x.id, x.jev.relevant]);
    assert.deepEqual(kept, [['N1', 0.9], ['N2', 0.8]]);
});
