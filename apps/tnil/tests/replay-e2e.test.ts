/**
 * Replays real runs: `tnil check` on a subset of cylinder (fixtures/replay/cylinder, two crates of the open-source
 * preparation of cylinder) answered by the model traffic recorded from a real run on it
 * (fixtures/replay/recordings, recorded with fixtures/replay/record.mjs; see fixtures/replay/README.md). No model is
 * called and nothing is spent. Each recorded provider's run must replay exactly: the same tool calls in the same order
 * and the same findings and verdicts as the real run, also when the replay is killed in the middle and resumed.
 * Skipped when depgraph's or arch-agent's dependencies are not installed.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
// @ts-expect-error a JavaScript fixture
import { startFakeOpenRouter } from './fixtures/fake-llm/openrouter-server.mjs';
// @ts-expect-error a JavaScript fixture
import { replayResponder } from './fixtures/fake-llm/replay.mjs';

const APP = path.resolve(import.meta.dirname, '..');
const BIN = path.join(APP, 'bin', 'tnil.mjs');
const PRELOAD = path.join(import.meta.dirname, 'fixtures', 'fake-llm', 'preload.mjs');
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'replay');
const RECORDINGS = path.join(FIXTURE, 'recordings');
const NEEDS = ['depgraph', 'arch-agent'].map((a) => path.resolve(APP, '..', a, 'node_modules'));
const missing = NEEDS.find((d) => !existsSync(d));
const skip = missing ? `dependencies are not installed (${missing}); run npm ci there` : false;
const meta = JSON.parse(readFileSync(path.join(RECORDINGS, 'meta.json'), 'utf8'));
const lines = (f: string): any[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

type Provider = 'claude' | 'openrouter';
const PROVIDERS = (['claude', 'openrouter'] as Provider[]).filter((p) => existsSync(path.join(RECORDINGS, `${p}.jsonl`)));

let tmp = '';
let repo = '';
let server: Server | null = null;
let fakeOr: any = null;
let orUrl = '';
let n = 0;

/** The fixture as a git repository with one commit at a fixed time, so its commit is the recorded run's. */
function makeRepo(): void {
    repo = path.join(tmp, 'cylinder');
    cpSync(path.join(FIXTURE, 'cylinder'), repo, { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_DATE: '2026-12-11T12:00:00Z', GIT_COMMITTER_DATE: '2026-12-11T12:00:00Z' };
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'cylinder subset']]) {
        const r = spawnSync('git', ['-c', 'user.name=tnil', '-c', 'user.email=tnil@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
    }
    assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), meta.commit, 'the fixture rebuilds the recorded commit');
}

function replay(p: Provider, extraArgs: string[] = [], extraEnv: NodeJS.ProcessEnv = {}, work: string, log: string): Promise<{ code: number | null; stderr: string }> {
    const env: NodeJS.ProcessEnv = {
        ...process.env, XDG_CACHE_HOME: path.join(tmp, 'cache'), XDG_CONFIG_HOME: path.join(tmp, 'config'), NO_COLOR: '1',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${PRELOAD}`.trim(), PIPELINE_TRACE: '0', FAKE_LLM_LOG: log, ...extraEnv,
    };
    for (const k of ['CI', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'TYPESAFE_API_KEY', 'FAKE_HARNESS', 'TNIL_RECORD']) if (!(k in extraEnv)) delete env[k];
    const rec = meta.recorded[p];
    if (p === 'claude') Object.assign(env, { FAKE_REPLAY: path.join(RECORDINGS, 'claude.jsonl'), FAKE_CLAUDE_STORE: path.join(work, '..', `${path.basename(work)}-claude-store`) });
    if (p === 'openrouter') {
        Object.assign(env, { OPENROUTER_API_KEY: 'sk-or-replay-only', FAKE_OPENROUTER_URL: orUrl });
        fakeOr.log = log;
        fakeOr.respond = replayResponder(path.join(RECORDINGS, 'openrouter.jsonl'));
    }
    const args = ['check', repo, '--name', 'cylinder', '--json', '--no-preview', '--top', 'all', '--min-score', '0', '--out', work,
        '--model', rec.model, '--budget-usd', String(rec.budgetUsd), '--max-parallel-subagents', String(rec.maxParallelSubagents), ...extraArgs];
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN, ...args], { cwd: tmp, env, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
    });
}

/** What the recorded run produced, compared by content: its findings, verdicts and tool calls in order. */
function outputs(work: string) {
    const agent = path.join(work, 'pipeline', 'agent');
    const v = JSON.parse(readFileSync(path.join(agent, 'verdicts.json'), 'utf8'));
    const f = JSON.parse(readFileSync(path.join(agent, 'findings.json'), 'utf8'));
    return {
        verdicts: (v.candidates ?? []).map((x: any) => ({ unit: x.unit, path: x.path ?? null, pair: x.pair ?? null, verdict: x.verdict ?? null, reason: x.reason ?? null })),
        findings: f.map((x: any) => ({ id: x.id, kind: x.kind, title: x.title, origin: x.origin, unit: x.unit ?? null })),
        tools: lines(path.join(agent, 'journal.jsonl')).filter((r) => r.t === 'tool' && !r.name.startsWith('@')).map((r) => ({ session: r.session, name: r.name, args: r.args })),
    };
}

describe('replay of recorded runs on cylinder', { skip, timeout: 900_000 }, () => {
    before(async () => {
        tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'tnil-replay-')));
        makeRepo();
        const s = await startFakeOpenRouter();
        server = s.server;
        fakeOr = s.state;
        orUrl = s.url;
    });
    after(() => {
        server?.closeAllConnections();
        server?.close();
        if (tmp) rmSync(tmp, { recursive: true, force: true });
    });

    for (const p of PROVIDERS) {
        const expected = JSON.parse(readFileSync(path.join(RECORDINGS, `expected-${p}.json`), 'utf8'));

        test(`${p}: the recorded run replays exactly`, async () => {
            const work = path.join(tmp, `work-${p}-${++n}`), log = path.join(tmp, `log-${n}.jsonl`);
            const r = await replay(p, [], {}, work, log);
            assert.equal(r.code, 0, r.stderr);
            assert.deepEqual(lines(log).filter((x) => x.divergence), [], 'every request has its recorded answer');
            assert.deepEqual(outputs(work), expected);
        });

        test(`${p}: a replay killed mid-session and resumed ends with the recorded result`, async () => {
            const work = path.join(tmp, `work-${p}-${++n}`), log = path.join(tmp, `log-${n}.jsonl`);
            const first = await replay(p, [], { TNIL_CRASH_AT: 'llm_end:2' }, work, log);
            assert.notEqual(first.code, 0, 'the kill stopped the run');
            const second = await replay(p, ['--resume'], {}, work, log);
            assert.equal(second.code, 0, second.stderr);
            assert.deepEqual(lines(log).filter((x) => x.divergence), [], JSON.stringify({ log: lines(log), prompts: lines(path.join(work, 'pipeline', 'agent', 'journal.jsonl')).filter((x) => ['prompt', 'session', 'resume'].includes(x.t)) }));
            const out = outputs(work);
            assert.deepEqual({ verdicts: out.verdicts, findings: out.findings }, { verdicts: expected.verdicts, findings: expected.findings });
            assert.deepEqual(out.tools, expected.tools, 'each tool call ran once, in the recorded order');
        });
    }
});
