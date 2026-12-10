/**
 * The tnil side of durable runs (tests/resume.test.ts runs them end to end): --resume is parsed and passed on, and a
 * resume needs an interrupted run in the working directory.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { newRunId, pipelineArgs, readProgress, resumable } from '../src/analysis/pipeline.ts';
import { parseCheckArgs } from '../src/commands/check.ts';
import { TnilError, type AnalysisOptions } from '../src/contract.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'tnil-durable-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('--resume is a flag of check and reaches the pipeline', () => {
    assert.equal(parseCheckArgs(['--resume'], tmp).resume, true);
    assert.equal(parseCheckArgs([], tmp).resume, false);
    const o: AnalysisOptions = { directory: tmp, viewer: false, lint: false, llm: { llm: false }, scope: 'server', historyMonths: 12, verbose: false, log: () => {} };
    const t = { root: tmp, name: 'demo', workDir: path.join(tmp, 'w') };
    assert.ok(!pipelineArgs(t, o).includes('--resume'));
    assert.equal(pipelineArgs(t, { ...o, resume: true }).at(-1), '--resume');
});

test('a resume needs an interrupted run in the working directory', () => {
    const work = path.join(tmp, 'work');
    const code = (f: () => unknown): number | undefined => { try { f(); } catch (e) { assert.ok(e instanceof TnilError); return e.exitCode; } return undefined; };
    assert.equal(code(() => resumable(work)), 2);
    mkdirSync(path.join(work, 'pipeline'), { recursive: true });
    const save = (p: unknown) => writeFileSync(path.join(work, 'pipeline', 'progress.json'), JSON.stringify(p));
    save({ run_id: 'run-1', status: 'running', stages: { depgraph: { status: 'done' }, agent: { status: 'started' } } });
    assert.deepEqual(resumable(work), { runId: 'run-1', done: ['depgraph'] });
    save({ run_id: 'run-1', status: 'done', stages: {} });
    assert.throws(() => resumable(work), /the last run in .* \(run-1\) finished; run without --resume/);
    writeFileSync(path.join(work, 'pipeline', 'progress.json'), '{"run_id": "run-1", "sta');
    assert.equal(readProgress(work), null, 'a torn file is no progress');
    assert.match(newRunId(new Date('2026-12-10T17:00:01.234Z')), /^run-2026-12-10T17-00-01Z$/);
});
