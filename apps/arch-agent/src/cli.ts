/**
 * arch-agent: architecture analysis of a repository on top of depgraph's static analysis (pi SDK, traced in Phoenix).
 *
 *   npm run arch-agent -- rules   --graph <depgraph out dir> [--scope server]          derive the rule registry once (LLM)
 *   npm run arch-agent -- analyze --graph <depgraph out dir> [--modules a,b] [--lint F]  check the stored rules and build each unit's dossier (no LLM), then review (LLM)
 *   npm run arch-agent -- eval    --run <run dir> [--run <run dir> ...]                 score runs against the golden sets (no LLM)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { context, trace } from '@opentelemetry/api';
import { Analysis } from './analysis.ts';
import { Coverage } from './coverage.ts';
import { buildDossier, dossierText, loadSignals } from './dossier.ts';
import { checkGolden, evaluate, loadGoldens } from './goldens.ts';
import { checkRule, defaultRegistryPath, loadRegistry, REPO_ROOT, toYaml } from './registry.ts';
import { costSummary, fixFirst, fixFirstKey, ownerModules, ruleFindings, writeReport } from './report.ts';
import { isReview, rank } from './rank.ts';
import { planUnits, prompt, restoreReview, runReview, type RestoredUnit } from './review.ts';
import { setRun, totals, type RunState } from './run-state.ts';
import { checkMeta, Journal } from './journal.ts';
import { APP, DEFAULT_MODEL, closeHarnesses, modelRuntime, newSession } from './session.ts';
import { lostRequests, replayJournal } from './harness/common.ts';
import archAgentExtension from './extension.ts';
import { openRouterConcurrency } from './openrouter.ts';
import { RULES_TOOLS } from './extension.ts';
import { initTracing } from './tracing.ts';
import { closeTrace, emit, phase, pipelineParent, rootContext, setTraceRunId, spanId } from './pipeline-trace.ts';
import { AGENT_DEFAULTS, repoRootOf, resolveTnil, type AgentOption, type TnilResolved } from './tnil.ts';
import { ConfigError } from '../../depgraph/src/config.ts';
import type { LintFinding } from './tools.ts';

const [command, ...argv] = process.argv.slice(2);
const { values: args } = parseArgs({
    args: argv,
    options: {
        graph: { type: 'string' }, repo: { type: 'string' }, ignore: { type: 'string' }, registry: { type: 'string' },
        lint: { type: 'string' }, scope: { type: 'string' }, modules: { type: 'string' },
        config: { type: 'string' }, 'no-config': { type: 'boolean', default: false },
        out: { type: 'string' }, 'run-id': { type: 'string' }, resume: { type: 'boolean', default: false },
        'budget-usd': { type: 'string' }, 'budget-tokens': { type: 'string', default: '40000000' },
        model: { type: 'string', default: DEFAULT_MODEL }, thinking: { type: 'string' },
        coverage: { type: 'string', default: '0.4' }, concurrency: { type: 'string', default: '6' }, 'max-parallel-subagents': { type: 'string' }, 'unit-lines': { type: 'string', default: '12000' },
        'no-review': { type: 'boolean', default: false }, write: { type: 'boolean', default: false },
        interface: { type: 'string', default: 'dossier' }, candidates: { type: 'string' }, pairs: { type: 'string' }, 'free-reads': { type: 'string' },
        'compact-at': { type: 'string', default: '0' }, 'keep-recent': { type: 'string', default: '12000' },
        run: { type: 'string', multiple: true }, goldens: { type: 'string' },
        phoenix: { type: 'string', default: process.env.PHOENIX_COLLECTOR_ENDPOINT ?? 'http://localhost:6006' },
        help: { type: 'boolean', default: false },
    },
});

const USAGE = `usage: npm run arch-agent -- <rules|analyze|eval> [options]

rules     derive the rule registry once: styles from the rubric, the repository's own rules (its architecture
          tests), rubric rules; each rule tested deterministically. Writes <out>/registry.yml for a person to review;
          --write also stores it as analysis/rules/<repo>.yml
analyze   check every stored registry rule over the whole scope and build a dossier per review unit from depgraph's
          signals (no LLM), then review: one reviewer per module (or slice of a large module) gives every candidate of
          its dossier a verdict with the lines, and records what it finds beyond the metrics
eval      score analyze runs against analysis/goldens/<repo>/ (recall, serious-item recall, non-problem hits, overlap)

  --graph DIR          depgraph output (graph.json, architecture.json)          rules, analyze
  --repo DIR           checkout depgraph analysed (default: graph.json repo.root)
  --config DIR         .tnil config directory (default <repo>/.tnil when it exists): ignore.yml, registry.yml,
                       modules.yml and the agent: section of config.yml, which sets the defaults of --scope,
                       --candidates, --pairs, --free-reads and --budget-usd; explicit flags win
  --no-config          read no config directory
  --ignore FILE        ignore file with the agent section (default <config>/ignore.yml, else analysis/ignore/<repo>.yml)
  --registry FILE      rule registry (default <config>/registry.yml, else analysis/rules/<repo>.yml)  rules --write, analyze
  --lint FILE          lint aggregator findings.json, for the lint_findings tool  analyze
  --scope PART         part to analyse: an entry name of the modules file, e.g. server or client (default server)
  --modules a,b        analyze only these modules (default all of the part)
  --interface NAME     how reviewers work: dossier (default; candidates from signals.json, a verdict each, 7 tools) or
                       tools (the earlier interface: 17 analysis tools, reading until the coverage target)
  --candidates N       dossier: most file candidates per unit (default 6)
  --pairs N            dossier: most module-pair candidates per module (default 3)
  --free-reads N       dossier: files a reviewer may read beyond its candidates (default 6)
  --coverage X         tools interface: weighted coverage target per unit (default 0.4)
  --concurrency N      reviewers at a time (default 6)
  --max-parallel-subagents N
                       cap on the sessions running at once, below --concurrency (default: no cap)
  --unit-lines N       largest unit in code lines before a module is split (default 12000)
  --no-review          analyze: deterministic checks and dossiers only
  --compact-at N       compact a session's context once it passes N tokens, with Jev deciding what to drop
                       (fast-jev-compaction-pi; needs TYPESAFE_API_KEY, else pi's summary on the same model); 0 = off (default)
  --keep-recent N      tokens of the newest context a compaction keeps untouched (default 12000)
  --model P/ID         model (default openrouter-env/openai/gpt-6-luna, needs OPENROUTER_API_KEY; claude-code/<model>
                       runs on the Claude Agent SDK with this machine's Claude Code login; anthropic-env/<model> on
                       Anthropic's API with ANTHROPIC_API_KEY)
  --thinking LEVEL     off..max (default: high for rules, medium for reviewers)
  --budget-usd N       stop when the LLM cost reaches N dollars (default 1; for claude-code an API-equivalent estimate)
  --budget-tokens N    stop when the run used N tokens (default 40000000)
  --out DIR            output directory (default out/<repo>/<run id>)
  --run-id ID          run id (default <command>-<timestamp>)
  --resume             analyze: continue the interrupted run in --out from its journal (journal.jsonl): units the
                       reviewers finished keep their findings and verdicts, the LLM spend so far counts against
                       --budget-usd, and only the other units are reviewed
  --run DIR            eval: a run directory (repeat for several runs)
  --goldens DIR        eval: golden directory (default analysis/goldens/<repo>)
  --phoenix URL        Phoenix collector (default http://localhost:6006)`;

if (args.help || !['rules', 'analyze', 'eval'].includes(command)) { console.log(USAGE); process.exit(args.help ? 0 : 2); }

// .tnil: files and the defaults of the agent: options (flag > config.yml > built-in); see src/tnil.ts.
let tnil: TnilResolved;
try {
    const options = Object.fromEntries(Object.keys(AGENT_DEFAULTS).map((k) => [k, args[k as AgentOption]])) as Partial<Record<AgentOption, string>>;
    tnil = resolveTnil(command !== 'eval' && args.graph ? repoRootOf(args.graph, args.repo) : null,
        { config: args.config, noConfig: args['no-config'], ignore: args.ignore, registry: args.registry, options });
} catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`config error: ${e.message}`);
    process.exit(2);
}
Object.assign(args, tnil.options);

// Numeric options: a typo must not silently turn the budget cap off or start zero reviewers.
const num = (name: string, min: number, max = Infinity) => {
    const v = Number(args[name as keyof typeof args]);
    if (!Number.isFinite(v) || v < min || v > max) { console.error(`--${name} must be a number from ${min}${max < Infinity ? ` to ${max}` : ''}, got ${args[name as keyof typeof args]}`); process.exit(2); }
    return v;
};
const maxParallel = args['max-parallel-subagents'] === undefined ? Infinity : Math.floor(num('max-parallel-subagents', 1));
const opts = { budgetUsd: num('budget-usd', 0.0001), budgetTokens: num('budget-tokens', 1), coverage: num('coverage', 0, 1), concurrency: Math.min(Math.floor(num('concurrency', 1)), maxParallel), unitLines: num('unit-lines', 100) };
if (!['dossier', 'tools'].includes(args.interface!)) { console.error(`--interface must be dossier or tools, got ${args.interface}`); process.exit(2); }
const dossierOpts = { files: Math.floor(num('candidates', 0)), pairs: Math.floor(num('pairs', 0)), freeReads: Math.floor(num('free-reads', 0)) };

if (command === 'eval') { runEval(); process.exit(0); }
if (!args.graph) { console.log(USAGE); process.exit(2); }
if (args.resume && command === 'eval') { console.error('--resume continues an interrupted rules or analyze run'); process.exit(2); }
if (args.resume && !args.out) { console.error('--resume needs --out <the interrupted run\'s directory>'); process.exit(2); }

const analysis = new Analysis({ graphDir: args.graph, repoDir: args.repo, ignoreFile: tnil.ignoreFile, modulesFile: tnil.modulesFile });
const runId = args['run-id'] ?? `${command}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
const outDir = path.resolve(args.out ?? path.join(APP, 'out', analysis.repoName, runId));
mkdirSync(outDir, { recursive: true });
const modules = args.modules ? args.modules.split(',').map((m) => m.trim()).filter(Boolean) : null;
const scopeText = `${args.scope}${modules ? ` modules ${modules.join(', ')}` : ''}`;

const run: RunState = {
    mode: command === 'rules' ? 'rules' : 'review', runId, outDir, analysis, scope: scopeText, part: args.scope!, modules, startedAt: Date.now(),
    budget: { usd: opts.budgetUsd, tokens: opts.budgetTokens },
    evidence: new Map(), findings: [], rejected: [], llmCalls: [], sessions: new Map(), openSubagentSpans: [],
    ruleResults: [], coverageTarget: opts.coverage, units: new Map(), parentSpans: new Map(), compactions: [],
    interface: args.interface as 'dossier' | 'tools', dossiers: new Map(),
};
const compaction = { compactAt: Number(args['compact-at']), keepRecent: Number(args['keep-recent']) };
if (compaction.compactAt > 0 && !process.env.TYPESAFE_API_KEY) console.log("warning: --compact-at without TYPESAFE_API_KEY: compactions use pi's built-in summary on the session model");
setRun(run);
// The run journal (journal.ts): a fresh run starts it over, --resume continues it. A resume must be of the same commit,
// model, reviewer interface, scope, and units and dossiers of the same size; anything else would mix two different reviews.
const journal = new Journal(outDir);
if (!args.resume) journal.reset();
run.journal = journal;
run.journalScope = command === 'rules' ? 'rules' : 'review';
run.resumed = !!args.resume;
if (command === 'rules' || !args['no-review']) {
    const review = command === 'rules' ? {} : { unitLines: opts.unitLines, dossier: dossierOpts };
    const differs = checkMeta(journal, run.journalScope, { commit: analysis.commit, model: args.model, interface: command === 'rules' ? null : run.interface, scope: scopeText, ...review });
    if (differs.length) { console.error(`--resume: the interrupted run in ${outDir} differs: ${differs.join('; ')}; run without --resume to start over`); process.exit(2); }
}

const tracing = initTracing({ endpoint: args.phoenix });
const rootSpan = trace.getTracer('arch-agent').startSpan(`arch-agent ${command} ${analysis.repoName} (${scopeText})`, {
    attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': runId, 'input.value': `${command} ${analysis.repoName}@${analysis.commit.slice(0, 10)}, scope ${scopeText}`, 'arch.repo': analysis.repoName, 'arch.commit': analysis.commit },
}, rootContext());
run.rootSpan = rootSpan;
// Pipeline trace (pipeline-trace.ts): the run's events share the root span's id, under the pipeline's span when there is one.
setTraceRunId(runId);
const runT0 = performance.now();
emit({ kind: 'start', phase: 'run', action: 'arch-agent.run', span_id: spanId(rootSpan), parent_id: pipelineParent(), trace_id: rootSpan.spanContext().traceId, target: analysis.repoName, target_kind: 'repo', args: { command, scope: scopeText, model: args.model, interface: run.interface, budget_usd: opts.budgetUsd, concurrency: opts.concurrency, run_id: runId } });
console.log(`run ${runId}: ${command} ${analysis.repoName}@${analysis.commit.slice(0, 10)}, scope ${scopeText}; ${analysis.visibleFiles().length} files in the agent scope (tests ${analysis.testsVisible ? 'visible' : 'hidden'})`);
console.log(`trace: ${tracing.endpoint} project ${tracing.project}, trace id ${rootSpan.spanContext().traceId}`);

let status = 'finished';
const extra: Record<string, unknown> = tnil.echo ? { config: tnil.echo } : {};
if (tnil.echo) console.log(`config: ${tnil.echo.dir}${Object.keys(tnil.echo.files).length ? ` (${Object.entries(tnil.echo.files).map(([k, p]) => `${k} ${p}`).join(', ')})` : ''}${Object.keys(tnil.echo.options).length ? `; options ${Object.entries(tnil.echo.options).map(([k, v]) => `--${k} from ${v}`).join(', ')}` : ''}`);
try {
    await context.with(trace.setSpan(context.active(), rootSpan), () => (command === 'rules' ? deriveRules() : analyze()));
} catch (e) {
    status = `error: ${(e as Error).message}`;
    console.error(e);
} finally {
    await closeHarnesses();
    run.lostRequests = lostRequests(run);
    if (run.budgetExceeded) status = `stopped: ${run.budgetExceeded}`;
    // A run that stopped early or left a unit unreviewed is not a clean result.
    if (status !== 'finished' || ((extra.review ?? []) as any[]).some((r) => r.status !== 'done')) process.exitCode = 1;
    await phase('report', 'report.write', rootSpan, runId, (r) => { writeReport(run, { status, compaction: compaction.compactAt > 0 ? { ...compaction, events: run.compactions.length, byEngine: run.compactions.reduce((m: any, c: any) => ((m[c.engine] = (m[c.engine] ?? 0) + 1), m), {}) } : null, ...extra }); r.findings = run.findings.length; r.outDir = outDir; });
    const c = costSummary(run);
    rootSpan.setAttributes({ 'output.value': `${status}; ${run.findings.length} findings`, 'arch.tokens_total': c.total.totalTokens, 'arch.cost_total': c.total.cost, 'arch.llm_calls': c.total.calls, 'arch.status': status });
    rootSpan.end();
    emit({ kind: 'end', phase: 'run', action: 'arch-agent.run', span_id: spanId(rootSpan), parent_id: pipelineParent(), target: analysis.repoName, target_kind: 'repo', status: status === 'finished' ? 'ok' : 'error', duration_ms: Math.round(performance.now() - runT0), result: { status, findings: run.findings.length, llm_calls: c.total.calls, tokens: c.total.totalTokens, cost_usd: c.total.cost, out: outDir } });
    closeTrace();
    await tracing.shutdown();
    console.log(`${status}: ${run.findings.length} findings (${run.rejected.length} rejected writes)`);
    console.log(`cost: ${c.total.calls} LLM calls, ${c.total.totalTokens} tokens, $${c.total.cost.toFixed(4)}, ${c.wallSeconds}s`);
    console.log(`output: ${outDir}`);
}

async function deriveRules() {
    const { runtime, model } = await modelRuntime(args.model!);
    const system = prompt('rules.md').replaceAll('{{scope}}', scopeText).replaceAll('{{budget}}', `$${run.budget.usd}`)
        .replaceAll('{{rubric}}', readFileSync(path.join(APP, 'rubric', 'styles.md'), 'utf8'));
    if (args.resume) {
        const r = await replayJournal(run, [archAgentExtension], (s) => run.sessions.set(s.key, { agent: 'rule-deriver' }));
        resumedLine(0, r);
    }
    run.rootSessionId = 'rules';
    run.sessions.set('rules', { agent: 'rule-deriver' });
    const session = await newSession({ key: 'rules', runtime, model, thinking: args.thinking ?? 'high', systemPrompt: system, tools: RULES_TOOLS, compaction });
    session.subscribe((e: any) => { if (e.type === 'tool_execution_start') console.log(`  [rules] ${e.toolName} ${JSON.stringify(e.args).slice(0, 140)}`); });
    await session.prompt(`Derive the rule registry of ${analysis.repoName} at ${analysis.commit.slice(0, 10)} for: ${scopeText}.`, 'derive');
    if (!run.registry && !run.budgetExceeded) await session.prompt('You have not recorded the registry yet. Call record_registry with every style and rule, then reply.', 'record');
    session.dispose();
    if (!run.registry) throw new Error('no registry was recorded');
    const header = `# Architecture rule registry of ${analysis.repoName} (${scopeText}), derived by arch-agent rules (${model.provider}/${model.id}) at ${analysis.commit.slice(0, 10)}.\n# Review every rule, then set reviewed: true. Format: apps/arch-agent/README.md ("Rule registry").\n`;
    writeFileSync(path.join(outDir, 'registry.yml'), toYaml(run.registry, header));
    if (args.write) {
        const target = tnil.registryFile ?? defaultRegistryPath(analysis.repoName);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, toYaml(run.registry, header));
        console.log(`registry stored as ${path.relative(REPO_ROOT, target)}`);
    }
}

async function analyze() {
    const regFile = tnil.registryFile ?? defaultRegistryPath(analysis.repoName);
    if (!existsSync(regFile)) throw new Error(`no rule registry at ${regFile}; derive one with: npm run arch-agent -- rules --graph ... --write`);
    run.registry = loadRegistry(regFile);
    if (!run.registry.reviewed) console.log(`note: ${path.relative(REPO_ROOT, regFile)} is not marked reviewed`);
    // 1. Deterministic checks of every stored rule, over the whole scope.
    const t0 = Date.now();
    await phase('rule-check', 'rules.check', run.rootSpan, runId, (res) => {
        run.ruleResults = run.registry!.rules.map((r) => checkRule(analysis, r));
        run.findings.push(...ruleFindings(run, run.ruleResults));
        let shown = 0;
        for (const r of run.ruleResults) {
            emit({ kind: 'point', phase: 'rule-check', action: 'rule.check', target: r.rule.id, target_kind: 'rule', result: { kind: r.rule.kind, origin: r.rule.origin, checked: r.checked, files: r.checkedFiles, violations: r.violations.length, error: r.error } });
            // The replay flashes violations on the graph; a few thousand are plenty.
            for (const v of r.violations) if (shown++ < 3000) emit({ kind: 'point', phase: 'rule-check', action: 'rule.violation', target: v.path, target_kind: 'file', args: { rule: r.rule.id, to: v.target, line: v.line } });
        }
        for (const f of run.findings) emit({ kind: 'point', phase: 'rule-check', action: 'finding', target: f.locations?.[0]?.path, target_kind: 'file', result: { id: f.id, origin: f.origin, rule: f.rule_id, kind: f.kind, title: String(f.title ?? '').slice(0, 160) } });
        res.rules = run.ruleResults.length;
        res.violations = run.ruleResults.reduce((s, r) => s + r.violations.length, 0);
        res.findings = run.findings.length;
    }, { rules: run.registry.rules.length });
    console.log(`rule checks (${Date.now() - t0} ms): ${run.ruleResults.map((r) => `${r.rule.id} ${r.rule.kind === 'manual' ? 'manual' : r.violations.length}`).join(', ')}`);
    extra.ruleCheckMs = Date.now() - t0;
    extra.interface = run.interface;
    if (args.lint) run.lint = loadLint(args.lint);
    const units = planUnits(analysis, args.scope!, modules, opts.unitLines);
    for (const u of units) emit({ kind: 'point', phase: 'plan', action: 'unit.plan', target: u.id, target_kind: 'unit', result: { module: u.module, layers: u.layers, files: u.files.length, lines: u.lines } });
    // 2. Dossiers (deterministic): per unit the candidates depgraph's signals name, with their evidence.
    // Without reviewers a graph built before signals.json existed still gets its rule checks.
    if (run.interface === 'dossier' && args['no-review'] && !existsSync(path.join(analysis.graphDir, 'signals.json'))) {
        console.log('note: no signals.json in the graph directory, so no dossiers were built (rebuild the graph with the current depgraph)');
    } else if (run.interface === 'dossier') {
        run.signals = loadSignals(analysis.graphDir);
        if (run.signals.commit && run.signals.commit !== analysis.commit) console.log(`warning: signals.json is for commit ${run.signals.commit}, the graph for ${analysis.commit}`);
        const text: string[] = [];
        await phase('dossier', 'dossier.build', run.rootSpan, runId, (res) => {
            for (const u of units) {
                const d = buildDossier(run, u, dossierOpts); run.dossiers!.set(u.id, d); text.push(dossierText(run, u, d).text(), '', '---', '');
                emit({ kind: 'point', phase: 'dossier', action: 'dossier', target: u.id, target_kind: 'unit', result: { module: u.module, candidates: d.candidates.map((c) => ({ id: c.key, type: c.type, path: c.path, pair: c.pair, signals: c.signals.map((s) => s.name) })) } });
            }
            res.units = units.length;
            res.candidates = [...run.dossiers!.values()].reduce((s, d) => s + d.candidates.length, 0);
        }, dossierOpts);
        writeFileSync(path.join(outDir, 'dossiers.md'), text.join('\n'));
        const ds = [...run.dossiers!.values()];
        extra.dossier = { ...dossierOpts, candidates: ds.reduce((s, d) => s + d.candidates.length, 0) };
        console.log(`dossiers: ${ds.reduce((s, d) => s + d.candidates.filter((c) => c.type === 'file').length, 0)} file and ${ds.reduce((s, d) => s + d.candidates.filter((c) => c.type === 'pair').length, 0)} module-pair candidates in ${units.length} units (dossiers.md)`);
    }
    if (args['no-review']) return;
    // 3. Review: one reviewer per unit, until every candidate has a verdict (dossier) or the coverage target (tools).
    run.coverage = new Coverage(analysis);
    if (!units.length) throw new Error(`no files of part ${args.scope}${modules ? ` in modules ${modules.join(', ')}` : ''}`);
    for (const u of units) run.units.set(`planned:${u.id}`, u);
    console.log(`review (${run.interface}): ${units.length} units, ${units.reduce((s, u) => s + u.files.length, 0)} files, ${units.reduce((s, u) => s + u.lines, 0)} lines${run.interface === 'tools' ? `; target ${(run.coverageTarget * 100).toFixed(0)}% weighted` : ''}`);
    const { runtime, model } = await modelRuntime(args.model!);
    const registryText = run.registry.rules.map((r) => `- ${r.id} [${r.kind}, ${r.origin}]: ${r.statement}${r.review ? ` Review: ${r.review}` : ''}${r.except_from?.length ? ` Exempt: ${r.except_from.join(', ')}` : ''}`).join('\n');
    const system = prompt(run.interface === 'dossier' ? 'reviewer-dossier.md' : 'reviewer.md').replaceAll('{{repo}}', analysis.repoName).replaceAll('{{registry}}', `Styles: ${run.registry.styles.map((s) => `${s.name} (${s.part})`).join('; ')}\n\n${registryText}`);
    const concurrency = await openRouterConcurrency([args.model!], opts.concurrency, { budgetUsd: opts.budgetUsd });
    let done = new Map<string, RestoredUnit>();
    if (args.resume) {
        const r = await restoreReview(run, units);
        done = r.done;
        resumedLine(done.size, r.restored);
        console.log(`resume: ${done.size} of ${units.length} units finished before the interruption; $${totals(run).cost.toFixed(4)} of the $${run.budget.usd} budget spent before${run.budgetExceeded ? ` (stopped: ${run.budgetExceeded})` : ''}`);
    }
    extra.review = await runReview(run, units, { runtime, model, thinking: args.thinking ?? 'medium', concurrency, systemPrompt: system, compaction, done });
    for (const k of [...run.units.keys()]) if (k.startsWith('planned:') && [...run.units.values()].filter((u) => u.id === run.units.get(k)!.id).length > 1) run.units.delete(k);
}

/** What a resume restored (D16): one line, the run's resumed entry, a pipeline trace event. */
function resumedLine(units: number, r: { sessions: number; toolCalls: number; spentBefore: number; lost: number }) {
    const sessions = Math.max(0, r.sessions - units);
    console.log(`resumed: ${units} units, ${sessions} sessions continued, ${r.toolCalls} tool calls replayed, $${r.spentBefore.toFixed(4)} spent before${r.lost ? `, ${r.lost} requests lost to the interruption` : ''}`);
    extra.resumed = { units, sessions, toolCalls: r.toolCalls, spentBefore: +r.spentBefore.toFixed(6), lostRequests: r.lost };
    emit({ kind: 'point', phase: 'run', action: 'run.resumed', parent_id: spanId(run.rootSpan) ?? null, result: { resumed: true, ...(extra.resumed as object) } });
}

