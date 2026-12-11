/**
 * The review step: split the scope into units (a module, or slices of a large module by layer), then run one reviewer
 * session per unit, several at a time. A reviewer reads the unit's most important code until its weighted coverage
 * reaches the target; when it stops short, it is asked once more with the files still to read.
 *
 * With the dossier interface a reviewer starts from its unit's dossier instead (src/dossier.ts) and is done when every
 * candidate has a verdict; candidates left open are named once more.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { context, trace } from '@opentelemetry/api';
import type { Analysis, FileRec } from './analysis.ts';
import { fileWeight } from './coverage.ts';
import { nextEvidenceId, type RunState, type Unit } from './run-state.ts';
import { DOSSIER_TOOLS, REVIEW_TOOLS } from './extension.ts';
import { dossierText, explorePrompt, openCandidates, statusLine, type Dossier } from './dossier.ts';
import { APP, newSession, type CompactionOptions } from './session.ts';
import { replayJournal, scopeOf } from './harness/common.ts';
import { crashPoint } from './crash.ts';
import archAgentExtension from './extension.ts';
import { emit, spanId } from './pipeline-trace.ts';

/** Units of at most `maxLines` code lines: whole modules, large modules split by layer (and a large layer by path). */
export function planUnits(a: Analysis, part: string, modules: string[] | null, maxLines = 12000): Unit[] {
    const byModule = new Map<string, FileRec[]>();
    for (const f of a.visibleFiles()) {
        if (f.part !== part || !f.module || (modules && !modules.includes(f.module))) continue;
        (byModule.get(f.module) ?? byModule.set(f.module, []).get(f.module)!).push(f);
    }
    const units: Unit[] = [];
    const lines = (fs: FileRec[]) => fs.reduce((s, f) => s + (a.lineCount(f.path) ?? f.loc), 0);
    for (const [module, files] of [...byModule].sort((x, y) => x[0].localeCompare(y[0]))) {
        const total = lines(files);
        if (total <= maxLines) { units.push({ id: module, module, layers: null, files, lines: total }); continue; }
        const byLayer = new Map<string, FileRec[]>();
        for (const f of files) (byLayer.get(f.layer ?? '(root)') ?? byLayer.set(f.layer ?? '(root)', []).get(f.layer ?? '(root)')!).push(f);
        const bins: { layers: string[]; files: FileRec[]; lines: number }[] = [];
        for (const [layer, fs] of [...byLayer].sort((x, y) => lines(y[1]) - lines(x[1]))) {
            const n = lines(fs);
            if (n > maxLines) {
                // One layer larger than a unit: slices by path order.
                const sorted = [...fs].sort((x, y) => x.path.localeCompare(y.path));
                let cur: FileRec[] = [], cl = 0, k = 1;
                for (const f of sorted) {
                    const fl = a.lineCount(f.path) ?? f.loc;
                    if (cl + fl > maxLines && cur.length) { bins.push({ layers: [`${layer}#${k++}`], files: cur, lines: cl }); cur = []; cl = 0; }
                    cur.push(f); cl += fl;
                }
                if (cur.length) bins.push({ layers: [`${layer}#${k}`], files: cur, lines: cl });
                continue;
            }
            const bin = bins.find((b) => !b.layers[0].includes('#') && b.lines + n <= maxLines);
            if (bin) { bin.layers.push(layer); bin.files.push(...fs); bin.lines += n; }
            else bins.push({ layers: [layer], files: [...fs], lines: n });
        }
        bins.forEach((b, k) => units.push({ id: `${module}/${k + 1}`, module, layers: b.layers, files: b.files, lines: b.lines }));
    }
    return units;
}

function unitPrompt(run: RunState, u: Unit): string {
    const a = run.analysis;
    const total = u.files.reduce((s, f) => s + fileWeight(a, f), 0) || 1;
    const ranked = [...u.files].sort((x, y) => fileWeight(a, y) - fileWeight(a, x));
    let acc = 0;
    const core: string[] = [];
    for (const f of ranked) {
        if (acc >= run.coverageTarget + 0.1 || core.length >= 40) break;
        acc += fileWeight(a, f) / total;
        core.push(`${f.path} (${f.loc} LOC, layer ${f.layer ?? '-'}, ${((fileWeight(a, f) / total) * 100).toFixed(1)}%)`);
    }
    const roots = [...new Set(u.files.map((f) => f.path.split('/').slice(0, 8).join('/')))];
    return [
        `Review unit ${u.id}: module ${u.module}${u.layers ? `, layers ${u.layers.join(', ')} only` : ''}. ${u.files.length} production files, ${u.lines} lines.`,
        `Module root: ${roots.join(', ')}.`,
        `Coverage target: ${(run.coverageTarget * 100).toFixed(0)}% of the unit's weight (structural importance), not of every line.`,
        `The files the unit is built around, by weight (reading these reaches the target):`,
        ...core.map((x) => `- ${x}`),
        '',
        'Follow your method. Record every architecture problem you confirm with record_finding, then reply with a short summary.',
    ].join('\n');
}

