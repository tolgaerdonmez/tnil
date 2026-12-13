import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { initConfigYaml, loadLlmFile } from '../../depgraph/src/config.ts';
import { describeLlm, isTrusted, PROVIDER_DEFAULTS, providerOf, resolveLlm, ROLES, trust, withoutUnconfirmed, type LlmConfig } from '../src/analysis/settings.ts';
import { TnilError } from '../src/contract.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'tnil-settings-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const LUNA = 'openrouter-env/openai/gpt-6-luna';
const H = 'claude-code/claude-haiku-5-5', S = 'claude-code/claude-sonnet-5-5', O = 'claude-code/claude-opus-5-5';

test('defaults: LLM stages on, GPT-6 Luna on OpenRouter for every role, $1 per stage, no cap, no swarm', () => {
    const s = resolveLlm({});
    assert.equal(s.enabled, true);
    assert.equal(s.explicit, false);
    assert.equal(s.reference, false);
    assert.equal(s.provider, 'openrouter');
    assert.deepEqual(Object.values(s.models), ROLES.map(() => LUNA));
    assert.equal(s.budgetUsd, 1);
    assert.equal(s.maxParallelSubagents, null);
    assert.equal(s.needsTrust, false);
});

test('claude-code: Haiku for reviewers, mappers, finder, orchestrator and assigners; Sonnet reducer; Opus synthesizer', () => {
    const s = resolveLlm({ provider: 'claude-code' });
    assert.deepEqual(s.models, { reviewer: H, orchestrator: H, mapper: H, reducer: S, assigner: H, finder: H, synthesizer: O });
    assert.equal(s.budgetUsd, PROVIDER_DEFAULTS['claude-code'].budgetUsd);
    assert.equal(s.explicit, true, 'a provider flag asks for the LLM stages');
    assert.equal(s.needsTrust, false, 'a flag is the user\'s own choice');
});

test('precedence: flag > repository > user > default, key by key; for the budget yours wins over the repository\'s', () => {
    const repo = { budgetUsd: 3, maxParallelSubagents: 4, models: { reducer: 'openrouter-env/openai/gpt-6-sol' } };
    const user = { budgetUsd: 5, maxParallelSubagents: 2, reference: true, model: 'openrouter-env/anthropic/claude-haiku-5.5' };
    const s = resolveLlm({ maxParallelSubagents: 1 }, repo, user);
    assert.equal(s.budgetUsd, 5);
    assert.equal(s.sources.budgetUsd, 'user');
    assert.equal(s.maxParallelSubagents, 1);
    assert.equal(s.reference, true);
    assert.equal(s.sources.reference, 'user');
    assert.equal(s.models.reducer, 'openrouter-env/openai/gpt-6-sol');
    assert.equal(s.models.reviewer, 'openrouter-env/anthropic/claude-haiku-5.5');
    assert.equal(s.sources.models.reviewer, 'user');
    const f = resolveLlm({ model: LUNA, roleModels: { synthesizer: 'openrouter-env/openai/gpt-6-sol' } }, repo, user);
    assert.equal(f.models.reducer, LUNA, '--model wins over the repository\'s role model');
    assert.equal(f.models.synthesizer, 'openrouter-env/openai/gpt-6-sol', '--role-model wins over --model');
});

test('models of another provider than the chosen one are left out, with a note', () => {
    const s = resolveLlm({ provider: 'openrouter' }, { models: { synthesizer: O } });
    assert.equal(s.models.synthesizer, LUNA);
    assert.deepEqual(s.notes, ["the repository's llm.models.synthesizer (claude-code/claude-opus-5-5) is not used: the provider is openrouter"]);
    // A model alone picks its provider.
    assert.equal(resolveLlm({}, { model: S }).provider, 'claude-code');
    assert.equal(resolveLlm({ model: S }).models.synthesizer, S);
});

test('--no-llm and llm.enabled: false turn the stages off, and the swarm with them', () => {
    assert.equal(resolveLlm({ llm: false }).enabled, false);
    const s = resolveLlm({}, { enabled: false, reference: true });
    assert.equal(s.enabled, false);
    assert.equal(s.reference, false);
    assert.equal(resolveLlm({}, { enabled: true }).explicit, true);
    assert.equal(resolveLlm({ reference: true }).explicit, true);
    assert.equal(resolveLlm({}, { reference: true }).explicit, false);
});

