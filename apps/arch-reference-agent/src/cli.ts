/**
 * arch-reference-agent: a swarm of code-reading agents designs the reference (optimal) architecture of a repository,
 * then a final agent ranks fixes against arch-agent's findings (pi SDK, traced in Phoenix).
 *
 *   npm run arch-reference -- run     --graph <depgraph out> --arch-run <arch-agent run> [--out <run dir>]   all four phases
 *   npm run arch-reference -- map     --graph <depgraph out> --out <run dir>     orchestrator + min(#modules, 15) map subagents -> notes/
 *   npm run arch-reference -- filter  --out <run dir>                           Jev keep/drop per note item -> filtered/
 *   npm run arch-reference -- reduce  --out <run dir>                           clean architect agent -> reference.json, reference.md
 *   npm run arch-reference -- compare --out <run dir> --arch-run <dir>           -> ranked.json, ranked.md
 *   npm run arch-reference -- eval    --out <run dir> [--arch-run <dir>]         golden-set location match
 */
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { env } from 'node:process';
import { parseArgs } from 'node:util';
import { context, trace, SpanStatusCode } from '@opentelemetry/api';
import { Analysis } from '../../arch-agent/src/analysis.ts';
import { defaultRegistryPath, loadRegistry } from '../../arch-agent/src/registry.ts';
import { costSummary } from '../../arch-agent/src/report.ts';
import { addLlmCall, checkBudget, setRun } from '../../arch-agent/src/run-state.ts';
import { Journal } from '../../arch-agent/src/journal.ts';
import { DEFAULT_MODEL, closeHarnesses, modelRuntime, newSession } from '../../arch-agent/src/session.ts';
import { replayJournal } from '../../arch-agent/src/harness/common.ts';
import { openRouterConcurrency } from '../../arch-agent/src/openrouter.ts';
import { initTracing } from '../../arch-agent/src/tracing.ts';
import { closeTrace, emit, pipelineParent, rootContext, setTraceComponent, setTraceRunId, spanId } from '../../arch-agent/src/pipeline-trace.ts';
import arcRefExtension from './extension.ts';
import { groupCount, groupId, graphText, moduleGraph, partition, readAllowance, sliceText } from './graph.ts';
import { allItems, itemLine, writeNotes, type NoteItem } from './notes.ts';
import { loadNotes, runFilter } from './filter.ts';
import { forbiddenCurrentDeps, referenceMarkdown, type Reference } from './reference.ts';
import { archLine, gapLine, loadArchRun, rankedMarkdown, rankItems, selectArch, toDepgraph } from './compare.ts';
import { evalRun } from './eval.ts';
import { bundleItems, oneList } from './synthesis.ts';
import { scoreFinding } from '../../arch-agent/src/rank.ts';
import { asSources, finalizeFindings, findingLine, findingsMarkdown, type RefFinding } from './findings.ts';
import { assignByImports, assignDeterministic, targetsOf, toReferenceFields, units, type Assignment, type UnitFile } from './assign.ts';
import { score } from './score.ts';
import { newSessionState, ROLE_TOOLS, type Ack, type Group, type RefRun, type Role } from './state.ts';

const APP = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(APP, '..', '..');
const [command, ...argv] = process.argv.slice(2);
const { values: args } = parseArgs({
    args: argv,
    options: {
        graph: { type: 'string' }, repo: { type: 'string' }, ignore: { type: 'string' }, registry: { type: 'string' },
        scope: { type: 'string', default: 'server' }, out: { type: 'string' }, 'arch-run': { type: 'string' }, goldens: { type: 'string' }, truth: { type: 'string' }, matches: { type: 'string' },
        'max-groups': { type: 'string', default: '15' }, reads: { type: 'string', default: '20' }, searches: { type: 'string', default: '12' },
        concurrency: { type: 'string', default: '15' }, 'max-parallel-subagents': { type: 'string' }, 'keep-min': { type: 'string', default: '0.5' }, 'jev-concurrency': { type: 'string', default: '8' },
        model: { type: 'string', default: DEFAULT_MODEL }, 'orchestrator-model': { type: 'string' }, 'map-model': { type: 'string' }, 'reduce-model': { type: 'string' }, 'compare-model': { type: 'string' }, 'assign-model': { type: 'string' }, 'findings-model': { type: 'string' }, 'synthesis-model': { type: 'string' },
        phases: { type: 'string' }, 'from-run': { type: 'string' }, 'reuse-ranking': { type: 'boolean' },
        'budget-usd': { type: 'string', default: '1' }, phoenix: { type: 'string', default: env.PHOENIX_COLLECTOR_ENDPOINT ?? 'http://localhost:6006' },
        'no-orchestrator': { type: 'boolean', default: false }, resume: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
    },
});
const USAGE = 'usage: npm run arch-reference -- <run|map|filter|reduce|assign|findings|synthesis|compare|eval|score> --graph <depgraph out dir> --out <run dir> [--arch-run <arch-agent run dir>]\n' +
    '  score --out <run dir> --truth <ground truth.json> --matches <judge matching.json>: dataset scores of reference.json\n' +
    '  --scope PART (server) --max-groups N (15) --reads N (20, scaled per group) --searches N (12) --concurrency N (15)\n' +
    '  --max-parallel-subagents N (no cap: at most N sessions at once, mappers and assigners alike)\n' +
    '  --keep-min P (0.5) --jev-concurrency N (8) --model P/ID (openrouter-env/openai/gpt-6-luna; claude-code/<model> for the Claude Agent SDK; anthropic-env/<model> with ANTHROPIC_API_KEY)\n' +
    '  --orchestrator-model (default --map-model) --map-model --reduce-model --assign-model --findings-model --synthesis-model --compare-model\n' +
    '  --budget-usd N (1, for all phases of the run directory together) --no-orchestrator (dispatch the deterministic partition)\n' +
    '  --registry FILE (analysis/rules/<repo>.yml) --goldens DIR (analysis/goldens/<repo>) --phoenix URL\n' +
    '  --resume: continue the interrupted run in --out from its journal: finished phases are skipped, the map phase keeps the groups\n' +
    '    its mappers finished, filter the Jev answers it has, assign the jobs it finished, and the spend so far counts against --budget-usd;\n' +
    '    synthesis and compare run again when the --arch-run findings changed since they ran';
const PHASES = ['map', 'filter', 'reduce', 'assign', 'findings', 'synthesis'];
if (args.help || ![...PHASES, 'run', 'eval', 'score'].includes(command)) { console.log(USAGE); process.exit(args.help ? 0 : 2); }
const num = (k: string, min: number) => { const v = Number((args as any)[k]); if (!Number.isFinite(v) || v < min) { console.error('--' + k + ' must be a number >= ' + min); process.exit(2); } return v; };

