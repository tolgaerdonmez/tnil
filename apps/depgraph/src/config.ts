/**
 * The `.tnil/` configuration directory: where depgraph, the lint aggregator and arch-agent read their per-repository
 * files and knobs (see README.md, ".tnil configuration").
 *
 * - `findConfigDir` picks the directory: `--config <dir>`, else `<repo>/.tnil` when it exists.
 * - `resolveFile` picks one list file (features, rules, modules, ignore, registry, group loader) by the precedence
 *   flag > config dir; the caller falls back to today's by-name default. List files are never merged.
 * - `loadConfig` reads `config.yml`, validates it strictly (an unknown key or a wrong type is an error, so a typo never
 *   silently does nothing) and deep-merges it key by key over the built-in defaults.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { GROUP_DEFAULTS, type GroupTuning } from './groups/loader.js';
import { ARCH_DEFAULTS, FIX_KINDS, type ArchTuning } from './arch/tuning.js';

export const CONFIG_DIR_NAME = '.tnil';
export const CONFIG_FILE = 'config.yml';
export const CONFIG_VERSION = 1;

export type FileKind = 'features' | 'rules' | 'modules' | 'ignore' | 'registry' | 'group-loader';
export const FILE_NAMES: Record<FileKind, string> = {
    features: 'features.yml', rules: 'rules.yml', modules: 'modules.yml', ignore: 'ignore.yml', registry: 'registry.yml', 'group-loader': 'group-loader.js',
};

export interface ResolvedFile { path: string; origin: 'flag' | 'config-dir' | 'repo' | 'builtin-by-name'; sha256: string }
export interface LintToolConfig {
    enabled?: boolean; rulesets?: string[]; timeout?: number; include?: string[]; exclude?: string[];
    command?: string[]; output?: 'sarif'; languages?: string[]; rootMarkers?: string[];
}
export interface LintConfig {
    backends?: string[]; rulesets?: string[]; tests?: boolean; exclude?: string[];
    rules?: Record<string, { enabled?: boolean; severity?: string }>;
    toolsByLanguage?: Record<string, string[]>; tools?: Record<string, LintToolConfig>;
}
export interface AgentConfig { scope?: string; candidates?: number; pairs?: number; freeReads?: number; budgetUsd?: number }
/** The roles of tnil's LLM stages: arch-agent's reviewers, then the arch-reference-agent swarm. */
export const LLM_ROLES = ['reviewer', 'orchestrator', 'mapper', 'reducer', 'assigner', 'finder', 'synthesizer'] as const;
export type LlmRole = typeof LLM_ROLES[number];
export const AI_PROVIDERS = ['openrouter', 'claude-code', 'anthropic'] as const;
export type AiProvider = typeof AI_PROVIDERS[number];
/** How tnil runs its LLM stages (`llm:` of config.yml); tnil's flags win over it. */
export interface LlmConfig {
    enabled?: boolean; reference?: boolean; provider?: AiProvider; model?: string;
    models?: Partial<Record<LlmRole, string>>; budgetUsd?: number; maxParallelSubagents?: number;
}
export interface TnilConfig {
    /** maxCommitFiles/minShared/minDegree of config.yml's `history` live in arch.history. */
    history: { months: number };
    clustering: { seeds: number };
    groups: GroupTuning;
    arch: ArchTuning;
    rules: Record<string, { enabled: boolean }>;
    lint: LintConfig;
    agent: AgentConfig;
    llm: LlmConfig;
}

/** A configuration problem; the message reads `<file>: <key path>: <message>`. */
export class ConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ConfigError';
    }
}

/** Built-in history window and clustering seeds (the CLI defaults of --history-months and --seeds). */
export const HISTORY_MONTHS = 12;
export const CLUSTERING_SEEDS = 10;

