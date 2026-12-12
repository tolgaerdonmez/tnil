/**
 * The `.tnil/` config directory as arch-agent reads it (general reference: apps/depgraph/README.md, ".tnil configuration").
 *
 * Files, per file: explicit flag (--ignore, --registry) > `--config <dir>` > `<repo>/.tnil/` > today's default
 * (analysis/ignore/<repo>.yml, analysis/rules/<repo>.yml, the modules file depgraph used). `--no-config` skips the
 * directory. Options: the `agent:` section of config.yml supplies the defaults of --scope, --candidates, --pairs,
 * --free-reads and --budget-usd; an explicit flag wins. Directory lookup, file resolution and config.yml validation
 * are depgraph's (src/config.ts), so the three apps agree.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { findConfigDir, loadConfig, resolveFile, type AgentConfig } from '../../depgraph/src/config.ts';
import { DOSSIER_DEFAULTS } from './dossier.ts';

/** Built-in defaults of the options `agent:` can set (strings, as parseArgs gives flags). */
export const AGENT_DEFAULTS = {
    scope: 'server', candidates: String(DOSSIER_DEFAULTS.files), pairs: String(DOSSIER_DEFAULTS.pairs),
    'free-reads': String(DOSSIER_DEFAULTS.freeReads), 'budget-usd': '1',
} as const;
export type AgentOption = keyof typeof AGENT_DEFAULTS;
const AGENT_KEY: Record<AgentOption, keyof AgentConfig> = { scope: 'scope', candidates: 'candidates', pairs: 'pairs', 'free-reads': 'freeReads', 'budget-usd': 'budgetUsd' };

export interface TnilFlags {
    config?: string; noConfig?: boolean;
    ignore?: string; registry?: string;
    /** The options of AGENT_DEFAULTS as given on the command line (undefined: not given). */
    options: Partial<Record<AgentOption, string>>;
}

export interface TnilResolved {
    /** Absolute config directory, or null (none found, or --no-config). */
    dir: string | null;
    /** Files for Analysis / the registry: undefined keeps today's default. An explicit flag passes through unchanged. */
    ignoreFile?: string; registryFile?: string; modulesFile?: string;
    /** Every AGENT_DEFAULTS option, resolved flag > config > built-in. */
    options: Record<AgentOption, string>;
    /** What the directory changed, for run.json; null without a config directory. */
    echo: { dir: string; file: string | null; files: Record<string, string>; options: Record<string, 'flag' | 'config'>; overrides: string[] } | null;
}

/** The checkout depgraph analysed: --repo, else graph.json's repo.root (what Analysis uses). */
export function repoRootOf(graphDir: string, repoFlag?: string): string {
    if (repoFlag) return path.resolve(repoFlag);
    return path.resolve(JSON.parse(readFileSync(path.join(graphDir, 'graph.json'), 'utf8')).repo.root);
}

/** Resolves files and option defaults; throws depgraph's ConfigError on a bad directory or config.yml. */
export function resolveTnil(repoRoot: string | null, flags: TnilFlags): TnilResolved {
    const dir = repoRoot === null && flags.config === undefined ? null : findConfigDir(repoRoot ?? '.', flags.config, flags.noConfig);
    const dirOrigin = flags.config !== undefined ? 'config-dir' : 'repo';
    const { config, source, overrides } = loadConfig(dir, dirOrigin);
    const fromDir = (kind: 'ignore' | 'registry' | 'modules', flag?: string) => flag ?? resolveFile(kind, { dir, dirOrigin })?.path;
    const options = {} as Record<AgentOption, string>;
    const optionSource: Record<string, 'flag' | 'config'> = {};
    for (const k of Object.keys(AGENT_DEFAULTS) as AgentOption[]) {
        const fromConfig = config.agent[AGENT_KEY[k]];
        if (flags.options[k] !== undefined) {
            options[k] = flags.options[k]!;
            if (fromConfig !== undefined) optionSource[k] = 'flag';
        } else if (fromConfig !== undefined) {
            options[k] = String(fromConfig);
            optionSource[k] = 'config';
        } else options[k] = AGENT_DEFAULTS[k];
    }
    const out: TnilResolved = {
        dir, options,
        ignoreFile: fromDir('ignore', flags.ignore), registryFile: fromDir('registry', flags.registry), modulesFile: fromDir('modules'),
        echo: null,
    };
    if (dir !== null) {
        const rel = (p: string) => (repoRoot && !path.relative(repoRoot, p).startsWith('..') ? path.relative(repoRoot, p).split(path.sep).join('/') : p);
        const files: Record<string, string> = {};
        for (const [kind, p, flag] of [['ignore', out.ignoreFile, flags.ignore], ['registry', out.registryFile, flags.registry], ['modules', out.modulesFile, undefined]] as const) {
            if (p !== undefined && flag === undefined) files[kind] = rel(p);
        }
        out.echo = { dir: rel(dir), file: source ? rel(source.path) : null, files, options: optionSource, overrides: overrides.filter((k) => k.startsWith('agent.')) };
    }
    return out;
}