// --from-run: a new run directory seeded from a saved one (run.json, groups, notes, filtered notes, reference, assignment;
// not its cost files, so the budget counts only the new phases), so findings and synthesis rerun without map and reduce
if (args['from-run']) {
    if (!args.out) { console.error('--from-run needs --out <new run directory>'); process.exit(2); }
    const src = path.resolve(args['from-run']), dst = path.resolve(args.out);
    if (!existsSync(path.join(src, 'reference.json'))) { console.error('--from-run: no reference.json in ' + src); process.exit(2); }
    if (!existsSync(path.join(dst, 'reference.json'))) {
        mkdirSync(dst, { recursive: true });
        for (const f of ['run.json', 'groups.json', 'reference.json', 'reference.md', 'assignment.json']) if (existsSync(path.join(src, f))) copyFileSync(path.join(src, f), path.join(dst, f));
        for (const d of ['notes', 'filtered']) if (existsSync(path.join(src, d))) cpSync(path.join(src, d), path.join(dst, d), { recursive: true });
        console.log('from-run: seeded ' + dst + ' from ' + src);
    }
}
const meta0 = args.out && existsSync(path.join(args.out, 'run.json')) ? JSON.parse(readFileSync(path.join(args.out, 'run.json'), 'utf8')) : null;
const graphDir = args.graph ?? meta0?.graphDir;
if (!graphDir) { console.log(USAGE); process.exit(2); }
const analysis = new Analysis({ graphDir, repoDir: args.repo, ignoreFile: args.ignore });
const outDir = path.resolve(args.out ?? path.join(APP, 'out', analysis.repoName, 'ref-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)));
mkdirSync(outDir, { recursive: true });
// The run journal (arch-agent's journal.ts), one per run directory: every LLM call and finished unit of work of each
// phase as it happens. A phase run without --resume starts its own records over.
const journal = new Journal(outDir);
const resume = !!args.resume;
const part = args.scope ?? meta0?.part ?? 'server';
const graph = moduleGraph(analysis, part);
// Under the one-command analysis (PIPELINE_* and PHOENIX_PROJECT_NAME set), the phases join the pipeline's trace and project.
const tracing = initTracing({ endpoint: args.phoenix, project: env.PHOENIX_PROJECT_NAME ?? 'arch-reference-agent', service: 'arch-reference-agent' });
// Pipeline trace events (apps/pipeline-replay/README.md): arch-agent's tracing extension writes them for these sessions too.
setTraceComponent('arch-reference');
setTraceRunId(path.basename(outDir));
/** The OpenTelemetry span of a phase's work, below the phase root, with its start and end in the pipeline trace (the sessions hang below it). */
function stepSpan(name: string, opts: { attributes: Record<string, any> }, root: any) {
    const span = tracer.startSpan('phase:' + name, opts, trace.setSpan(context.active(), root));
    const t0 = performance.now(), end = span.end.bind(span);
    emit({ kind: 'start', phase: name, action: 'step.run', span_id: spanId(span), parent_id: spanId(root), target: name, target_kind: 'phase' });
    span.end = (time?: any) => {
        emit({ kind: 'end', phase: name, action: 'step.run', span_id: spanId(span), parent_id: spanId(root), target: name, target_kind: 'phase', status: 'ok', duration_ms: Math.round(performance.now() - t0) });
        return end(time);
    };
    return span;
}
const clip = (s: unknown, n = 160) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };
const prompt = (name: string, vars: Record<string, string | number>) => Object.entries(vars).reduce((s, [k, v]) => s.replaceAll('{{' + k + '}}', String(v)), readFileSync(path.join(APP, 'prompts', name + '.md'), 'utf8'));
const tracer = trace.getTracer('arch-reference-agent');

const runMeta = (): any => (existsSync(path.join(outDir, 'run.json')) ? JSON.parse(readFileSync(path.join(outDir, 'run.json'), 'utf8')) : { repo: analysis.repoName, commit: analysis.commit, graphDir: path.resolve(graphDir), part, phases: {} });
const spentBefore = (phase: string) => readdirSync(outDir).filter((f) => /^cost-.+\.json$/.test(f) && f !== 'cost-' + phase + '.json').reduce((s, f) => s + (JSON.parse(readFileSync(path.join(outDir, f), 'utf8')).total?.cost ?? 0), 0);

/** The phases that rank the findings of arch-agent's run (--arch-run). */
const RANKS_REVIEW = ['synthesis', 'compare'];

/** What those phases read of arch-agent's run, as a hash; undefined without one. */
function reviewHash(): string | undefined {
    const dir = args['arch-run'] ?? runMeta().archRun;
    if (!dir) return undefined;
    const hash = createHash('sha256');
    for (const f of ['findings.json', 'verdicts.json']) if (existsSync(path.join(dir, f))) hash.update(readFileSync(path.join(dir, f)));
    return hash.digest('hex');
}

/**
 * One phase: a fresh run state (cost, budget, sessions), a root span, cost-<phase>.json and run.json. review: the hash of
 * the review the phase ranks. redo: a resume runs the phase from the start, with its spend so far still counted.
 */
async function phase(name: string, fn: (run: RefRun, span: any) => Promise<Record<string, unknown>>, review?: string, redo = false) {
    const spent = spentBefore(name);
    const budget = num('budget-usd', 0.0001) - spent;
    if (budget <= 0) throw new Error('budget of $' + args['budget-usd'] + ' used up by earlier phases ($' + spent.toFixed(4) + ')');
    const run: RefRun = {
        mode: 'review', runId: path.basename(outDir) + ':' + name, outDir, analysis, scope: part, part, modules: null, budget: { usd: budget, tokens: 1e9 }, startedAt: Date.now(),
        evidence: new Map(), findings: [], ruleResults: [], coverageTarget: 0, units: new Map(), compactions: [], parentSpans: new Map(), rejected: [], llmCalls: [],
        sessions: new Map(), openSubagentSpans: [], ref: { graph, dir: outDir, sessions: new Map() },
    } as any;
    setRun(run);
    run.journal = journal;
    run.journalScope = name;
    run.resumed = resume && !redo;
    if (!resume) journal.reset(name);
    else {
        // The spend of the interrupted attempt counts again: the phase's budget holds across the resume. The sessions and
        // their tool calls are replayed when the phase opens its first session (session() below), once its own state exists.
        for (const r of journal.records(name)) if (r.t === 'llm') run.llmCalls.push(r.call);
        if (run.llmCalls.length) console.log('phase ' + name + ': resumed, $' + run.llmCalls.reduce((s, c) => s + c.cost, 0).toFixed(4) + ' spent before the interruption');
        checkBudget(run);
    }
    if (review && !journal.records(name, 'meta').length) journal.append({ t: 'meta', scope: name, review });
    const root = tracer.startSpan('arch-reference ' + name + ' ' + analysis.repoName, { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId, 'input.value': name + ' ' + analysis.repoName + '@' + analysis.commit.slice(0, 10) + ', ' + outDir } }, rootContext());
    run.rootSpan = root;
    (run as any).tracePhase = name;
    const t0 = performance.now();
    emit({ kind: 'start', phase: name, action: 'phase.run', span_id: spanId(root), parent_id: pipelineParent(), trace_id: root.spanContext().traceId, target: analysis.repoName, target_kind: 'repo', args: { out: outDir, budget_usd: +budget.toFixed(4) } });
    console.log('phase ' + name + ': trace id ' + root.spanContext().traceId + ', budget left $' + budget.toFixed(3));
    let status = 'finished', extra: Record<string, unknown> = {};
    try { extra = await context.with(trace.setSpan(context.active(), root), () => fn(run, root)); }
    catch (e) { status = 'error: ' + (e as Error).message; console.error(e); root.setStatus({ code: SpanStatusCode.ERROR, message: status }); }
    if (run.budgetExceeded) status = 'stopped: ' + run.budgetExceeded;
    const c = costSummary(run);
    writeFileSync(path.join(outDir, 'cost-' + name + '.json'), JSON.stringify(c, null, 2) + '\n');
    const m = runMeta();
    m.phases[name] = { status, seconds: c.wallSeconds, cost: +c.total.cost.toFixed(5), tokens: c.total.totalTokens, llmCalls: c.total.calls, rejected: run.rejected.length, traceId: root.spanContext().traceId, at: new Date().toISOString(), ...extra };
    writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(m, null, 2) + '\n');
    if (run.rejected.length) writeFileSync(path.join(outDir, 'rejected-' + name + '.json'), JSON.stringify(run.rejected, null, 2) + '\n');
    root.setAttributes({ 'output.value': status, 'arch.cost_total': c.total.cost, 'arch.tokens_total': c.total.totalTokens, 'arch.llm_calls': c.total.calls });
    root.end();
    emit({ kind: 'end', phase: name, action: 'phase.run', span_id: spanId(root), parent_id: pipelineParent(), target: analysis.repoName, target_kind: 'repo', status: status === 'finished' ? 'ok' : 'error', duration_ms: Math.round(performance.now() - t0), result: { status, cost_usd: c.total.cost, tokens: c.total.totalTokens, llm_calls: c.total.calls, ...extra } });
    console.log(name + ' ' + status + ': ' + c.total.calls + ' calls, ' + c.total.totalTokens + ' tokens, $' + c.total.cost.toFixed(4) + ', ' + c.wallSeconds + ' s');
    if (status !== 'finished') { process.exitCode = 1; throw new Error(name + ' ' + status); }
}