export function sha256File(file: string): string {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** `--config` dir if given, else `<repoRoot>/.tnil` if it exists, else null. null when noConfig. */
export function findConfigDir(repoRoot: string, flag?: string, noConfig?: boolean): string | null {
    if (noConfig) return null;
    if (flag !== undefined) {
        const dir = path.resolve(flag);
        if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new ConfigError(`${flag}: --config: not a directory`);
        return dir;
    }
    const dir = path.join(path.resolve(repoRoot), CONFIG_DIR_NAME);
    return existsSync(dir) && statSync(dir).isDirectory() ? dir : null;
}

/** Steps 1–3 of the precedence only; returns null when neither a flag nor a file in `dir` exists (caller applies step 4). */
export function resolveFile(kind: FileKind, o: { flag?: string; dir: string | null; dirOrigin?: 'config-dir' | 'repo' }): ResolvedFile | null {
    if (o.flag !== undefined) {
        const p = path.resolve(o.flag);
        if (!existsSync(p)) throw new ConfigError(`${kind} file not found: ${o.flag}`);
        return { path: p, origin: 'flag', sha256: sha256File(p) };
    }
    if (o.dir === null) return null;
    const p = path.join(o.dir, FILE_NAMES[kind]);
    if (!existsSync(p)) return null;
    return { path: p, origin: o.dirOrigin ?? 'config-dir', sha256: sha256File(p) };
}

// ---------------------------------------------------------------- validation

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Reports problems as `<file>: <key path>: <message>`. */
class Checker {
    constructor(readonly file: string) {}
    fail(key: string, msg: string): never { throw new ConfigError(`${this.file}: ${key}: ${msg}`); }
    map(v: unknown, key: string, allowed?: readonly string[]): Obj {
        if (!isObj(v)) this.fail(key, `expected a mapping, got ${describe(v)}`);
        if (allowed) {
            const unknown = Object.keys(v).filter((k) => !allowed.includes(k)).sort();
            if (unknown.length) this.fail(key === '(root)' ? unknown[0] : `${key}.${unknown[0]}`, `unknown key (allowed: ${allowed.join(', ')})`);
        }
        return v;
    }
    bool(v: unknown, key: string): boolean {
        if (typeof v !== 'boolean') this.fail(key, `expected true or false, got ${describe(v)}`);
        return v;
    }
    str(v: unknown, key: string): string {
        if (typeof v !== 'string' || !v.trim()) this.fail(key, `expected a non-empty string, got ${describe(v)}`);
        return v;
    }
    int(v: unknown, key: string, min: number): number {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < min) this.fail(key, `expected a whole number >= ${min}, got ${describe(v)}`);
        return v;
    }
    num(v: unknown, key: string, min: number, max = Infinity): number {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
            this.fail(key, `expected a number${max === Infinity ? ` >= ${min}` : ` from ${min} to ${max}`}, got ${describe(v)}`);
        }
        return v;
    }
    strs(v: unknown, key: string): string[] {
        if (!Array.isArray(v)) this.fail(key, `expected a list of strings, got ${describe(v)}`);
        return v.map((x, i) => this.str(x, `${key}[${i}]`));
    }
}

function describe(v: unknown): string {
    if (v === null || v === undefined) return 'nothing';
    if (Array.isArray(v)) return 'a list';
    if (typeof v === 'object') return 'a mapping';
    if (typeof v === 'string') return `"${v}"`;
    return String(v);
}

/** A validated, partial config.yml: only the keys the file sets. */
interface ConfigPatch {
    history?: { months?: number; maxCommitFiles?: number; minShared?: number; minDegree?: number };
    clustering?: { seeds?: number };
    groups?: { genericNames?: { add?: string[]; remove?: string[] }; structuralNames?: { add?: string[]; remove?: string[] }; minShare?: number; minAffinity?: number };
    drift?: Obj;
    signals?: { entryLayers?: string[]; dataLayers?: string[] };
    fixFirst?: { limit?: number; kinds?: Record<string, { enabled?: boolean; max?: number | null; minScore?: number }>; suppress?: ArchTuning['fixFirst']['suppress'] };
    rules?: Record<string, { enabled: boolean }>;
    lint?: LintConfig;
    agent?: AgentConfig;
    llm?: LlmConfig;
}

const TOP_KEYS = ['version', 'history', 'clustering', 'groups', 'drift', 'signals', 'fixFirst', 'rules', 'lint', 'agent', 'llm'] as const;
const MODEL_ID = /^[^/\s]+\/\S+$/;
const DRIFT_INTS = ['minGroupFiles', 'minClusterFiles'];
const DRIFT_SHARES = ['minStable', 'splitShare', 'mixShare'];

/** Sets `out[k]` from `src[k]` through `fn` when the key is present. */
function pick<T>(src: Obj, out: Obj, k: string, fn: (v: unknown) => T): void {
    if (src[k] !== undefined) out[k] = fn(src[k]);
}

