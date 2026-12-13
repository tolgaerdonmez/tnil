/**
 * Durability end to end: `tnil check` with the LLM review is killed (or interrupted, or stopped by its budget or a plan
 * limit) at a chosen point and then continued with --resume, and the result is compared with an uninterrupted run. The
 * requirements D1-D18 (the durability requirements of 2026-12-11) are named on each test.
 *
 * Every test runs the real CLI (bin/tnil.mjs) on a three-module repository (review units alpha, beta, gamma), once for
 * each harness, with no real model:
 * - fake: the fake harness (fixtures/fake-llm/fake-harness.mjs) in place of pi-durable;
 * - pi: pi-durable, with every request to openrouter.ai sent to a fake OpenRouter server in this process;
 * - anthropic: pi-durable on the anthropic provider (anthropic-env, ANTHROPIC_API_KEY), with every request to
 *   api.anthropic.com sent to a fake Anthropic Messages server in this process;
 * - claude: the Claude harness on a fake Claude Agent SDK (fixtures/fake-llm/fake-claude-sdk.mjs) that persists and
 *   resumes its sessions.
 * All three answer with the same scripted reviewer (fixtures/fake-llm/scenario.mjs). Crashes are injected with
 * TNIL_CRASH_AT=<event>:<n> (arch-agent's src/crash.ts, the pipeline's crash_point), which kills the pipeline's whole
 * process group with SIGKILL. The reference swarm's Jev calls (npx jev-axi) go to a fake npx that keeps every note.
 * Skipped when depgraph's, arch-agent's or arch-reference-agent's dependencies are not installed.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
// @ts-expect-error a JavaScript fixture
import { startFakeOpenRouter } from './fixtures/fake-llm/openrouter-server.mjs';
// @ts-expect-error a JavaScript fixture
import { startFakeAnthropic } from './fixtures/fake-llm/anthropic-server.mjs';

const APP = path.resolve(import.meta.dirname, '..');
const BIN = path.join(APP, 'bin', 'tnil.mjs');
const PRELOAD = path.join(import.meta.dirname, 'fixtures', 'fake-llm', 'preload.mjs');
const NEEDS = ['depgraph', 'arch-agent', 'arch-reference-agent'].map((a) => path.resolve(APP, '..', a, 'node_modules'));
const missing = NEEDS.find((d) => !existsSync(d));
const skip = missing ? `dependencies are not installed (${missing}); run npm ci there` : false;

type HarnessName = 'fake' | 'pi' | 'claude' | 'anthropic';
const HARNESSES: HarnessName[] = ['fake', 'pi', 'claude', 'anthropic'];
/** pi-durable runs the pi and anthropic cases. */
const onPi = (h: HarnessName) => h === 'pi' || h === 'anthropic';
/** What one reviewer request (1M input tokens) costs: gpt-6-luna's price; claude-code's Haiku estimate; Haiku 5.5 on Anthropic's API, at its price above 100k input tokens. */
const PRICE: Record<HarnessName, number> = { fake: 0.1, pi: 0.1, claude: 0.12, anthropic: 0.5 };
/** A budget the whole review fits in (50 reviewer requests). */
const plenty = (h: HarnessName) => (PRICE[h] * 50).toFixed(2);
const ANTHROPIC_KEY = 'sk-ant-api03-test-only';

