import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
    checkRuleIds, CLUSTERING_SEEDS, ConfigError, configYaml, defaultConfig, findConfigDir, HISTORY_MONTHS, initConfigYaml, INIT_GROUP_LOADER,
    loadConfig, loadLlmFile, resolveFile,
} from '../src/config.js';
import { ARCH_DEFAULTS } from '../src/arch/tuning.js';
import { GROUP_DEFAULTS } from '../src/groups/loader.js';
import { DEFAULT_SEEDS } from '../src/clustering/index.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tnil');
const REPO = path.join(FIX, 'repo');
const CFGDIR = path.join(FIX, 'cfgdir');
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');

const tmp = mkdtempSync(path.join(tmpdir(), 'tnil-config-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
/** A config dir holding `text` as config.yml; returns the dir. */
function cfg(text: string): string {
    const dir = path.join(tmp, `c${n++}`);
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'config.yml'), text);
    return dir;
}
/** Asserts loadConfig rejects `text` with exactly `<file>: <key>: ...` matching `rest`. */
function rejects(text: string, key: string, rest: RegExp): void {
    const dir = cfg(text), file = path.join(dir, 'config.yml');
    assert.throws(() => loadConfig(dir), (e: unknown) => {
        assert.ok(e instanceof ConfigError, `expected ConfigError, got ${String(e)}`);
        const prefix = `${file}: ${key}: `;
        assert.ok(e.message.startsWith(prefix), `"${e.message}" should start with "${prefix}"`);
        assert.match(e.message.slice(prefix.length), rest);
        return true;
    });
}

// ---------------------------------------------------------------- directory and file precedence

test('findConfigDir: --config wins, else <repo>/.tnil, else null; --no-config gives null', () => {
    assert.equal(findConfigDir(REPO, CFGDIR), CFGDIR);
    assert.equal(findConfigDir(REPO), path.join(REPO, '.tnil'));
    assert.equal(findConfigDir(path.join(FIX, 'empty-repo')), null);
    assert.equal(findConfigDir(REPO, undefined, true), null);
    assert.equal(findConfigDir(REPO, CFGDIR, true), null);
    assert.throws(() => findConfigDir(REPO, path.join(FIX, 'missing')), ConfigError);
});

test('resolveFile: flag > config dir > repo .tnil > null, with origin and sha256', () => {
    const flag = path.join(FIX, 'flag-features.yml');
    const byFlag = resolveFile('features', { flag, dir: CFGDIR, dirOrigin: 'config-dir' });
    assert.deepEqual(byFlag, { path: flag, origin: 'flag', sha256: sha(flag) });

    const byDir = resolveFile('features', { dir: findConfigDir(REPO, CFGDIR), dirOrigin: 'config-dir' });
    assert.deepEqual(byDir, { path: path.join(CFGDIR, 'features.yml'), origin: 'config-dir', sha256: sha(path.join(CFGDIR, 'features.yml')) });

    const byRepo = resolveFile('features', { dir: findConfigDir(REPO), dirOrigin: 'repo' });
    assert.equal(byRepo?.origin, 'repo');
    assert.equal(byRepo?.path, path.join(REPO, '.tnil', 'features.yml'));
    assert.match(byRepo!.sha256, /^[0-9a-f]{64}$/);

    assert.equal(resolveFile('features', { dir: null }), null);
    assert.equal(resolveFile('rules', { dir: CFGDIR }), null, 'no rules.yml in the dir: caller falls back to the by-name default');
    assert.equal(resolveFile('group-loader', { dir: path.join(REPO, '.tnil'), dirOrigin: 'repo' })?.path, path.join(REPO, '.tnil', 'group-loader.js'));
    assert.equal(resolveFile('features', { dir: CFGDIR })?.origin, 'config-dir', 'dirOrigin defaults to config-dir');
    assert.throws(() => resolveFile('features', { flag: path.join(FIX, 'nope.yml'), dir: CFGDIR }), /features file not found: /);
});

// ---------------------------------------------------------------- defaults and merging