test("only the repository's file selecting claude-code needs the user's confirmation", () => {
    assert.equal(resolveLlm({}, { provider: 'claude-code' }).needsTrust, true);
    assert.equal(resolveLlm({}, { model: O }).needsTrust, true);
    assert.equal(resolveLlm({}, { provider: 'claude-code' }, { provider: 'claude-code' }).needsTrust, false, 'your own config selects it too');
    assert.equal(resolveLlm({}, { provider: 'claude-code' }, { model: H }).needsTrust, false);
    assert.equal(resolveLlm({}, { provider: 'claude-code' }, { models: { synthesizer: O } }).needsTrust, false, 'one role in your own config');
    assert.equal(resolveLlm({ roleModels: { synthesizer: O } }, { provider: 'claude-code' }).needsTrust, false, 'one role by flag');
    assert.equal(resolveLlm({}, { provider: 'claude-code' }, { models: { synthesizer: LUNA } }).needsTrust, true);
    assert.equal(resolveLlm({ provider: 'claude-code' }, { provider: 'claude-code' }).needsTrust, false, 'the flag selects it');
    assert.equal(resolveLlm({ provider: 'openrouter' }, { provider: 'claude-code' }).needsTrust, false, 'the flag overrides it');
    assert.equal(resolveLlm({ llm: false }, { provider: 'claude-code' }).needsTrust, false, 'no LLM stage, nothing to confirm');
    assert.equal(resolveLlm({}, {}, { provider: 'claude-code' }).needsTrust, false, 'your own config alone');
});

test("without the confirmation the repository's claude-code choices are dropped, its other keys kept", () => {
    const repo = { provider: 'claude-code' as const, model: S, models: { synthesizer: O, reducer: 'openrouter-env/openai/gpt-6-sol' }, budgetUsd: 2, reference: true };
    assert.deepEqual(withoutUnconfirmed(repo), { reference: true, models: { reducer: 'openrouter-env/openai/gpt-6-sol' } });
    const s = resolveLlm({}, withoutUnconfirmed(repo));
    assert.equal(s.provider, 'openrouter');
    assert.equal(s.needsTrust, false);
    assert.equal(s.models.reducer, 'openrouter-env/openai/gpt-6-sol');
    assert.equal(s.budgetUsd, 1, "the budget written for claude-code is not spent on OpenRouter");
});

test('--reference, --ai-provider, --model and --role-model turn the stages on despite enabled: false', () => {
    for (const flags of [{ reference: true }, { provider: 'openrouter' as const }, { model: LUNA }, { roleModels: { reviewer: LUNA } }]) {
        for (const [repo, user] of [[{ enabled: false }, {}], [{}, { enabled: false }]]) {
            const s = resolveLlm(flags, repo, user);
            assert.deepEqual([s.enabled, s.explicit], [true, true], JSON.stringify(flags));
        }
    }
    for (const flags of [{ reference: false }, { budgetUsd: 2 }]) assert.equal(resolveLlm(flags, { enabled: false }).enabled, false);
});

test('a --role-model of another provider than the one in use is a usage error', () => {
    const usage = (provider: string) => (e: unknown) => e instanceof TnilError && e.exitCode === 2 && e.message.includes(`does not run on the ${provider} provider`);
    assert.throws(() => resolveLlm({ roleModels: { reviewer: LUNA } }, { provider: 'claude-code' }), usage('claude-code'));
    assert.throws(() => resolveLlm({ roleModels: { synthesizer: O } }), usage('openrouter'));
    assert.throws(() => resolveLlm({ roleModels: { synthesizer: O } }, {}, { provider: 'openrouter' }), usage('openrouter'));
    assert.equal(resolveLlm({ roleModels: { synthesizer: O } }, { provider: 'claude-code' }).models.synthesizer, O);
});

test("a config's budget counts only for the provider that config selects", () => {
    const claude = { provider: 'claude-code' as const, budgetUsd: 10 };
    assert.equal(resolveLlm({}, claude).budgetUsd, 10);
    assert.equal(resolveLlm({ provider: 'openrouter' }, claude).budgetUsd, 1);
    assert.equal(resolveLlm({ model: LUNA }, {}, claude).budgetUsd, 1);
    assert.equal(resolveLlm({ provider: 'claude-code' }, { provider: 'openrouter', budgetUsd: 3 }).budgetUsd, 10);
    assert.equal(resolveLlm({ provider: 'openrouter' }, claude, { provider: 'openrouter', budgetUsd: 2 }).budgetUsd, 2, 'a budget set for it');
    assert.equal(resolveLlm({}, { budgetUsd: 4 }, { provider: 'claude-code' }).budgetUsd, 4, 'a file that selects no provider takes the one below it');
    assert.equal(resolveLlm({ provider: 'claude-code' }, { budgetUsd: 4 }).budgetUsd, 10);
    assert.equal(resolveLlm({ provider: 'openrouter', budgetUsd: 7 }, claude).budgetUsd, 7, 'a flag always counts');
});