let tmp = '';
let repo = '';
let counter = 0;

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
const readJson = (f: string): any => JSON.parse(readFileSync(f, 'utf8'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (f: string): any[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

async function waitFor<T>(what: string, get: () => T | null | undefined | false, ms = 60_000): Promise<T> {
    const t0 = Date.now();
    for (;;) {
        const v = get();
        if (v) return v;
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}

// ---- a fake OpenRouter for the pi harness (fixtures/fake-llm/openrouter-server.mjs) ----------------------------------

type FakeState = { log: string; stallAt: number; hangUnit: string; count: number; rateLimitAt?: number; attempts?: number; rateLimited?: number; seen?: any[] };
let fakeOr: FakeState = { log: '', stallAt: 0, hangUnit: '', count: 0 };
let fakeAnthropic: FakeState = { log: '', stallAt: 0, hangUnit: '', count: 0 };

// ---- one run of tnil check per harness -----------------------------------------------------------------------------

let orUrl = '';
let anthropicUrl = '';

interface Case {
    h: HarnessName;
    work: string;
    log: string;
    store: string;
    env: NodeJS.ProcessEnv;
    args: string[];
    run(extraArgs?: string[], extraEnv?: NodeJS.ProcessEnv, onStart?: (c: Child) => void): Promise<Result>;
    requests(): { by: string; unit: string | null }[];
    agent(f: string): any;
    journal(): any[];
}

function newCase(h: HarnessName, budget = plenty(h)): Case {
    const work = path.join(tmp, `work-${h}-${++counter}`);
    const log = path.join(tmp, `requests-${h}-${counter}.jsonl`);
    const store = path.join(tmp, `claude-store-${counter}`);
    const env: NodeJS.ProcessEnv = {
        ...process.env, XDG_CACHE_HOME: path.join(tmp, 'cache'), XDG_CONFIG_HOME: path.join(tmp, 'config'), NO_COLOR: '1',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${PRELOAD}`.trim(), PIPELINE_TRACE: '0', FAKE_LLM_LOG: log,
    };
    for (const k of ['CI', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'TYPESAFE_API_KEY', 'FAKE_OPENROUTER_URL', 'FAKE_ANTHROPIC_URL', 'FAKE_HARNESS', 'FAKE_CLAUDE_STORE', 'TNIL_CRASH_AT', 'FAKE_HANG_UNIT', 'FAKE_PLAN_LIMIT_AT']) delete env[k];
    if (h === 'fake') Object.assign(env, { FAKE_HARNESS: '1', OPENROUTER_API_KEY: 'sk-or-test-only' });
    if (h === 'pi') Object.assign(env, { OPENROUTER_API_KEY: 'sk-or-test-only', FAKE_OPENROUTER_URL: orUrl });
    if (h === 'claude') Object.assign(env, { FAKE_CLAUDE_STORE: store });
    if (h === 'anthropic') Object.assign(env, { ANTHROPIC_API_KEY: ANTHROPIC_KEY, FAKE_ANTHROPIC_URL: anthropicUrl });
    const args = ['check', repo, '--json', '--no-preview', '--top', 'all', '--min-score', '0', '--max-parallel-subagents', '1', '--out', work, '--budget-usd', budget,
        ...(h === 'claude' ? ['--ai-provider', 'claude-code'] : h === 'anthropic' ? ['--ai-provider', 'anthropic'] : [])];
    const c: Case = {
        h, work, log, store, env, args,
        run(extraArgs = [], extraEnv = {}, onStart) {
            const fake = h === 'pi' ? fakeOr : h === 'anthropic' ? fakeAnthropic : null;
            if (fake) Object.assign(fake, { log, hangUnit: String(extraEnv.FAKE_HANG_UNIT ?? ''), stallAt: Number(extraEnv.FAKE_STALL_AT ?? 0), count: 0, rateLimitAt: Number(extraEnv.FAKE_RATE_LIMIT_AT ?? 0), attempts: 0, rateLimited: 0, seen: [] });
            const a = [...args];
            for (let i = 0; i < extraArgs.length; i++) {
                const k = a.indexOf(extraArgs[i]);
                if (extraArgs[i].startsWith('--') && extraArgs[i + 1] && !extraArgs[i + 1].startsWith('--') && k >= 0) { a[k + 1] = extraArgs[++i]; continue; }
                a.push(extraArgs[i]);
            }
            return new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [BIN, ...a], { cwd: tmp, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
                let stdout = '', stderr = '';
                child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
                child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
                child.on('error', reject);
                child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
                onStart?.(child);
            });
        },
        requests: () => lines(log),
        agent: (f) => readJson(path.join(work, 'pipeline', 'agent', f)),
        journal: () => lines(path.join(work, 'pipeline', 'agent', 'journal.jsonl')),
    };
    return c;
}

/** What must not change when a run is interrupted and resumed: the verdicts and findings, by content. */
function outputs(c: Case) {
    const v = c.agent('verdicts.json');
    const f = c.agent('findings.json');
    return {
        verdicts: (v.candidates ?? []).map((x: any) => ({ unit: x.unit, path: x.path ?? null, pair: x.pair ?? null, verdict: x.verdict ?? null, reason: x.reason ?? null })),
        findings: f.map((x: any) => ({ id: x.id, kind: x.kind, title: x.title, origin: x.origin, unit: x.unit ?? null })),
    };
}

/** A crashed run: the process group was killed (no exit code of its own), the progress says it did not finish. */
function assertCrashed(c: Case, r: Result) {
    assert.notEqual(r.code, 0, `the run was meant to crash:\n${r.stderr}`);
    const p = readJson(path.join(c.work, 'pipeline', 'progress.json'));
    assert.notEqual(p.status, 'done');
}

/** Every journal line is JSON but perhaps the last one a crash tore (D1). */
function assertJournal(c: Case) {
    const raw = readFileSync(path.join(c.work, 'pipeline', 'agent', 'journal.jsonl'), 'utf8').split('\n').filter((l) => l.trim());
    for (const [i, l] of raw.entries()) { try { JSON.parse(l); } catch { assert.ok(i === raw.length - 1, `journal line ${i + 1} is torn`); } }
    const ids = c.journal().filter((r) => r.t === 'tool').map((r) => r.callId);
    assert.equal(new Set(ids).size, ids.length, 'every tool call is journaled once (D6)');
}

const baselines = new Map<HarnessName, { outputs: ReturnType<typeof outputs>; requests: number; alpha: number; calls: number; cost: number }>();

/** A directory with an npx that answers every Jev question with "relevant". */
function fakeJev(): string {
    const bin = path.join(tmp, 'fake-jev');
    mkdirSync(bin, { recursive: true });
    const answer = JSON.stringify({ answers: [{ id: 'relevant', answer: 0.9, confidence: 0.9 }, { id: 'why', answer: 'structure', confidence: 0.9 }], usage: '$0', raw: [] });
    writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\necho '${answer}'\n`);
    chmodSync(path.join(bin, 'npx'), 0o755);
    return bin;
}

async function resumeToEnd(c: Case, extraArgs: string[] = [], extraEnv: NodeJS.ProcessEnv = {}): Promise<Result> {
    const r = await c.run(['--resume', ...extraArgs], extraEnv);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readJson(path.join(c.work, 'pipeline', 'progress.json')).status, 'done');
    return r;
}

describe('durable tnil check', { skip, timeout: 1_800_000 }, () => {
    let server: Server | null = null;
    let anthropicServer: Server | null = null;
    before(async () => {
        tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'tnil-durable-')));
        makeRepo();
        const s = await startFakeOpenRouter();
        server = s.server;
        fakeOr = s.state;
        orUrl = s.url;
        const a = await startFakeAnthropic();
        anthropicServer = a.server;
        fakeAnthropic = a.state;
        anthropicUrl = a.url;
    });
    after(() => {
        for (const s of [server, anthropicServer]) { s?.closeAllConnections(); s?.close(); }
        if (tmp) rmSync(tmp, { recursive: true, force: true });
    });

    for (const h of HARNESSES) {
        describe(`harness ${h}`, () => {
            test('D17/D18 baseline: an uninterrupted run, and where its sessions are kept', async () => {
                const c = newCase(h);
                const r = await c.run();
                assert.equal(r.code, 0, r.stderr);
                const report = JSON.parse(r.stdout);
                assert.equal(report.stages.find((s: any) => s.name === 'agent')?.status, 'ok');
                const out = outputs(c);
                assert.ok(out.verdicts.length >= 3 && out.verdicts.every((v: any) => v.verdict === 'rejected'), JSON.stringify(out.verdicts));
                const cost = c.agent('cost.json');
                assert.equal(cost.total.calls, c.requests().length, 'every request is counted once');
                assert.equal(cost.lostRequests, 0);
                baselines.set(h, { outputs: out, requests: c.requests().length, alpha: c.requests().filter((x) => x.unit === 'alpha').length, calls: cost.total.calls, cost: cost.total.cost });
                // D18: the harness's store is in the stage's output directory; Claude's sessions stay where Claude Code keeps them.
                const agentDir = path.join(c.work, 'pipeline', 'agent');
                if (onPi(h)) assert.ok(existsSync(path.join(agentDir, 'sessions.sqlite')));
                if (h === 'fake') assert.ok(existsSync(path.join(agentDir, 'fake-harness.jsonl')));
                if (h === 'claude') {
                    // Kept, titled and tagged, in their own entry: cwd <repo>/.tnil (D18 as the captain decided it).
                    const kept = readdirSync(c.store).map((f) => readJson(path.join(c.store, f)));
                    assert.equal(kept.length, 3, 'one kept session per unit');
                    const runId = readJson(path.join(c.work, 'pipeline', 'progress.json')).run_id;
                    assert.deepEqual(kept.map((s) => s.title).sort(), ['alpha', 'beta', 'gamma'].map((u) => `tnil · review · ${u} · ${runId}`));
                    assert.ok(kept.every((s) => s.tag === 'tnil' && s.cwd === path.join(repo, '.tnil')), JSON.stringify(kept.map((s) => [s.tag, s.cwd])));
                }
                assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).stdout, '', 'nothing is written into the analysed checkout');
                const sessions = c.journal().filter((x) => x.t === 'session');
                assert.deepEqual(sessions.map((x) => x.key), ['review:alpha', 'review:beta', 'review:gamma']);
            });

            test('D1/D9/D15 kills at many points: every resume ends with the uninterrupted result, each request counted once', async () => {
                const base = baselines.get(h)!;
                const points = ['llm_start:2', 'llm_end:3', 'tool_start:2', 'tool_effect:3', 'tool_end:1', 'unit_done:2', 'llm_end:7'];
                for (const p of points) {
                    const c = newCase(h);
                    assertCrashed(c, await c.run([], { TNIL_CRASH_AT: p }));
                    const before = c.requests().length;
                    await resumeToEnd(c);
                    assert.deepEqual(outputs(c), base.outputs, `${p}: the result differs from the uninterrupted run`);
                    assertJournal(c);
                    const cost = c.agent('cost.json');
                    // Completed requests are counted once; a request the kill cut off may be sent again (D5) and is lost.
                    assert.ok(cost.total.calls >= base.calls && cost.total.calls <= c.requests().length, `${p}: ${cost.total.calls} calls, ${c.requests().length} requests, baseline ${base.calls}`);
                    assert.ok(c.requests().length <= base.requests + 2, `${p}: ${c.requests().length} requests (${before} before the kill), baseline ${base.requests}`);
                }
            });

            test('D3/D16 a unit finished before the kill is not reviewed again, and the resume says what it restored', async () => {
                const c = newCase(h);
                assertCrashed(c, await c.run([], { TNIL_CRASH_AT: 'unit_done:1' }));
                const before = c.requests().length;
                const r = await resumeToEnd(c);
                const after = c.requests().slice(before);
                assert.ok(!after.some((x) => x.unit === 'alpha'), `alpha was reviewed again: ${JSON.stringify(after)}`);
                assert.match(r.stderr, /resuming run run-\S+ \(finished before the interruption: depgraph\)/);
                const agentLog = readFileSync(path.join(c.work, 'pipeline', 'logs', 'arch-agent.log'), 'utf8');
                assert.match(agentLog, /resumed: 1 units, 0 sessions continued, \d+ tool calls replayed, \$\d+\.\d+ spent before/);
                const run = c.agent('run.json');
                assert.deepEqual(run.review.map((x: any) => [x.unit, x.status, !!x.restored]), [['alpha', 'done', true], ['beta', 'done', false], ['gamma', 'done', false]]);
                assert.equal(run.resumed.units, 1);
            });

            test('D4 a session killed after a committed answer continues mid-session, without asking the model again', async () => {
                const base = baselines.get(h)!;
                const c = newCase(h);
                // alpha's second answer: its first verdict is recorded, its other candidates are still open.
                assertCrashed(c, await c.run([], { TNIL_CRASH_AT: 'llm_end:2' }));
                const r = await resumeToEnd(c);
                assert.deepEqual(outputs(c), base.outputs);
                // pi-durable and the fake harness continue the turn on their own (+0); Claude needs one continuation request.
                assert.equal(c.requests().length, base.requests + (h === 'claude' ? 1 : 0), JSON.stringify(c.requests()));
                assert.match(readFileSync(path.join(c.work, 'pipeline', 'logs', 'arch-agent.log'), 'utf8'), /resumed: 0 units, 1 sessions continued/);
                void r;
            });

            test('D5 a request cut off in flight is sent again at most once and counted as lost', async () => {
                const base = baselines.get(h)!;
                const c = newCase(h);
                assertCrashed(c, await c.run([], { TNIL_CRASH_AT: 'llm_start:3' }));
                await resumeToEnd(c);
                assert.deepEqual(outputs(c), base.outputs);
                const cost = c.agent('cost.json');
                assert.equal(cost.lostRequests, 1);
                assert.ok(c.requests().length <= base.requests + 1, `${c.requests().length} requests, baseline ${base.requests}`);
            });

            test('D6/D7 a tool call killed before or after its effect is journaled takes effect exactly once', async () => {
                const base = baselines.get(h)!;
                for (const p of ['tool_effect:1', 'tool_end:1']) {
                    const c = newCase(h);
                    assertCrashed(c, await c.run([], { TNIL_CRASH_AT: p }));
                    await resumeToEnd(c);
                    assert.deepEqual(outputs(c), base.outputs, p);
                    assertJournal(c);
                    const verdicts = c.journal().filter((x) => x.t === 'tool' && x.name === 'record_verdict').map((x) => `${x.args.candidate}`);
                    assert.equal(verdicts.length, base.outputs.verdicts.length, `${p}: ${verdicts.join(', ')}`);
                }
            });

            test('D2 stages finished before the kill are kept, not run again', async () => {
                const c = newCase(h);
                assertCrashed(c, await c.run([], { TNIL_CRASH_AT: 'stage_done:1' }));
                const graph = path.join(c.work, 'pipeline', 'graph', 'graph.json');
                const hash = createHash('sha256').update(readFileSync(graph)).digest('hex');
                const r = await resumeToEnd(c);
                assert.match(r.stderr, /the dependency graph: finished before the interruption, kept|finished before the interruption: depgraph/);
                assert.equal(createHash('sha256').update(readFileSync(graph)).digest('hex'), hash, 'graph.json was not built again');
            });

            test('D8 a budget stop is resumable: the same budget sends nothing more, a higher one finishes, nothing is counted twice', async () => {
                const base = baselines.get(h)!;
                const price = PRICE[h];
                const budget = (price * 3.5).toFixed(2);
                const c = newCase(h, budget);
                const first = await c.run();
                assert.equal(first.code, 0, first.stderr);
                assert.equal(JSON.parse(first.stdout).stages.find((s: any) => s.name === 'agent')?.status, 'partial');
                assert.match(first.stderr, /'tnil check --resume' with the same options continues it/);
                const spent = c.agent('cost.json').total.cost;
                assert.ok(spent >= Number(budget) && spent < Number(budget) + price + 1e-9, `spent ${spent}`);
                const n1 = c.requests().length;
                // The same budget: used up, nothing is sent.
                const second = await c.run(['--resume']);
                assert.equal(second.code, 0, second.stderr);
                assert.equal(c.requests().length, n1, 'a resume with the budget used up sends nothing');
                // A higher budget: the review finishes where it stopped.
                await resumeToEnd(c, ['--budget-usd', plenty(h)]);
                assert.deepEqual(outputs(c), base.outputs);
                const cost = c.agent('cost.json');
                assert.equal(cost.total.calls, c.requests().length, 'every request is counted once across the resumes');
                assert.ok(c.requests().length <= base.requests + 2, `${c.requests().length} requests, baseline ${base.requests}`);
            });

            test('D8 a prompt whose last answer reaches the budget is finished: the resume does not send it again', async () => {
                const base = baselines.get(h)!;
                const price = PRICE[h];
                // The budget is reached by the final answer of alpha's first prompt (its follow-up is one more request).
                const c = newCase(h, (price * (base.alpha - 1.5)).toFixed(2));
                assert.equal((await c.run()).code, 0);
                assert.equal(c.requests().length, base.alpha - 1);
                await resumeToEnd(c, ['--budget-usd', plenty(h)]);
                assert.deepEqual(outputs(c), base.outputs);
                assert.equal(c.requests().length, base.requests, JSON.stringify(c.requests()));
                // The resumed session's earlier usage is not counted again.
                assert.equal(c.agent('cost.json').total.calls, base.requests);
            });

            test('D2/D15 a review the resume continues is ranked again by the reference swarm; its other phases are kept', async () => {
                const price = PRICE[h];
                const c = newCase(h, (price * 3.5).toFixed(2));
                const env = { FAKE_FINDING_UNIT: 'gamma', PATH: `${fakeJev()}${path.delimiter}${process.env.PATH}` };
                // The fake OpenRouter of the pi harness answers in this process.
                process.env.FAKE_FINDING_UNIT = env.FAKE_FINDING_UNIT;
                try {
                    const first = await c.run(['--reference'], env);
                    assert.equal(first.code, 0, first.stderr);
                    const stages = JSON.parse(first.stdout).stages;
                    assert.deepEqual(['agent', 'reference'].map((n) => stages.find((s: any) => s.name === n)?.status), ['partial', 'ok'], first.stderr);
                    const ranked = () => readJson(path.join(c.work, 'pipeline', 'reference', 'ranked.json'));
                    const cites = (id: string) => ranked().some((x: any) => x.id === id || x.arch_agent_ids?.includes(id));
                    assert.ok(!c.agent('findings.json').some((f: any) => f.title === 'A problem in gamma'), 'the budget stopped the review before gamma');
                    const before = c.requests().length;
                    await resumeToEnd(c, ['--reference', '--budget-usd', plenty(h)], env);
                    const found = c.agent('findings.json').find((f: any) => f.title === 'A problem in gamma');
                    assert.ok(found, 'the resumed review recorded its finding');
                    assert.ok(cites(found.id), `the ranking misses ${found.id}: ${JSON.stringify(ranked())}`);
                    assert.equal(readJson(path.join(c.work, 'pipeline', 'manifest.json')).outputs.agent_findings, path.join(c.work, 'pipeline', 'reference', 'ranked.json'));
                    const swarm = c.requests().slice(before).map((x) => String(x.unit)).filter((u) => !['alpha', 'beta', 'gamma'].includes(u));
                    assert.deepEqual([...new Set(swarm)], ['synthesizer']);
                    if (h === 'anthropic') {
                        // Each role on its model: Haiku 5.5 for the reviewers, mappers and finder, Sonnet 5.5 for the reducer, Opus 5.5 for the synthesizer.
                        const models = (unit: string) => [...new Set(c.requests().filter((x) => String(x.unit).startsWith(unit)).map((x: any) => x.model))];
                        assert.deepEqual(['alpha', 'mapper-', 'reducer', 'finder', 'synthesizer'].map(models),
                            [['claude-haiku-5-5'], ['claude-haiku-5-5'], ['claude-sonnet-5-5'], ['claude-haiku-5-5'], ['claude-opus-5-5']]);
                    }
                } finally {
                    delete process.env.FAKE_FINDING_UNIT;
                }
            });

            test('D11 Ctrl-C stops the run with a resume hint; the resume finishes it', async () => {
                const base = baselines.get(h)!;
                const c = newCase(h);
                const first = await c.run([], { FAKE_HANG_UNIT: 'beta' }, (child) => {
                    void waitFor('the review to reach beta', () => c.journal().some((x) => x.t === 'session' && x.key === 'review:beta')).then(() => sleep(300)).then(() => child.kill('SIGINT'), () => child.kill('SIGKILL'));
                });
                assert.equal(first.code, 130, first.stderr);
                assert.match(first.stderr, /tnil: run run-\S+ stopped before it finished; 'tnil check --resume' with the same options continues it/);
                const progress = readJson(path.join(c.work, 'pipeline', 'progress.json'));
                await waitFor('the pipeline to exit', () => { try { process.kill(progress.pid, 0); return false; } catch { return true; } }, 20_000);
                await resumeToEnd(c);
                assert.deepEqual(outputs(c), base.outputs);
            });

            test('D13/D14 a resume needs the same model and provider, and no run still running', async () => {
                const c = newCase(h);
                let pid = 0;
                const first = c.run([], { FAKE_HANG_UNIT: 'beta' }, () => {});
                await waitFor('the review to reach beta', () => c.journal().some((x) => x.t === 'session' && x.key === 'review:beta'));
                pid = readJson(path.join(c.work, 'pipeline', 'progress.json')).pid;
                // D14: a second process may not resume a run that is still running.
                const twice = await c.run(['--resume']);
                assert.equal(twice.code, 2, twice.stderr);
                assert.match(twice.stderr, /--resume: run run-\S+ is still running/);
                try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
                await first;
                await waitFor('the pipeline to exit', () => { try { process.kill(pid, 0); return false; } catch { return true; } }, 20_000);
                // D13: another model or provider is refused, and nothing is sent.
                const before = c.requests().length;
                const other = h === 'claude'
                    ? await c.run(['--resume', '--ai-provider', 'openrouter'], { OPENROUTER_API_KEY: 'sk-or-test-only' })
                    : h === 'anthropic'
                        ? await c.run(['--resume', '--model', 'anthropic-env/claude-sonnet-5-5'])
                        : await c.run(['--resume', '--model', 'openrouter-env/openai/gpt-6-sol']);
                assert.equal(other.code, 2, other.stderr);
                assert.match(other.stderr, /--resume: run run-\S+ ran with other settings/);
                assert.equal(c.requests().length, before);
            });

            if (h === 'claude') {
                test('D10 a Claude plan limit stops the stage with a pause record; a resume after the reset continues it', async () => {
                    const base = baselines.get(h)!;
                    const c = newCase(h);
                    const first = await c.run([], { FAKE_PLAN_LIMIT_AT: '4' });
                    assert.equal(first.code, 0, first.stderr);
                    assert.equal(JSON.parse(first.stdout).stages.find((s: any) => s.name === 'agent')?.status, 'partial');
                    assert.ok(c.journal().some((x) => x.t === 'pause' && x.why === 'plan-limit'));
                    await resumeToEnd(c);
                    assert.deepEqual(outputs(c), base.outputs);
                });
            }

            if (h === 'claude') {
                test('D18 a session Claude Code has removed since (cleanupPeriodDays) starts over, and the resume says so', async () => {
                    const base = baselines.get(h)!;
                    const c = newCase(h);
                    assertCrashed(c, await c.run([], { TNIL_CRASH_AT: 'llm_end:2' }));
                    for (const f of readdirSync(c.store)) rmSync(path.join(c.store, f));
                    await resumeToEnd(c);
                    assert.deepEqual(outputs(c), base.outputs);
                    assert.match(readFileSync(path.join(c.work, 'pipeline', 'logs', 'arch-agent.log'), 'utf8'), /claude: the session of review:alpha \(\S+\) is no longer in Claude Code's history .*; its work starts over/);
                });
            }

            if (h === 'anthropic') {
                test('anthropic: only the API key goes out, never a Claude login, and the cost is priced at Anthropic\'s API prices', async () => {
                    const base = baselines.get(h)!;
                    const c = newCase(h);
                    const r = await c.run();
                    assert.equal(r.code, 0, r.stderr);
                    assert.match(r.stderr, /the anthropic stages run on Anthropic's API with ANTHROPIC_API_KEY/);
                    const seen = fakeAnthropic.seen!;
                    assert.equal(seen.length, base.requests);
                    for (const s of seen) {
                        assert.match(s.path, /^\/v1\/messages/);
                        assert.equal(s.apiKey, ANTHROPIC_KEY);
                        assert.equal(s.authorization, null, 'no bearer token');
                        assert.doesNotMatch(s.beta, /oauth|claude-code/, 'no Claude Code identity');
                        assert.doesNotMatch(s.userAgent, /claude-cli/, 'no Claude Code identity');
                    }
                    // Every reviewer request is 1M input tokens of Haiku 5.5: $0.50 at Anthropic's price above 100k input tokens.
                    const cost = c.agent('cost.json');
                    assert.equal(cost.total.calls, base.requests);
                    assert.ok(Math.abs(cost.total.cost - PRICE.anthropic * base.requests) < 1e-6, `cost ${cost.total.cost} for ${base.requests} requests`);
                });

                test('anthropic: a 429 is retried; the run finishes, the answered request is counted once and the refused attempt costs nothing', async () => {
                    const base = baselines.get(h)!;
                    const c = newCase(h);
                    const r = await c.run([], { FAKE_RATE_LIMIT_AT: '2' });
                    assert.equal(r.code, 0, r.stderr);
                    assert.equal(fakeAnthropic.rateLimited, 1);
                    assert.deepEqual(outputs(c), base.outputs);
                    assert.equal(c.requests().length, base.requests);
                    // The refused attempt is journaled like every finished provider message, as a call of no tokens and $0.
                    const cost = c.agent('cost.json');
                    assert.equal(cost.total.calls, base.requests + 1);
                    assert.ok(Math.abs(cost.total.cost - base.cost) < 1e-9, `cost ${cost.total.cost}, baseline ${base.cost}`);
                });

                test('anthropic: a Claude subscription OAuth token, or no key, stops the run before any request', async () => {
                    const cases: [string, RegExp][] = [
                        ['sk-ant-oat01-test-only', /ANTHROPIC_API_KEY holds a Claude subscription OAuth token/],
                        ['', /ANTHROPIC_API_KEY is not set in the environment/],
                    ];
                    for (const [key, why] of cases) {
                        const c = newCase(h);
                        const r = await c.run([], { ANTHROPIC_API_KEY: key });
                        assert.equal(r.code, 2, r.stderr);
                        assert.match(r.stderr, why);
                        assert.equal(fakeAnthropic.seen!.length, 0, 'nothing was sent');
                    }
                });
            }

            if (onPi(h)) {
                test('D8/D4 a prompt a resume continued is not continued again by the next resume', async () => {
                    const base = baselines.get(h)!;
                    // The budget stops alpha's first prompt after one request.
                    const stopped = async () => { const c = newCase(h, (PRICE[h] / 2).toFixed(2)); assert.equal((await c.run()).code, 0); return c; };
                    const once = await stopped();
                    await resumeToEnd(once, ['--budget-usd', plenty(h)]);
                    // The next resume is killed in that prompt's continuation, or in the follow-up after it.
                    for (const kill of ['llm_start:2', `llm_start:${base.alpha}`]) {
                        const c = await stopped();
                        assertCrashed(c, await c.run(['--resume', '--budget-usd', plenty(h)], { TNIL_CRASH_AT: kill }));
                        await resumeToEnd(c, ['--budget-usd', plenty(h)]);
                        assert.deepEqual(outputs(c), base.outputs, kill);
                        assert.equal(c.requests().length, once.requests().length, `${kill}: ${JSON.stringify(c.requests())}`);
                    }
                });

                test('D12a stalled stream is given up after the timeout and sent again; the run finishes', async () => {
                    const base = baselines.get(h)!;
                    const c = newCase(h);
                    const started = Date.now();
                    const r = await c.run([], { FAKE_STALL_AT: '2', TNIL_STREAM_TIMEOUT_MS: '1500' });
                    // Well under Node's own 300 s body timeout: it is the configured one that ended the stream.
                    assert.ok(Date.now() - started < 60_000, `took ${Date.now() - started} ms`);
                    assert.equal(r.code, 0, r.stderr);
                    assert.deepEqual(outputs(c), base.outputs);
                    assert.equal(c.requests().length, base.requests + 1);
                });
            }
        });
    }
});
