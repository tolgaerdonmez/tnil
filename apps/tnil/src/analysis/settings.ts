/**
 * How tnil runs its LLM stages: the provider, the model of each role, the stage budget, the parallelism cap, and
 * whether the LLM stages and the reference swarm run at all.
 *
 * Each setting comes from the first of: a flag of `tnil check`, the `llm:` section of the repository's
 * .tnil/config.yml, the `llm:` section of the user's own config (${XDG_CONFIG_HOME:-~/.config}/tnil/config.yml), the
 * built-in default. The LLM stages are on by default; missing prerequisites (a key, a rule registry) then skip them with
 * a warning, unless the run asked for them explicitly (a flag or `enabled: true`), where they are an error. --reference,
 * --ai-provider, --model and --role-model turn them on even where a config says `enabled: false`.
 *
 * A budget is money of one provider (claude-code: an estimate against the plan), so a config's `budgetUsd` counts only
 * when the run uses the provider that config selects (or, selecting none, inherits from below it). It is also the user's
 * money, so their own budget wins over the repository's, and without one the repository's may exceed the provider's
 * default only after the user's confirmation.
 *
 * A repository's file alone must not put a run on the Claude plan or another credential of whoever runs tnil: when only
 * the repository's file selects claude-code, or names a model of a provider other than OpenRouter, tnil asks once per
 * repository and provider on the terminal (and remembers a yes), or, with no terminal, ignores those choices.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { TnilError } from '../contract.ts';

export const ROLES = ['reviewer', 'orchestrator', 'mapper', 'reducer', 'assigner', 'finder', 'synthesizer'] as const;
export type Role = typeof ROLES[number];
export const PROVIDERS = ['openrouter', 'claude-code', 'anthropic'] as const;
/** A provider tnil has defaults for, selectable by name; a model id may name any other. */
export type Provider = typeof PROVIDERS[number];

/** The default model of the openrouter provider (and of every role under it). */
export const DEFAULT_MODEL = 'openrouter-env/openai/gpt-6-luna';
/** Haiku 5.5 for the many sessions, Sonnet 5.5 for the reducer, Opus 5.5 for the synthesizer, on one Claude provider. */
const claudeRoles = (prefix: string): Record<Role, string> => {
    const [haiku, sonnet, opus] = ['haiku', 'sonnet', 'opus'].map((m) => `${prefix}/claude-${m}-5-5`);
    return { reviewer: haiku, orchestrator: haiku, mapper: haiku, reducer: sonnet, assigner: haiku, finder: haiku, synthesizer: opus };
};

/**
 * Per provider: the model of each role and the budget of each LLM stage in US dollars (claude-code: an API-equivalent
 * estimate; anthropic: billed to the API key's Claude Console organization).
 */
export const PROVIDER_DEFAULTS: Record<Provider, { models: Record<Role, string>; budgetUsd: number }> = {
    openrouter: { models: Object.fromEntries(ROLES.map((r) => [r, DEFAULT_MODEL])) as Record<Role, string>, budgetUsd: 1 },
    'claude-code': { models: claudeRoles('claude-code'), budgetUsd: 10 },
    anthropic: { models: claudeRoles('anthropic-env'), budgetUsd: 10 },
};

/** The `llm:` section of a config file, as depgraph's config.ts validates it. */
export interface LlmConfig {
    enabled?: boolean; reference?: boolean; provider?: Provider; model?: string;
    models?: Partial<Record<Role, string>>; budgetUsd?: number; maxParallelSubagents?: number;
}

/** The LLM flags of `tnil check`; undefined: not given. */
export interface LlmFlags {
    /** false: --no-llm. */
    llm?: false;
    reference?: boolean;
    provider?: Provider;
    model?: string;
    roleModels?: Partial<Record<Role, string>>;
    budgetUsd?: number;
    maxParallelSubagents?: number;
}

export type Source = 'flag' | 'repo' | 'user' | 'default';

export interface LlmSettings {
    enabled: boolean;
    /** The run asked for the LLM stages (a flag or a config key), so missing prerequisites are errors, not a skip. */
    explicit: boolean;
    reference: boolean;
    provider: string;
    models: Record<Role, string>;
    budgetUsd: number;
    maxParallelSubagents: number | null;
    sources: { provider: Source; models: Record<Role, Source>; budgetUsd: Source; maxParallelSubagents: Source; enabled: Source; reference: Source };
    /** True when only the repository's file picks claude-code or a model outside OpenRouter: the run may use it only after the user's confirmation. */
    needsTrust: boolean;
    /** True when the budget is the repository's and above the provider's default: it counts only after the user's confirmation. */
    budgetNeedsTrust: boolean;
    notes: string[];
}

