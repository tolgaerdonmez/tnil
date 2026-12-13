/**
 * runAnalysis: resolves the checkout and runs the team's one-command analysis, apps/pipeline/analyze.py, as a child
 * process: it profiles the languages, picks the configuration files, runs the lint aggregator (--lint), depgraph,
 * arch-agent (its rule checks when the repository has a rule registry, its reviewers unless --no-llm) and the
 * arch-reference-agent swarm (--reference). tnil then reads the pipeline's manifest.json and depgraph's Fix-first list.
 *
 * Keeping one pipeline means a stage, a language or a configuration file is added in one place; tnil maps its flags
 * onto the pipeline's and turns the result into recommendations.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ArchResult } from '../../../depgraph/src/arch/types.ts';
import type { Graph } from '../../../depgraph/src/types.ts';
import { TnilError, type Analysis, type AnalysisOptions, type StageInfo } from '../contract.ts';
import { toRecommendations } from './recommend.ts';
import { ANSWER_FILE, ASK_DIR_ENV, QUESTION_FILE, writeJsonAtomic } from '../../../arch-agent/src/backends/usage-gate.ts';
import { ANTHROPIC_API, anthropicBaseUrl, anthropicKeyProblem } from '../../../arch-agent/src/anthropic.ts';
import { describeLlm, isTrusted, PROVIDERS, providerOf, RAISED_BUDGET, resolveLlm, ROLES, trust, userConfigFile, withoutUnconfirmed, type LlmConfig, type LlmSettings } from './settings.ts';

/** Root of this repository, from apps/tnil/src/analysis/. */
export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const DEPGRAPH = path.join(REPO_ROOT, 'apps', 'depgraph');
const ARCH_AGENT = path.join(REPO_ROOT, 'apps', 'arch-agent');
const ARCH_REFERENCE = path.join(REPO_ROOT, 'apps', 'arch-reference-agent');
const PIPELINE = path.join(REPO_ROOT, 'apps', 'pipeline', 'analyze.py');
const TAIL_LINES = 20;

export const NO_HISTORY_WARNING = 'no git history in the window, so hotspots, rule breaks, cycles and change coupling cannot be ranked';

// ---- resolving the target ----

export interface Resolved {
    dir: string;
    root: string;
    /** dir relative to root, posix, '' for the root itself. */
    scope: string;
    name: string;
    workDir: string;
    /** The .tnil directory in use (absolute), or null: none found, or --no-config. */
    configDir: string | null;
    /** Per kind the file of the .tnil directory, else this repository's file chosen by name. */
    config: { features?: string; modules?: string; rules?: string; ignore?: string; registry?: string };
}

const CONFIG_FILES = {
    features: ['apps', 'depgraph', 'features'],
    modules: ['apps', 'depgraph', 'modules'],
    rules: ['apps', 'depgraph', 'rules'],
    ignore: ['analysis', 'ignore'],
    registry: ['analysis', 'rules'],
} as const;

const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory();

/** The .tnil directory as every tool finds it: `--config`, else `<root>/.tnil` when it exists; null with `--no-config`. */
export function findConfigDir(root: string, config?: string, noConfig?: boolean): string | null {
    if (noConfig) return null;
    if (config !== undefined) {
        const dir = path.resolve(config);
        if (!isDir(dir)) throw new TnilError(`config directory not found: ${dir}`, 2);
        return realpathSync(dir);
    }
    const dir = path.join(root, '.tnil');
    return isDir(dir) ? dir : null;
}

/** The repository name in a remote URL: last path segment without `.git`, lower-cased. */
export function nameFromRemote(url: string): string | null {
    const last = url.trim().replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
    const name = last.replace(/\.git$/, '').toLowerCase();
    return name || null;
}

function git(args: string[]): Promise<string | null> {
    return new Promise((resolve, reject) => {
        const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
        child.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ENOENT' ? new TnilError('git is not installed or not on PATH') : e));
        child.on('close', (code) => resolve(code === 0 ? out.trim() : null));
    });
}

export function defaultWorkDir(name: string, root: string, env: Record<string, string | undefined> = process.env): string {
    const cache = env.XDG_CACHE_HOME || path.join(homedir(), '.cache');
    return path.join(cache, 'tnil', `${name}-${createHash('sha1').update(root).digest('hex').slice(0, 8)}`);
}

