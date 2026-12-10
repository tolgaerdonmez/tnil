/**
 * Durable runs end to end: a `tnil check` with the LLM review is killed or interrupted in the middle of the review and
 * then continued with --resume, on both session backends, with no real model:
 * - pi (the default OpenRouter provider): every request to openrouter.ai goes to a fake OpenAI-compatible server in this
 *   process (fixtures/fake-llm/preload.mjs); the run is killed with SIGKILL, tnil and the pipeline's processes alike;
 * - claude-code: the Claude Agent SDK is a fake module (fixtures/fake-llm/fake-claude-sdk.mjs); the run is interrupted
 *   with Ctrl-C (SIGINT), and the budget is set so that only the spend from before the interruption stops the resume.
 * Skipped when depgraph's or arch-agent's dependencies are not installed.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { CheckReport } from '../src/contract.ts';

const APP = path.resolve(import.meta.dirname, '..');
const BIN = path.join(APP, 'bin', 'tnil.mjs');
const PRELOAD = path.join(import.meta.dirname, 'fixtures', 'fake-llm', 'preload.mjs');
const NEEDS = ['depgraph', 'arch-agent'].map((a) => path.resolve(APP, '..', a, 'node_modules'));
const missing = NEEDS.find((d) => !existsSync(d));
const skip = missing ? `dependencies are not installed (${missing}); run npm ci there` : false;

let tmp = '';
let repo = '';

function git(...args: string[]): void {
    const r = spawnSync('git', ['-c', 'user.name=tnil test', '-c', 'user.email=tnil@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

/** Three modules (alpha, beta, gamma: three review units) that import each other, a modules file and a rule registry. */
function makeRepo(): void {
    repo = path.join(tmp, 'demo');
    const files: Record<string, string> = {
        'src/alpha/a1.ts': "import { b1 } from '../beta/b1.ts';\nexport const a1 = () => b1() + 1;\n",
        'src/alpha/a2.ts': "import { a1 } from './a1.ts';\nimport { g1 } from '../gamma/g1.ts';\nexport const a2 = () => a1() + g1();\n",
        'src/beta/b1.ts': "import { g1 } from '../gamma/g1.ts';\nexport const b1 = () => g1() * 2;\n",
        'src/beta/b2.ts': "import { b1 } from './b1.ts';\nimport { a2 } from '../alpha/a2.ts';\nexport const b2 = () => b1() + a2();\n",
        'src/gamma/g1.ts': "export function g1(): number { return 1; }\n",
        'src/gamma/g2.ts': "import { g1 } from './g1.ts';\nimport { a1 } from '../alpha/a1.ts';\nexport const g2 = () => g1() + a1();\n",
        'src/main.ts': "import { b2 } from './beta/b2.ts';\nimport { g2 } from './gamma/g2.ts';\nconsole.log(b2(), g2());\n",
        '.tnil/modules.yml': "modules:\n  - name: server\n    scope: ['src/**']\n    module: '^src/(?<module>[^/]+)/'\n",
        '.tnil/registry.yml': [
            'version: 1', 'repo: demo', 'reviewed: true',
            'styles:', '  - id: modules', '    part: server', '    name: Modules', '    description: Feature modules below src.',
            'rules:', '  - id: no-module-cycles', '    style: modules', '    origin: rubric', '    source: "rubric: modules"',
            '    statement: Modules do not depend on each other in a cycle.', '    kind: cycle', '    files:', '      parts: [server]', '    level: module', '',
        ].join('\n'),
    };
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
        writeFileSync(path.join(repo, name), text);
    }
    git('init', '-q', '-b', 'main');
    for (let i = 0; i < 3; i++) {
        for (const name of Object.keys(files).filter((n, j) => n.startsWith('src/') && (i === 0 || (i + j) % 2 === 0))) writeFileSync(path.join(repo, name), `${files[name]}// revision ${i}\n`);
        git('add', '-A');
        git('commit', '-q', '-m', `change ${i}`, '--date', `2026-11-${String(20 + i).padStart(2, '0')}T12:00:00Z`);
    }
}

interface Result { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
type Child = ReturnType<typeof spawn>;

function tnil(args: string[], env: NodeJS.ProcessEnv, onStart?: (child: Child) => void): Promise<Result> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN, ...args], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
        child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
        onStart?.(child);
    });
}

const readJson = (f: string): any => JSON.parse(readFileSync(f, 'utf8'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, get: () => T | null | undefined | false, ms = 120_000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
        const v = get();
        if (v) return v;
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
        await sleep(100);
    }
}

function baseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env, XDG_CACHE_HOME: path.join(tmp, 'cache'), XDG_CONFIG_HOME: path.join(tmp, 'config'), NO_COLOR: '1',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${PRELOAD}`.trim(), PIPELINE_TRACE: '0',
    };
    for (const k of ['CI', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'TYPESAFE_API_KEY', 'FAKE_OPENROUTER_URL', 'FAKE_CLAUDE_LOG', 'FAKE_CLAUDE_HANG_UNIT']) delete env[k];
    return env;
}

// ---- a fake OpenRouter (OpenAI chat completions, streamed) -----------------------------------------------------------

interface Req { unit: string | null; answered: boolean }

const textOf = (c: any): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p?.text ?? '').join('') : '');

/** A reviewer like the fake Claude SDK's: rejects every candidate on the dossier prompt, says "done" to everything else. */
function fakeOpenRouter(state: { hangUnit: string | null; onHang: () => void; requests: Req[] }): Promise<{ server: Server; url: string }> {
    let n = 0;
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'GET' && req.url?.endsWith('/api/v1/key')) {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { limit: null, limit_remaining: null } }));
            return;
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || '{}');
        const messages: any[] = body.messages ?? [];
        const unit = /Dossier of review unit (\S+?):/.exec(textOf(messages.find((m) => m.role === 'user')?.content))?.[1] ?? null;
        const r: Req = { unit, answered: false };
        state.requests.push(r);
        if (state.hangUnit && unit === state.hangUnit) { state.onHang(); return; }
        const last = messages.at(-1);
        const dossier = last?.role === 'user' && textOf(last.content).includes('Dossier of review unit');
        const ids = dossier ? [...new Set([...textOf(last.content).matchAll(/^(K\d+)\s/gm)].map((x) => x[1]))] : [];
        const id = `gen-${++n}`;
        const chunk = (choices: any[], extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: body.model, choices, ...extra })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (ids.length) {
            res.write(chunk([{ index: 0, delta: { role: 'assistant', tool_calls: ids.map((c, k) => ({ index: k, id: `call_${n}_${k}`, type: 'function', function: { name: 'record_verdict', arguments: JSON.stringify({ candidate: c, verdict: 'rejected', reason: 'The fake reviewer of the resume tests rejects every candidate.' }) } })) }, finish_reason: null }]));
            res.write(chunk([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]));
        } else {
            res.write(chunk([{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }]));
            res.write(chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]));
        }
        res.write(chunk([], { usage: { prompt_tokens: 1000000, completion_tokens: 0, total_tokens: 1000000 } }));
        res.end('data: [DONE]\n\n');
        r.answered = true;
    };
    const server = createServer((req, res) => { handle(req, res).catch((e) => { res.writeHead(500).end(String(e)); }); });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as any).port}` })));
}

/** Every candidate has its verdict in verdicts.json, alpha's (given before the interruption) included. */
function assertVerdicts(agent: string): void {
    const verdicts = readJson(path.join(agent, 'verdicts.json'));
    const alpha = verdicts.candidates.filter((c: any) => c.unit === 'alpha');
    assert.ok(alpha.length > 0, 'alpha has candidates');
    assert.ok(alpha.every((c: any) => c.verdict === 'rejected' && /fake reviewer/.test(c.reason)), JSON.stringify(alpha));
}

/** Kills a process group with SIGKILL and waits until it is gone. */
async function killGroup(pid: number): Promise<void> {
    try { process.kill(-pid, 'SIGKILL'); } catch { return; }
    await waitFor(`process group ${pid} to end`, () => { try { process.kill(-pid, 0); return false; } catch { return true; } }, 20_000);
}

