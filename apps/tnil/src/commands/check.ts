/**
 * `tnil check [directory]`: option parsing and validation, the preview decision, and the orchestration of
 * analysis, selection, preview and report. The collaborators come in through `CheckDeps`, so this file imports
 * no analysis or preview code and can be tested with fakes.
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
    TnilError,
    type Analysis,
    type AnalysisOptions,
    type CheckReport,
    type Io,
    type Preview,
    type PreviewOptions,
    type Recommendation,
    type Selection,
} from '../contract.ts';
import { CHECK_USAGE } from './help.ts';
import { PROVIDERS, ROLES, providerOf, type LlmFlags, type Provider, type Role } from '../analysis/settings.ts';

/** The functions of the analysis (B) and preview (C) packages that `check` uses; `src/cli.ts` wires the real ones. */
export interface CheckDeps {
    runAnalysis(o: AnalysisOptions): Promise<Analysis>;
    select(all: Recommendation[], o: { top: number | 'all'; minScore: number; scope: string }): Selection;
    buildReport(a: Analysis, s: Selection, options: CheckReport['options'], previewUrl: string | null): CheckReport;
    renderText(r: CheckReport, o: { color: boolean; cwd: string }): string;
    renderJson(r: CheckReport): string;
    startPreview(o: PreviewOptions): Promise<Preview>;
}

/** Parsed and validated options of `check`. */
export interface CheckOptions {
    directory: string;
    top: number | 'all';
    minScore: number;
    preview: boolean;
    noPreview: boolean;
    port: number | null;
    host: string;
    json: boolean;
    lint: boolean;
    lintFindings?: string;
    /** The LLM flags given; the rest comes from the .tnil and user config (analysis/settings.ts). */
    llm: LlmFlags;
    scope: string;
    historyMonths: number;
    name?: string;
    config?: string;
    noConfig: boolean;
    out?: string;
    verbose: boolean;
    quiet: boolean;
    noColor: boolean;
    help: boolean;
}

const OPTIONS = {
    top: { type: 'string', short: 'n', default: '1' },
    'min-score': { type: 'string', default: '0.5' },
    'no-preview': { type: 'boolean', default: false },
    preview: { type: 'boolean', default: false },
    port: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    json: { type: 'boolean', default: false },
    lint: { type: 'boolean', default: false },
    'lint-findings': { type: 'string' },
    llm: { type: 'boolean' },
    'no-llm': { type: 'boolean' },
    reference: { type: 'boolean' },
    'no-reference': { type: 'boolean' },
    'ai-provider': { type: 'string' },
    model: { type: 'string' },
    'role-model': { type: 'string', multiple: true },
    scope: { type: 'string', default: 'server' },
    'budget-usd': { type: 'string' },
    'max-parallel-subagents': { type: 'string' },
    'history-months': { type: 'string', default: '12' },
    name: { type: 'string' },
    config: { type: 'string' },
    'no-config': { type: 'boolean', default: false },
    out: { type: 'string' },
    verbose: { type: 'boolean', short: 'v', default: false },
    quiet: { type: 'boolean', short: 'q', default: false },
    'no-color': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
} as const;