export async function resolveTarget(o: Pick<AnalysisOptions, 'directory' | 'name' | 'workDir' | 'config' | 'noConfig'>): Promise<Resolved> {
    const abs = path.resolve(o.directory);
    if (!existsSync(abs)) throw new TnilError(`directory not found: ${abs}`, 2);
    if (!statSync(abs).isDirectory()) throw new TnilError(`not a directory: ${abs}`, 2);
    const dir = realpathSync(abs);
    const top = await git(['-C', dir, 'rev-parse', '--show-toplevel']);
    if (!top) throw new TnilError(`not inside a git checkout: ${abs} (tnil analyses the files git tracks)`, 2);
    const root = realpathSync(top);
    const scope = path.relative(root, dir).split(path.sep).join('/');
    let name = o.name?.trim().toLowerCase();
    if (!name) {
        const remote = await git(['-C', root, 'remote', 'get-url', 'origin']);
        name = (remote && nameFromRemote(remote)) || path.basename(root).toLowerCase();
    }
    const configDir = findConfigDir(root, o.config, o.noConfig);
    const existing = (f: string): string | undefined => (existsSync(f) ? f : undefined);
    const config: Resolved['config'] = {};
    for (const [kind, dir] of Object.entries(CONFIG_FILES) as [keyof typeof CONFIG_FILES, readonly string[]][]) {
        const file = (configDir && existing(path.join(configDir, `${kind}.yml`))) || existing(path.join(REPO_ROOT, ...dir, `${name}.yml`));
        if (file) config[kind] = file;
    }
    return { dir, root, scope, name, workDir: o.workDir ? path.resolve(o.workDir) : defaultWorkDir(name, root), configDir, config };
}

// ---- the pipeline as a child process ----

interface Run { code: number | null; signal: NodeJS.Signals | null; tail: string[]; /** Last line that matched the error pattern. */ error?: string }

function abortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const e = new Error('the analysis was aborted');
    e.name = 'AbortError';
    return e;
}

/**
 * Spawns the pipeline in its own process group, so that aborting stops the tools it runs too. Both streams are
 * captured: the last lines are kept for the error report, every line goes through `line`.
 */
function runPipeline(args: string[], o: AnalysisOptions, line: (l: string) => void, env: NodeJS.ProcessEnv = process.env): Promise<Run> {
    if (o.signal?.aborted) return Promise.reject(abortError(o.signal));
    const python = process.env.TNIL_PYTHON || 'python3';
    return new Promise((resolve, reject) => {
        const child = spawn(python, [PIPELINE, ...args], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        const kill = (): void => { try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } };
        o.signal?.addEventListener('abort', kill, { once: true });
        const tail: string[] = [];
        let error: string | undefined;
        const each = (l: string): void => {
            if (/^error: /.test(l)) error = l;
            tail.push(l);
            if (tail.length > TAIL_LINES) tail.shift();
            line(l);
        };
        for (const stream of [child.stdout, child.stderr]) {
            let rest = '';
            stream.setEncoding('utf8');
            stream.on('data', (d: string) => {
                const parts = (rest + d).split('\n');
                rest = parts.pop()!;
                parts.forEach(each);
            });
            stream.on('end', () => { if (rest) each(rest); rest = ''; });
        }
        child.on('error', (e: NodeJS.ErrnoException) => {
            o.signal?.removeEventListener('abort', kill);
            if (e.code === 'ENOENT') reject(new TnilError(`${python} not found: tnil runs apps/pipeline/analyze.py with Python 3.9 or newer (set TNIL_PYTHON to another interpreter)`));
            else reject(new TnilError(`pipeline: ${e.message}`));
        });
        child.on('close', (code, signal) => {
            o.signal?.removeEventListener('abort', kill);
            if (o.signal?.aborted) reject(abortError(o.signal));
            else resolve({ code, signal, tail, ...(error !== undefined ? { error } : {}) });
        });
    });
}