/** --max-parallel-subagents: a cap on the sessions of one pool running at once (mappers, assigners). */
const maxParallel = args['max-parallel-subagents'] === undefined ? Infinity : Math.floor(num('max-parallel-subagents', 1));

/** Phases whose journal was replayed in this process (once, before the phase's first session). */
const replayed = new Set<string>();

/**
 * Opens a session of the phase under the stable key `<phase>:<id>` (id: the label unless given). On a resume, the phase's
 * first session replays its journal first (src/harness/common.ts): every session's state and every tool call, so a
 * session that continues sees what it recorded before the interruption.
 */
async function session(run: RefRun, role: Role, label: string, modelId: string, thinking: string, system: string, parent: any, st: Partial<ReturnType<typeof newSessionState>> = {}, id = label) {
    const scope = run.journalScope ?? 'swarm';
    if (resume && !replayed.has(scope)) {
        replayed.add(scope);
        const r = await replayJournal(run, [arcRefExtension], (x) => {
            run.ref.sessions.set(x.key, newSessionState(x.state.role, x.state.st ?? {}));
            run.sessions.set(x.key, { agent: x.state.label });
        }, { llm: false });
        if (r.sessions) console.log('phase ' + scope + ': resumed: ' + r.sessions + ' sessions, ' + r.toolCalls + ' tool calls replayed' + (r.lost ? ', ' + r.lost + ' requests lost to the interruption' : ''));
    }
    const key = scope + ':' + id;
    const { runtime, model } = await modelRuntime(modelId);
    if (!run.ref.sessions.has(key)) run.ref.sessions.set(key, newSessionState(role, st));
    run.sessions.set(key, { agent: label });
    const s = await newSession({ key, state: { role, label, st }, runtime, model, thinking, systemPrompt: system, tools: ROLE_TOOLS[role], extensions: [arcRefExtension] });
    run.parentSpans.set(s.sessionId, parent);
    s.subscribe((e: any) => { if (e.type === 'tool_execution_start' && /^(record|dispatch)/.test(e.toolName)) console.log('  [' + label + '] ' + e.toolName); });
    return { s, model };
}

// ---- map --------------------------------------------------------------------------------------------
async function map(run: RefRun, root: any) {
    const max = num('max-groups', 1);
    const n = groupCount(graph, max);
    const suggested = partition(graph, max);
    run.ref.expectedGroups = n;
    const notesDir = path.join(outDir, 'notes');
    run.ref.dir = notesDir;
    const modelId = args['map-model'] ?? args.model!;
    const base = num('reads', 2), searches = num('searches', 0);
    const conc = await openRouterConcurrency([modelId], Math.min(Math.floor(num('concurrency', 1)), maxParallel), { budgetUsd: run.budget.usd });
    const span = stepSpan('map', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId, 'input.value': graph.modules.length + ' modules, ' + n + ' groups' } }, root);
    const locOf = new Map(graph.modules.map((m) => [m.name, m]));
    const groupsInfo: Group[] = [];
    /** Groups whose mapper finished before an interruption (--resume): group id -> its notes file. */
    const finished = new Map(resume ? [...journal.units('map')].map(([id, r]) => [id, { notes: String(r.notes) }]) : []);
    run.ref.dispatch = async (gs) => {
        const groups: Group[] = gs.map((g) => {
            const mods = [...g.modules];
            const loc = mods.reduce((s, m) => s + (locOf.get(m)?.loc ?? 0), 0);
            return { id: g.id && /^[\w+.-]{1,60}$/.test(g.id) ? g.id : groupId(mods), modules: mods, files: mods.reduce((s, m) => s + (locOf.get(m)?.files ?? 0), 0), loc, brief: g.brief, reads: 0 };
        });
        const ids = new Set<string>();
        for (const g of groups) { while (ids.has(g.id)) g.id += '_'; ids.add(g.id); }
        const mean = groups.reduce((s, g) => s + g.loc, 0) / groups.length;
        for (const g of groups) g.reads = readAllowance(g.loc, mean, base);
        groupsInfo.push(...groups);
        for (const g of groups) emit({ kind: 'point', phase: 'map', action: 'group.dispatch', parent_id: spanId(span), agent: 'mapper:' + g.id, target: g.id, target_kind: 'module-group', result: { modules: g.modules, files: g.files, loc: g.loc, reads: g.reads } });
        writeFileSync(path.join(outDir, 'groups.json'), JSON.stringify({ suggested, groups }, null, 2) + '\n');
        console.log('map: ' + groups.length + ' groups: ' + groups.map((g) => g.id + ' (' + g.loc + ' LOC, ' + g.reads + ' reads)').join(', '));
        const queue = [...groups];
        const acks: Ack[] = [];
        const worker = async () => {
            for (let g = queue.shift(); g; g = queue.shift()) {
                const label = 'mapper:' + g.id;
                const prior = finished.get(g.id);
                if (prior && existsSync(path.join(outDir, prior.notes))) {
                    acks.push({ group: g.id, notes: prior.notes, status: 'done' });
                    console.log('  ' + label + ': done before the interruption, kept ' + prior.notes);
                    continue;
                }
                if (run.budgetExceeded) { acks.push({ group: g.id, notes: '-', status: 'skipped: budget' }); continue; }
                let status = 'done';
                const { s } = await session(run, 'mapper', label, modelId, 'medium', prompt('mapper', { repo: analysis.repoName, reads: g.reads, searches }), span, { group: g, readLimit: g.reads, searchLimit: searches });
                const st = run.ref.sessions.get(s.sessionId)!;
                try {
                    await s.prompt(['Your group ' + g.id + ': modules ' + g.modules.join(', ') + ' (' + g.files + ' files, ' + g.loc + ' LOC). Reading allowance ' + g.reads + ' files, ' + searches + ' searches.', '', 'Brief from the orchestrator: ' + g.brief, '', sliceText(graph, g.modules), '', 'Start with list_files for your modules.'].join('\n'), 'start');
                    for (let k = 0; k < 2 && !run.budgetExceeded; k++) {
                        const open = g.modules.filter((m) => !st.proposals.some((p) => p.module === m));
                        if (!open.length && st.items.length >= 3) break;
                        await s.prompt((st.items.length < 3 ? 'You have recorded only ' + st.items.length + ' notes; record what you found with record_notes. ' : '') + (open.length ? 'Record a proposal for ' + open.join(', ') + ' with record_proposal. ' : '') + 'Then reply with one line.', 'more-' + k);
                    }
                } catch (e) { status = 'error: ' + (e as Error).message; }
                if (run.budgetExceeded) status = 'stopped: ' + run.budgetExceeded;
                const file = writeNotes(notesDir, g, st);
                for (const it of [...st.items, ...st.proposals.map((p) => ({ ...p, category: 'proposal', title: p.purpose }))] as any[]) {
                    emit({ kind: 'point', phase: 'map', action: 'note', parent_id: spanId(span), agent: label, target: it.evidence?.[0]?.path, target_kind: 'file', result: { id: it.id, category: it.category, module: it.module, title: clip(it.title) } });
                }
                console.log('  ' + label + ': ' + status + ', ' + st.items.length + ' notes, ' + st.proposals.length + ' proposals, ' + st.reads.size + '/' + g.reads + ' files, ' + st.searches + ' searches');
                acks.push({ group: g.id, notes: path.relative(outDir, file), status });
                if (status === 'done') journal.append({ t: 'unit', scope: 'map', id: g.id, status, notes: path.relative(outDir, file) });
                s.dispose();
            }
        };
        await Promise.all(Array.from({ length: Math.min(conc, groups.length) }, worker));
        return acks.sort((x, y) => x.group.localeCompare(y.group));
    };
    let orchestrator = 'llm';
    const groupsFile = path.join(outDir, 'groups.json');
    if (resume && existsSync(groupsFile)) {
        // The orchestrator dispatched its groups before the interruption: the same groups again, without the orchestrator;
        // mappers that finished keep their notes.
        const saved: Group[] = JSON.parse(readFileSync(groupsFile, 'utf8')).groups ?? [];
        if (saved.length) {
            orchestrator = 'resumed';
            run.ref.dispatched = true;
            console.log('map: resumed with the ' + saved.length + ' groups dispatched before the interruption, ' + [...finished.keys()].filter((id) => saved.some((g) => g.id === id)).length + ' of them finished');
            await run.ref.dispatch(saved.map((g) => ({ id: g.id, modules: g.modules, brief: g.brief })));
        }
    }
    if (!run.ref.dispatched && !args['no-orchestrator']) {
        const { s } = await session(run, 'orchestrator', 'orchestrator', args['orchestrator-model'] ?? modelId, 'low', prompt('orchestrator', { repo: analysis.repoName, n }), span);
        run.rootSessionId = s.sessionId;
        const sug = suggested.map((g, k) => '- group ' + (k + 1) + ': ' + g.join(', ') + ' (' + g.reduce((t, m) => t + (locOf.get(m)?.loc ?? 0), 0) + ' LOC)').join('\n');
        await s.prompt(graphText(graph) + '\n\nSuggested partition into ' + n + ' groups:\n' + sug + '\n\nDispatch the ' + n + ' map subagents.', 'dispatch');
        if (!run.ref.dispatched && !run.budgetExceeded) await s.prompt('Call dispatch_mappers with the ' + n + ' groups and their briefs now.', 'dispatch-again');
        s.dispose();
    }
    if (!run.ref.dispatched) {
        orchestrator = args['no-orchestrator'] ? 'fixed' : 'fallback';
        run.ref.dispatched = true;
        await run.ref.dispatch(suggested.map((g) => ({ modules: g, brief: 'Review these modules and how they connect to the rest; the slice of the module graph shows their strongest dependencies.' })));
    }
    const notes = loadNotes(notesDir);
    const items = notes.reduce((s, x) => s + x.items.length, 0), proposals = notes.reduce((s, x) => s + x.proposals.length, 0);
    const changed = JSON.stringify(groupsInfo.map((g) => [...g.modules].sort()).sort()) !== JSON.stringify(suggested.map((g) => [...g].sort()).sort());
    span.setAttribute('output.value', notes.length + ' notes files, ' + items + ' items, ' + proposals + ' proposals');
    span.end();
    return { modules: graph.modules.length, groups: groupsInfo.length, orchestrator, partitionChanged: changed, items, proposals, reads: groupsInfo.map((g) => g.reads) };
}

