/**
 * End to end: spawns bin/tnil.mjs on a temporary git repository. Skipped when depgraph's dependencies are not
 * installed (`npm ci` in apps/depgraph), because check runs depgraph as a child process.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { CheckReport } from '../src/contract.ts';

const APP = path.resolve(import.meta.dirname, '..');
const BIN = path.join(APP, 'bin', 'tnil.mjs');
const DEPGRAPH_MODULES = path.resolve(APP, '..', 'depgraph', 'node_modules');
const skip = existsSync(DEPGRAPH_MODULES) ? false : `depgraph dependencies are not installed (${DEPGRAPH_MODULES}); run npm ci in apps/depgraph`;

let tmp = '';
let repo = '';
let env: NodeJS.ProcessEnv = {};

function git(...args: string[]): void {
    const r = spawnSync('git', ['-c', 'user.name=tnil test', '-c', 'user.email=tnil@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

/** A small TypeScript repository: two modules that import each other in a cycle, five commits that touch them. */
function makeRepo(): void {
    repo = path.join(tmp, 'demo');
    mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    mkdirSync(path.join(repo, 'src', 'feature'), { recursive: true });
    git('init', '-q', '-b', 'main');
    const files: Record<string, string> = {
        'src/core/base.ts': "import { feature } from '../feature/feature.ts';\nexport const base = () => feature() + 1;\n",
        'src/core/util.ts': "import { base } from './base.ts';\nexport const util = () => base() * 2;\n",
        'src/feature/feature.ts': "import { util } from '../core/util.ts';\nexport function feature(): number { return 1; }\nexport const both = () => util();\n",
        'src/feature/view.ts': "import { feature } from './feature.ts';\nimport { base } from '../core/base.ts';\nexport const view = () => feature() + base();\n",
        'src/main.ts': "import { view } from './feature/view.ts';\nimport { util } from './core/util.ts';\nconsole.log(view(), util());\n",
    };
    const names = Object.keys(files);
    for (let i = 0; i < 5; i++) {
        for (const [j, name] of names.entries()) {
            if (i === 0 || (i + j) % 2 === 0) writeFileSync(path.join(repo, name), `${files[name]}// revision ${i}\n`);
        }
        git('add', '-A');
        git('commit', '-q', '-m', `change ${i}`, '--date', `2026-11-${String(20 + i).padStart(2, '0')}T12:00:00Z`);
    }
}

interface Result { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

function tnil(args: string[], opts: { onStderr?: (chunk: string, child: ReturnType<typeof spawn>) => void } = {}): Promise<Result> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN, ...args], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
        child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; opts.onStderr?.(stderr, child); });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
}

describe('tnil end to end', { skip, timeout: 180_000 }, () => {
    before(() => {
        // realpath: on macOS the temporary directory is behind a symlink (/var -> /private/var) and tnil reports the real path.
        tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'tnil-e2e-')));
        env = { ...process.env, XDG_CACHE_HOME: path.join(tmp, 'cache'), XDG_CONFIG_HOME: path.join(tmp, 'config'), NO_COLOR: '1' };
        delete env.CI;
        makeRepo();
    });
    after(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

    test('check --json --no-preview prints identical bytes on two runs', async () => {
        const args = ['check', repo, '--json', '--no-preview', '--top', 'all', '--min-score', '0'];
        const a = await tnil(args);
        assert.equal(a.code, 0, a.stderr);
        const b = await tnil(args);
        assert.equal(b.code, 0, b.stderr);
        assert.equal(a.stdout, b.stdout);

        const report = JSON.parse(a.stdout) as CheckReport;
        assert.equal(report.schemaVersion, 1);
        assert.equal(report.preview, null);
        assert.equal(report.target.root, repo);
        assert.ok(report.findings.length > 0, 'the cycle between core and feature gives at least one finding');
        for (const f of report.findings) assert.equal(f.graphUrl, null);
        // Nothing is written into the analysed checkout.
        assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).stdout, '');
    });

    test('check outside a git checkout is a usage error', async () => {
        const outside = path.join(tmp, 'plain');
        mkdirSync(outside, { recursive: true });
        const r = await tnil(['check', outside, '--no-preview']);
        assert.equal(r.code, 2, r.stderr);
        assert.equal(r.stdout, '');
    });

    test('check --preview --port 0 serves the graph view until SIGINT, then exits 0', async () => {
        let url: string | null = null;
        let fetched: Promise<{ status: number; body: string }> | null = null;
        const r = await tnil(['check', repo, '--preview', '--port', '0', '--min-score', '0'], {
            onStderr: (all, child) => {
                const m = /graph view at (http:\/\/\S+?)(#\S*)? \(Ctrl-C to stop\)/.exec(all);
                if (!m || url) return;
                url = m[1];
                fetched = fetch(url)
                    .then(async (res) => ({ status: res.status, body: await res.text() }))
                    .finally(() => child.kill('SIGINT'));
            },
        });
        assert.ok(url, `no preview line on stderr:\n${r.stderr}`);
        const res = await fetched!;
        assert.equal(res.status, 200);
        assert.match(res.body, /<html/i);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(r.signal, null);
        assert.match(r.stdout, /Graph:\s+http:\/\/127\.0\.0\.1:\d+\/#lens=arch&fix=\d+/);
    });
});