function validate(raw: unknown, c: Checker): ConfigPatch {
    if (raw === null || raw === undefined) return {};
    const top = c.map(raw, '(root)', TOP_KEYS);
    if (top.version !== undefined && top.version !== CONFIG_VERSION) c.fail('version', `must be ${CONFIG_VERSION}, got ${describe(top.version)}`);
    const out: ConfigPatch = {};
    if (top.history !== undefined) {
        const h = c.map(top.history, 'history', ['months', 'maxCommitFiles', 'minShared', 'minDegree']), o: Obj = {};
        pick(h, o, 'months', (v) => c.int(v, 'history.months', 0));
        pick(h, o, 'maxCommitFiles', (v) => c.int(v, 'history.maxCommitFiles', 2));
        pick(h, o, 'minShared', (v) => c.int(v, 'history.minShared', 1));
        pick(h, o, 'minDegree', (v) => c.num(v, 'history.minDegree', 0, 1));
        out.history = o;
    }
    if (top.clustering !== undefined) {
        const cl = c.map(top.clustering, 'clustering', ['seeds']), o: Obj = {};
        pick(cl, o, 'seeds', (v) => c.int(v, 'clustering.seeds', 1));
        out.clustering = o;
    }
    if (top.groups !== undefined) {
        const g = c.map(top.groups, 'groups', ['genericNames', 'structuralNames', 'minShare', 'minAffinity']), o: Obj = {};
        for (const k of ['genericNames', 'structuralNames']) {
            pick(g, o, k, (v) => {
                const m = c.map(v, `groups.${k}`, ['add', 'remove']), r: Obj = {};
                pick(m, r, 'add', (x) => c.strs(x, `groups.${k}.add`));
                pick(m, r, 'remove', (x) => c.strs(x, `groups.${k}.remove`));
                return r;
            });
        }
        pick(g, o, 'minShare', (v) => c.num(v, 'groups.minShare', 0, 1));
        pick(g, o, 'minAffinity', (v) => c.num(v, 'groups.minAffinity', 0));
        out.groups = o;
    }
    if (top.drift !== undefined) {
        const d = c.map(top.drift, 'drift', Object.keys(ARCH_DEFAULTS.drift)), o: Obj = {};
        for (const k of Object.keys(ARCH_DEFAULTS.drift)) {
            pick(d, o, k, (v) => (DRIFT_INTS.includes(k) ? c.int(v, `drift.${k}`, 0) : DRIFT_SHARES.includes(k) ? c.num(v, `drift.${k}`, 0, 1) : c.num(v, `drift.${k}`, 0)));
        }
        out.drift = o;
    }
    if (top.signals !== undefined) {
        const s = c.map(top.signals, 'signals', ['entryLayers', 'dataLayers']), o: Obj = {};
        pick(s, o, 'entryLayers', (v) => c.strs(v, 'signals.entryLayers'));
        pick(s, o, 'dataLayers', (v) => c.strs(v, 'signals.dataLayers'));
        out.signals = o;
    }
    if (top.fixFirst !== undefined) out.fixFirst = fixFirst(top.fixFirst, c);
    if (top.rules !== undefined) {
        const r = c.map(top.rules, 'rules'), o: Record<string, { enabled: boolean }> = {};
        for (const id of Object.keys(r)) {
            const e = c.map(r[id], `rules.${id}`, ['enabled']);
            o[id] = { enabled: e.enabled === undefined ? true : c.bool(e.enabled, `rules.${id}.enabled`) };
        }
        out.rules = o;
    }
    if (top.lint !== undefined) out.lint = lint(top.lint, c);
    if (top.agent !== undefined) {
        const a = c.map(top.agent, 'agent', ['scope', 'candidates', 'pairs', 'freeReads', 'budgetUsd']), o: Obj = {};
        pick(a, o, 'scope', (v) => c.str(v, 'agent.scope'));
        for (const k of ['candidates', 'pairs', 'freeReads']) pick(a, o, k, (v) => c.int(v, `agent.${k}`, 0));
        pick(a, o, 'budgetUsd', (v) => c.num(v, 'agent.budgetUsd', 0));
        out.agent = o;
    }
    if (top.llm !== undefined) out.llm = llm(top.llm, c);
    return out;
}