test('defaults: no dir, no config.yml or an empty one give the built-ins and no overrides', () => {
    const d = defaultConfig();
    assert.equal(d.history.months, HISTORY_MONTHS);
    assert.equal(CLUSTERING_SEEDS, DEFAULT_SEEDS);
    assert.deepEqual(d.groups, GROUP_DEFAULTS);
    assert.deepEqual(d.arch, ARCH_DEFAULTS);
    assert.deepEqual({ rules: d.rules, lint: d.lint, agent: d.agent }, { rules: {}, lint: {}, agent: {} });
    for (const dir of [null, path.join(FIX, 'empty-repo'), cfg(''), cfg('# only a comment\n')]) {
        const r = loadConfig(dir);
        assert.deepEqual(r.config, d);
        assert.deepEqual(r.overrides, []);
    }
    assert.equal(loadConfig(null).source, null);
    assert.equal(loadConfig(path.join(FIX, 'empty-repo')).source, null);
});

test('defaults are not shared: mutating a loaded config leaves the built-ins alone', () => {
    const a = loadConfig(null).config;
    a.arch.fixFirst.kinds.hotspot.enabled = false;
    a.groups.genericNames.add.push('x');
    a.arch.signals.entryLayers.push('y');
    assert.deepEqual(loadConfig(null).config, defaultConfig());
    assert.equal(ARCH_DEFAULTS.fixFirst.kinds.hotspot.enabled, true);
    assert.deepEqual(GROUP_DEFAULTS.genericNames.add, []);
});

test('deep merge: one key changes, its siblings keep the built-ins; a partial fix-first kind merges over its default', () => {
    const { config, overrides, source } = loadConfig(cfg(`version: 1
history: { minShared: 3 }
drift: { minGroupFiles: 10 }
groups: { genericNames: { add: [platform] } }
fixFirst:
  kinds:
    hotspot: { max: 30 }
    coupling: { enabled: false }
`));
    assert.equal(config.arch.history.minShared, 3);
    assert.equal(config.arch.history.maxCommitFiles, ARCH_DEFAULTS.history.maxCommitFiles);
    assert.equal(config.history.months, HISTORY_MONTHS);
    assert.deepEqual(config.arch.drift, { ...ARCH_DEFAULTS.drift, minGroupFiles: 10 });
    assert.deepEqual(config.groups.genericNames, { add: ['platform'], remove: [] });
    assert.deepEqual(config.groups.structuralNames, GROUP_DEFAULTS.structuralNames);
    assert.deepEqual(config.arch.fixFirst.kinds.hotspot, { ...ARCH_DEFAULTS.fixFirst.kinds.hotspot, max: 30 });
    assert.deepEqual(config.arch.fixFirst.kinds.coupling, { ...ARCH_DEFAULTS.fixFirst.kinds.coupling, enabled: false });
    assert.deepEqual(config.arch.fixFirst.kinds.cycle, ARCH_DEFAULTS.fixFirst.kinds.cycle);
    assert.equal(config.arch.fixFirst.limit, ARCH_DEFAULTS.fixFirst.limit);
    assert.deepEqual(overrides, ['drift.minGroupFiles', 'fixFirst.kinds.coupling.enabled', 'fixFirst.kinds.hotspot.max', 'groups.genericNames.add', 'history.minShared']);
    assert.equal(source?.origin, 'config-dir');
});