test("every key of the generated config template's llm: section takes effect", () => {
    const lines = initConfigYaml().split('\n');
    const from = lines.indexOf('# llm:');
    const section = lines.slice(from).filter((l) => l.startsWith('# ')).map((l) => l.slice(2));
    const file = path.join(tmp, 'template.yml');
    writeFileSync(file, ['version: 1', ...section, ''].join('\n'));
    const llm = loadLlmFile(file) as LlmConfig;
    assert.equal(llm.provider, 'openrouter');
    assert.deepEqual(resolveLlm({}, llm).notes, []);
});

test("your own budget wins; a repository budget above the default needs your confirmation only without one", () => {
    const repo = { model: 'openrouter-env/openai/gpt-6-sol', budgetUsd: 500 };
    const alone = resolveLlm({}, repo);
    assert.deepEqual([alone.budgetUsd, alone.budgetNeedsTrust, alone.needsTrust], [500, true, false]);
    for (const [flags, user, budget] of [[{}, { budgetUsd: 1 }, 1], [{}, { budgetUsd: 900 }, 900], [{ budgetUsd: 3 }, {}, 3], [{ budgetUsd: 3 }, { budgetUsd: 1 }, 3]] as const) {
        const s = resolveLlm(flags, repo, user);
        assert.deepEqual([s.budgetUsd, s.budgetNeedsTrust, s.models.reviewer], [budget, false, repo.model]);
    }
    assert.equal(resolveLlm({}, repo, { provider: 'claude-code', budgetUsd: 20 }).budgetNeedsTrust, true, 'your claude-code budget is not one for OpenRouter');
    assert.equal(resolveLlm({}, { budgetUsd: 1 }).budgetNeedsTrust, false);
    assert.equal(resolveLlm({}, { budgetUsd: 0.5 }).budgetNeedsTrust, false);
    assert.equal(resolveLlm({}, {}, { budgetUsd: 50 }).budgetNeedsTrust, false);
    assert.equal(resolveLlm({ llm: false }, repo).budgetNeedsTrust, false);
    assert.equal(resolveLlm({ provider: 'claude-code' }, { provider: 'claude-code', budgetUsd: 10 }).budgetNeedsTrust, false);
    assert.equal(resolveLlm({ provider: 'claude-code' }, { provider: 'claude-code', budgetUsd: 11 }).budgetNeedsTrust, true);
});

const API = 'anthropic-env/claude-opus-5-5';

test('openrouter-env/ is openrouter, anthropic-env/ is anthropic; every other model is its own provider and reported as such', () => {
    assert.deepEqual([LUNA, O, API, 'openrouter/openai/gpt-6-luna', 'anthropic/claude-haiku-5-5', 'google/gemini'].map(providerOf), ['openrouter', 'claude-code', 'anthropic', 'pi-openrouter', 'pi-anthropic', 'google']);
    const s = resolveLlm({ model: API });
    assert.equal(s.provider, 'anthropic');
    assert.equal(s.budgetUsd, 10);
    assert.equal(describeLlm(s), 'anthropic (anthropic-env/claude-opus-5-5), budget $10 per stage');
    const other = resolveLlm({ model: 'google/gemini' });
    assert.deepEqual([other.provider, other.budgetUsd], ['google', 1], "a provider without defaults takes openrouter's budget");
    const openrouter = resolveLlm({ provider: 'openrouter' }, { model: API, models: { reviewer: 'openrouter/x/y' } });
    assert.deepEqual(Object.values(openrouter.models), ROLES.map(() => LUNA));
    assert.equal(openrouter.needsTrust, false);
    assert.equal(openrouter.notes.length, 2);
});

test("a model outside OpenRouter that only the repository's file names needs the user's confirmation", () => {
    assert.equal(resolveLlm({}, { model: API }).needsTrust, true);
    assert.equal(resolveLlm({}, { model: 'openrouter/openai/gpt-6-luna' }).needsTrust, true);
    assert.equal(resolveLlm({}, { models: { reviewer: API } }, { model: 'anthropic-env/claude-haiku-5-5' }).needsTrust, false, 'your own config selects the provider');
    assert.equal(resolveLlm({}, { model: API }, { models: { reviewer: 'anthropic-env/claude-haiku-5-5' } }).needsTrust, false, 'one role in your own config');
    const flagged = resolveLlm({ roleModels: { reviewer: 'anthropic-env/claude-haiku-5-5' } }, { model: API });
    assert.deepEqual([flagged.needsTrust, flagged.models.reviewer, flagged.models.mapper], [false, 'anthropic-env/claude-haiku-5-5', API], 'one role by flag');
    assert.equal(resolveLlm({}, { model: API }, { model: 'google/gemini' }).needsTrust, true, 'you selected another provider');
    assert.equal(resolveLlm({}, { model: API }, { model: API }).needsTrust, false, 'your own config names it');
    assert.equal(resolveLlm({}, { model: API }, { models: { reviewer: API } }).needsTrust, false);
    assert.equal(resolveLlm({ model: API }, { model: API }).needsTrust, false, 'the flag names it');
    assert.equal(resolveLlm({}, {}, { model: API }).needsTrust, false, 'your own config alone');
    assert.equal(resolveLlm({}, { models: { reviewer: API } }).needsTrust, false, 'not used on openrouter');
    assert.equal(resolveLlm({}, { model: 'openrouter-env/openai/gpt-6-sol' }).needsTrust, false);
    assert.equal(resolveLlm({ llm: false }, { model: API }).needsTrust, false);
});