/** Validates an `llm:` section (config.yml of a repository, or tnil's user config). */
function llm(raw: unknown, c: Checker): LlmConfig {
    const l = c.map(raw, 'llm', ['enabled', 'reference', 'provider', 'model', 'models', 'budgetUsd', 'maxParallelSubagents']), out: Obj = {};
    pick(l, out, 'enabled', (v) => c.bool(v, 'llm.enabled'));
    pick(l, out, 'reference', (v) => c.bool(v, 'llm.reference'));
    pick(l, out, 'provider', (v) => {
        if (!(AI_PROVIDERS as readonly unknown[]).includes(v)) c.fail('llm.provider', `expected one of ${AI_PROVIDERS.join(', ')}, got ${describe(v)}`);
        return v;
    });
    const model = (v: unknown, key: string) => {
        const s = c.str(v, key);
        if (!MODEL_ID.test(s)) c.fail(key, `expected <provider>/<model id>, got ${describe(v)}`);
        return s;
    };
    pick(l, out, 'model', (v) => model(v, 'llm.model'));
    pick(l, out, 'models', (v) => {
        const m = c.map(v, 'llm.models', LLM_ROLES), o: Obj = {};
        for (const role of LLM_ROLES) pick(m, o, role, (x) => model(x, `llm.models.${role}`));
        return o;
    });
    pick(l, out, 'budgetUsd', (v) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) c.fail('llm.budgetUsd', `expected a number above 0, got ${describe(v)}`);
        return v;
    });
    pick(l, out, 'maxParallelSubagents', (v) => c.int(v, 'llm.maxParallelSubagents', 1));
    return out as LlmConfig;
}

/** Reads and validates the `llm:` section of a YAML file with only `version` and `llm` (tnil's user config). */
export function loadLlmFile(file: string): LlmConfig {
    if (!existsSync(file)) return {};
    let raw: unknown;
    try { raw = parseYaml(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`${file}: (yaml): ${(e as Error).message.split('\n')[0]}`); }
    if (raw === null || raw === undefined) return {};
    const c = new Checker(file);
    const top = c.map(raw, '(root)', ['version', 'llm']);
    if (top.version !== undefined && top.version !== CONFIG_VERSION) c.fail('version', `must be ${CONFIG_VERSION}, got ${describe(top.version)}`);
    return top.llm === undefined ? {} : llm(top.llm, c);
}

function fixFirst(raw: unknown, c: Checker): NonNullable<ConfigPatch['fixFirst']> {
    const f = c.map(raw, 'fixFirst', ['limit', 'kinds', 'suppress']), out: NonNullable<ConfigPatch['fixFirst']> = {};
    if (f.limit !== undefined) out.limit = c.int(f.limit, 'fixFirst.limit', 1);
    if (f.kinds !== undefined) {
        const kinds = c.map(f.kinds, 'fixFirst.kinds');
        out.kinds = {};
        for (const k of Object.keys(kinds)) {
            if (!(FIX_KINDS as readonly string[]).includes(k)) c.fail(`fixFirst.kinds.${k}`, `unknown fix-first kind (known: ${FIX_KINDS.join(', ')})`);
            const e = c.map(kinds[k], `fixFirst.kinds.${k}`, ['enabled', 'max', 'minScore']), o: Obj = {};
            pick(e, o, 'enabled', (v) => c.bool(v, `fixFirst.kinds.${k}.enabled`));
            if ('max' in e) o.max = e.max === null ? null : c.int(e.max, `fixFirst.kinds.${k}.max`, 0);
            pick(e, o, 'minScore', (v) => c.num(v, `fixFirst.kinds.${k}.minScore`, -Infinity));
            out.kinds[k] = o;
        }
    }
    if (f.suppress !== undefined) {
        if (!Array.isArray(f.suppress)) c.fail('fixFirst.suppress', `expected a list, got ${describe(f.suppress)}`);
        out.suppress = f.suppress.map((s, i) => {
            const key = `fixFirst.suppress[${i}]`, e = c.map(s, key, ['kind', 'rule', 'paths', 'reason']);
            const r: ArchTuning['fixFirst']['suppress'][number] = { paths: [], reason: '' };
            if (e.kind !== undefined) {
                if (!(FIX_KINDS as readonly unknown[]).includes(e.kind)) c.fail(`${key}.kind`, `unknown fix-first kind ${describe(e.kind)} (known: ${FIX_KINDS.join(', ')})`);
                r.kind = e.kind as typeof FIX_KINDS[number];
            }
            if (e.rule !== undefined) r.rule = c.str(e.rule, `${key}.rule`);
            if (e.paths === undefined) c.fail(`${key}.paths`, 'required: a list of path globs');
            r.paths = c.strs(e.paths, `${key}.paths`);
            if (!r.paths.length) c.fail(`${key}.paths`, 'needs at least one glob');
            if (e.reason === undefined) c.fail(`${key}.reason`, 'required: why these items are suppressed');
            r.reason = c.str(e.reason, `${key}.reason`);
            // Key order fixed so the echo and the output stay deterministic.
            return { ...(r.kind ? { kind: r.kind } : {}), ...(r.rule ? { rule: r.rule } : {}), paths: r.paths, reason: r.reason };
        });
    }
    return out;
}