test('the full example: every section maps to TnilConfig, overrides list the keys that differ, sha256 of the file', () => {
    const dir = path.join(FIX, 'full');
    const { config, source, overrides } = loadConfig(dir, 'repo');
    assert.deepEqual(source, { path: path.join(dir, 'config.yml'), origin: 'repo', sha256: sha(path.join(dir, 'config.yml')) });
    assert.equal(config.history.months, 6);
    assert.deepEqual(config.arch.history, { maxCommitFiles: 50, minShared: 3, minDegree: 0.3 });
    assert.equal(config.clustering.seeds, 4);
    assert.deepEqual(config.arch.signals, { entryLayers: ['web', 'rest', 'controller'], dataLayers: ['repository', 'dao'] });
    assert.equal(config.arch.fixFirst.limit, 50);
    assert.deepEqual(config.arch.fixFirst.suppress, [
        { kind: 'boundary', rule: 'module-access', paths: ['src/main/java/**/legacy/**'], reason: 'Legacy package is being deleted in Q1' },
        { paths: ['generated/**'], reason: 'Generated code' },
    ]);
    assert.deepEqual(config.rules, { 'module-access': { enabled: false } });
    assert.deepEqual(config.agent, { scope: 'server', candidates: 6, pairs: 3, freeReads: 6, budgetUsd: 2 });
    assert.deepEqual(config.llm, {
        enabled: true, reference: true, provider: 'claude-code', models: { reviewer: 'claude-code/claude-haiku-5-5', synthesizer: 'claude-code/claude-opus-5-5' }, budgetUsd: 10, maxParallelSubagents: 4,
    });
    assert.deepEqual(config.lint.toolsByLanguage, { java: ['pmd', 'lizard'], typescript: ['eslint'], python: [] });
    assert.deepEqual(config.lint.tools?.semgrep, {
        command: ['semgrep', 'scan', '--sarif', '--quiet', '--config', 'p/default', '.'], output: 'sarif', languages: ['python', 'typescript'], rootMarkers: ['.semgrep.yml'], timeout: 600,
    });
    assert.deepEqual(config.lint.tools?.eslint, { enabled: true, rulesets: ['repo'], timeout: 600, include: ['apps/web/**'], exclude: ['**/*.gen.ts'] });
    assert.deepEqual(config.lint.rules, { 'pmd/GodClass': { severity: 'error' }, 'eslint/no-console': { enabled: false } });
    assert.deepEqual(overrides, [...overrides].sort());
    for (const k of ['history.months', 'history.minShared', 'clustering.seeds', 'groups.genericNames.add', 'groups.genericNames.remove', 'drift.minGroupFiles',
        'fixFirst.limit', 'fixFirst.kinds.hotspot.max', 'fixFirst.kinds.coupling.enabled', 'fixFirst.suppress', 'rules.module-access.enabled',
        'signals.entryLayers', 'signals.dataLayers', 'lint.backends', 'lint.tools.semgrep.command', 'lint.toolsByLanguage.python', 'agent.budgetUsd', 'llm.provider', 'llm.models.synthesizer', 'llm.maxParallelSubagents']) assert.ok(overrides.includes(k), `overrides should include ${k}`);
    // Values equal to the built-ins are no override.
    for (const k of ['history.maxCommitFiles', 'history.minDegree', 'groups.minShare', 'drift.minDegree', 'groups.structuralNames.add']) {
        assert.ok(!overrides.includes(k), `overrides should not include ${k}`);
    }
});

test('a rule left enabled is no override; a disabled one is', () => {
    assert.deepEqual(loadConfig(cfg('rules: { a: { enabled: true }, b: {} }\n')).overrides, []);
    const r = loadConfig(cfg('rules: { a: { enabled: false }, b: {} }\n'));
    assert.deepEqual(r.overrides, ['rules.a.enabled']);
    assert.deepEqual(r.config.rules, { a: { enabled: false }, b: { enabled: true } });
});

test('configYaml round-trips: the printed config loads back to the same config', () => {
    const { config } = loadConfig(path.join(FIX, 'full'));
    const printed = configYaml(config);
    const back = loadConfig(cfg(JSON.stringify(printed)));
    assert.deepEqual(back.config, config);
});

// ---------------------------------------------------------------- errors

test('errors: unknown keys at every level name the key path', () => {
    rejects('histroy: { months: 3 }\n', 'histroy', /unknown key/);
    rejects('history: { month: 3 }\n', 'history.month', /unknown key/);
    rejects('groups: { genericNames: { added: [x] } }\n', 'groups.genericNames.added', /unknown key/);
    rejects('drift: { minDgree: 3 }\n', 'drift.minDgree', /unknown key/);
    rejects('fixFirst: { kinds: { hotspot: { weight: 2 } } }\n', 'fixFirst.kinds.hotspot.weight', /unknown key/);
    rejects('fixFirst: { suppress: [{ paths: [a], reason: r, why: x }] }\n', 'fixFirst.suppress[0].why', /unknown key/);
    rejects('rules: { a: { enable: false } }\n', 'rules.a.enable', /unknown key/);
    rejects('agent: { budget: 2 }\n', 'agent.budget', /unknown key/);
    rejects('llm: { max_parallel_subagents: 2 }\n', 'llm.max_parallel_subagents', /unknown key/);
    rejects('llm: { models: { judge: claude-code/claude-haiku-5-5 } }\n', 'llm.models.judge', /unknown key/);
    rejects('lint: { backend: [eslint] }\n', 'lint.backend', /unknown key/);
    rejects('lint: { rules: { x: { level: error } } }\n', 'lint.rules.x.level', /unknown key/);
    rejects('lint: { tools: { eslint: { cmd: [x] } } }\n', 'lint.tools.eslint.cmd', /unknown key/);
});