test('without that confirmation the run falls back to the Luna default and its budget', () => {
    const s = resolveLlm({}, withoutUnconfirmed({ model: API, models: { mapper: 'google/gemini' }, budgetUsd: 500 }));
    assert.deepEqual([s.provider, s.budgetUsd, s.needsTrust], ['openrouter', 1, false]);
    assert.deepEqual(Object.values(s.models), ROLES.map(() => LUNA));
    assert.deepEqual(withoutUnconfirmed({ provider: 'openrouter', budgetUsd: 3, models: { reviewer: API } }), { provider: 'openrouter', budgetUsd: 3 });
});

test('the confirmation is remembered per repository root and provider', () => {
    const dir = path.join(tmp, 'config');
    assert.equal(isTrusted('/src/a', 'claude-code', dir), false);
    trust('/src/a', 'claude-code', dir);
    assert.equal(isTrusted('/src/a', 'claude-code', dir), true);
    assert.equal(isTrusted('/src/a', 'anthropic', dir), false);
    assert.equal(isTrusted('/src/b', 'claude-code', dir), false);
    trust('/src/b', 'anthropic', dir);
    assert.equal(isTrusted('/src/a', 'claude-code', dir), true);
    assert.equal(isTrusted('/src/b', 'anthropic', dir), true);
});

test('the progress line names the provider, the models in use and the budget', () => {
    assert.equal(describeLlm(resolveLlm({})), `openrouter (${LUNA}), budget $1 per stage`);
    assert.equal(describeLlm(resolveLlm({ provider: 'claude-code', reference: true, maxParallelSubagents: 4 })),
        'claude-code (reviewer claude-haiku-5-5, orchestrator claude-haiku-5-5, mapper claude-haiku-5-5, reducer claude-sonnet-5-5, assigner claude-haiku-5-5, finder claude-haiku-5-5, synthesizer claude-opus-5-5), budget $10 API-equivalent per stage, at most 4 sessions at once');
});

test('--ai-provider anthropic: pi on Anthropic\'s API, Haiku for the many sessions, Sonnet reducer, Opus synthesizer, $10 per stage', () => {
    assert.deepEqual(PROVIDER_DEFAULTS.anthropic.models, Object.fromEntries(Object.entries(PROVIDER_DEFAULTS['claude-code'].models).map(([r, m]) => [r, m.replace(/^claude-code\//, 'anthropic-env/')])));
    const s = resolveLlm({ provider: 'anthropic', reference: true });
    assert.deepEqual([s.provider, s.budgetUsd, s.models.reviewer, s.models.reducer, s.models.synthesizer], ['anthropic', 10, 'anthropic-env/claude-haiku-5-5', 'anthropic-env/claude-sonnet-5-5', 'anthropic-env/claude-opus-5-5']);
    assert.equal(describeLlm(s), 'anthropic (reviewer claude-haiku-5-5, orchestrator claude-haiku-5-5, mapper claude-haiku-5-5, reducer claude-sonnet-5-5, assigner claude-haiku-5-5, finder claude-haiku-5-5, synthesizer claude-opus-5-5), budget $10 per stage');
    // One role on another Anthropic model; a claude-code or OpenRouter model is another provider.
    assert.equal(resolveLlm({ provider: 'anthropic', roleModels: { synthesizer: 'anthropic-env/claude-sonnet-5-5' } }).models.synthesizer, 'anthropic-env/claude-sonnet-5-5');
    assert.throws(() => resolveLlm({ provider: 'anthropic', roleModels: { synthesizer: 'claude-code/claude-opus-5-5' } }), /does not run on the anthropic provider/);
    // A repository's file alone that selects it needs the user's yes; theirs or a flag does not.
    assert.equal(resolveLlm({}, { provider: 'anthropic' }).needsTrust, true);
    assert.equal(resolveLlm({}, { provider: 'anthropic' }, { provider: 'anthropic' }).needsTrust, false);
    assert.deepEqual(withoutUnconfirmed({ provider: 'anthropic', model: API, budgetUsd: 20 }), {});
});