const TOOL_KEYS = ['enabled', 'rulesets', 'timeout', 'include', 'exclude', 'command', 'output', 'languages', 'rootMarkers'];

function lint(raw: unknown, c: Checker): LintConfig {
    const l = c.map(raw, 'lint', ['backends', 'rulesets', 'tests', 'exclude', 'rules', 'toolsByLanguage', 'tools']), out: Obj = {};
    for (const k of ['backends', 'rulesets', 'exclude']) pick(l, out, k, (v) => c.strs(v, `lint.${k}`));
    pick(l, out, 'tests', (v) => c.bool(v, 'lint.tests'));
    pick(l, out, 'rules', (v) => {
        const r = c.map(v, 'lint.rules'), o: Obj = {};
        for (const id of Object.keys(r)) {
            const e = c.map(r[id], `lint.rules.${id}`, ['enabled', 'severity']), x: Obj = {};
            pick(e, x, 'enabled', (b) => c.bool(b, `lint.rules.${id}.enabled`));
            pick(e, x, 'severity', (s) => c.str(s, `lint.rules.${id}.severity`));
            o[id] = x;
        }
        return o;
    });
    pick(l, out, 'toolsByLanguage', (v) => {
        const m = c.map(v, 'lint.toolsByLanguage'), o: Obj = {};
        for (const lang of Object.keys(m)) o[lang] = c.strs(m[lang], `lint.toolsByLanguage.${lang}`);
        return o;
    });
    pick(l, out, 'tools', (v) => {
        const m = c.map(v, 'lint.tools'), o: Obj = {};
        for (const name of Object.keys(m)) {
            const key = `lint.tools.${name}`, t = c.map(m[name], key, TOOL_KEYS), x: Obj = {};
            pick(t, x, 'enabled', (b) => c.bool(b, `${key}.enabled`));
            pick(t, x, 'timeout', (n) => {
                if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) c.fail(`${key}.timeout`, `expected a number of seconds > 0, got ${describe(n)}`);
                return n;
            });
            for (const k of ['rulesets', 'include', 'exclude', 'languages', 'rootMarkers']) pick(t, x, k, (s) => c.strs(s, `${key}.${k}`));
            pick(t, x, 'command', (s) => {
                const argv = c.strs(s, `${key}.command`);
                if (!argv.length) c.fail(`${key}.command`, 'needs at least the program name');
                return argv;
            });
            pick(t, x, 'output', (s) => {
                if (s !== 'sarif') c.fail(`${key}.output`, `only "sarif" is supported, got ${describe(s)}`);
                return s;
            });
            o[name] = x;
        }
        return o;
    });
    return out as LintConfig;
}

// ---------------------------------------------------------------- merge

/** The built-in configuration (a fresh copy). */
export function defaultConfig(): TnilConfig {
    return {
        history: { months: HISTORY_MONTHS },
        clustering: { seeds: CLUSTERING_SEEDS },
        groups: structuredClone({ ...GROUP_DEFAULTS, genericNames: { ...GROUP_DEFAULTS.genericNames }, structuralNames: { ...GROUP_DEFAULTS.structuralNames } }),
        arch: structuredClone(ARCH_DEFAULTS),
        rules: {},
        lint: {},
        agent: {},
        llm: {},
    };
}