/** The pipeline's arguments for tnil's options and the LLM settings (null: no LLM stage). */
export function pipelineArgs(t: Pick<Resolved, 'root' | 'name' | 'workDir'>, o: AnalysisOptions, llm: LlmSettings | null = null): string[] {
    return [
        t.root, '--name', t.name, '--out', path.join(t.workDir, 'pipeline'), '--history-months', String(o.historyMonths), '--allow-partial',
        ...(o.config ? ['--config', path.resolve(o.config)] : o.noConfig ? ['--no-config'] : []),
        ...(o.lintFindings ? ['--lint-findings', path.resolve(o.lintFindings)] : o.lint ? [] : ['--no-lint']),
        ...(o.viewer ? [] : ['--no-viewer']),
        ...(llm ? ['--review', '--model', llm.models.reviewer, '--budget-usd', String(llm.budgetUsd), '--scope', o.scope] : []),
        ...(llm?.maxParallelSubagents ? ['--max-parallel-subagents', String(llm.maxParallelSubagents)] : []),
        ...(llm?.reference ? [...ROLES.filter((r) => r !== 'reviewer').flatMap((r) => [`--${r}-model`, llm.models[r]]), '--reference'] : []),
        ...(o.verbose ? ['--verbose'] : []),
        ...(o.resume ? ['--resume'] : []),
    ];
}

