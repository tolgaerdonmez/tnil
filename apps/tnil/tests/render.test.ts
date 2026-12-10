import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, renderJson, renderText } from '../src/analysis/render.ts';
import { select, toRecommendations } from '../src/analysis/recommend.ts';
import type { Analysis, CheckReport } from '../src/contract.ts';
import { arch, ARTEMIS_TOP, artemisAnalysis, graph, noHistoryAnalysis } from './fixtures/arch.ts';

const OPTIONS: CheckReport['options'] = { top: 1, minScore: 0.5, lint: false, llm: false, reference: false, aiProvider: null, historyMonths: 12 };
const report = (a: Analysis, previewUrl: string | null, o: Partial<CheckReport['options']> = {}): CheckReport => {
    const options = { ...OPTIONS, ...o };
    return buildReport(a, select(a.recommendations, { top: options.top, minScore: options.minScore, scope: a.target.scope }), options, previewUrl);
};

// The spec's example output (hackathon/notes/tnil-cli-spec.md, "Output of check"), Artemis d8fc451 with the preview on.
const ARTEMIS_TEXT = `Artemis @ d8fc4519 · 12,237 files, 1,413,288 lines of code · 41 modules, 38 of them in one dependency cycle
73 findings score 0.50 or more (100 ranked). Fix first:

1. Cut 1 import core → hyperion                                            cycle · score 1.00
   Why:    core and hyperion depend on each other (1 vs 212 imports); the weaker direction is the cheapest cut
   Do:     Remove the import of hyperion from core listed below, or invert it, so that core no longer depends on hyperion.
   Where:  src/main/webapp/app/core/navbar/navbar.component.ts:64
           imports src/main/webapp/app/hyperion/activity-tray/hyperion-activity-tray.component.ts
   Graph:  http://127.0.0.1:7317/#lens=arch&fix=1

72 more: tnil check --top 10
`;

test('text of the spec\'s Artemis example, with a preview', () => {
    const r = report(artemisAnalysis(), 'http://127.0.0.1:7317/');
    assert.equal(renderText(r, { color: false, cwd: '/home/me/src/artemis' }), ARTEMIS_TEXT);
});

test('text without a preview leaves out the Graph line', () => {
    const r = report(artemisAnalysis(), null);
    assert.equal(renderText(r, { color: false, cwd: '/home/me/src/artemis' }), ARTEMIS_TEXT.replace('   Graph:  http://127.0.0.1:7317/#lens=arch&fix=1\n', ''));
});

test('text when nothing reaches the threshold, with the history note', () => {
    const r = report(noHistoryAnalysis(), null, { historyMonths: 0 });
    assert.equal(renderText(r, { color: false, cwd: '/home/me/src/hackatum26' }), `hackatum26 @ 4f467fdd · 174 files, 26,735 lines of code · 5 modules, 3 of them in one dependency cycle
No finding scores 0.50 or more (3 ranked, best 0.22). Show them with: tnil check --min-score 0
note: no git history in the window, so hotspots, rule breaks, cycles and change coupling cannot be ranked
`);
    const empty = report({ ...noHistoryAnalysis(), recommendations: [] }, null);
    assert.match(renderText(empty, { color: false, cwd: '/' }), /^No finding scores 0\.50 or more \(none ranked\)\.$/m);
});