function merge(p: ConfigPatch): TnilConfig {
    const cfg = defaultConfig();
    const { months, ...hist } = p.history ?? {};
    if (months !== undefined) cfg.history.months = months;
    Object.assign(cfg.arch.history, hist);
    Object.assign(cfg.clustering, p.clustering ?? {});
    if (p.groups) {
        const { genericNames, structuralNames, ...rest } = p.groups;
        Object.assign(cfg.groups.genericNames, genericNames ?? {});
        Object.assign(cfg.groups.structuralNames, structuralNames ?? {});
        Object.assign(cfg.groups, rest);
    }
    Object.assign(cfg.arch.drift, p.drift ?? {});
    Object.assign(cfg.arch.signals, p.signals ?? {});
    if (p.fixFirst) {
        const f = cfg.arch.fixFirst;
        if (p.fixFirst.limit !== undefined) f.limit = p.fixFirst.limit;
        for (const [k, v] of Object.entries(p.fixFirst.kinds ?? {})) Object.assign(f.kinds[k as keyof typeof f.kinds], v);
        if (p.fixFirst.suppress) f.suppress = p.fixFirst.suppress;
    }
    cfg.rules = p.rules ?? {};
    cfg.lint = p.lint ?? {};
    cfg.agent = p.agent ?? {};
    cfg.llm = p.llm ?? {};
    return cfg;
}

/** The config in config.yml's shape (what `--print-config` prints and what `overrides` names). */
export function configYaml(cfg: TnilConfig): Obj {
    return {
        version: CONFIG_VERSION,
        history: { months: cfg.history.months, ...cfg.arch.history },
        clustering: { ...cfg.clustering },
        groups: cfg.groups,
        drift: cfg.arch.drift,
        signals: cfg.arch.signals,
        fixFirst: cfg.arch.fixFirst,
        rules: cfg.rules,
        lint: cfg.lint,
        agent: cfg.agent,
        llm: cfg.llm,
    };
}

/** Dotted keys of the leaves (lists count as leaves) where `a` differs from `b`. */
function diff(a: unknown, b: unknown, prefix: string, out: string[]): void {
    if (isObj(a) || isObj(b)) {
        const x = isObj(a) ? a : {}, y = isObj(b) ? b : {};
        for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) diff(x[k], y[k], prefix ? `${prefix}.${k}` : k, out);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push(prefix);
}

/** Sorted dotted config.yml keys whose value differs from the built-in (a rule left enabled is no override). */
export function overridesOf(cfg: TnilConfig): string[] {
    const base = configYaml(defaultConfig()), cur = configYaml(cfg);
    base.rules = Object.fromEntries(Object.keys(cfg.rules).map((id) => [id, { enabled: true }]));
    const out: string[] = [];
    diff(cur, base, '', out);
    return out.sort();
}

/** Reads `<dir>/config.yml` (absent or dir null → all defaults), validates, deep-merges over defaults. `overrides` = sorted dotted keys that differ from built-ins. */
export function loadConfig(dir: string | null, dirOrigin: 'config-dir' | 'repo' = 'config-dir'): { config: TnilConfig; source: ResolvedFile | null; overrides: string[] } {
    if (dir === null) return { config: defaultConfig(), source: null, overrides: [] };
    const file = path.join(dir, CONFIG_FILE);
    if (!existsSync(file)) return { config: defaultConfig(), source: null, overrides: [] };
    const text = readFileSync(file, 'utf8');
    let raw: unknown;
    try { raw = parseYaml(text); } catch (e) { throw new ConfigError(`${file}: (yaml): ${(e as Error).message.split('\n')[0]}`); }
    const config = merge(validate(raw, new Checker(file)));
    return { config, source: { path: file, origin: dirOrigin, sha256: createHash('sha256').update(text).digest('hex') }, overrides: overridesOf(config) };
}

/** Checks that every `rules.<id>` of the config names a rule of the loaded rules file. */
export function checkRuleIds(cfg: TnilConfig, configFile: string, ruleIds: string[], rulesFile: string | null): void {
    for (const id of Object.keys(cfg.rules).sort()) {
        if (!ruleIds.includes(id)) {
            throw new ConfigError(`${configFile}: rules.${id}: no rule with this id in ${rulesFile ?? 'the rules file (none loaded)'}${ruleIds.length ? ` (rules: ${ruleIds.join(', ')})` : ''}`);
        }
    }
}

// ---------------------------------------------------------------- init