/** The pipeline's progress.json of a working directory (run id, status, finished stages), or null. */
export function readProgress(workDir: string): { run_id?: string; status?: string; stages?: Record<string, { status?: string }> } | null {
    try { return JSON.parse(readFileSync(path.join(workDir, 'pipeline', 'progress.json'), 'utf8')); } catch { return null; }
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

interface LintRuns { runs?: { backend: string; ruleset?: string; status: string }[] }

/** Stage info and warning from the backend runs of a lint findings.json. */
function lintStage(file: string, warnings: string[], detail: string): StageInfo {
    let runs: NonNullable<LintRuns['runs']> = [];
    try { runs = readJson<LintRuns>(file).runs ?? []; } catch (e) { throw new TnilError(`lint findings ${file}: ${(e as Error).message}`); }
    const names = (status: string): string[] => [...new Set(runs.filter((r) => r.status === status).map((r) => r.backend))].sort();
    const bad = names('failed'), skipped = names('skipped');
    if (bad.length) warnings.push(`lint backends failed: ${bad.join(', ')}; their findings are missing from the ranking`);
    const parts = [detail, bad.length ? `failed: ${bad.join(', ')}` : '', skipped.length ? `skipped: ${skipped.join(', ')}` : ''].filter(Boolean);
    return { name: 'lint', status: bad.length ? 'partial' : 'ok', detail: parts.join('; ') };
}

interface Manifest {
    stages: { name: string; status: 'ok' | 'partial'; detail: string; file?: string }[];
    gaps: string[];
    outputs: { graph: string; agent_findings: string | null; coverage: string };
}

// ---- the analysis ----

function checkPreconditions(o: AnalysisOptions): void {
    if (!existsSync(path.join(DEPGRAPH, 'node_modules'))) {
        throw new TnilError(`depgraph's dependencies are not installed. Run:\n  cd ${DEPGRAPH} && npm ci\n  cd ${path.join(REPO_ROOT, 'apps', 'tnil')} && npm ci && npm link`);
    }
    if (o.lintFindings && !existsSync(path.resolve(o.lintFindings))) throw new TnilError(`lint findings file not found: ${path.resolve(o.lintFindings)}`, 2);
}

/** The first prerequisite of the LLM stages that is missing, as an error to raise or a reason to skip them. */
export function llmMissing(t: Pick<Resolved, 'name' | 'config' | 'configDir'>, s: LlmSettings, env: Record<string, string | undefined> = process.env): TnilError | null {
    if (!t.config.registry) {
        const where = [path.join(REPO_ROOT, 'analysis', 'rules', `${t.name}.yml`), ...(t.configDir ? [path.join(t.configDir, 'registry.yml')] : [])];
        return new TnilError(`the LLM stages need a rule registry at ${where.join(' or ')} (derive one with arch-agent's rules command, or pass --name or --config)`, 2);
    }
    const used = s.reference ? ROLES.map((r) => s.models[r]) : [s.models.reviewer];
    const openrouter = used.find((m) => m.startsWith('openrouter-env/'));
    if (openrouter && !env.OPENROUTER_API_KEY) return new TnilError(`the LLM stages need OPENROUTER_API_KEY in the environment for ${openrouter} (or pass --ai-provider claude-code)`, 2);
    const piAnthropic = used.find((m) => providerOf(m) === 'pi-anthropic');
    if (piAnthropic) {
        return new TnilError(`the LLM stages do not run ${piAnthropic}: tnil leaves out pi's own anthropic provider, whose login is a Claude subscription's OAuth; use anthropic-env/${piAnthropic.slice('anthropic/'.length)} with ANTHROPIC_API_KEY, or --ai-provider claude-code for the Claude plan`, 2);
    }
    const anthropic = used.find((m) => providerOf(m) === 'anthropic');
    const keyProblem = anthropic ? anthropicKeyProblem(env) : null;
    if (keyProblem) return new TnilError(`the LLM stages cannot run ${anthropic}: ${keyProblem}`, 2);
    if (!existsSync(path.join(ARCH_AGENT, 'node_modules'))) return new TnilError(`the LLM stages need arch-agent's dependencies. Run:\n  cd ${ARCH_AGENT} && npm ci`);
    if (used.some((m) => providerOf(m) === 'claude-code') && !existsSync(path.join(ARCH_AGENT, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'))) {
        return new TnilError(`the claude-code provider needs the Claude Agent SDK in arch-agent's dependencies. Run:\n  cd ${ARCH_AGENT} && npm ci`);
    }
    if (s.reference && !existsSync(path.join(ARCH_REFERENCE, 'node_modules'))) return new TnilError(`--reference needs arch-reference-agent's dependencies. Run:\n  cd ${ARCH_REFERENCE} && npm ci`);
    return null;
}

/** The repository's and the user's `llm:` config (depgraph validates both); a bad file is a usage error. */
async function llmConfigs(t: Resolved): Promise<{ repo: LlmConfig; user: LlmConfig }> {
    const { loadConfig, loadLlmFile, ConfigError } = await import('../../../depgraph/src/config.ts');
    try {
        return { repo: loadConfig(t.configDir).config.llm as LlmConfig, user: loadLlmFile(userConfigFile()) as LlmConfig };
    } catch (e) {
        if (e instanceof ConfigError) throw new TnilError(`config error: ${e.message}`, 2);
        throw e;
    }
}

/**
 * The LLM settings of the run (analysis/settings.ts), or null when the stages do not run. A repository whose .tnil alone
 * selects claude-code or a model outside OpenRouter needs the user's yes once (remembered per repository and provider);
 * without it those choices are left out. So does a budget above the default that only the repository sets; without the yes
 * the default applies. Missing prerequisites skip stages that were on by default and are an error when asked for.
 */
export async function llmSettings(t: Resolved, o: AnalysisOptions, warnings: string[]): Promise<LlmSettings | null> {
    const { repo, user } = await llmConfigs(t);
    let s = resolveLlm(o.llm, repo, user);
    let allowed = repo;
    let unconfirmed = '';
    const file = `${t.configDir ? path.relative(t.root, t.configDir) || '.tnil' : '.tnil'}/config.yml of ${t.name}`;
    const confirmed = async (key: string, what: string): Promise<boolean> => {
        if (isTrusted(t.root, key)) return true;
        if (!o.confirm || !await o.confirm(`tnil: ${file} ${what}. Allow it for ${t.root}?`).catch(() => false)) return false;
        trust(t.root, key);
        o.log(`tnil: ${key} allowed for ${t.root}; tnil will not ask again for this repository`);
        return true;
    };
    const noTerminal = o.confirm ? '' : ' (no terminal to ask on)';
    if (s.needsTrust) {
        const { provider } = s;
        const claude = provider === 'claude-code';
        const wanted = [...new Set(ROLES.filter((r) => s.sources.models[r] === 'repo').map((r) => s.models[r]))].join(', ');
        const what = claude
            ? 'selects the claude-code provider, which runs on the Claude Code login of this machine (your Claude plan\'s usage)'
            : `selects the ${provider} provider (${wanted}), which sends the code there on your own ${provider} credential`;
        if (!await confirmed(provider, what)) {
            allowed = withoutUnconfirmed(repo);
            s = resolveLlm(o.llm, allowed, user);
            unconfirmed = `the repository's .tnil selects ${provider}, which was not confirmed${noTerminal}, so the LLM stages use ${s.provider}; pass ${(PROVIDERS as readonly string[]).includes(provider) ? `--ai-provider ${provider}` : `--model ${wanted.split(', ')[0]}`} to use it`;
            warnings.push(unconfirmed);
        }
    }
    if (s.budgetNeedsTrust) {
        const { budgetUsd } = s;
        if (!await confirmed(RAISED_BUDGET, `raises the budget of each LLM stage to $${budgetUsd}, spent on your ${s.provider} account`)) {
            s = resolveLlm(o.llm, { ...allowed, budgetUsd: undefined }, user);
            warnings.push(`the repository's .tnil asks for $${budgetUsd} per LLM stage, which was not confirmed${noTerminal}, so each stage is capped at $${s.budgetUsd}; pass --budget-usd ${budgetUsd} to use it`);
        }
    }
    for (const n of s.notes) o.log(`tnil: note: ${n}`);
    if (!s.enabled) return null;
    const missing = llmMissing(t, s);
    if (missing) {
        if (s.explicit) throw unconfirmed ? new TnilError(`${missing.message}\n${unconfirmed}`, missing.exitCode) : missing;
        warnings.push(`the LLM stages did not run: ${missing.message.split('\n')[0].replace(/^the LLM stages /, 'they ')}; pass --no-llm to leave them out`);
        return null;
    }
    return s;
}

/** Answers the stages' question about paid extra usage (arch-agent's usage-gate.ts) on tnil's terminal, or no without one. */
export function watchQuestions(dir: string, o: Pick<AnalysisOptions, 'confirm' | 'log'>, pollMs = 250): () => void {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    let busy = false;
    const timer = setInterval(() => {
        const q = path.join(dir, QUESTION_FILE), a = path.join(dir, ANSWER_FILE);
        if (busy || !existsSync(q) || existsSync(a)) return;
        busy = true;
        let question = 'tnil: continue with paid extra usage?';
        try { question = String(JSON.parse(readFileSync(q, 'utf8')).question ?? question); } catch { /* the default question */ }
        const answer = o.confirm ? o.confirm(question).catch(() => false) : Promise.resolve(false);
        void answer.then((yes) => {
            if (!o.confirm) o.log(`${question} No terminal to ask on, so the answer is no; tnil writes a partial report.`);
            writeJsonAtomic(a, { continue: yes, at: new Date().toISOString() });
            busy = false;
        });
    }, pollMs);
    return () => clearInterval(timer);
}

export async function runAnalysis(o: AnalysisOptions): Promise<Analysis> {
    const t = await resolveTarget(o);
    checkPreconditions(o);
    try { mkdirSync(t.workDir, { recursive: true }); } catch (e) { throw new TnilError(`cannot use ${t.workDir} as the working directory: ${(e as Error).message}`); }
    const warnings: string[] = [];
    const llm = await llmSettings(t, o, warnings);
    if (llm?.reference && !process.env.TYPESAFE_API_KEY) o.log('tnil: warning: TYPESAFE_API_KEY is not set; the swarm\'s Jev filter phase needs it unless jev-axi is logged in');
    const claude = !!llm && (llm.reference ? ROLES : (['reviewer'] as const)).some((r) => providerOf(llm.models[r]) === 'claude-code');
    if (claude) o.log('tnil: the claude-code stages use the Claude Code login of this machine; on a Claude plan they draw from its usage limits, and tnil pauses and asks before paid extra usage');
    const anthropic = !!llm && (llm.reference ? ROLES : (['reviewer'] as const)).some((r) => providerOf(llm.models[r]) === 'anthropic');
    if (anthropic) {
        const base = anthropicBaseUrl();
        o.log(base === ANTHROPIC_API
            ? 'tnil: the anthropic stages run on Anthropic\'s API with ANTHROPIC_API_KEY, billed to the key\'s Claude Console organization at API prices; they use no Claude plan login'
            : `tnil: the anthropic stages run on the Anthropic-compatible endpoint ${base} (ANTHROPIC_BASE_URL), not on Anthropic's API`);
    }

    o.log(`pipeline: analysing ${t.root}${o.lint ? ' with the linters' : ''}${llm ? ` with arch-agent's reviewers (${describeLlm(llm)}, part ${o.scope})` : ''}${llm?.reference ? ' and the reference architecture swarm' : ''}`);
    const askDir = path.join(t.workDir, 'ask');
    const stopWatching = claude ? watchQuestions(askDir, o) : () => {};
    // Without --verbose only the pipeline's progress lines are shown, up to its summary; the gap list is in coverage.md.
    let summary = false;
    const env = claude ? { ...process.env, [ASK_DIR_ENV]: askDir } : process.env;
    // A run that stops before it finishes (Ctrl-C, a crash, a stage the budget or a plan limit stopped) leaves its
    // progress in the working directory; the pipeline checks a resume (the same commit, options and configuration).
    const hint = (): void => {
        const p = readProgress(t.workDir);
        if (p?.run_id && p.status !== 'done') o.log(`tnil: run ${p.run_id} stopped before it finished; 'tnil check --resume' with the same options continues it (a higher --budget-usd is allowed), keeping the finished stages, reviewed units and sessions and counting the spend so far against the budget`);
    };
    let r: Run;
    try {
        r = await runPipeline(pipelineArgs(t, o, llm), o, (l) => {
            if (o.verbose) { o.log(l); return; }
            if (l.startsWith('done. ')) summary = true;
            if (l.trim() && (!summary || l.startsWith('coverage: '))) o.log(`pipeline: ${l}`);
        }, env);
    } catch (e) {
        if (o.signal?.aborted) hint();
        throw e;
    } finally {
        stopWatching();
    }
    const manifestFile = path.join(t.workDir, 'pipeline', 'manifest.json');
    if (r.code !== 0 || !existsSync(manifestFile)) {
        if (!o.verbose && r.tail.length) {
            o.log(`pipeline output (last ${r.tail.length} lines):`);
            for (const l of r.tail) o.log(`  ${l}`);
        }
        if (r.code === 2 && r.error?.startsWith('error: --resume: ')) throw new TnilError(r.error.slice('error: '.length), 2);
        hint();
        throw new TnilError(`the analysis pipeline failed (${r.signal ? `signal ${r.signal}` : `exit code ${r.code}`})${r.error ? `: ${r.error}` : ''}`, r.code === 2 ? 2 : 1);
    }

    hint();
    const manifest = readJson<Manifest>(manifestFile);
    const stages: StageInfo[] = [];
    for (const s of manifest.stages) {
        if (s.name === 'lint') stages.push(lintStage(s.file!, warnings, o.lintFindings ? 'from --lint-findings' : ''));
        else if (s.name === 'depgraph' || s.name === 'agent' || s.name === 'reference') stages.push({ name: s.name, status: s.status, detail: s.detail });
    }
    if (manifest.stages.some((s) => s.name === 'agent' && s.status === 'partial')) {
        warnings.push('the review stopped early or left a unit unreviewed (arch-agent exit code 1); its findings are partial');
    }

    const graphDir = manifest.outputs.graph;
    const arch = readJson<ArchResult>(path.join(graphDir, 'architecture.json'));
    const graph = readJson<Graph>(path.join(graphDir, 'graph.json'));
    const history = arch.history ? { months: arch.history.months, commits: arch.history.commits, truncated: arch.history.truncated } : null;
    if (!history || history.commits === 0) warnings.unshift(NO_HISTORY_WARNING);
    else if (history.truncated) warnings.unshift('the clone is shallow and its history starts after the window; churn and coupling are undercounted');
    if (t.scope) warnings.push(`only findings with a location in ${t.scope} are shown; the analysis and the graph cover the whole checkout`);

    return {
        target: { name: t.name, root: t.root, scope: t.scope, commit: graph.repo.commit, sourceBase: arch.sourceBase },
        totals: { files: graph.totals.files, loc: graph.totals.loc.code, modules: graph.groups.length, largestCycle: graph.largestCycle },
        history,
        stages,
        warnings,
        recommendations: toRecommendations(arch, graph),
        viewerDir: o.viewer && existsSync(path.join(graphDir, 'index.html')) ? graphDir : null,
        llm: llm ? { provider: llm.provider, models: llm.models, budgetUsd: llm.budgetUsd, maxParallelSubagents: llm.maxParallelSubagents, reference: llm.reference } : null,
    };
}