test('paths are relative to a current directory inside the checkout and absolute outside it', () => {
    const r = report(artemisAnalysis(), null);
    const inSub = renderText(r, { color: false, cwd: '/home/me/src/artemis/src/main' });
    assert.match(inSub, /Where: {2}webapp\/app\/core\/navbar\/navbar\.component\.ts:64\n {11}imports webapp\/app\/hyperion\//);
    const outside = renderText(r, { color: false, cwd: '/tmp' });
    assert.match(outside, /Where: {2}\/home\/me\/src\/artemis\/src\/main\/webapp\/app\/core\/navbar\/navbar\.component\.ts:64\n/);
});

test('several findings: kinds, locations capped at three, one direction of a coupling, scope and warnings', () => {
    const recommendations = toRecommendations(arch(), graph);
    const a: Analysis = {
        ...artemisAnalysis(),
        target: { name: 'shop', root: '/r', scope: 'src/a', commit: null, sourceBase: null },
        totals: { files: 6, loc: 600, modules: 1, largestCycle: { groups: 0, of: 1 } },
        warnings: ['only findings with a location in src/a are shown; the analysis and the graph cover the whole checkout'],
        recommendations: [...recommendations, { ...recommendations[6], rank: 11, locations: [1, 2, 3, 4, 5].map((line) => ({ path: 'src/a/A.ts', line, codeUrl: null })) }],
    };
    const text = renderText(report(a, null, { top: 3, minScore: 0.25 }), { color: false, cwd: '/r' });
    assert.equal(text, `shop · 6 files, 600 lines of code · 1 module
4 findings in src/a score 0.25 or more (5 ranked). Fix first:

4. A.ts ↔ B.ts change together                                          coupling · score 0.50
   Why:    why A.ts ↔ B.ts change together
   Do:     These files change together without importing each other: move the shared logic into one place, or make the dependency explicit.
   Where:  src/a/A.ts
           changes with src/b/B.ts

5. my file.ts in a belongs more to b                                       drift · score 0.50
   Why:    why my file.ts in a belongs more to b
   Do:     Move the file to the module it depends on, or give that module an API for it.
   Where:  src/a/my file.ts:3
           imports src/b/B.ts

7. A reaches into B internals                                              agent · score 0.30
   Why:    why A reaches into B internals
   Do:     Introduce an interface.
   Where:  src/a/A.ts:2
           imports src/b/B.ts

1 more: tnil check --top 4 --min-score 0.25

note: only findings with a location in src/a are shown; the analysis and the graph cover the whole checkout
`);
    const last = renderText(report(a, null, { top: 'all', minScore: 0.25 }), { color: false, cwd: '/r' });
    assert.match(last, /\n11\. A reaches into B internals {2,}agent · score 0\.30\n.*\n.*\n {3}Where: {2}src\/a\/A\.ts\n {11}src\/a\/A\.ts:2\n {11}src\/a\/A\.ts:3\n {11}\(\+2 more\)\n/);
});

test('colour wraps parts of the text in ANSI codes and changes nothing else', () => {
    const r = report(artemisAnalysis(), 'http://127.0.0.1:7317/');
    const coloured = renderText(r, { color: true, cwd: '/home/me/src/artemis' });
    assert.notEqual(coloured, ARTEMIS_TEXT);
    assert.equal(coloured.replace(/\x1b\[\d+m/g, ''), ARTEMIS_TEXT);
});

test('buildReport: graph URLs from the preview URL, summary from the selection', () => {
    const r = report(artemisAnalysis(), 'http://127.0.0.1:7317/');
    assert.equal(r.findings[0].graphUrl, 'http://127.0.0.1:7317/#lens=arch&fix=1');
    assert.deepEqual(r.preview, { url: 'http://127.0.0.1:7317/' });
    assert.deepEqual(r.summary, { ranked: 100, eligible: 73, shown: 1, best: 0.9995 });
    const off = report(artemisAnalysis(), null);
    assert.equal(off.findings[0].graphUrl, null);
    assert.equal(off.preview, null);
});

test('renderJson: the spec\'s key order, identical bytes twice, parses back to the report', () => {
    const a = report(artemisAnalysis(), null);
    const b = report(artemisAnalysis(), null);
    const json = renderJson(a);
    assert.equal(json, renderJson(b));
    assert.ok(json.endsWith('}\n'));
    assert.deepEqual(JSON.parse(json), a);
    assert.deepEqual(Object.keys(JSON.parse(json)), ['schemaVersion', 'target', 'options', 'totals', 'history', 'stages', 'warnings', 'summary', 'findings', 'preview']);
    const f = JSON.parse(json).findings[0];
    assert.deepEqual(Object.keys(f), ['id', 'rank', 'kind', 'source', 'score', 'activity', 'badness', 'impact', 'title', 'why', 'action', 'locations', 'target', 'graphHash', 'graphUrl']);
    assert.deepEqual(Object.keys(f.locations[0]), ['path', 'line', 'targetPath', 'codeUrl']);
    assert.deepEqual(f, { ...ARTEMIS_TOP, graphUrl: null });
});

test('renderJson does not depend on the key order of its input', () => {
    const a = artemisAnalysis();
    const shuffled: Analysis = { ...a, recommendations: a.recommendations.map((r) => {
        const { graphHash, target, locations, ...rest } = r;
        return { graphHash, target, locations: locations.map(({ codeUrl, ...l }) => ({ codeUrl, ...l })), ...rest };
    }) };
    assert.equal(renderJson(report(shuffled, null)), renderJson(report(a, null)));
});