test('errors: the llm: section', () => {
    rejects('llm: { provider: hackatum }\n', 'llm.provider', /expected one of openrouter, claude-code/);
    rejects('llm: { model: gpt-6-luna }\n', 'llm.model', /<provider>\/<model id>/);
    rejects('llm: { models: { reviewer: haiku } }\n', 'llm.models.reviewer', /<provider>\/<model id>/);
    rejects('llm: { budgetUsd: 0 }\n', 'llm.budgetUsd', /above 0/);
    rejects('llm: { maxParallelSubagents: 0 }\n', 'llm.maxParallelSubagents', /whole number >= 1/);
    rejects('llm: { enabled: yes }\n', 'llm.enabled', /true or false/);
});

test("tnil's user config: only version and llm:", () => {
    const dir = cfg('version: 1\nllm:\n  provider: claude-code\n  budgetUsd: 3\n');
    assert.deepEqual(loadLlmFile(path.join(dir, 'config.yml')), { provider: 'claude-code', budgetUsd: 3 });
    assert.deepEqual(loadLlmFile(path.join(tmp, 'no-such-file.yml')), {});
    const bad = cfg('history: { months: 3 }\n');
    assert.throws(() => loadLlmFile(path.join(bad, 'config.yml')), /history: unknown key \(allowed: version, llm\)/);
});

test('errors: wrong types and out-of-range values', () => {
    rejects('- a\n', '(root)', /expected a mapping/);
    rejects('history: 12\n', 'history', /expected a mapping/);
    rejects('history: { months: "12" }\n', 'history.months', /whole number/);
    rejects('history: { months: 1.5 }\n', 'history.months', /whole number/);
    rejects('history: { minDegree: 2 }\n', 'history.minDegree', /from 0 to 1/);
    rejects('clustering: { seeds: 0 }\n', 'clustering.seeds', /whole number >= 1/);
    rejects('groups: { genericNames: { add: platform } }\n', 'groups.genericNames.add', /list of strings/);
    rejects('groups: { genericNames: { add: [1] } }\n', 'groups.genericNames.add[0]', /non-empty string/);
    rejects('signals: { entryLayers: web }\n', 'signals.entryLayers', /list of strings/);
    rejects('fixFirst: { limit: 0 }\n', 'fixFirst.limit', /whole number >= 1/);
    rejects('fixFirst: { kinds: { hotspot: { enabled: yes } } }\n', 'fixFirst.kinds.hotspot.enabled', /true or false/);
    rejects('fixFirst: { kinds: { hotspot: { max: -1 } } }\n', 'fixFirst.kinds.hotspot.max', /whole number >= 0/);
    rejects('fixFirst: { suppress: { paths: [a] } }\n', 'fixFirst.suppress', /expected a list/);
    rejects('fixFirst: { suppress: [{ reason: r }] }\n', 'fixFirst.suppress[0].paths', /required/);
    rejects('fixFirst: { suppress: [{ paths: [] , reason: r }] }\n', 'fixFirst.suppress[0].paths', /at least one/);
    rejects('fixFirst: { suppress: [{ paths: [a] }] }\n', 'fixFirst.suppress[0].reason', /required/);
    rejects('rules: { a: { enabled: "no" } }\n', 'rules.a.enabled', /true or false/);
    rejects('agent: { budgetUsd: cheap }\n', 'agent.budgetUsd', /number/);
    rejects('version: 1\nhistory: [12]\n', 'history', /expected a mapping/);
});

test('errors: version other than 1, unknown fix-first kind, bad YAML', () => {
    rejects('version: 2\n', 'version', /must be 1/);
    rejects('version: "1"\n', 'version', /must be 1/);
    rejects('fixFirst: { kinds: { hotspots: { enabled: false } } }\n', 'fixFirst.kinds.hotspots', /unknown fix-first kind \(known: hotspot, boundary, cycle, coupling, drift, agent\)/);
    rejects('fixFirst: { suppress: [{ kind: lint, paths: [a], reason: r }] }\n', 'fixFirst.suppress[0].kind', /unknown fix-first kind/);
    rejects('history: { months: [1\n', '(yaml)', /./);
});

test('errors: a rules.<id> naming no loaded rule', () => {
    const { config } = loadConfig(cfg('rules: { module-acces: { enabled: false } }\n'));
    assert.throws(() => checkRuleIds(config, '.tnil/config.yml', ['module-access'], 'rules.yml'),
        { name: 'ConfigError', message: '.tnil/config.yml: rules.module-acces: no rule with this id in rules.yml (rules: module-access)' });
    assert.throws(() => checkRuleIds(config, '.tnil/config.yml', [], null), /\.tnil\/config\.yml: rules\.module-acces: no rule with this id in the rules file \(none loaded\)/);
    assert.doesNotThrow(() => checkRuleIds(loadConfig(cfg('rules: { module-access: {} }\n')).config, 'c', ['module-access'], 'r'));
});

