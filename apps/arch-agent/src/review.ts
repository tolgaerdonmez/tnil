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
import { checkBudget, nextEvidenceId, type RunState, type Unit } from './run-state.ts';
import { DOSSIER_TOOLS, REVIEW_TOOLS } from './extension.ts';
import { dossierText, explorePrompt, openCandidates, statusLine, type Dossier } from './dossier.ts';
import { APP, newSession, type CompactionOptions } from './session.ts';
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
            const session = await newSession({ runtime: opts.runtime, model: opts.model, thinking: opts.thinking, systemPrompt: opts.systemPrompt, tools: dossier ? DOSSIER_TOOLS : REVIEW_TOOLS, compaction: opts.compaction });
            const id = session.sessionId;
            run.units.set(id, u);
            run.sessions.set(id, { agent: `reviewer:${u.id}` });
            run.parentSpans.set(id, phase);
            const log = (e: any) => { if (e.type === 'tool_execution_start' && ['record_finding', 'record_verdict'].includes(e.toolName)) console.log(`  [reviewer:${u!.id}] ${e.toolName} ${e.args?.candidate ? `${e.args.candidate} ${e.args.verdict}: ` : ''}${String(e.args?.title ?? e.args?.reason ?? '').slice(0, 100)}`); };
            session.subscribe(log);
            let status = 'done', followUps = 0;
            try {
                if (dossier) {
                    // The dossier is evidence like a tool result: its lines can be cited.
                    const asEvidence = (o: { text(): string; paths: Set<string>; locs: Set<string> }, what: string) => {
                        const eid = nextEvidenceId(run), text = o.text();
                        run.evidence.set(eid, { id: eid, tool: 'dossier', args: { unit: u!.id, part: what }, sessionId: id, paths: o.paths, lines: o.locs, chars: text.length });
                        return `evidence_id: ${eid}\n${text}`;
                    };
                    await session.prompt(asEvidence(dossierText(run, u, dossier), 'candidates'));
                    while (followUps < 2 && !run.budgetExceeded && openCandidates(dossier).length) {
                        followUps++;
                        await session.prompt(`${statusLine(dossier)} Give each of them a verdict with record_verdict (confirmed with the lines, or rejected with the reason), then reply.`);
                    }
                    // The stop rule's second half: one exploration round over files no signal named.
                    dossier.phase = 'explore';
                    if (!run.budgetExceeded && dossier.freeReads > dossier.other.size) await session.prompt(asEvidence(explorePrompt(run, dossier), 'exploration'));
                } else await session.prompt(unitPrompt(run, u));
                while (!dossier && followUps < 2 && !run.budgetExceeded && run.coverage!.of(u.files).weighted < run.coverageTarget) {
                    followUps++;
                    const next = run.coverage!.nextToRead(u.files, 10).map((x) => `- ${x.f.path} (${(x.w * 100).toFixed(1)}% of the weight)`).join('\n');
                    const c = run.coverage!.of(u.files);
                    await session.prompt(`Your weighted coverage is ${(c.weighted * 100).toFixed(1)}%, below the target of ${(run.coverageTarget * 100).toFixed(0)}%. Read these files next, record any problems you confirm, then reply:\n${next}`);
                }
            } catch (e) { status = `error: ${(e as Error).message}`; console.error(`reviewer ${u.id}:`, e); }
            if (run.budgetExceeded) status = `stopped: ${run.budgetExceeded}`;
            const c = run.coverage!.of(u.files);
            const verdicts = dossier ? `, candidates ${dossier.candidates.filter((x) => x.verdict === 'confirmed').length} confirmed / ${dossier.candidates.filter((x) => x.verdict === 'rejected').length} rejected / ${openCandidates(dossier).length} open, ${dossier.other.size} other files read` : '';
            console.log(`  unit ${u.id}: ${status}${verdicts}, weighted ${(c.weighted * 100).toFixed(0)}%, lines ${(c.lineShare * 100).toFixed(0)}%, ${run.findings.filter((f) => f.unit === u!.id).length} findings`);
            results.push({ unit: u.id, status, followUps });
            if (status === 'done') run.journal?.append(unitRecord(run, u, id, dossier, followUps));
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

/** The journal record of a finished unit: its findings, its dossier's verdicts and reading, the evidence its session saw. */
export function unitRecord(run: RunState, u: Unit, sessionId: string, dossier: Dossier | undefined, followUps: number) {
    return {
        t: 'unit' as const, scope: run.journalScope ?? 'review', id: u.id, status: 'done', session: sessionId, followUps,
        findings: run.findings.filter((f) => f.unit === u.id && f.origin !== 'rule-check'),
        dossier: dossier ? { phase: dossier.phase, refused: dossier.refused, other: [...dossier.other], candidates: dossier.candidates.map((c) => ({ id: c.id, verdict: c.verdict ?? null, reason: c.reason ?? null, findings: c.findings })) } : null,
        evidence: [...run.evidence.values()].filter((e) => e.sessionId === sessionId).map((e) => ({ ...e, paths: [...e.paths], lines: [...e.lines] })),
    };
}

/**
 * Restores a review from the run journal (--resume): every LLM call (so the spend counts against the budget again), the
 * reads (coverage), the refused writes, and each finished unit's findings, verdicts, reading and evidence. Call it after
 * the dossiers are built and run.coverage exists. Returns the finished units; the others are reviewed from the start.
 */
export function restoreReview(run: RunState, units: Unit[]): Map<string, RestoredUnit> {
    const j = run.journal;
    const done = new Map<string, RestoredUnit>();
    if (!j) return done;
    const scope = run.journalScope ?? 'review';
    for (const r of j.records(scope)) {
        if (r.t === 'llm') run.llmCalls.push(r.call);
        else if (r.t === 'read') run.coverage?.record(r.path, r.start, r.end);
        else if (r.t === 'rejected') run.rejected.push(r.entry);
    }
    const byId = new Map(units.map((u) => [u.id, u]));
    for (const [id, r] of j.units(scope)) {
        const u = byId.get(id);
        if (!u || r.status !== 'done') continue;
        run.units.set(r.session, u);
        run.sessions.set(r.session, { agent: `reviewer:${id}` });
        for (const e of r.evidence ?? []) run.evidence.set(e.id, { ...e, paths: new Set(e.paths), lines: new Set(e.lines) });
        run.findings.push(...(r.findings ?? []));
        const d = run.dossiers?.get(id);
        if (d && r.dossier) {
            d.phase = r.dossier.phase;
            d.refused = r.dossier.refused;
            d.other = new Set(r.dossier.other);
            for (const c of r.dossier.candidates) {
                const x = d.candidates.find((y) => y.id === c.id);
                if (!x) continue;
                if (c.verdict) x.verdict = c.verdict; else delete x.verdict;
                if (c.reason) x.reason = c.reason; else delete x.reason;
                x.findings = [...c.findings];
            }
        }
        done.set(id, { followUps: r.followUps ?? 0 });
    }
    checkBudget(run);
    return done;
}

export const prompt = (name: string) => readFileSync(path.join(APP, 'prompts', name), 'utf8');
