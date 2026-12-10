import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { check, decidePreview, parseCheckArgs, useColor, type CheckDeps } from '../src/commands/check.ts';
import { TnilError, type Analysis, type AnalysisOptions, type CheckReport, type Io, type PreviewOptions, type Recommendation } from '../src/contract.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'tnil-check-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function rec(rank: number, score: number): Recommendation {
    return {
        id: `cycle-0000000${rank}`, rank, kind: 'cycle', source: 'static', score, activity: score, badness: 1, impact: 0.5,
        title: `Item ${rank}`, why: 'why', action: 'do', locations: [{ path: 'a.ts', line: 1, codeUrl: null }],
        target: { modules: ['a', 'b'] }, graphHash: `#lens=arch&fix=${rank}`,
    };
}

const ANALYSIS: Analysis = {
    target: { name: 'demo', root: '/repo', scope: '', commit: 'abc', sourceBase: null },
    totals: { files: 3, loc: 30, modules: 2, largestCycle: { groups: 2, of: 2 } },
    history: { months: 12, commits: 3, truncated: false },
    stages: [{ name: 'depgraph', status: 'ok', detail: '' }],
    warnings: [],
    recommendations: [rec(1, 0.9), rec(2, 0.4), rec(3, 0.7)],
    viewerDir: '/work/depgraph',
    llm: null,
};

interface Run {
    code: number;
    stdout: string;
    stderr: string;
    events: string[];
    analysis?: AnalysisOptions;
    previewOptions?: PreviewOptions;
    selectArgs?: { top: number | 'all'; minScore: number; scope: string };
    reportOptions?: CheckReport['options'];
    previewUrl?: string | null;
    color?: boolean;
}

interface Fakes {
    runAnalysis?: CheckDeps['runAnalysis'];
    startPreview?: CheckDeps['startPreview'];
}

/** Runs check with fake deps. When the preview starts, a SIGINT is emitted after the report was written. */
async function run(argv: string[], opts: { env?: Record<string, string | undefined>; tty?: boolean; fakes?: Fakes } = {}): Promise<Run> {
    const r: Run = { code: -1, stdout: '', stderr: '', events: [] };
    const io: Io = {
        stdout: { write: (s: string) => { r.stdout += s; r.events.push('stdout'); }, isTTY: opts.tty ?? false },
        stderr: { write: (s: string) => { r.stderr += s; } },
        env: opts.env ?? {},
        cwd: tmp,
    };
    const deps: CheckDeps = {
        runAnalysis: async (o) => {
            r.analysis = o;
            r.events.push('analysis');
            if (opts.fakes?.runAnalysis) return opts.fakes.runAnalysis(o);
            return { ...ANALYSIS, viewerDir: o.viewer ? ANALYSIS.viewerDir : null };
        },
        select: (all, o) => {
            r.selectArgs = o;
            const eligible = all.filter((x) => x.score >= o.minScore);
            const shown = o.top === 'all' ? eligible : eligible.slice(0, o.top);
            return { shown, eligible: eligible.length, ranked: all.length, best: all.length ? Math.max(...all.map((x) => x.score)) : null };
        },
        buildReport: (a, s, options, previewUrl) => {
            r.reportOptions = options;
            r.previewUrl = previewUrl;
            return {
                schemaVersion: 1, target: a.target, options, totals: a.totals, history: a.history, stages: a.stages, warnings: a.warnings,
                summary: { ranked: s.ranked, eligible: s.eligible, shown: s.shown.length, best: s.best },
                findings: s.shown.map((f) => ({ ...f, graphUrl: previewUrl ? previewUrl + f.graphHash : null })),
                preview: previewUrl ? { url: previewUrl } : null,
            };
        },
        renderText: (report, o) => {
            r.color = o.color;
            return `TEXT ${report.findings.map((f) => f.rank).join(',')} ${report.preview?.url ?? '-'}\n`;
        },
        renderJson: (report) => JSON.stringify(report, null, 2) + '\n',
        startPreview: async (o) => {
            r.previewOptions = o;
            r.events.push('preview');
            if (opts.fakes?.startPreview) return opts.fakes.startPreview(o);
            setTimeout(() => process.emit('SIGINT'), 5);
            return { url: 'http://127.0.0.1:7317/', host: o.host, port: 7317, close: async () => { r.events.push('close'); } };
        },
    };
    r.code = await check(argv, io, deps);
    return r;
}