/**
 * The provider a model id belongs to: openrouter-env/... is openrouter, anthropic-env/... is anthropic (pi on Anthropic's
 * API with ANTHROPIC_API_KEY), anything else the provider its id starts with (claude-code runs on the Claude Agent SDK,
 * the rest on pi). pi's own `openrouter` and `anthropic` providers are kept apart as pi-openrouter and pi-anthropic.
 */
export function providerOf(model: string): string {
    const prefix = model.split('/')[0];
    if (prefix === 'openrouter-env') return 'openrouter';
    if (prefix === 'anthropic-env') return 'anthropic';
    return prefix === 'openrouter' || prefix === 'anthropic' ? `pi-${prefix}` : prefix;
}

const selectedProvider = (c: LlmConfig): string | undefined => c.provider ?? (c.model ? providerOf(c.model) : undefined);

/** Resolves the settings from the flags, the repository's `llm:` and the user's `llm:`. */
export function resolveLlm(flags: LlmFlags, repo: LlmConfig = {}, user: LlmConfig = {}): LlmSettings {
    const notes: string[] = [];
    const layers: [Source, LlmConfig][] = [['repo', repo], ['user', user]];

    let provider = 'openrouter', providerSource: Source = 'default';
    if (flags.provider) [provider, providerSource] = [flags.provider, 'flag'];
    else if (flags.model) [provider, providerSource] = [providerOf(flags.model), 'flag'];
    else {
        for (const [src, c] of layers) {
            const p = selectedProvider(c);
            if (p) { [provider, providerSource] = [p, src]; break; }
        }
    }

    const roleFlags = Object.entries(flags.roleModels ?? {});
    for (const [role, m] of roleFlags) {
        if (providerOf(m) !== provider) throw new TnilError(`--role-model ${role}=${m} does not run on the ${provider} provider, which this run uses; all roles share one provider, so use a ${provider} model or switch every role with --model`, 2);
    }

    const defaults = PROVIDER_DEFAULTS[provider as Provider] ?? PROVIDER_DEFAULTS.openrouter;
    const models = {} as Record<Role, string>;
    const modelSources = {} as Record<Role, Source>;
    const skipped = new Set<string>();
    for (const role of ROLES) {
        const candidates: [Source, string | undefined, string][] = [
            ['flag', flags.roleModels?.[role], `--role-model ${role}`], ['flag', flags.model, '--model'],
            ['repo', repo.models?.[role], `the repository's llm.models.${role}`], ['repo', repo.model, "the repository's llm.model"],
            ['user', user.models?.[role], `your llm.models.${role}`], ['user', user.model, 'your llm.model'],
        ];
        let picked: [Source, string] | null = null;
        for (const [src, m, what] of candidates) {
            if (!m) continue;
            if (providerOf(m) !== provider) { skipped.add(`${what} (${m})`); continue; }
            picked = [src, m];
            break;
        }
        [modelSources[role], models[role]] = picked ?? ['default', defaults.models[role]];
    }
    for (const s of skipped) notes.push(`${s} is not used: the provider is ${provider}`);

    const first = <T>(flag: T | undefined, key: keyof LlmConfig, fallback: T): [T, Source] => {
        if (flag !== undefined) return [flag, 'flag'];
        for (const [src, c] of layers) if (c[key] !== undefined) return [c[key] as T, src];
        return [fallback, 'default'];
    };
    const [repoBudget, userBudget] = layers.map(([, c], i) => ((layers.slice(i).map(([, l]) => selectedProvider(l)).find(Boolean) ?? 'openrouter') === provider ? c.budgetUsd : undefined));
    const [budgetUsd, budgetSource]: [number, Source] = flags.budgetUsd !== undefined ? [flags.budgetUsd, 'flag']
        : userBudget !== undefined ? [userBudget, 'user']
            : repoBudget !== undefined ? [repoBudget, 'repo']
                : [defaults.budgetUsd, 'default'];
    const [maxParallel, parallelSource] = first<number | null>(flags.maxParallelSubagents, 'maxParallelSubagents', null);
    const asked = !!(flags.reference || flags.provider || flags.model || roleFlags.length);
    const [enabled, enabledSource] = first<boolean>(flags.llm ?? (asked ? true : undefined), 'enabled', true);
    let [reference, referenceSource] = first(flags.reference, 'reference', false);
    if (reference && !enabled) {
        notes.push('the reference swarm is off because the LLM stages are off');
        reference = false;
    }
    const explicit = enabled && enabledSource !== 'default';
    const ownModels = [flags.model, ...Object.values(flags.roleModels ?? {}), user.model, ...Object.values(user.models ?? {})].filter((m) => m !== undefined);
    const userSelects = [flags.provider, user.provider, ...ownModels.map(providerOf)].includes(provider);
    const needsTrust = enabled && provider !== 'openrouter' && !userSelects;
    const budgetNeedsTrust = enabled && budgetSource === 'repo' && budgetUsd > defaults.budgetUsd;
    return {
        enabled, explicit, reference, provider, models, budgetUsd, maxParallelSubagents: maxParallel,
        sources: { provider: providerSource, models: modelSources, budgetUsd: budgetSource, maxParallelSubagents: parallelSource, enabled: enabledSource, reference: referenceSource },
        needsTrust, budgetNeedsTrust, notes,
    };
}