/** Parses the arguments of `check`; throws `TnilError(…, 2)` for anything invalid. Paths are resolved against `cwd`. */
export function parseCheckArgs(argv: string[], cwd: string): CheckOptions {
    let parsed;
    try {
        parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    } catch (err) {
        throw new TnilError((err as Error).message, 2);
    }
    const { values: v, positionals } = parsed;
    if (positionals.length > 1) throw new TnilError(`expected at most one directory, got ${positionals.length}: ${positionals.join(' ')}`, 2);
    if (v.preview && v['no-preview']) throw new TnilError('--preview and --no-preview cannot be used together', 2);
    if (v.lint && v['lint-findings'] !== undefined) throw new TnilError('--lint and --lint-findings cannot be used together', 2);
    if (v.llm && v['no-llm']) throw new TnilError('--llm and --no-llm cannot be used together', 2);
    if (v.reference && v['no-reference']) throw new TnilError('--reference and --no-reference cannot be used together', 2);
    if (v.reference && v['no-llm']) throw new TnilError('--reference needs the LLM stages, which --no-llm turns off', 2);
    if (v.config !== undefined && v['no-config']) throw new TnilError('--config and --no-config cannot be used together', 2);

    const top = parseTop(v.top);
    const minScore = parseNumber('--min-score', v['min-score'], (x) => x >= 0 && x <= 1, 'a number from 0 to 1');
    const port = v.port === undefined ? null : parseInteger('--port', v.port, 0, 65535);
    const historyMonths = parseInteger('--history-months', v['history-months'], 0, Number.MAX_SAFE_INTEGER);
    const host = nonEmpty('--host', v.host);
    const llm = parseLlmFlags(v);
    const scope = nonEmpty('--scope', v.scope);
    const name = v.name === undefined ? undefined : nonEmpty('--name', v.name);

    const directory = path.resolve(cwd, positionals[0] ?? '.');
    let lintFindings: string | undefined;
    if (v['lint-findings'] !== undefined) {
        lintFindings = path.resolve(cwd, nonEmpty('--lint-findings', v['lint-findings']));
        if (!existsSync(lintFindings) || !statSync(lintFindings).isFile()) throw new TnilError(`lint findings file not found: ${lintFindings}`, 2);
    }
    const out = v.out === undefined ? undefined : path.resolve(cwd, nonEmpty('--out', v.out));
    let config: string | undefined;
    if (v.config !== undefined) {
        config = path.resolve(cwd, nonEmpty('--config', v.config));
        if (!existsSync(config) || !statSync(config).isDirectory()) throw new TnilError(`config directory not found: ${config}`, 2);
    }

    return {
        directory, top, minScore, port, host, llm, scope, historyMonths, name, config, out, lintFindings,
        noConfig: v['no-config'],
        preview: v.preview, noPreview: v['no-preview'], json: v.json, lint: v.lint,
        verbose: v.verbose, quiet: v.quiet, noColor: v['no-color'], help: v.help,
    };
}

/** True when the arguments parse and ask for the usage, so the caller can print it without loading the analysis. */
export function isHelpRequest(argv: string[]): boolean {
    try {
        return parseCheckArgs(argv, '/').help;
    } catch {
        return false;
    }
}

const MODEL_ID = /^[^/\s]+\/\S+$/;

function modelFlag(flag: string, s: string): string {
    const m = nonEmpty(flag, s);
    if (!MODEL_ID.test(m)) throw new TnilError(`${flag} must look like <provider>/<id>, got '${m}'`, 2);
    return m;
}

/** The LLM flags; only the ones given are set, so the .tnil and user config can fill in the rest. */
function parseLlmFlags(v: Record<string, any>): LlmFlags {
    const f: LlmFlags = {};
    if (v.llm) f.llm = true;
    if (v['no-llm']) f.llm = false;
    if (v.reference) f.reference = true;
    if (v['no-reference']) f.reference = false;
    if (v['ai-provider'] !== undefined) {
        if (!(PROVIDERS as readonly string[]).includes(v['ai-provider'])) throw new TnilError(`--ai-provider must be one of ${PROVIDERS.join(', ')}, got '${v['ai-provider']}'`, 2);
        f.provider = v['ai-provider'] as Provider;
    }
    if (v.model !== undefined) f.model = modelFlag('--model', v.model);
    for (const spec of (v['role-model'] ?? []) as string[]) {
        const eq = spec.indexOf('=');
        const role = spec.slice(0, eq).trim() as Role;
        if (eq < 0 || !(ROLES as readonly string[]).includes(role)) throw new TnilError(`--role-model must look like <role>=<provider>/<id> with a role of ${ROLES.join(', ')}, got '${spec}'`, 2);
        (f.roleModels ??= {})[role] = modelFlag('--role-model', spec.slice(eq + 1).trim());
    }
    const provider = f.provider ?? (f.model ? providerOf(f.model) : undefined);
    for (const [what, m] of [['--model', f.model], ...Object.entries(f.roleModels ?? {}).map(([r, m]) => [`--role-model ${r}`, m])] as [string, string | undefined][]) {
        if (m && provider && providerOf(m) !== provider) throw new TnilError(`${what} ${m} does not run on the ${provider} provider`, 2);
    }
    if (f.llm === false && (f.provider || f.model || f.roleModels)) throw new TnilError('--no-llm cannot be used with --ai-provider, --model or --role-model', 2);
    if (v['budget-usd'] !== undefined) f.budgetUsd = parseNumber('--budget-usd', v['budget-usd'], (x) => x > 0, 'a number above 0');
    if (v['max-parallel-subagents'] !== undefined) f.maxParallelSubagents = parseInteger('--max-parallel-subagents', v['max-parallel-subagents'], 1, Number.MAX_SAFE_INTEGER);
    return f;
}

