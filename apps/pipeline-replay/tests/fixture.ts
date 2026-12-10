/**
 * A small synthetic run: every component's typical events, the arch-reference phases included, over a
 * six-file graph. Times are explicit so the tests can check the replay's clock.
 */
import type { TraceEvent } from '../src/events.ts';

export const TRACE_ID = 'ab'.repeat(16);
const id = (n: number) => n.toString(16).padStart(16, '0');
const T0 = Date.parse('2026-11-28T10:00:00.000Z');

export function fixtureEvents(): TraceEvent[] {
    const out: TraceEvent[] = [];
    const ev = (ms: number, e: Partial<TraceEvent>) => out.push({ v: 1, ts: new Date(T0 + ms).toISOString(), run_id: 'r1', ...e } as TraceEvent);
    const span = (s: number, e: number, sid: number, parent: number | null, component: string, phase: string, action: string, extra: Partial<TraceEvent> = {}, result?: Record<string, unknown>, endExtra: Partial<TraceEvent> = {}) => {
        ev(s, { kind: 'start', component, phase, action, span_id: id(sid), parent_id: parent === null ? undefined : id(parent), ...extra });
        return () => ev(e, { kind: 'end', component, phase, action, span_id: id(sid), parent_id: parent === null ? undefined : id(parent), status: 'ok', duration_ms: e - s, result, target: extra.target, target_kind: extra.target_kind, agent: extra.agent, ...endExtra });
    };
    const endRun = span(0, 100000, 1, null, 'pipeline', 'pipeline', 'pipeline.run', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    // lint-aggregator: one backend, two files with findings, then a long idle gap (the tool running).
    const endLint = span(10, 30000, 2, 1, 'pipeline', 'lint-aggregator', 'stage.run', { target: 'lint-aggregator', target_kind: 'component' });
    const endScan = span(20, 29900, 3, 2, 'lint-aggregator', 'scan', 'lintagg.scan', { target: 'demo', target_kind: 'repo' });
    const endPmd = span(30, 29000, 4, 3, 'lint-aggregator', 'backend', 'backend.run', { target: 'pmd/baseline', target_kind: 'tool', args: { languages: ['java'] } }, { status: 'ok', findings: 3, files: 4 });
    ev(28990, { kind: 'point', component: 'lint-aggregator', phase: 'backend', action: 'file.findings', parent_id: id(4), target: 'src/a/A.java', target_kind: 'file', args: { backend: 'pmd', ruleset: 'baseline' }, result: { findings: 2 } });
    ev(28991, { kind: 'point', component: 'lint-aggregator', phase: 'backend', action: 'file.findings', parent_id: id(4), target: 'src/b/B.java', target_kind: 'file', args: { backend: 'pmd', ruleset: 'baseline' }, result: { findings: 1 } });
    endPmd(); endScan(); endLint();
    // depgraph: scan, imports, groups, clustering, a rule violation, Fix first.
    const endDg = span(30010, 40000, 5, 1, 'pipeline', 'depgraph', 'stage.run', { target: 'depgraph', target_kind: 'component' });
    const endBuild = span(30020, 39900, 6, 5, 'depgraph', 'build', 'depgraph.build', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    const endFiles = span(30030, 30100, 7, 6, 'depgraph', 'scan', 'files.scan');
    ['src/a/A.java', 'src/a/A2.java', 'src/b/B.java', 'src/b/B2.java', 'web/x.ts', 'web/y.ts'].forEach((f, k) => ev(30040 + k, { kind: 'point', component: 'depgraph', phase: 'scan', action: 'scan.file', parent_id: id(7), target: f, target_kind: 'file' }));
    endFiles();
    span(30200, 30300, 8, 6, 'depgraph', 'imports', 'imports.java.resolve', { target: 'Java', target_kind: 'language' }, { edges: 3 })();
    span(30400, 30420, 9, 6, 'depgraph', 'groups', 'groups.build', {}, { groups: 3 })();
    const endCl = span(30500, 30600, 10, 6, 'depgraph', 'clustering', 'clustering.run');
    span(30510, 30520, 11, 10, 'depgraph', 'clustering', 'cluster.seed', { target: 'louvain#1', target_kind: 'run' }, { clusters: 2 })();
    endCl();
    ev(31000, { kind: 'point', component: 'depgraph', phase: 'architecture', action: 'rule.violation', parent_id: id(6), target: 'src/a/A.java', target_kind: 'file', args: { rule: 'module-access', to: 'src/b/B2.java' } });
    ev(31100, { kind: 'point', component: 'depgraph', phase: 'fixfirst', action: 'fixfirst.item', parent_id: id(6), target: 'src/a/A.java', target_kind: 'file', result: { rank: 1, title: 'A depends on B internals' } });
    endBuild(); endDg();
    // arch-agent: a reviewer that reads a file, calls the model and records a verdict.
    const endAa = span(40010, 60000, 12, 1, 'pipeline', 'arch-agent', 'stage.run', { target: 'arch-agent', target_kind: 'component' });
    const endRun2 = span(40020, 59900, 13, 12, 'arch-agent', 'run', 'arch-agent.run', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    const endRev = span(41000, 59000, 14, 13, 'arch-agent', 'review', 'agent.session', { agent: 'reviewer:a', target: 'a', target_kind: 'unit', args: { module: 'a', files: 2 } }, { llm_calls: 1 });
    span(41100, 45000, 15, 14, 'arch-agent', 'review', 'llm.call', { agent: 'reviewer:a', target: 'openrouter-env/openai/gpt-6-luna', target_kind: 'model' }, { tool_calls: ['read_file'] },
        { llm: { model: 'openrouter-env/openai/gpt-6-luna', input_tokens: 1000, output_tokens: 200, total_tokens: 1200, cost_usd: 0.002 } })();
    span(45100, 45200, 16, 14, 'arch-agent', 'review', 'tool.call', { agent: 'reviewer:a', target: 'src/a/A.java', target_kind: 'file', args: { tool: 'read_file' } }, { chars: 900 })();
    ev(46000, { kind: 'point', component: 'arch-agent', phase: 'review', action: 'verdict', parent_id: id(14), agent: 'reviewer:a', target: 'src/a/A.java', target_kind: 'file', result: { candidate: 'a:K1', verdict: 'confirmed', title: 'Service reaches into b' } });
    endRev(); endRun2(); endAa();
    // arch-reference: a phase span per phase; a map subagent on module a, its note, Jev's decision, a gap, a ranked fix.
    const endRef = span(60010, 99000, 17, 1, 'pipeline', 'arch-reference', 'stage.run', { target: 'arch-reference', target_kind: 'component' });
    const endMapPhase = span(60020, 70500, 18, 17, 'arch-reference', 'map', 'phase.run', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    ev(60050, { kind: 'point', component: 'arch-reference', phase: 'map', action: 'group.dispatch', parent_id: id(18), agent: 'mapper:a', target: 'a', target_kind: 'module-group', result: { modules: ['a'], loc: 150 } });
    const endMap = span(60100, 70000, 19, 18, 'arch-reference', 'map', 'agent.session', { agent: 'mapper:a', target: 'mapper:a', target_kind: 'agent' });
    span(60200, 69000, 20, 19, 'arch-reference', 'map', 'llm.call', { agent: 'mapper:a', target: 'openrouter-env/openai/gpt-6-luna', target_kind: 'model' }, {},
        { llm: { model: 'openrouter-env/openai/gpt-6-luna', input_tokens: 3000, output_tokens: 500, total_tokens: 3500, cost_usd: 0.004 } })();
    endMap();
    ev(70100, { kind: 'point', component: 'arch-reference', phase: 'map', action: 'note', parent_id: id(18), agent: 'mapper:a', target: 'src/a/A.java', target_kind: 'file', result: { id: 'a-N1', category: 'dependency', title: 'a reaches into b' } });
    endMapPhase();
    const endFilter = span(71000, 71500, 21, 17, 'arch-reference', 'filter', 'phase.run', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    ev(71200, { kind: 'point', component: 'arch-reference', phase: 'filter', action: 'filter.decision', parent_id: id(21), agent: 'jev-filter', target: 'src/a/A.java', target_kind: 'file', result: { id: 'a-N1', keep: true, p: 0.91, why: 'dependency-direction', engine: 'jev' },
        llm: { model: 'typesafe/jev-latest', input_tokens: 400, output_tokens: 0, total_tokens: 400, cost_usd: 0.0001 } });
    endFilter();
    const endReduce = span(72000, 80000, 22, 17, 'arch-reference', 'reduce', 'phase.run', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    span(72100, 79000, 23, 22, 'arch-reference', 'reduce', 'agent.session', { agent: 'reducer', target: 'reducer', target_kind: 'agent' })();
    ev(79500, { kind: 'point', component: 'arch-reference', phase: 'reduce', action: 'gap', parent_id: id(22), agent: 'reducer', target: 'src/a/A.java', target_kind: 'file', result: { id: 'G1', severity: 'high', title: 'a must reach b through its api' } });
    endReduce();
    const endCompare = span(81000, 90800, 24, 17, 'arch-reference', 'compare', 'phase.run', { trace_id: TRACE_ID, target: 'demo', target_kind: 'repo' });
    span(81100, 90000, 25, 24, 'arch-reference', 'compare', 'agent.session', { agent: 'comparer', target: 'comparer', target_kind: 'agent' })();
    ev(90500, { kind: 'point', component: 'arch-reference', phase: 'compare', action: 'compare.rank', parent_id: id(24), agent: 'comparer', target: 'src/a/A.java', target_kind: 'file', result: { rank: 1, source: 'both', title: 'Route a through the b api' } });
    endCompare(); endRef();
    endRun();
    return out;
}

/** The compact graph of the fixture's six files (two groups of Java, one of TypeScript). */
export function fixtureGraph(): any {
    return {
        repo: { name: 'demo', commit: 'c0ffee' },
        files: [
            { id: 'src/a/A.java', lang: 'Java', loc: { code: 100 }, group: 'a' }, { id: 'src/a/A2.java', lang: 'Java', loc: { code: 50 }, group: 'a' },
            { id: 'src/b/B.java', lang: 'Java', loc: { code: 80 }, group: 'b' }, { id: 'src/b/B2.java', lang: 'Java', loc: { code: 20 }, group: 'b' },
            { id: 'web/x.ts', lang: 'TypeScript', loc: { code: 30 }, group: 'web' }, { id: 'web/y.ts', lang: 'TypeScript', loc: { code: 10 }, test: true, bucket: 'tests' },
        ],
        edges: [
            { from: 'src/a/A.java', to: 'src/b/B2.java', kind: 'import', line: 3 }, { from: 'src/a/A.java', to: 'src/a/A2.java', kind: 'import', line: 4 },
            { from: 'src/a/A.java', to: 'src/a/A2.java', kind: 'import', line: 9 }, { from: 'web/x.ts', to: 'src/b/B.java', kind: 'http', line: 2 },
        ],
        groups: [{ id: 'a', name: 'a', files: [] }, { id: 'b', name: 'b', files: [] }, { id: 'web', name: 'web', files: [] }],
        modules: { modules: ['a', 'b'], assignment: ['a', 'a', 'b', 'b', null, null] },
        clustering: { algorithms: [{ algorithm: 'louvain', status: 'ok', membership: [1, 1, 2, 2, 2, 0] }] },
    };
}