describe('decidePreview', () => {
    const ciValues: (string | undefined)[] = [undefined, 'true', 'false', ''];
    for (const flag of ['', '--preview', '--no-preview'] as const) {
        for (const json of [false, true]) {
            for (const ci of ciValues) {
                for (const tty of [false, true]) {
                    const expected = flag === '--preview' ? true
                        : flag === '--no-preview' || json ? false
                        : ci === 'true' ? false
                        : tty;
                    test(`${flag || 'no flag'}${json ? ' --json' : ''}, CI=${ci ?? 'unset'}, ${tty ? 'terminal' : 'no terminal'} -> ${expected ? 'on' : 'off'}`, async () => {
                        const d = decidePreview({ preview: flag === '--preview', noPreview: flag === '--no-preview', json, env: { CI: ci }, isTTY: tty });
                        assert.equal(d.on, expected);
                        // And through check itself: the analysis builds a viewer exactly when the preview runs.
                        const argv = [flag, json ? '--json' : ''].filter(Boolean);
                        const r = await run(argv, { env: { CI: ci }, tty });
                        assert.equal(r.code, 0);
                        assert.equal(r.analysis?.viewer, expected);
                        assert.equal(r.events.includes('preview'), expected);
                    });
                }
            }
        }
    }

    test('CI=0 counts as unset, any other value as set', () => {
        assert.equal(decidePreview({ preview: false, noPreview: false, json: false, env: { CI: '0' }, isTTY: true }).on, true);
        assert.equal(decidePreview({ preview: false, noPreview: false, json: false, env: { CI: 'FALSE' }, isTTY: true }).on, true);
        assert.equal(decidePreview({ preview: false, noPreview: false, json: false, env: { CI: '1' }, isTTY: true }).on, false);
    });

    test('says why on stderr when off for an implicit reason, unless --quiet', async () => {
        assert.match((await run([], { env: { CI: 'true' }, tty: true })).stderr, /no preview because CI is set/);
        assert.match((await run([], { tty: false })).stderr, /no preview because stdout is not a terminal/);
        assert.doesNotMatch((await run(['-q'], { tty: false })).stderr, /no preview/);
        assert.doesNotMatch((await run(['--no-preview'], { tty: true })).stderr, /no preview/);
        assert.doesNotMatch((await run(['--json'], { tty: true })).stderr, /no preview/);
    });
});

