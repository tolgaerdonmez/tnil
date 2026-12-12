import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigError } from '../../depgraph/src/config.ts';
import { AGENT_DEFAULTS, repoRootOf, resolveTnil } from '../src/tnil.ts';

function repo(files: Record<string, string> = {}): string {
    const root = mkdtempSync(path.join(tmpdir(), 'arch-agent-tnil-'));
    for (const [rel, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), text);
    }
    return root;
}

const TNIL = {
    '.tnil/config.yml': 'version: 1\nagent: { scope: client, candidates: 9, budgetUsd: 0.5 }\n',
    '.tnil/ignore.yml': 'version: 1\nrepo: demo\n',
    '.tnil/registry.yml': 'version: 1\n',
    '.tnil/modules.yml': 'modules: []\n',
};

test('without .tnil every default stays as today', () => {
    const r = resolveTnil(repo(), { options: {} });
    assert.equal(r.dir, null);
    assert.deepEqual([r.ignoreFile, r.registryFile, r.modulesFile], [undefined, undefined, undefined]);
    assert.deepEqual(r.options, AGENT_DEFAULTS);
    assert.deepEqual(r.options, { scope: 'server', candidates: '6', pairs: '3', 'free-reads': '6', 'budget-usd': '1' });
    assert.equal(r.echo, null);
});

test('explicit flags pass through unchanged without .tnil', () => {
    const r = resolveTnil(repo(), { ignore: 'x/ignore.yml', registry: 'x/reg.yml', options: { scope: 'all', pairs: '1' } });
    assert.deepEqual([r.ignoreFile, r.registryFile], ['x/ignore.yml', 'x/reg.yml']);
    assert.equal(r.options.scope, 'all');
    assert.equal(r.options.pairs, '1');
});

test('.tnil files and agent options are picked up', () => {
    const root = repo(TNIL);
    const r = resolveTnil(root, { options: {} });
    assert.equal(r.dir, path.join(root, '.tnil'));
    assert.equal(r.ignoreFile, path.join(root, '.tnil', 'ignore.yml'));
    assert.equal(r.registryFile, path.join(root, '.tnil', 'registry.yml'));
    assert.equal(r.modulesFile, path.join(root, '.tnil', 'modules.yml'));
    assert.deepEqual(r.options, { scope: 'client', candidates: '9', pairs: '3', 'free-reads': '6', 'budget-usd': '0.5' });
    assert.deepEqual(r.echo, {
        dir: '.tnil', file: '.tnil/config.yml',
        files: { ignore: '.tnil/ignore.yml', registry: '.tnil/registry.yml', modules: '.tnil/modules.yml' },
        options: { scope: 'config', candidates: 'config', 'budget-usd': 'config' },
        overrides: ['agent.budgetUsd', 'agent.candidates', 'agent.scope'],
    });
});

test('explicit flags beat .tnil, per file and per option', () => {
    const root = repo(TNIL);
    const r = resolveTnil(root, { ignore: '/elsewhere/ignore.yml', options: { scope: 'server', 'budget-usd': '3' } });
    assert.equal(r.ignoreFile, '/elsewhere/ignore.yml');
    assert.equal(r.registryFile, path.join(root, '.tnil', 'registry.yml'));
    assert.deepEqual(r.options, { scope: 'server', candidates: '9', pairs: '3', 'free-reads': '6', 'budget-usd': '3' });
    assert.deepEqual(r.echo!.options, { scope: 'flag', candidates: 'config', 'budget-usd': 'flag' });
    assert.deepEqual(Object.keys(r.echo!.files), ['registry', 'modules']);
});

test('a partial .tnil leaves the missing files at their defaults', () => {
    const root = repo({ '.tnil/registry.yml': 'version: 1\n' });
    const r = resolveTnil(root, { options: {} });
    assert.equal(r.registryFile, path.join(root, '.tnil', 'registry.yml'));
    assert.deepEqual([r.ignoreFile, r.modulesFile], [undefined, undefined]);
    assert.deepEqual(r.options, AGENT_DEFAULTS);
    assert.equal(r.echo!.file, null);
});

test('--config <dir> replaces <repo>/.tnil, --no-config skips both', () => {
    const root = repo(TNIL);
    const other = repo({ 'registry.yml': 'version: 1\n', 'config.yml': 'agent: { pairs: 1 }\n' });
    const r = resolveTnil(root, { config: other, options: {} });
    assert.equal(r.dir, other);
    assert.equal(r.registryFile, path.join(other, 'registry.yml'));
    assert.equal(r.ignoreFile, undefined);
    assert.equal(r.options.pairs, '1');
    assert.equal(r.options.scope, 'server');
    assert.equal(r.echo!.dir, other);
    const none = resolveTnil(root, { noConfig: true, options: {} });
    assert.equal(none.dir, null);
    assert.equal(none.registryFile, undefined);
    assert.deepEqual(none.options, AGENT_DEFAULTS);
});

test('config errors surface as ConfigError', () => {
    assert.throws(() => resolveTnil(repo({ '.tnil/config.yml': 'agent: { scop: client }\n' }), { options: {} }), ConfigError);
    assert.throws(() => resolveTnil(repo(), { config: '/nonexistent/tnil', options: {} }), ConfigError);
});

test('eval (no repository) reads no directory unless --config names one', () => {
    assert.equal(resolveTnil(null, { options: {} }).dir, null);
    const other = repo({ 'config.yml': 'agent: { scope: client }\n' });
    assert.equal(resolveTnil(null, { config: other, options: {} }).options.scope, 'client');
});

test('repoRootOf: --repo, else graph.json repo.root', () => {
    const graphDir = repo({ 'graph.json': JSON.stringify({ repo: { root: '/some/checkout' } }) });
    assert.equal(repoRootOf(graphDir), '/some/checkout');
    assert.equal(repoRootOf(graphDir, '/other'), '/other');
});