// ---- filter -----------------------------------------------------------------------------------------
async function filter(run: RefRun, root: any) {
    const span = stepSpan('filter', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId } }, root);
    const min = num('keep-min', 0);
    // Jev answers from before an interruption (--resume) are kept; their cost is already in the phase's restored spend.
    const known = new Map(resume ? journal.records('filter', 'jev').map((r) => [String(r.id), r.answer]) : []);
    if (known.size) console.log('filter: ' + known.size + ' Jev answers from before the interruption');
    const res = await runFilter(path.join(outDir, 'notes'), path.join(outDir, 'filtered'), {
        min, concurrency: Math.floor(num('jev-concurrency', 1)), known,
        onCall: (it, a, ms, err) => {
            emit({
                kind: 'point', phase: 'filter', action: 'filter.decision', parent_id: spanId(span), agent: 'jev-filter', target: it.evidence?.[0]?.path, target_kind: 'file',
                result: { id: it.id, category: it.category, keep: !a || a.relevant >= min, p: a ? +a.relevant.toFixed(3) : null, why: a?.why ?? null, engine: 'jev', cached: a?.cached ?? null, error: a ? undefined : clip(err, 120) },
                llm: a ? { model: 'typesafe/jev-latest', input_tokens: a.input, output_tokens: 0, total_tokens: a.input, cost_usd: a.cost } : undefined,
            });
            const s = tracer.startSpan('jev:' + it.id, { attributes: { 'openinference.span.kind': 'LLM', 'llm.model_name': 'jev-latest', 'llm.provider': 'typesafe', 'session.id': run.runId, 'input.value': it.title, 'output.value': a ? 'relevant ' + a.relevant.toFixed(3) + ', ' + a.why : 'failed: ' + err, 'llm.token_count.prompt': a?.input ?? 0, 'llm.cost.total': a?.cost ?? 0, 'arch.cached': !!a?.cached } }, trace.setSpan(context.active(), span));
            if (!a) s.setStatus({ code: SpanStatusCode.ERROR, message: err ?? 'failed' });
            s.end();
            if (a) {
                addLlmCall(run, { sessionId: 'jev', agent: 'jev-filter', model: 'typesafe/jev-latest', input: a.input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: a.input, cost: a.cost, ms, at: new Date().toISOString() });
                journal.append({ t: 'jev', scope: 'filter', id: it.id, answer: a });
                checkBudget(run);
            }
        },
    });
    span.setAttribute('output.value', res.before + ' -> ' + res.after + ' items');
    span.end();
    console.log('filter: ' + res.before + ' items, ' + res.after + ' kept, ' + res.dropped + ' dropped, ' + res.failed + ' failed; Jev $' + res.cost);
    return { ...res };
}

// ---- reduce -----------------------------------------------------------------------------------------
function registryText(): string {
    const file = args.registry ?? defaultRegistryPath(analysis.repoName);
    if (!existsSync(file)) return 'No rule registry exists for this repository (no recorded paradigm or rules); infer the paradigm from the notes.';
    const reg = loadRegistry(file);
    const rules = (o: string) => reg.rules.filter((r) => r.origin === o).map((r) => '- ' + r.id + ' [' + r.kind + ']: ' + r.statement + (r.review ? ' Review: ' + r.review : '') + (r.except_from?.length ? ' Exempt: ' + r.except_from.join(', ') : '')).join('\n');
    return ['Architecture paradigm recorded by the rule deriver:', ...reg.styles.map((s) => '- ' + s.name + ' (' + s.part + '): ' + s.description), '', "The repository's own rules (declared in its architecture tests):", rules('declared') || '- none', '', 'Rules the rule deriver added (style rubric and observed conventions):', rules('rubric') || '- none', rules('inferred')].join('\n');
}