function loadLint(file: string): Map<string, LintFinding[]> {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw.target?.commit && !analysis.commit.startsWith(raw.target.commit.slice(0, 10)) && !raw.target.commit.startsWith(analysis.commit.slice(0, 10))) console.log(`warning: lint result is for commit ${raw.target.commit}, the graph for ${analysis.commit}`);
    const m = new Map<string, LintFinding[]>();
    for (const f of raw.findings ?? []) {
        if (analysis.isHidden(f.path)) continue;
        const x: LintFinding = { path: f.path, line: f.start_line ?? 1, backend: f.backend, rule: f.rule, category: f.category, severity: f.severity, message: f.message ?? '' };
        (m.get(f.path) ?? m.set(f.path, []).get(f.path)!).push(x);
    }
    console.log(`lint: ${[...m.values()].reduce((s, v) => s + v.length, 0)} findings on ${m.size} files in the agent scope`);
    return m;
}

function runEval() {
    const runs = args.run ?? [];
    if (!runs.length) { console.log(USAGE); process.exit(2); }
    const meta = JSON.parse(readFileSync(path.join(runs[0], 'run.json'), 'utf8'));
    const a = new Analysis({ graphDir: path.resolve(runs[0], meta.graphDir) });
    const goldens = loadGoldens(args.goldens ?? path.join(REPO_ROOT, 'analysis', 'goldens', meta.repo));
    for (const g of goldens) { const e = checkGolden(g, a.repoDir); if (e.length) console.log(`warning: ${g.file}: ${e.join('; ')}`); }
    // Impact of a golden item, deterministic: files depending on its locations, modules it spans, the primary file's size.
    const impact = (it: any) => {
        const files = it.locations.map((l: any) => a.file(l.path)).filter(Boolean);
        const dependents = new Set<number>();
        for (const f of files) for (const e of a.inc[f.i]) dependents.add(e.from);
        const mods = new Set(files.map((f: any) => f.module));
        const loc = files[0]?.loc ?? 0;
        return { dependents: dependents.size, modules: mods.size, primaryLoc: loc, serious: mods.size >= 2 || dependents.size >= 20 || loc >= 800 || it.kind === 'cycle' };
    };
    const fixFirstOf = (fs: any[], dir: string) => {
        const m = JSON.parse(readFileSync(path.join(dir, 'run.json'), 'utf8'));
        const mods: string[] | null = m.modules ?? (/ modules (.+)$/.exec(m.scope ?? '')?.[1].split(',').map((x: string) => x.trim()) ?? null);
        // Runs made before findings were grouped per fix (cycle findings without a pair) cannot be re-ranked.
        if (fs.some((f: any) => f.origin === 'rule-check' && f.kind === 'cycle' && !f.pair)) return null;
        rank(a, fs);
        return new Set<string>(fixFirst(fs, mods, (f) => ownerModules({ analysis: a } as any, f)).picked.map(fixFirstKey));
    };
    const results = runs.map((dir) => {
        const fs = JSON.parse(readFileSync(path.join(dir, 'findings.json'), 'utf8'));
        const conv = (only?: string) => fs.filter((f: any) => !only || (only === 'review' ? isReview(f) : f.origin === only)).map((f: any) => ({ id: f.id, title: f.title, kind: f.kind, locations: f.locations.map((l: any) => ({ path: l.path, start: l.start_line, end: l.end_line ?? l.start_line })) }));
        const all = evaluate(goldens, conv(), (p) => a.file(p)?.module ?? null);
        const reviewOnly = evaluate(goldens, conv('review'), (p) => a.file(p)?.module ?? null);
        const serious = all.modules.flatMap((m) => m.detail.filter((d) => impact(goldens.find((g) => g.module === m.module)!.items.find((i) => i.id === d.id)).serious));
        const cov = existsSync(path.join(dir, 'coverage.json')) ? JSON.parse(readFileSync(path.join(dir, 'coverage.json'), 'utf8')) : null;
        const cost = JSON.parse(readFileSync(path.join(dir, 'cost.json'), 'utf8'));
        return {
            run: path.basename(dir), recall: all.recall, recallReviewOnly: reviewOnly.recall,
            seriousRecall: serious.length ? +(serious.filter((d) => d.found).length / serious.length).toFixed(3) : null, seriousItems: serious.length,
            nonProblemHits: all.modules.flatMap((m) => m.nonProblemHits).length, reviewFindings: fs.filter(isReview).length,
            discovered: fs.filter((f: any) => f.origin === 'agent-discovered').length, verdicts: fs.filter((f: any) => isReview(f) && f.candidate).length,
            llmCalls: cost.total.calls, tokens: cost.total.totalTokens, toolCalls: Object.entries(cost.toolCalls ?? {}).reduce((s, [k, v]) => s + (k === 'dossier' ? 0 : (v as number)), 0),
            weightedCoverage: cov?.total?.weighted ?? null, lineCoverage: cov?.total?.lineShare ?? null, cost: +cost.total.cost.toFixed(4), seconds: cost.wallSeconds,
            // Fix first of the run, recomputed with the current formula so that runs of older code compare on the same list:
            // rule-check ids are stable across runs, a review entry is keyed by its primary file.
            top10: fixFirstOf(fs, dir),
            modules: all.modules, reviewKeys: new Set<string>(fs.filter(isReview).map((f: any) => `${f.locations[0].path}|${f.kind}`)),
        };
    });
    const jac = (x: Set<string>, y: Set<string>) => { const i = [...x].filter((k) => y.has(k)).length; const u = new Set([...x, ...y]).size; return u ? +(i / u).toFixed(3) : 1; };
    const overlap = results.flatMap((r, i) => results.slice(i + 1).map((s) => ({ a: r.run, b: s.run, reviewFindingJaccard: jac(r.reviewKeys, s.reviewKeys), top10Shared: r.top10 && s.top10 ? [...r.top10].filter((k) => s.top10!.has(k)).length : null, top10Size: Math.max(r.top10?.size ?? 0, s.top10?.size ?? 0) })));
    const found = (r: any) => new Set<string>(r.modules.flatMap((m: any) => m.detail.filter((d: any) => d.found).map((d: any) => d.id)));
    const goldenOverlap = results.flatMap((r, i) => results.slice(i + 1).map((s) => ({ a: r.run, b: s.run, foundItemsJaccard: jac(found(r), found(s)) })));
    const items = goldens.flatMap((g) => g.items.map((it) => ({ id: it.id, kind: it.kind, summary: it.summary, ...impact(it), foundIn: results.filter((r) => found(r).has(it.id)).map((r) => r.run) })));
    const out = { goldens: goldens.map((g) => ({ module: g.module, items: g.items.length, nonProblems: g.non_problems.length })), runs: results.map(({ reviewKeys, top10, ...r }) => ({ ...r, top10: top10 ? [...top10] : null })), overlap, goldenOverlap, items };
    const dest = path.join(runs[0], '..', `eval-${runs.map((r) => path.basename(r)).join('+').slice(0, 120)}.json`);
    writeFileSync(dest, JSON.stringify(out, null, 2) + '\n');
    console.log('run recall (all / review only / serious) | non-problem hits | review findings (beyond the metrics) | coverage weighted/lines | tool calls | cost');
    for (const r of results) console.log(`${r.run}: ${r.recall} / ${r.recallReviewOnly} / ${r.seriousRecall} (${r.seriousItems} serious) | ${r.nonProblemHits} | ${r.reviewFindings} (${r.discovered}) | ${r.weightedCoverage}/${r.lineCoverage} | ${r.toolCalls} | $${r.cost}`);
    for (const o of overlap) console.log(`overlap ${o.a} ~ ${o.b}: review findings Jaccard ${o.reviewFindingJaccard}, Fix first shared ${o.top10Shared === null ? 'n/a (a run from before findings were grouped and ranked)' : `${o.top10Shared}/${o.top10Size}`}`);
    for (const o of goldenOverlap) console.log(`overlap ${o.a} ~ ${o.b}: golden items found Jaccard ${o.foundItemsJaccard}`);
    console.log(`written: ${dest}`);
}