function parseTop(s: string): number | 'all' {
    if (s === 'all') return 'all';
    if (!/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(Number(s))) throw new TnilError(`--top must be a positive integer or 'all', got '${s}'`, 2);
    return Number(s);
}

function parseNumber(flag: string, s: string, ok: (x: number) => boolean, what: string): number {
    const x = s.trim() === '' ? NaN : Number(s);
    if (!Number.isFinite(x) || !ok(x)) throw new TnilError(`${flag} must be ${what}, got '${s}'`, 2);
    return x;
}

function parseInteger(flag: string, s: string, min: number, max: number): number {
    const x = /^\d+$/.test(s) ? Number(s) : NaN;
    if (!Number.isSafeInteger(x) || x < min || x > max) {
        const range = max === Number.MAX_SAFE_INTEGER ? `an integer of ${min} or more` : `an integer from ${min} to ${max}`;
        throw new TnilError(`${flag} must be ${range}, got '${s}'`, 2);
    }
    return x;
}

function nonEmpty(flag: string, s: string): string {
    if (s.trim() === '') throw new TnilError(`${flag} must not be empty`, 2);
    return s;
}

/** Whether `CI` is set to something that means "running in CI": anything but unset, '', '0' or 'false'. */
export function ciIsSet(env: Record<string, string | undefined>): boolean {
    const ci = env.CI;
    if (ci === undefined) return false;
    const v = ci.trim().toLowerCase();
    return v !== '' && v !== '0' && v !== 'false';
}

/**
 * The preview decision, in this order: --preview forces it on; --no-preview and --json turn it off; it is off
 * when CI is set; otherwise it is on exactly when stdout is a terminal. `reason` is set when it is off for one of
 * the implicit reasons (CI, no terminal), which `check` reports on stderr.
 */
export function decidePreview(o: { preview: boolean; noPreview: boolean; json: boolean; env: Record<string, string | undefined>; isTTY: boolean }): { on: boolean; reason?: string } {
    if (o.preview) return { on: true };
    if (o.noPreview || o.json) return { on: false };
    if (ciIsSet(o.env)) return { on: false, reason: 'CI is set' };
    if (!o.isTTY) return { on: false, reason: 'stdout is not a terminal' };
    return { on: true };
}

/** Colour only for text output on a terminal, without --no-color and without NO_COLOR (any non-empty value). */
export function useColor(o: { noColor: boolean; json: boolean; env: Record<string, string | undefined>; isTTY: boolean }): boolean {
    return !o.noColor && !o.json && o.isTTY && !(o.env.NO_COLOR ?? '');
}

const SIGNAL_EXIT: Record<'SIGINT' | 'SIGTERM', number> = { SIGINT: 130, SIGTERM: 143 };

/**
 * Signal handling of one `check` run. During the analysis the first SIGINT or SIGTERM aborts the running tool
 * and the run ends with 128 + the signal number; while the preview serves, it stops the preview (exit 0).
 * A second signal exits at once.
 */
class Signals {
    readonly controller = new AbortController();
    received: 'SIGINT' | 'SIGTERM' | null = null;
    private stop: (() => void) | null = null;
    private readonly onInt = () => this.handle('SIGINT');
    private readonly onTerm = () => this.handle('SIGTERM');