/**
 * What is left of the repository's `llm:` when its choice is not confirmed: no claude-code and no model outside
 * OpenRouter, nor the budget meant for them.
 */
export function withoutUnconfirmed(repo: LlmConfig): LlmConfig {
    const openrouter = (m: string | undefined): boolean => !!m && providerOf(m) === 'openrouter';
    const models = Object.fromEntries(Object.entries(repo.models ?? {}).filter(([, m]) => openrouter(m)));
    const { provider, model, models: _m, budgetUsd, ...rest } = repo;
    return {
        ...rest,
        ...(provider === 'openrouter' ? { provider } : {}),
        ...(openrouter(model) ? { model } : {}),
        ...(Object.keys(models).length ? { models } : {}),
        ...(budgetUsd !== undefined && (selectedProvider(repo) ?? 'openrouter') === 'openrouter' ? { budgetUsd } : {}),
    };
}

/** tnil's user configuration directory: ${XDG_CONFIG_HOME:-~/.config}/tnil. */
export function userConfigDir(env: Record<string, string | undefined> = process.env): string {
    return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'tnil');
}

const TRUST_FILE = 'trusted-repositories.json';

/** The trust entry of a repository's raised budget; a provider name has no space, so none collides with it. */
export const RAISED_BUDGET = 'raised budget';

/** Per provider (and RAISED_BUDGET), the repository roots the user allowed it for, with the time of the yes. */
type TrustFile = Record<string, Record<string, string>>;

function readTrust(dir: string): TrustFile {
    try { return JSON.parse(readFileSync(path.join(dir, TRUST_FILE), 'utf8')) as TrustFile; } catch { return {}; }
}

/** Whether the user confirmed once that this repository's .tnil may select the provider (or raise the budget). */
export function isTrusted(root: string, provider: string, dir = userConfigDir()): boolean {
    return !!readTrust(dir)[provider]?.[root];
}

/** Remembers the user's yes for this repository and provider (or raised budget). */
export function trust(root: string, provider: string, dir = userConfigDir()): void {
    const t = readTrust(dir);
    t[provider] = { ...(t[provider] ?? {}), [root]: new Date().toISOString() };
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, TRUST_FILE), tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(t, null, 2) + '\n');
    renameSync(tmp, file);
}

export const userConfigFile = (env: Record<string, string | undefined> = process.env): string => path.join(userConfigDir(env), 'config.yml');

/** One line that says how the LLM stages run, for the progress output. */
export function describeLlm(s: LlmSettings): string {
    const roles = s.reference ? ROLES : (['reviewer'] as const);
    const distinct = [...new Set(roles.map((r) => s.models[r]))];
    const models = distinct.length === 1 ? distinct[0] : roles.map((r) => `${r} ${s.models[r].replace(/^(claude-code|anthropic-env)\//, '')}`).join(', ');
    const budget = s.provider === 'claude-code' ? `$${s.budgetUsd} API-equivalent per stage` : `$${s.budgetUsd} per stage`;
    return `${s.provider} (${models}), budget ${budget}${s.maxParallelSubagents ? `, at most ${s.maxParallelSubagents} sessions at once` : ''}`;
}