export async function runReview(run: RunState, units: Unit[], opts: { runtime: any; model: any; thinking: string; concurrency: number; systemPrompt: string; compaction?: CompactionOptions; done?: Map<string, RestoredUnit> }) {
    const tracer = trace.getTracer('arch-agent');
    const phase = tracer.startSpan('phase:review', { attributes: { 'openinference.span.kind': 'CHAIN', 'session.id': run.runId, 'input.value': `${units.length} units, coverage target ${run.coverageTarget}` } }, trace.setSpan(context.active(), run.rootSpan));
    const phaseT0 = performance.now();
    emit({ kind: 'start', phase: 'review', action: 'review.run', span_id: spanId(phase), parent_id: spanId(run.rootSpan) ?? null, args: { units: units.length, concurrency: opts.concurrency, interface: run.interface } });
    const results: { unit: string; status: string; followUps: number; restored?: boolean }[] = [];
    // Units a resumed run finished before it was interrupted: their findings and verdicts are restored, not reviewed again.
    for (const u of units) {
        const d = opts.done?.get(u.id);
        if (d) { results.push({ unit: u.id, status: 'done', followUps: d.followUps, restored: true }); console.log(`  unit ${u.id}: done before the interruption, restored`); }
    }
    const queue = units.filter((u) => !opts.done?.has(u.id));
    const worker = async () => {
        for (let u = queue.shift(); u; u = queue.shift()) {
            if (run.budgetExceeded) { results.push({ unit: u.id, status: `skipped: ${run.budgetExceeded}`, followUps: 0 }); continue; }
            const dossier = run.interface === 'dossier' ? run.dossiers?.get(u.id) : undefined;
            const key = `${scopeOf(run)}:${u.id}`;
            run.units.set(key, u);
            run.sessions.set(key, { agent: `reviewer:${u.id}` });
            const session = await newSession({ key, state: { unit: u.id }, runtime: opts.runtime, model: opts.model, thinking: opts.thinking, systemPrompt: opts.systemPrompt, tools: dossier ? DOSSIER_TOOLS : REVIEW_TOOLS, compaction: opts.compaction });
            const id = session.sessionId;
            run.units.set(id, u);
            run.sessions.set(id, { agent: `reviewer:${u.id}` });
            run.parentSpans.set(id, phase);
            const log = (e: any) => { if (e.type === 'tool_execution_start' && ['record_finding', 'record_verdict'].includes(e.toolName)) console.log(`  [reviewer:${u!.id}] ${e.toolName} ${e.args?.candidate ? `${e.args.candidate} ${e.args.verdict}: ` : ''}${String(e.args?.title ?? e.args?.reason ?? '').slice(0, 100)}`); };
            session.subscribe(log);
            let status = 'done', followUps = 0;
            try {
                if (dossier) {
                    await session.prompt(dossierEvidence(run, id, u, dossier, 'candidates'), 'dossier');
                    while (followUps < 2 && !run.budgetExceeded && openCandidates(dossier).length) {
                        followUps++;
                        await session.prompt(`${statusLine(dossier)} Give each of them a verdict with record_verdict (confirmed with the lines, or rejected with the reason), then reply.`, `verdicts-${followUps}`);
                    }
                    // The stop rule's second half: one exploration round over files no signal named.
                    dossier.phase = 'explore';
                    if (!run.budgetExceeded && dossier.freeReads > dossier.other.size) await session.prompt(dossierEvidence(run, id, u, dossier, 'exploration'), 'explore');
                } else await session.prompt(unitPrompt(run, u), 'unit');
                while (!dossier && followUps < 2 && !run.budgetExceeded && run.coverage!.of(u.files).weighted < run.coverageTarget) {
                    followUps++;
                    const next = run.coverage!.nextToRead(u.files, 10).map((x) => `- ${x.f.path} (${(x.w * 100).toFixed(1)}% of the weight)`).join('\n');
                    const c = run.coverage!.of(u.files);
                    await session.prompt(`Your weighted coverage is ${(c.weighted * 100).toFixed(1)}%, below the target of ${(run.coverageTarget * 100).toFixed(0)}%. Read these files next, record any problems you confirm, then reply:\n${next}`, `coverage-${followUps}`);
                }
            } catch (e) { status = `error: ${(e as Error).message}`; console.error(`reviewer ${u.id}:`, e); }
            if (run.budgetExceeded) status = `stopped: ${run.budgetExceeded}`;
            const c = run.coverage!.of(u.files);
            const verdicts = dossier ? `, candidates ${dossier.candidates.filter((x) => x.verdict === 'confirmed').length} confirmed / ${dossier.candidates.filter((x) => x.verdict === 'rejected').length} rejected / ${openCandidates(dossier).length} open, ${dossier.other.size} other files read` : '';
            console.log(`  unit ${u.id}: ${status}${verdicts}, weighted ${(c.weighted * 100).toFixed(0)}%, lines ${(c.lineShare * 100).toFixed(0)}%, ${run.findings.filter((f) => f.unit === u!.id).length} findings`);
            results.push({ unit: u.id, status, followUps });
            if (status === 'done') {
                run.journal?.append({ t: 'unit', scope: scopeOf(run), id: u.id, status: 'done', session: id, followUps });
                crashPoint('unit_done');
            }
            emit({ kind: 'point', phase: 'review', action: 'unit.done', parent_id: spanId(phase), target: u.id, target_kind: 'unit', status: status === 'done' ? 'ok' : 'error', result: { status, followUps, findings: run.findings.filter((f) => f.unit === u!.id).length, confirmed: dossier?.candidates.filter((x) => x.verdict === 'confirmed').length, rejected: dossier?.candidates.filter((x) => x.verdict === 'rejected').length, open: dossier ? openCandidates(dossier).length : undefined } });
            session.dispose();
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
    phase.setAttribute('output.value', `${results.filter((r) => r.status === 'done').length}/${units.length} units done`);
    phase.end();
    emit({ kind: 'end', phase: 'review', action: 'review.run', span_id: spanId(phase), parent_id: spanId(run.rootSpan) ?? null, duration_ms: Math.round(performance.now() - phaseT0), result: { done: results.filter((r) => r.status === 'done').length, units: units.length } });
    return results;
}

/** A unit restored from the journal. */
export interface RestoredUnit { followUps: number }

/**
 * The dossier (or its exploration round) is evidence like a tool result: its lines can be cited. It is registered like a
 * tool call (journaled under a stable call id), so a resume replays it in its place and a unit that continues does not
 * register it twice.
 */
function dossierEvidence(run: RunState, key: string, u: Unit, dossier: Dossier, what: 'candidates' | 'exploration'): string {
    const o = what === 'candidates' ? dossierText(run, u, dossier) : explorePrompt(run, dossier);
    const text = o.text();
    const callId = `${key}:dossier:${what}`;
    const prior = run.journal?.tool(scopeOf(run), callId);
    if (prior) return `evidence_id: ${prior.result.details.evidenceId}\n${text}`;
    const eid = nextEvidenceId(run);
    run.evidence.set(eid, { id: eid, tool: 'dossier', args: { unit: u.id, part: what }, sessionId: key, paths: o.paths, lines: o.locs, chars: text.length });
    run.journal?.append({ t: 'tool', scope: scopeOf(run), session: key, callId, name: '@dossier', args: { unit: u.id, part: what }, result: { content: [], details: { evidenceId: eid } }, isError: false });
    return `evidence_id: ${eid}\n${text}`;
}

/** The pseudo tool of a journaled dossier registration, for the replay. */
function dossierTool(run: RunState, units: Unit[]) {
    return (pi: any) => pi.registerTool({
        name: '@dossier', description: 'dossier evidence (journal replay only)', parameters: {},
        execute: async (_id: string, p: any, _s: unknown, _u: unknown, ctx: any) => {
            const u = units.find((x) => x.id === p.unit);
            const d = u && run.dossiers?.get(u.id);
            if (!u || !d) return {};
            if (p.part === 'exploration') d.phase = 'explore';
            const o = p.part === 'candidates' ? dossierText(run, u, d) : explorePrompt(run, d);
            const eid = nextEvidenceId(run);
            run.evidence.set(eid, { id: eid, tool: 'dossier', args: { unit: u.id, part: p.part }, sessionId: ctx.sessionManager.getSessionId(), paths: o.paths, lines: o.locs, chars: o.text().length });
            return {};
        },
    });
}

/**
 * Restores a review from the run journal (--resume) by replaying it (src/harness/common.ts): every LLM call (so the
 * spend counts against the budget again), every tool call and dossier registration in order (evidence, reads, verdicts,
 * findings, refused writes), and the reviewer sessions. Call it after the dossiers are built and run.coverage exists.
 * Returns the finished units, which are not reviewed again; a unit that was interrupted continues its session.
 */
export async function restoreReview(run: RunState, units: Unit[]) {
    const byId = new Map(units.map((u) => [u.id, u]));
    const restored = await replayJournal(run, [archAgentExtension, dossierTool(run, units)], (r) => {
        const u = byId.get(String(r.state?.unit));
        if (!u) return;
        run.units.set(r.key, u);
        run.sessions.set(r.key, { agent: `reviewer:${u.id}` });
    });
    const done = new Map<string, RestoredUnit>();
    for (const [id, r] of restored.units) if (byId.has(id) && r.status === 'done') done.set(id, { followUps: r.followUps ?? 0 });
    return { done, restored };
}

export const prompt = (name: string) => readFileSync(path.join(APP, 'prompts', name), 'utf8');