describe('tnil check --resume', { skip, timeout: 600_000 }, () => {
    before(() => {
        tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'tnil-resume-')));
        makeRepo();
    });
    after(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

    test('pi (OpenRouter): a run killed in the middle of the review resumes without reviewing a finished unit again', async () => {
        const work = path.join(tmp, 'work-pi');
        const args = ['check', repo, '--json', '--no-preview', '--top', 'all', '--min-score', '0', '--max-parallel-subagents', '1', '--out', work];
        let hung: () => void = () => {};
        const hang = new Promise<void>((r) => { hung = r; });
        const state = { hangUnit: 'beta' as string | null, onHang: () => hung(), requests: [] as Req[] };
        const { server, url } = await fakeOpenRouter(state);
        try {
            const env = { ...baseEnv(), OPENROUTER_API_KEY: 'sk-or-test-only', FAKE_OPENROUTER_URL: url };
            // 1. The review finishes unit alpha, then hangs on beta's first request: kill everything, as a crash would.
            let child: Child | null = null;
            const first = tnil(args, env, (c) => { child = c; });
            await Promise.race([hang, first.then((r) => { throw new Error(`the run ended before the review reached beta:\n${r.stderr}`); })]);
            const progress = readJson(path.join(work, 'pipeline', 'progress.json'));
            assert.equal(progress.status, 'running');
            assert.equal(progress.stages.agent.status, 'started');
            child!.kill('SIGKILL');
            await killGroup(progress.pid);
            await first;
            const before = state.requests.splice(0);
            assert.deepEqual([...new Set(before.map((r) => r.unit))], ['alpha', 'beta']);
            const answeredBefore = before.filter((r) => r.answered).length;
            assert.ok(answeredBefore >= 2, 'alpha took at least its dossier and exploration requests');

            // 2. --resume: alpha is restored from the journal, beta and gamma are reviewed.
            state.hangUnit = null;
            const second = await tnil([...args, '--resume'], env);
            assert.equal(second.code, 0, second.stderr);
            assert.match(second.stderr, new RegExp(`tnil: resuming run ${progress.run_id}; finished before the interruption: depgraph`));
            const report = JSON.parse(second.stdout) as CheckReport;
            assert.equal(report.stages.find((s) => s.name === 'agent')?.status, 'ok');
            const after = state.requests.splice(0);
            assert.deepEqual([...new Set(after.map((r) => r.unit))], ['beta', 'gamma'], 'alpha is not reviewed again');

            const agent = path.join(work, 'pipeline', 'agent');
            const run = readJson(path.join(agent, 'run.json'));
            assert.deepEqual(run.review.map((r: any) => [r.unit, r.status, !!r.restored]), [['alpha', 'done', true], ['beta', 'done', false], ['gamma', 'done', false]]);
            assert.equal(run.resumed.units, 1);
            // Every answered request is counted once: the ones before the kill and the ones after it.
            const cost = readJson(path.join(agent, 'cost.json'));
            assert.equal(cost.total.calls, answeredBefore + after.filter((r) => r.answered).length);
            assert.ok(Math.abs(run.resumed.spentBefore - cost.llmCalls.slice(0, answeredBefore).reduce((s: number, c: any) => s + c.cost, 0)) < 1e-9);
            assert.equal(readJson(path.join(work, 'pipeline', 'progress.json')).status, 'done');
            assertVerdicts(agent);

            // 3. A finished run is not resumed again.
            const third = await tnil([...args, '--resume'], env);
            assert.equal(third.code, 2);
            assert.match(third.stderr, /--resume: the last run in .* finished; run without --resume/);
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });

    test('claude-code: an interrupted run resumes, and the spend before the interruption counts against the budget', async () => {
        const work = path.join(tmp, 'work-claude');
        const log = path.join(tmp, 'claude.jsonl');
        // Each turn costs $0.12 and each unit takes two: alpha ($0.24) before the interruption, then beta ($0.24) and
        // gamma's first turn reach the cap of $0.59 only with alpha's spend counted (beta and gamma alone are $0.48).
        const args = ['check', repo, '--json', '--no-preview', '--top', 'all', '--min-score', '0', '--max-parallel-subagents', '1', '--out', work,
            '--ai-provider', 'claude-code', '--budget-usd', '0.59'];
        const turns = (): { unit: string; turn?: number; hang?: boolean }[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

        // 1. Ctrl-C while beta's first turn runs.
        const first = await tnil(args, { ...baseEnv(), FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_HANG_UNIT: 'beta' }, (child) => {
            void waitFor('the review to reach beta', () => turns().some((t) => t.hang)).then(() => child.kill('SIGINT'), () => child.kill('SIGKILL'));
        });
        assert.equal(first.code, 130, first.stderr);
        assert.match(first.stderr, /tnil: run run-\S+ stopped before it finished; 'tnil check --resume' with the same options continues it/);
        assert.deepEqual(turns().filter((t) => !t.hang).map((t) => t.unit), ['alpha', 'alpha']);
        const progress = readJson(path.join(work, 'pipeline', 'progress.json'));
        await waitFor('the pipeline to exit', () => { try { process.kill(progress.pid, 0); return false; } catch { return true; } }, 20_000);

        // Other options than the interrupted run's are refused.
        const other = await tnil([...args.slice(0, -1), '0.9', '--resume'], { ...baseEnv(), FAKE_CLAUDE_LOG: log });
        assert.equal(other.code, 2, other.stderr);
        assert.match(other.stderr, /--resume: run run-\S+ ran with other settings \(budget_usd 0\.59, now 0\.9\)/);

        // 2. --resume with the same options: alpha is kept, beta is reviewed, gamma stops at the budget.
        writeFileSync(log, '');
        const second = await tnil([...args, '--resume'], { ...baseEnv(), FAKE_CLAUDE_LOG: log });
        assert.equal(second.code, 0, second.stderr);
        const report = JSON.parse(second.stdout) as CheckReport;
        assert.equal(report.stages.find((s) => s.name === 'agent')?.status, 'partial');
        assert.deepEqual(turns().map((t) => t.unit), ['beta', 'beta', 'gamma'], 'alpha is not reviewed again');

        const agent = path.join(work, 'pipeline', 'agent');
        const run = readJson(path.join(agent, 'run.json'));
        assert.deepEqual(run.review.map((r: any) => [r.unit, r.status.split(':')[0], !!r.restored]), [['alpha', 'done', true], ['beta', 'done', false], ['gamma', 'stopped', false]]);
        assert.ok(Math.abs(run.resumed.spentBefore - 0.24) < 1e-9, `spent before: ${run.resumed.spentBefore}`);
        const cost = readJson(path.join(agent, 'cost.json'));
        assert.equal(cost.total.calls, 5);
        assert.ok(cost.total.cost >= 0.59 && cost.total.cost < 0.59 + 0.12, `total ${cost.total.cost}`);
        assert.match(String(cost.budgetExceeded), /reached the cap of \$0\.59/);
        // The verdicts alpha's reviewer gave before the interruption are in the report.
        assertVerdicts(agent);
    });
});