async function reduce(run: RefRun, root: any) {
    const span = stepSpan('reduce', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId } }, root);
    const notes = loadNotes(path.join(outDir, 'filtered'));
    const items = notes.flatMap(allItems);
    run.ref.notes = new Map(items.map((i) => [i.id, i]));
    const current = graph.modules.map((m) => m.name);
    const byModule = new Map<string, NoteItem[]>();
    for (const it of items) (byModule.get(it.module) ?? byModule.set(it.module, []).get(it.module)!).push(it);
    const notesText = [...byModule].sort((x, y) => x[0].localeCompare(y[0])).map(([m, xs]) => '### ' + m + '\n' + xs.map(itemLine).join('\n')).join('\n\n');
    const modelId = args['reduce-model'] ?? args.model!;
    const reads = 10;
    const { s, model } = await session(run, 'reducer', 'reducer', modelId, 'high', prompt('reducer', { repo: analysis.repoName, current: current.join(', '), reads }), span, { readLimit: reads, searchLimit: 6 });
    await s.prompt([registryText(), '', graphText(graph, 120), '', '## Filtered notes of the map subagents (' + items.length + ')', '', notesText, '', 'Design the reference architecture and record it with record_reference.'].join('\n'), 'design');
    for (let k = 0; k < 3 && !run.ref.reference && !run.budgetExceeded; k++) await s.prompt('The reference architecture is not recorded yet. Call record_reference with the complete design (fix what the last rejection named), then reply.', 'record-' + k);
    s.dispose();
    if (!run.ref.reference) throw new Error('no reference architecture was recorded');
    const ref = run.ref.reference as Reference;
    const forbidden = forbiddenCurrentDeps(ref, graph.edges);
    writeFileSync(path.join(outDir, 'reference.json'), JSON.stringify({ repo: analysis.repoName, commit: analysis.commit, model: model.provider + '/' + model.id, notes: items.length, ...ref, forbiddenCurrentDependencies: forbidden }, null, 2) + '\n');
    writeFileSync(path.join(outDir, 'reference.md'), referenceMarkdown(ref, { repo: analysis.repoName, commit: analysis.commit, model: model.provider + '/' + model.id }, forbidden));
    emit({ kind: 'point', phase: 'reduce', action: 'reference.recorded', parent_id: spanId(span), agent: 'reducer', target: analysis.repoName, target_kind: 'repo', result: { paradigm: clip(ref.paradigm), modules: ref.modules.length, gaps: ref.gaps.length, rules: ref.rules.length, forbidden: forbidden.length } });
    for (const g of ref.gaps) emit({ kind: 'point', phase: 'reduce', action: 'gap', parent_id: spanId(span), agent: 'reducer', target: g.locations[0]?.path, target_kind: 'file', result: { id: g.id, kind: g.kind, severity: g.severity, modules: g.modules, title: clip(g.title) } });
    span.end();
    return { notesIn: items.length, targetModules: ref.modules.length, gaps: ref.gaps.length, rules: ref.rules.length, forbiddenCurrentDependencies: forbidden.length };
}

// ---- assign -----------------------------------------------------------------------------------------
/**
 * Projects the reference onto today's files: deterministic first (src/assign.ts), the assign agent for the files a split
 * current module leaves open (one session per module and batch of at most 300 files, no reading tools: paths and
 * top-level symbols only), then import neighbours for what the agent left. Writes current_files and current_symbols per
 * target module into reference.json and every assignment with how it was made into assignment.json.
 */
async function assign(run: RefRun, root: any) {
    const span = stepSpan('assign', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId } }, root);
    const refPath = path.join(outDir, 'reference.json');
    const ref = JSON.parse(readFileSync(refPath, 'utf8'));
    // current_files/current_symbols this phase wrote before are its own output, not the reduce agent's: start over
    if (ref.assignment_source === 'assign') for (const m of ref.modules) { delete m.current_files; delete m.current_symbols; }
    const files = units(analysis, part, ref);
    const mapped = targetsOf(ref);
    const { done, open } = assignDeterministic(ref, files);
    run.ref.assignTargets = mapped;
    run.ref.assignOpen = new Map(open.map((f) => [f.path, f]));
    run.ref.assigned = new Map();
    const byMod = new Map<string, UnitFile[]>();
    for (const f of open) (byMod.get(f.module) ?? byMod.set(f.module, []).get(f.module)!).push(f);
    const jobs: { mod: string; k: number; fs: UnitFile[] }[] = [];
    for (const [mod, fs] of [...byMod].sort((x, y) => x[0].localeCompare(y[0]))) for (let k = 0; k < fs.length; k += 300) jobs.push({ mod, k, fs: fs.slice(k, k + 300) });
    // Jobs finished before an interruption (--resume) keep what the agent assigned.
    const finishedJobs = resume ? journal.units('assign') : new Map();
    for (const r of finishedJobs.values()) for (const [k, t] of r.assigned ?? []) run.ref.assigned.set(k, t);
    if (finishedJobs.size) console.log('assign: ' + finishedJobs.size + ' of ' + jobs.length + ' agent jobs finished before the interruption');
    const jobId = (job: { mod: string; k: number }) => job.mod + '#' + job.k;
    const modelId = args['assign-model'] ?? args.model!;
    const isOpen = (f: UnitFile) => !run.ref.assigned!.has(f.path) && ![...run.ref.assigned!.keys()].some((k) => k.startsWith(f.path + '#'));
    const runJob = async (job: { mod: string; k: number; fs: UnitFile[] }) => {
        if (finishedJobs.has(jobId(job)) || run.budgetExceeded) return;
        const { s } = await session(run, 'assigner', 'assigner:' + job.mod, modelId, 'low', prompt('assigner', { repo: analysis.repoName }), span, {}, 'assigner:' + jobId(job));
        const m = ref.mapping.find((x: any) => x.current === job.mod);
        const tlist = (mapped.get(job.mod) ?? []).map((t) => { const x = ref.modules.find((y: any) => y.name === t); return '- ' + t + ' (' + x.kind + '): ' + x.responsibility + ' Owns: ' + x.owns.join('; ') + '. Public interface: ' + (x.public_interface.join('; ') || 'none'); });
        const flist = job.fs.map((f) => '- ' + f.path + (f.symbols.length ? ': ' + f.symbols.slice(0, 12).map((x) => x.name).join(', ') + (f.symbols.length > 12 ? ', ...' : '') : ''));
        await s.prompt(['Current module: ' + job.mod + (m ? ' (' + m.action + ': ' + m.detail + ')' : ''), '', 'Its target modules:', ...tlist, '', 'Files to assign (' + job.fs.length + '), with their top-level symbols:', ...flist, '', 'Assign every file with record_assignment.'].join('\n'), 'assign');
        for (let k = 0; k < 2 && job.fs.some(isOpen) && !run.budgetExceeded; k++) await s.prompt('Still unassigned: ' + job.fs.filter(isOpen).slice(0, 80).map((f) => f.path).join(', ') + '. Assign them with record_assignment, then reply done.', 'still-' + k);
        s.dispose();
        if (!run.budgetExceeded) {
            const paths = new Set(job.fs.map((f) => f.path));
            journal.append({ t: 'unit', scope: 'assign', id: jobId(job), status: 'done', assigned: [...run.ref.assigned!].filter(([k]) => paths.has(k.split('#')[0])) });
        }
    };
    const queue = jobs.slice();
    const conc = await openRouterConcurrency([modelId], Math.min(4, maxParallel), { budgetUsd: run.budget.usd });
    await Promise.all(Array.from({ length: Math.min(conc, queue.length) }, async () => { while (queue.length) await runJob(queue.shift()!); }));
    const agent: Assignment[] = [...run.ref.assigned].map(([k, t]) => { const [p, sym] = k.split('#'); return { path: p, ...(sym ? { symbol: sym } : {}), target: t, how: 'agent' as const }; });
    const byAgent = new Set(agent.map((x) => x.path));
    const imports = assignByImports(analysis, open.filter((f) => !byAgent.has(f.path)), [...done, ...agent]);
    const all = [...done, ...agent, ...imports];
    const placed = new Set(all.map((x) => x.path));
    const unassigned = files.filter((f) => !placed.has(f.path)).map((f) => f.path);
    const fields = toReferenceFields(ref, all);
    for (const m of ref.modules) Object.assign(m, fields.get(m.name));
    ref.assignment_source = 'assign';
    writeFileSync(refPath, JSON.stringify(ref, null, 2) + '\n');
    const how: Record<string, number> = {};
    for (const x of all) how[x.how] = (how[x.how] ?? 0) + 1;
    writeFileSync(path.join(outDir, 'assignment.json'), JSON.stringify({ files: files.length, how, unassigned, assignments: all }, null, 2) + '\n');
    span.end();
    console.log('assign: ' + files.length + ' files; ' + Object.entries(how).map(([k, v]) => k + ' ' + v).join(', ') + '; ' + unassigned.length + ' unassigned');
    return { files: files.length, ...how, unassigned: unassigned.length, agentJobs: jobs.length };
}