// ---------------------------------------------------------------- lint keys (ADDENDUM)

test('lint: toolsByLanguage and tools are accepted; names are not checked here', () => {
    const { config } = loadConfig(cfg(`lint:
  toolsByLanguage: { cobol: [mytool], java: [] }
  tools:
    mytool: { command: [run], output: sarif, languages: [cobol], timeout: 1.5 }
`));
    assert.deepEqual(config.lint, { toolsByLanguage: { cobol: ['mytool'], java: [] }, tools: { mytool: { command: ['run'], output: 'sarif', languages: ['cobol'], timeout: 1.5 } } });
});

test('lint: bad shapes of the lint keys are rejected', () => {
    rejects('lint: { toolsByLanguage: [eslint] }\n', 'lint.toolsByLanguage', /expected a mapping/);
    rejects('lint: { toolsByLanguage: { java: pmd } }\n', 'lint.toolsByLanguage.java', /list of strings/);
    rejects('lint: { tools: [eslint] }\n', 'lint.tools', /expected a mapping/);
    rejects('lint: { tools: { eslint: true } }\n', 'lint.tools.eslint', /expected a mapping/);
    rejects('lint: { tools: { eslint: { enabled: 1 } } }\n', 'lint.tools.eslint.enabled', /true or false/);
    rejects('lint: { tools: { eslint: { timeout: 0 } } }\n', 'lint.tools.eslint.timeout', /> 0/);
    rejects('lint: { tools: { semgrep: { command: "semgrep scan" } } }\n', 'lint.tools.semgrep.command', /list of strings/);
    rejects('lint: { tools: { semgrep: { command: [] } } }\n', 'lint.tools.semgrep.command', /program name/);
    rejects('lint: { tools: { semgrep: { output: json } } }\n', 'lint.tools.semgrep.output', /only "sarif"/);
    rejects('lint: { tools: { semgrep: { languages: python } } }\n', 'lint.tools.semgrep.languages', /list of strings/);
    rejects('lint: { tools: { semgrep: { rootMarkers: [1] } } }\n', 'lint.tools.semgrep.rootMarkers[0]', /non-empty string/);
    rejects('lint: { tests: "yes" }\n', 'lint.tests', /true or false/);
    rejects('lint: { rules: { x: { severity: 3 } } }\n', 'lint.rules.x.severity', /non-empty string/);
    rejects('lint: { exclude: "**/gen/**" }\n', 'lint.exclude', /list of strings/);
});

// ---------------------------------------------------------------- init

test('init: the generated config.yml loads to the built-ins and the loader example is valid ESM', async () => {
    const dir = cfg(initConfigYaml());
    const r = loadConfig(dir);
    assert.deepEqual(r.config, defaultConfig());
    assert.deepEqual(r.overrides, []);
    assert.equal((parseYaml(initConfigYaml()) as { version: number }).version, 1);
    const loader = path.join(dir, 'group-loader.js');
    writeFileSync(loader, INIT_GROUP_LOADER);
    const mod = (await import(loader)) as { default: (f: { path: string }) => unknown };
    assert.deepEqual(mod.default({ path: 'services/billing/a.ts' }), { group: 'svc/billing', reason: 'services/<name>/ convention' });
    assert.equal(mod.default({ path: 'src/a.ts' }), null);
});

test('init: uncommenting every knob of the generated config.yml still loads (the comments show valid keys)', () => {
    // Uncomment every knob line ("# key: ..." and its indented children), leaving out the rules example (its id names no rule).
    const out: string[] = [];
    let inRules = false;
    for (const line of initConfigYaml().split('\n')) {
        const knob = /^# ((?:[\w-]+:|\s+).*)$/.exec(line);
        if (knob && /^rules:/.test(knob[1])) { inRules = true; continue; }
        if (knob && inRules && /^\s/.test(knob[1])) continue;
        inRules = false;
        out.push(knob ? knob[1] : line);
    }
    const text = out.join('\n');
    const r = loadConfig(cfg(text));
    assert.equal(r.config.arch.fixFirst.suppress.length, 1);
    assert.ok(r.overrides.includes('lint.backends'));
});