describe('options', () => {
    test('defaults', async () => {
        const r = await run([]);
        assert.equal(r.code, 0);
        assert.deepEqual(r.selectArgs, { top: 1, minScore: 0.5, scope: '' });
        assert.deepEqual(r.reportOptions, { top: 1, minScore: 0.5, lint: false, llm: false, reference: false, aiProvider: null, historyMonths: 12 });
        const a = r.analysis!;
        assert.equal(a.directory, tmp);
        assert.equal(a.scope, 'server');
        assert.equal(a.historyMonths, 12);
        assert.equal(a.lint, false);
        // No LLM flag given: the .tnil and user config and the defaults decide (analysis/settings.ts).
        assert.deepEqual(a.llm, {});
        assert.equal(a.workDir, undefined);
        assert.equal(a.name, undefined);
        assert.ok(a.signal instanceof AbortSignal);
        assert.equal(r.stdout, 'TEXT 1 -\n');
    });

    test('values are passed on, paths resolved against the working directory', async () => {
        const lintFile = path.join(tmp, 'findings.json');
        writeFileSync(lintFile, '{}');
        const r = await run(['.', '-n', 'all', '--min-score', '0', '--lint-findings', 'findings.json', '--out', 'work', '--name', 'Demo',
            '--history-months', '0', '--budget-usd', '0.5', '--model', 'anthropic/claude', '--scope', 'client', '--llm', '-v']);
        assert.equal(r.code, 0);
        assert.deepEqual(r.selectArgs, { top: 'all', minScore: 0, scope: '' });
        assert.equal(r.analysis!.lintFindings, lintFile);
        assert.equal(r.analysis!.workDir, path.join(tmp, 'work'));
        assert.equal(r.analysis!.name, 'Demo');
        assert.equal(r.analysis!.historyMonths, 0);
        assert.deepEqual(r.analysis!.llm, { llm: true, model: 'anthropic/claude', budgetUsd: 0.5 });
        assert.equal(r.analysis!.scope, 'client');
        assert.equal(r.analysis!.verbose, true);
        assert.deepEqual(r.reportOptions, { top: 'all', minScore: 0, lint: true, llm: false, reference: false, aiProvider: null, historyMonths: 0 });
        assert.equal(r.stdout, 'TEXT 1,2,3 -\n');
    });

    test('--config is resolved against the working directory and passed on, --no-config too', async () => {
        mkdirSync(path.join(tmp, 'cfg'), { recursive: true });
        const r = await run(['--config', 'cfg']);
        assert.equal(r.code, 0);
        assert.equal(r.analysis!.config, path.join(tmp, 'cfg'));
        assert.equal(r.analysis!.noConfig, false);
        const none = await run(['--no-config']);
        assert.equal(none.analysis!.config, undefined);
        assert.equal(none.analysis!.noConfig, true);
        assert.equal((await run([])).analysis!.noConfig, false);
    });

    test('--reference is passed on; the report shows how the LLM stages ran', async () => {
        const llm = { provider: 'claude-code' as const, models: {} as any, budgetUsd: 10, maxParallelSubagents: 3, reference: true };
        const r = await run(['--reference'], { fakes: { runAnalysis: async () => ({ ...ANALYSIS, llm }) } });
        assert.equal(r.code, 0);
        assert.deepEqual(r.analysis!.llm, { reference: true });
        assert.deepEqual(r.reportOptions, { top: 1, minScore: 0.5, lint: false, llm: true, reference: true, aiProvider: 'claude-code', historyMonths: 12 });
    });

    test('the LLM flags: --no-llm, --ai-provider, --model, --role-model, --budget-usd, --max-parallel-subagents', async () => {
        assert.deepEqual((await run(['--no-llm'])).analysis!.llm, { llm: false });
        assert.deepEqual((await run(['--no-reference'])).analysis!.llm, { reference: false });
        const r = await run(['--ai-provider', 'claude-code', '--role-model', 'reviewer=claude-code/claude-sonnet-5-5', '--role-model', 'synthesizer = claude-code/claude-opus-5-5',
            '--budget-usd', '3', '--max-parallel-subagents', '2']);
        assert.equal(r.code, 0);
        assert.deepEqual(r.analysis!.llm, {
            provider: 'claude-code', roleModels: { reviewer: 'claude-code/claude-sonnet-5-5', synthesizer: 'claude-code/claude-opus-5-5' }, budgetUsd: 3, maxParallelSubagents: 2,
        });
        assert.deepEqual((await run(['--model', 'claude-code/claude-haiku-5-5'])).analysis!.llm, { model: 'claude-code/claude-haiku-5-5' });
    });

    test('--top 3 and --min-score', async () => {
        assert.equal((await run(['--top', '3'])).stdout, 'TEXT 1,3 -\n');
        assert.equal((await run(['--top', '3', '--min-score', '0.9'])).stdout, 'TEXT 1 -\n');
    });

    const invalid: [string, string[]][] = [
        ['unknown option', ['--bogus']],
        ['two directories', ['a', 'b']],
        ['top 0', ['--top', '0']],
        ['top negative', ['--top', '-1']],
        ['top fraction', ['--top', '1.5']],
        ['top word', ['--top', 'some']],
        ['top missing value', ['--top']],
        ['min-score above 1', ['--min-score', '1.5']],
        ['min-score below 0', ['--min-score', '-0.1']],
        ['min-score not a number', ['--min-score', 'high']],
        ['min-score empty', ['--min-score', '']],
        ['port too high', ['--port', '70000']],
        ['port not a number', ['--port', 'abc']],
        ['history-months negative', ['--history-months', '-1']],
        ['history-months fraction', ['--history-months', '1.5']],
        ['budget 0', ['--budget-usd', '0']],
        ['model without provider', ['--model', 'gpt']],
        ['empty host', ['--host', '']],
        ['--preview with --no-preview', ['--preview', '--no-preview']],
        ['--lint with --lint-findings', ['--lint', '--lint-findings', 'x.json']],
        ['--reference with --no-llm', ['--reference', '--no-llm']],
        ['--llm with --no-llm', ['--llm', '--no-llm']],
        ['--reference with --no-reference', ['--reference', '--no-reference']],
        ['unknown --ai-provider', ['--ai-provider', 'hackatum']],
        ['--model of another provider than --ai-provider', ['--ai-provider', 'claude-code', '--model', 'openrouter-env/openai/gpt-6-luna']],
        ['--role-model of another provider than --model', ['--model', 'claude-code/claude-haiku-5-5', '--role-model', 'reviewer=openrouter-env/openai/gpt-6-luna']],
        ['--role-model without a role', ['--role-model', 'claude-code/claude-haiku-5-5']],
        ['--role-model with an unknown role', ['--role-model', 'judge=claude-code/claude-haiku-5-5']],
        ['--no-llm with --ai-provider', ['--no-llm', '--ai-provider', 'claude-code']],
        ['max-parallel-subagents 0', ['--max-parallel-subagents', '0']],
        ['missing lint findings file', ['--lint-findings', 'nope.json']],
        ['--config with --no-config', ['--config', '.', '--no-config']],
        ['missing config directory', ['--config', 'no-such-dir']],
        ['config is a file', ['--config', 'findings.json']],
        ['empty config', ['--config', '']],
        ['missing directory', ['does-not-exist']],
        ['value for a boolean', ['--json=yes']],
    ];
    for (const [label, argv] of invalid) {
        test(`usage error: ${label}`, async () => {
            const r = await run(argv);
            assert.equal(r.code, 2);
            assert.equal(r.stdout, '');
            assert.match(r.stderr, /^tnil check: /);
            assert.equal(r.analysis, undefined);
        });
    }

    test('parseCheckArgs reports the explicit port, null by default', () => {
        assert.equal(parseCheckArgs([], tmp).port, null);
        assert.equal(parseCheckArgs(['--port', '0'], tmp).port, 0);
        assert.equal(parseCheckArgs(['--port', '8080'], tmp).port, 8080);
    });

    test('--help prints the usage to stdout and runs nothing', async () => {
        const r = await run(['--help']);
        assert.equal(r.code, 0);
        assert.match(r.stdout, /^usage: tnil check/);
        assert.equal(r.stderr, '');
        assert.equal(r.analysis, undefined);
        assert.equal((await run(['-h'])).code, 0);
    });
});