// ---- compare ----------------------------------------------------------------------------------------
async function compare(run: RefRun, root: any) {
    const dir = args['arch-run'] ?? runMeta().archRun;
    if (!dir) throw new Error('compare needs --arch-run <arch-agent run directory>');
    const span = stepSpan('compare', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId } }, root);
    const arch = loadArchRun(path.resolve(dir));
    const ref = JSON.parse(readFileSync(path.join(outDir, 'reference.json'), 'utf8'));
    const sel = selectArch(arch.findings);
    run.ref.archFindings = new Map(sel.map((f) => [f.id, f]));
    run.ref.requiredArch = sel.slice(0, 30).map((f) => f.id);
    run.ref.reference = ref;
    const must = new Set(run.ref.requiredArch);
    const rejected = (arch.verdicts?.candidates ?? arch.verdicts?.verdicts ?? []).filter((v: any) => v.verdict === 'rejected').slice(0, 40)
        .map((v: any) => '- ' + (v.path ?? (v.pair ?? []).join(' ~ ')) + ': ' + String(v.reason ?? '').replace(/\s+/g, ' ').slice(0, 200));
    const modelId = args['compare-model'] ?? args.model!;
    const reads = 6;
    const { s, model } = await session(run, 'comparer', 'comparer', modelId, 'medium', prompt('comparer', { repo: analysis.repoName, reads }), span, { readLimit: reads, searchLimit: 4 });
    await s.prompt([
        '## Reference architecture', '', 'Paradigm: ' + ref.paradigm, ref.summary, '', 'Target modules:', ...ref.modules.map((m: any) => '- ' + m.name + ' (' + m.kind + '): ' + m.responsibility + ' May depend on: ' + (m.may_depend_on.join(', ') || 'nothing')),
        '', 'Rules:', ...ref.rules.map((r: any) => '- ' + r.id + ': ' + r.statement), '', '## Reference gaps (' + ref.gaps.length + ', all must be answered)', ...ref.gaps.map(gapLine),
        '', '## arch-agent findings (' + sel.length + ' of ' + arch.findings.length + ': the review findings and the best rule-check findings, by rank)', ...sel.map((f) => archLine(f) + (must.has(f.id) ? ' [must answer]' : '')),
        ...(rejected.length ? ['', 'Candidates the arch-agent reviewers rejected as no problem (for reference):', ...rejected] : []),
        '', 'Curate the ranked list and record it with record_ranking.',
    ].join('\n'), 'rank');
    for (let k = 0; k < 3 && !run.ref.ranking && !run.budgetExceeded; k++) await s.prompt('The ranking is not recorded yet. Call record_ranking with all items and dropped entries (fix what the last rejection named), then reply.', 'record-' + k);
    s.dispose();
    if (!run.ref.ranking) throw new Error('no ranking was recorded');
    const cur = rankItems(run.ref.ranking.items, run.ref.archFindings, ref.gaps);
    writeFileSync(path.join(outDir, 'ranked.json'), JSON.stringify(toDepgraph(cur, run.ref.archFindings), null, 2) + '\n');
    writeFileSync(path.join(outDir, 'ranking-input.json'), JSON.stringify(run.ref.ranking, null, 2) + '\n');
    for (const c of cur) emit({ kind: 'point', phase: 'compare', action: 'compare.rank', parent_id: spanId(span), agent: 'comparer', target: c.locations[0]?.path, target_kind: 'file', result: { rank: c.rank, id: c.id, source: c.source, score: +c.score.toFixed(3), title: clip((c as any).title), arch_agent_ids: (c as any).arch_agent_ids ?? [], gap_ids: (c as any).gap_ids ?? [] } });
    writeFileSync(path.join(outDir, 'ranked.md'), rankedMarkdown(cur, run.ref.ranking.dropped, { repo: analysis.repoName, commit: analysis.commit, model: model.provider + '/' + model.id, archRun: path.basename(dir) }));
    const m = runMeta(); m.archRun = path.resolve(dir); writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(m, null, 2) + '\n');
    span.end();
    const by = (x: string) => cur.filter((c) => c.source === x).length;
    return { archFindings: arch.findings.length, archShown: sel.length, gaps: ref.gaps.length, ranked: cur.length, both: by('both'), archOnly: by('arch-agent'), referenceOnly: by('reference'), dropped: run.ref.ranking.dropped.length };
}

// ---- findings ---------------------------------------------------------------------------------------
/**
 * Reference-side findings from the reference agent's own work: the reference design, its gaps and the filtered notes.
 * The finder reads no code: every location comes from the evidence of the notes a finding cites (src/findings.ts).
 */