const flow = (xs: readonly string[]): string => `[${xs.join(', ')}]`;

/** The commented `config.yml` `depgraph init` writes: every knob with its built-in value, commented out. Stays inside
 *  the lint aggregator's YAML subset (block mappings, flow lists of scalars). */
export function initConfigYaml(): string {
    const d = defaultConfig(), a = d.arch, k = a.fixFirst.kinds;
    return `# .tnil/config.yml: knobs for depgraph, the lint aggregator and arch-agent.
# Every key is optional; a key left out keeps its built-in value (shown in the comments).
# An unknown key or a wrong type is an error, so a typo never silently does nothing.
version: ${CONFIG_VERSION}

# Git history window and change-coupling thresholds.
# history:
#   months: ${d.history.months}
#   maxCommitFiles: ${a.history.maxCommitFiles}
#   minShared: ${a.history.minShared}
#   minDegree: ${a.history.minDegree}

# Runs per algorithm for the clustering cross-check.
# clustering:
#   seeds: ${d.clustering.seeds}

# Feature group inference.
# groups:
#   genericNames:
#     add: ${flow(d.groups.genericNames.add)}
#     remove: ${flow(d.groups.genericNames.remove)}
#   structuralNames:
#     add: ${flow(d.groups.structuralNames.add)}
#     remove: ${flow(d.groups.structuralNames.remove)}
#   minShare: ${d.groups.minShare}
#   minAffinity: ${d.groups.minAffinity}

# Grouping drift thresholds.
# drift:
${Object.entries(a.drift).map(([key, v]) => `#   ${key}: ${v}`).join('\n')}

# Folder names of the entry and data-access layers (combined signals).
# signals:
#   entryLayers: ${flow(a.signals.entryLayers)}
#   dataLayers: ${flow(a.signals.dataLayers)}

# The ranked "Fix first" list. Kinds: ${FIX_KINDS.join(', ')}.
# fixFirst:
#   limit: ${a.fixFirst.limit}
#   kinds:
#     hotspot:
#       enabled: ${k.hotspot.enabled}
#       max: ${k.hotspot.max === null ? 'null' : k.hotspot.max}
#       minScore: ${k.hotspot.minScore}
#   suppress:
#     - kind: boundary
#       paths: ["src/legacy/**"]
#       reason: "The legacy package is being deleted"

# Turn off a rule of rules.yml by its id.
# rules:
#   my-rule-id:
#     enabled: false

# Lint aggregator: see apps/lint-aggregator/README.md.
# lint:
#   backends: [eslint, pmd, lizard]
#   tests: true
#   exclude: ["**/migrations/**"]
#   toolsByLanguage:
#     typescript: [eslint]
#   tools:
#     eslint:
#       timeout: 600

# arch-agent reviewers.
# agent:
#   scope: server
#   candidates: 6

# How tnil runs its LLM stages; tnil's flags win over these keys. Providers: ${AI_PROVIDERS.join(', ')}.
# A repository that selects claude-code, anthropic or a model outside OpenRouter here runs on the Claude plan or
# credential of whoever runs tnil, so tnil asks that person once per repository, unless their own config or flag
# selects it too.
# Their own budgetUsd wins over this one; without one, tnil also asks before a budgetUsd above the default.
# llm:
#   enabled: true
#   reference: false
#   provider: openrouter
#   model: openrouter-env/openai/gpt-6-luna
#   models:
#     synthesizer: openrouter-env/openai/gpt-6-sol
#   budgetUsd: 1
#   maxParallelSubagents: 4
`;
}

/** The example `group-loader.js` `depgraph init` writes. */
export const INIT_GROUP_LOADER = `// .tnil/group-loader.js: decides the feature group of a file before features.yml and the inference.
// It runs only with --trust-config (or when passed explicitly with --group-loader): it is your code, not sandboxed.
// Must be synchronous and pure: same file in, same answer out.
//
// file: { path, lang, test, loc, package }   ctx: { repo, packages }   (both frozen)
// Return a group name (or { group, reason }) to assign the file, false to keep it out of every feature group,
// or null to leave it to features.yml and the inference.
export default function groupOf(file, ctx) {
  const m = /^services\\/([^/]+)\\//.exec(file.path);
  if (m) return { group: \`svc/\${m[1]}\`, reason: 'services/<name>/ convention' };
  return null;
}
`;