describe('colour', () => {
    test('only for text on a terminal without --no-color or NO_COLOR', async () => {
        assert.equal(useColor({ noColor: false, json: false, env: {}, isTTY: true }), true);
        assert.equal(useColor({ noColor: true, json: false, env: {}, isTTY: true }), false);
        assert.equal(useColor({ noColor: false, json: false, env: { NO_COLOR: '1' }, isTTY: true }), false);
        assert.equal(useColor({ noColor: false, json: false, env: { NO_COLOR: '' }, isTTY: true }), true);
        assert.equal(useColor({ noColor: false, json: false, env: {}, isTTY: false }), false);
        assert.equal((await run(['--no-preview'], { tty: true })).color, true);
        assert.equal((await run(['--no-preview', '--no-color'], { tty: true })).color, false);
    });
});

describe('orchestration', () => {
    test('--json prints JSON and starts no preview', async () => {
        const r = await run(['--json'], { tty: true });
        assert.equal(r.code, 0);
        const report = JSON.parse(r.stdout) as CheckReport;
        assert.equal(report.schemaVersion, 1);
        assert.equal(report.preview, null);
        assert.equal(r.analysis!.viewer, false);
    });

    test('with a preview the report is written after it started and carries its URL; Ctrl-C ends with 0', async () => {
        const r = await run(['--preview', '--port', '0', '--host', '0.0.0.0', '--top', 'all']);
        assert.equal(r.code, 0);
        assert.deepEqual(r.events, ['analysis', 'preview', 'stdout', 'close']);
        assert.deepEqual(r.previewOptions, { dir: '/work/depgraph', host: '0.0.0.0', port: 0 });
        assert.equal(r.previewUrl, 'http://127.0.0.1:7317/');
        assert.equal(r.stdout, 'TEXT 1,3 http://127.0.0.1:7317/\n');
        assert.match(r.stderr, /tnil: graph view at http:\/\/127\.0\.0\.1:7317\/#lens=arch&fix=1 \(Ctrl-C to stop\)/);
    });

    test('the preview line is printed with --quiet too, and with --json --preview the JSON has the URL', async () => {
        const r = await run(['--json', '--preview', '-q']);
        assert.equal(r.code, 0);
        assert.equal((JSON.parse(r.stdout) as CheckReport).preview?.url, 'http://127.0.0.1:7317/');
        assert.match(r.stderr, /graph view at/);
    });

    test('the preview port defaults to null (7317 with fallback)', async () => {
        const r = await run(['--preview']);
        assert.equal(r.previewOptions?.port, null);
        assert.equal(r.previewOptions?.host, '127.0.0.1');
    });

    test('a TnilError from runAnalysis gives its exit code and no stdout', async () => {
        for (const code of [1, 2] as const) {
            const r = await run(['--no-preview'], { fakes: { runAnalysis: async () => { throw new TnilError('not inside a git checkout', code); } } });
            assert.equal(r.code, code);
            assert.equal(r.stdout, '');
            assert.match(r.stderr, /tnil: not inside a git checkout/);
        }
    });

    test('an unexpected error gives exit code 1', async () => {
        const r = await run(['--no-preview'], { fakes: { runAnalysis: async () => { throw new Error('boom'); } } });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /boom/);
    });

    test('a taken explicit port fails with 1 and prints no report', async () => {
        const r = await run(['--preview', '--port', '80'], { fakes: { startPreview: async () => { throw new TnilError('port 80 is in use', 1); } } });
        assert.equal(r.code, 1);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /port 80 is in use/);
    });

    test('Ctrl-C during the analysis aborts it and ends with 130', async () => {
        const r = await run(['--no-preview'], {
            fakes: {
                runAnalysis: (o) => new Promise((_, reject) => {
                    o.signal!.addEventListener('abort', () => reject(new Error('child killed')));
                    setTimeout(() => process.emit('SIGINT'), 5);
                }),
            },
        });
        assert.equal(r.code, 130, r.stderr);
        assert.equal(r.stdout, '');
        assert.equal(process.listenerCount('SIGINT'), 0);
    });

    test('progress lines go to stderr, not with --quiet', async () => {
        const logging: Fakes = { runAnalysis: async (o) => { o.log('depgraph: running'); return { ...ANALYSIS, viewerDir: null }; } };
        assert.match((await run(['--no-preview'], { fakes: logging })).stderr, /depgraph: running/);
        assert.doesNotMatch((await run(['--no-preview', '-q'], { fakes: logging })).stderr, /depgraph: running/);
        assert.match((await run(['--no-preview', '-q', '-v'], { fakes: logging })).stderr, /depgraph: running/);
    });

    test('signal listeners are removed after a run', async () => {
        await run(['--preview']);
        assert.equal(process.listenerCount('SIGINT'), 0);
        assert.equal(process.listenerCount('SIGTERM'), 0);
    });
});