    constructor() {
        process.on('SIGINT', this.onInt);
        process.on('SIGTERM', this.onTerm);
    }

    private handle(sig: 'SIGINT' | 'SIGTERM'): void {
        if (this.received) process.exit(SIGNAL_EXIT[sig]);
        this.received = sig;
        this.controller.abort(new TnilError(`interrupted by ${sig}`, 1));
        this.stop?.();
    }

    /** Resolves on the first signal, at once when one came already. */
    waitForStop(): Promise<void> {
        return new Promise((resolve) => {
            if (this.received) resolve();
            else this.stop = resolve;
        });
    }

    dispose(): void {
        process.off('SIGINT', this.onInt);
        process.off('SIGTERM', this.onTerm);
    }
}

export async function check(argv: string[], io: Io, deps: CheckDeps): Promise<number> {
    const err = (line: string) => { io.stderr.write(`${line}\n`); };

    let o: CheckOptions;
    try {
        o = parseCheckArgs(argv, io.cwd);
    } catch (e) {
        if (!(e instanceof TnilError)) throw e;
        err(`tnil check: ${e.message}`);
        io.stderr.write(`\n${CHECK_USAGE}`);
        return 2;
    }
    if (o.help) {
        io.stdout.write(CHECK_USAGE);
        return 0;
    }
    if (!existsSync(o.directory) || !statSync(o.directory).isDirectory()) {
        err(`tnil check: directory not found: ${o.directory}`);
        return 2;
    }

    const isTTY = io.stdout.isTTY === true;
    const preview = decidePreview({ ...o, env: io.env, isTTY });
    const color = useColor({ ...o, env: io.env, isTTY });
    const progress = !o.quiet || o.verbose;
    if (!preview.on && preview.reason && !o.quiet) err(`tnil: no preview because ${preview.reason}; pass --preview to start it`);

    const signals = new Signals();
    let server: Preview | null = null;
    try {
        const analysis = await deps.runAnalysis({
            directory: o.directory,
            name: o.name,
            config: o.config,
            noConfig: o.noConfig,
            workDir: o.out,
            viewer: preview.on,
            lint: o.lint,
            lintFindings: o.lintFindings,
            llm: o.llm,
            scope: o.scope,
            historyMonths: o.historyMonths,
            verbose: o.verbose,
            log: progress ? err : () => {},
            signal: signals.controller.signal,
            ...(io.confirm ? { confirm: io.confirm } : {}),
        });
        if (signals.received) return SIGNAL_EXIT[signals.received];

        const selection = deps.select(analysis.recommendations, { top: o.top, minScore: o.minScore, scope: analysis.target.scope });

        if (preview.on) {
            if (!analysis.viewerDir) throw new TnilError('the analysis built no viewer, so there is nothing to preview', 1);
            server = await deps.startPreview({ dir: analysis.viewerDir, host: o.host, port: o.port });
            if (signals.received) return SIGNAL_EXIT[signals.received];
        }

        const options: CheckReport['options'] = {
            top: o.top, minScore: o.minScore, lint: o.lint || o.lintFindings !== undefined, llm: analysis.llm !== null, reference: !!analysis.llm?.reference,
            aiProvider: analysis.llm?.provider ?? null, historyMonths: o.historyMonths,
        };
        const report = deps.buildReport(analysis, selection, options, server ? server.url : null);
        io.stdout.write(o.json ? deps.renderJson(report) : deps.renderText(report, { color, cwd: io.cwd }));

        if (server) {
            const first = selection.shown[0];
            err(`tnil: graph view at ${server.url}${first ? first.graphHash : ''} (Ctrl-C to stop)`);
            await signals.waitForStop();
        }
        return 0;
    } catch (e) {
        if (signals.received && !server) return SIGNAL_EXIT[signals.received];
        if (e instanceof TnilError) {
            err(`tnil: ${e.message}`);
            return e.exitCode;
        }
        err(`tnil: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        return 1;
    } finally {
        if (server) await server.close();
        signals.dispose();
    }
}