async function findings(run: RefRun, root: any) {
    const span = stepSpan('findings', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId } }, root);
    const items = loadNotes(path.join(outDir, 'filtered')).flatMap(allItems);
    run.ref.notes = new Map(items.map((i) => [i.id, i]));
    const ref = JSON.parse(readFileSync(path.join(outDir, 'reference.json'), 'utf8'));
    run.ref.reference = ref;
    run.ref.refFindings = [];
    run.ref.droppedGaps = [];
    const byModule = new Map<string, NoteItem[]>();
    for (const it of items) (byModule.get(it.module) ?? byModule.set(it.module, []).get(it.module)!).push(it);
    const notesText = [...byModule].sort((x, y) => x[0].localeCompare(y[0])).map(([m, xs]) => '### ' + m + '\n' + xs.map(itemLine).join('\n')).join('\n\n');
    const modelId = args['findings-model'] ?? args.model!;
    const { s, model } = await session(run, 'finder', 'finder', modelId, 'medium', prompt('finder', { repo: analysis.repoName }), span);
    await s.prompt([
        '## Reference architecture', '', 'Paradigm: ' + ref.paradigm, ref.summary, '', 'Target modules:', ...ref.modules.map((m: any) => '- ' + m.name + ' (' + m.kind + ', from ' + (m.current.join(', ') || 'new') + '): ' + m.responsibility + ' May depend on: ' + (m.may_depend_on.join(', ') || 'nothing')),
        '', 'Rules:', ...ref.rules.map((r: any) => '- ' + r.id + ': ' + r.statement),
        '', '## Gaps (' + ref.gaps.length + ', each must end up in a finding or in dropped_gaps)', ...ref.gaps.map((g: any) => gapLine(g) + ' notes: ' + (g.notes ?? []).join(', ')),
        '', '## Filtered notes of the map subagents (' + items.length + ')', '', notesText, '', 'Record the findings with record_findings.',
    ].join('\n'), 'find');
    const open = () => { const c = new Set([...run.ref.refFindings!.flatMap((f) => f.gap_ids ?? []), ...run.ref.droppedGaps!.map((d) => d.id)]); return ref.gaps.filter((g: any) => !c.has(g.id)).map((g: any) => g.id); };
    for (let k = 0; k < 3 && (!run.ref.refFindings!.length || open().length) && !run.budgetExceeded; k++) {
        await s.prompt(run.ref.refFindings!.length ? 'Gaps without a finding or a drop reason: ' + open().join(', ') + '. Record their findings (or drop them with the reason) with record_findings, then reply.' : 'No findings are recorded yet. Record them with record_findings (fix what the last rejection named), then reply.', 'more-' + k);
    }
    s.dispose();
    if (!run.ref.refFindings!.length) throw new Error('no findings were recorded');
    const fs = finalizeFindings(analysis, run.ref.refFindings!);
    writeFileSync(path.join(outDir, 'findings-reference.json'), JSON.stringify(fs, null, 2) + '\n');
    writeFileSync(path.join(outDir, 'findings-reference.md'), findingsMarkdown(fs, run.ref.droppedGaps!, { repo: analysis.repoName, commit: analysis.commit, model: model.provider + '/' + model.id }));
    for (const f of fs) emit({ kind: 'point', phase: 'findings', action: 'finding', parent_id: spanId(span), agent: 'finder', target: f.locations[0]?.path, target_kind: 'file', result: { id: f.id, kind: f.kind, severity: f.severity, gaps: f.gap_ids, title: clip(f.title) } });
    span.end();
    const sev = (x: string) => fs.filter((f) => f.severity === x).length;
    console.log('findings: ' + fs.length + ' (' + sev('high') + ' high, ' + sev('medium') + ' medium, ' + sev('low') + ' low), ' + fs.filter((f) => !f.gap_ids.length).length + ' from notes no gap covers; ' + open().length + ' gaps open, ' + run.ref.droppedGaps!.length + ' dropped');
    return { notes: items.length, gaps: ref.gaps.length, findings: fs.length, high: sev('high'), medium: sev('medium'), low: sev('low'), fromNotesOnly: fs.filter((f) => !f.gap_ids.length).length, gapsDropped: run.ref.droppedGaps!.length, gapsOpen: open().length };
}

// ---- synthesis --------------------------------------------------------------------------------------
/**
 * The final list: arch-agent's findings and the reference-side findings merged by the synthesis agent (record_ranking,
 * with reference finding ids in gap_ids), ranked as in compare. ranked.json keeps the depgraph --agent-findings shape;
 * an item lists the reference findings it merges (reference_ids) and the gaps they rest on (gap_ids).
 */
async function synthesis(run: RefRun, root: any) {
    const dir = args['arch-run'] ?? runMeta().archRun;
    if (!dir) throw new Error('synthesis needs --arch-run <arch-agent run directory>');
    const fpath = path.join(outDir, 'findings-reference.json');
    if (!existsSync(fpath)) throw new Error('synthesis needs findings-reference.json: run the findings phase first');
    const span = stepSpan('synthesis', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId } }, root);
    const arch = loadArchRun(path.resolve(dir));
    const ref = JSON.parse(readFileSync(path.join(outDir, 'reference.json'), 'utf8'));
    const rf: RefFinding[] = JSON.parse(readFileSync(fpath, 'utf8'));
    const sources = asSources(rf);
    const sel = selectArch(arch.findings);
    run.ref.archFindings = new Map(sel.map((f) => [f.id, f]));
    run.ref.requiredArch = sel.slice(0, 30).map((f) => f.id);
    run.ref.reference = { gaps: sources };
    const must = new Set(run.ref.requiredArch);
    const rejected = (arch.verdicts?.candidates ?? arch.verdicts?.verdicts ?? []).filter((v: any) => v.verdict === 'rejected').slice(0, 40)
        .map((v: any) => '- ' + (v.path ?? (v.pair ?? []).join(' ~ ')) + ': ' + String(v.reason ?? '').replace(/\s+/g, ' ').slice(0, 200));
    const modelId = args['synthesis-model'] ?? args.model!;
    const reads = 4;
    const reuse = args['reuse-ranking'] ? path.join(outDir, 'ranking-input.json') : null;
    let model: { provider: string; id: string };
    if (reuse) {
        if (!existsSync(reuse)) throw new Error('--reuse-ranking: no ranking-input.json in ' + outDir);
        run.ref.ranking = JSON.parse(readFileSync(reuse, 'utf8'));
        model = { provider: 'reused', id: 'ranking-input.json' };
        console.log('synthesis: reusing the recorded ranking ' + reuse + ' (no LLM call)');
    } else {
        const ses = await session(run, 'synthesizer', 'synthesizer', modelId, 'medium', prompt('synthesizer', { repo: analysis.repoName, reads }), span, { readLimit: reads, searchLimit: 3 });
        await ses.s.prompt([
            '## Reference architecture', '', 'Paradigm: ' + ref.paradigm, ref.summary, '', 'Target modules:', ...ref.modules.map((m: any) => '- ' + m.name + ' (' + m.kind + '): ' + m.responsibility + ' May depend on: ' + (m.may_depend_on.join(', ') || 'nothing')),
            '', 'Rules:', ...ref.rules.map((r: any) => '- ' + r.id + ': ' + r.statement),
            '', '## Gaps of the reference architecture (each is one change it proposes; the findings below name them)', ...(ref.gaps ?? []).map((g: any) => '- ' + g.id + ' (' + g.kind + ', ' + g.severity + ', modules ' + (g.modules ?? []).join(', ') + ') ' + g.title + ' | fix: ' + String(g.fix ?? '').replace(/\s+/g, ' ').slice(0, 200)),
            '', '## Reference-side findings (' + rf.length + ', all must be answered; cite them in gap_ids)', ...rf.map(findingLine),
            '', '## arch-agent findings (' + sel.length + ' of ' + arch.findings.length + ': the review findings and the best rule-check findings, by rank)', ...sel.map((f) => archLine(f) + (must.has(f.id) ? ' [must answer]' : '')),
            ...(rejected.length ? ['', 'Candidates the arch-agent reviewers rejected as no problem (for reference):', ...rejected] : []),
            '', 'Merge both lists into the final ranked list and record it with record_ranking.',
        ].join('\n'), 'rank');
        for (let k = 0; k < 3 && !run.ref.ranking && !run.budgetExceeded; k++) await ses.s.prompt('The ranking is not recorded yet. Call record_ranking with all items and dropped entries (fix what the last rejection named), then reply.', 'record-' + k);
        ses.s.dispose();
        model = ses.model;
    }
    if (!run.ref.ranking) throw new Error('no ranking was recorded');
    const res = writeSynthesis(run.ref.ranking, run.ref.archFindings, arch.findings, rf, sources, { repo: analysis.repoName, commit: analysis.commit, model: model.provider + '/' + model.id, archRun: path.basename(dir) });
    const cur = res.cur;
    for (const c of cur) emit({ kind: 'point', phase: 'synthesis', action: 'synthesis.rank', parent_id: spanId(span), agent: 'synthesizer', target: c.locations[0]?.path, target_kind: 'file', result: { rank: c.rank, id: c.id, source: c.source, score: +c.score.toFixed(3), title: clip((c as any).title), arch_agent_ids: (c as any).arch_agent_ids ?? [], reference_ids: (c as any).gap_ids ?? [] } });
    const m = runMeta(); m.archRun = path.resolve(dir); writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(m, null, 2) + '\n');
    span.end();
    const by = (x: string) => cur.filter((c) => c.source === x).length;
    console.log('synthesis: ' + cur.length + ' curated findings (' + by('both') + ' both, ' + by('arch-agent') + ' arch-agent, ' + by('reference') + ' reference; ' + res.bundled + ' bundled into others), ' + run.ref.ranking.dropped.length + ' dropped; ranked.json ' + res.out.length + ' with the arch-agent findings no item cites, for Fix first');
    return { archFindings: arch.findings.length, archShown: sel.length, referenceFindings: rf.length, ranked: cur.length, bundled: res.bundled, oneList: res.out.length, both: by('both'), archOnly: by('arch-agent'), referenceOnly: by('reference'), dropped: run.ref.ranking.dropped.length };
}

/** The deterministic part of synthesis, from the agent's recorded ranking: bundles, scores on arch-agent's scale, and
 *  writes ranked.json (the curated items plus every arch-agent finding they do not cite, for depgraph's Fix first),
 *  ranked.md (the curated items, by that score) and ranking-input.json. */
function writeSynthesis(ranking: any, shown: Map<string, any>, archAll: any[], rf: RefFinding[], sources: any[], meta: { repo: string; commit: string; model: string; archRun: string }) {
    const { items, bundled } = bundleItems(ranking.items, shown, (p) => analysis.file(p)?.module ?? null);
    const ranked0 = rankItems(items, shown, sources);
    const byF = new Map(rf.map((f) => [f.id, f]));
    const curated = toDepgraph(ranked0, shown).map((x: any) => ({ ...x, reference_ids: x.gap_ids, gap_ids: [...new Set(x.gap_ids.flatMap((id: string) => byF.get(id)?.gap_ids ?? []))] }));
    const refScore = (locations: any[]) => { const f: any = { origin: 'review', kind: 'other', locations }; scoreFinding(analysis, f); return f.score; };
    const srcBy = new Map(sources.map((g: any) => [g.id, g.locations]));
    const out = oneList(ranked0, curated, archAll, refScore, (id) => srcBy.get(id) ?? []);
    const pos = new Map(out.map((x, k) => [x.id, k]));
    const cur = [...ranked0].sort((a, b) => pos.get(a.id)! - pos.get(b.id)!).map((c, k) => ({ ...c, rank: k + 1, score: out[pos.get(c.id)!].score }));
    writeFileSync(path.join(outDir, 'ranked.json'), JSON.stringify(out, null, 2) + '\n');
    writeFileSync(path.join(outDir, 'ranking-input.json'), JSON.stringify(ranking, null, 2) + '\n');
    const intro = 'arch-agent findings (' + meta.archRun + ') merged with the reference-side findings (findings-reference.json) by the synthesis agent (' + meta.model + '); items one change fixes (the same forbidden target, the same pair of modules) are bundled (' + bundled + ' merged). '
        + 'The order that counts is depgraph\'s Fix first: ranked.json joins it through --agent-findings with every arch-agent finding no item cites (' + (out.length - cur.length) + '). '
        + 'The items below are ordered by the score Fix first reads, on arch-agent\'s scale: the sum of the scores of the arch-agent findings an item fixes, else arch-agent\'s score of a review finding at its first location, x 1.25 when both sides found it. Impact, effort and confidence are the agent\'s.';
    writeFileSync(path.join(outDir, 'ranked.md'), rankedMarkdown(cur, ranking.dropped, meta, intro).replace(/; gaps /g, '; reference findings '));
    return { cur, out, bundled };
}

const fns: Record<string, (run: RefRun, root: any) => Promise<Record<string, unknown>>> = { map, filter, reduce, assign, findings, synthesis, compare };
try {
    if (command === 'score') {
        if (!args.truth || !args.matches) throw new Error('score needs --truth and --matches');
        const truth = JSON.parse(readFileSync(args.truth, 'utf8')), matches = JSON.parse(readFileSync(args.matches, 'utf8'));
        const ref = JSON.parse(readFileSync(path.join(outDir, 'reference.json'), 'utf8'));
        const res = { truth: path.resolve(args.truth), matches: path.resolve(args.matches), inScope: score(truth, ref, matches), all: score(truth, ref, matches, false) };
        writeFileSync(path.join(outDir, 'score.json'), JSON.stringify(res, null, 2) + '\n');
        console.log(JSON.stringify(res.inScope, null, 2));
    } else if (command === 'eval') {
        const res = evalRun(analysis, outDir, args['arch-run'] ?? runMeta().archRun, args.goldens ?? path.join(REPO_ROOT, 'analysis', 'goldens', analysis.repoName));
        writeFileSync(path.join(outDir, 'eval.json'), JSON.stringify(res, null, 2) + '\n');
        console.log(JSON.stringify(res.summary, null, 2));
    } else {
        const listed = args.phases ? args.phases.split(',').map((p) => p.trim()).filter(Boolean) : null;
        for (const p of listed ?? []) if (!fns[p]) throw new Error('--phases: unknown phase ' + p + ' (' + Object.keys(fns).join(', ') + ')');
        const todo = command === 'run' ? listed ?? PHASES.filter((p) => p !== 'synthesis' || args['arch-run'] || meta0?.archRun) : [command];
        if (!fns[todo[0]]) throw new Error('unknown command ' + command);
        // a synthesis that reuses the recorded ranking is its own phase record, so the LLM run's cost and time stay in run.json
        for (const p of todo) {
            const name = p === 'synthesis' && args['reuse-ranking'] ? 'synthesis-reuse' : p;
            const review = RANKS_REVIEW.includes(p) ? reviewHash() : undefined;
            // --resume: a phase that finished before the interruption keeps its output, unless it ranked a review that has
            // changed since (a resume continued it).
            const outdated = resume && !!review && journal.records(name, 'meta').some((r) => r.review !== review);
            if (outdated) {
                const m = runMeta();
                delete m.phases[name];
                writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(m, null, 2) + '\n');
                journal.reset(name, ['llm', 'llm-start']);
                console.log('phase ' + name + ': the review changed since it ran, running it again');
            } else if (resume && runMeta().phases?.[name]?.status === 'finished') { console.log('phase ' + name + ': finished before the interruption, kept'); continue; }
            await phase(name, fns[p], review, outdated);
        }
        console.log('output: ' + outDir);
    }
} catch (e) { if (!process.exitCode) process.exitCode = 1; console.error((e as Error).message); }
finally { await closeHarnesses(); closeTrace(); await tracing.shutdown(); }
