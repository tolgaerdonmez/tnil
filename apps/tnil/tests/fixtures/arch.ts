/** Hand-made depgraph output (the parts tnil reads) with one Fix-first item of every kind, and a report built from it. */
import type { FixItem } from '../../../depgraph/src/arch/types.ts';
import type { ArchInput, GraphInput } from '../../src/analysis/recommend.ts';
import type { Analysis, Recommendation } from '../../src/contract.ts';

export const SOURCE_BASE = 'https://github.com/acme/Shop/blob/0123456789abcdef0123456789abcdef01234567/';

export const graph: GraphInput = {
    files: [
        { id: 'src/core/navbar.ts' },          // 0
        { id: 'src/hyperion/tray.ts' },        // 1
        { id: 'src/exam/ExamService.java' },   // 2
        { id: 'src/a/A.ts' },                  // 3
        { id: 'src/b/B.ts' },                  // 4
        { id: 'src/a/my file.ts' },            // 5
    ],
    groups: [
        { id: 'g-core', name: 'core' },        // 0
        { id: 'g-hyperion', name: 'hyperion' },// 1
        { id: 'g-exam', name: 'exam' },        // 2
        { id: 'g-a', name: 'a' },              // 3
        { id: 'g-b', name: 'b' },              // 4
    ],
};

export function item(x: Partial<FixItem> & Pick<FixItem, 'kind' | 'score' | 'title'>): FixItem {
    return { activity: x.score, badness: 1, reach: 0.5, why: `why ${x.title}`, action: '', at: [], ...x };
}

/** One item of every kind (and both forms of boundary and two drift items with the same key), in rank order. */
export function fixFirst(): FixItem[] {
    return [
        item({ kind: 'cycle', score: 0.9995, activity: 0.9995, badness: 1, reach: 0.6463, pair: [0, 1], title: 'Cut 1 import core → hyperion',
            why: 'core and hyperion depend on each other (1 vs 212 imports); the weaker direction is the cheapest cut', at: [{ from: 0, to: 1, line: 64 }] }),
        item({ kind: 'hotspot', score: 0.9, file: 2, title: 'ExamService.java', at: [{ from: 2, to: 2, line: 120 }] }),
        item({ kind: 'boundary', score: 0.7, pair: [2, 0], title: 'exam → core: 2 imports break module-access',
            at: [{ from: 2, to: 0, line: 10 }, { from: 2, to: 0, line: 11 }] }),
        item({ kind: 'coupling', score: 0.5, file: 3, pair: [3, 4], title: 'A.ts ↔ B.ts change together',
            at: [{ from: 3, to: 4, line: 1 }, { from: 4, to: 3, line: 1 }] }),
        item({ kind: 'drift', score: 0.4999, file: 5, pair: [3, 4], title: 'my file.ts in a belongs more to b',
            at: [{ from: 5, to: 4, line: 3 }], drift: { type: 'misplaced', index: 0 } }),
        item({ kind: 'drift', score: 0.45, group: 3, title: 'a splits into 2 parts', drift: { type: 'split', index: 1 } }),
        item({ kind: 'agent', score: 0.3, file: 3, title: 'A reaches into B internals', at: [{ from: 3, to: 4, line: 2 }],
            agent: { id: 'R-1', origin: 'review', kind: 'leaky_boundary', rank: 1, explanation: 'Direct coupling.', suggestedFix: 'Introduce an interface.' } }),
        item({ kind: 'boundary', score: 0.2, file: 3, title: 'a → b: 1 import breaks no-b', at: [{ from: 3, to: 4, line: 5 }] }),
        item({ kind: 'drift', score: 0.15, pair: [3, 4], title: 'a and b fuse', drift: { type: 'fused', index: 2 } }),
        item({ kind: 'drift', score: 0.1, pair: [3, 4], title: 'a and b fuse again', drift: { type: 'fused', index: 3 } }),
    ];
}

export const arch = (sourceBase: string | null = SOURCE_BASE): ArchInput => ({ sourceBase, fixFirst: fixFirst() });

/** The top finding of the spec's Artemis example, as a recommendation. */
export const ARTEMIS_TOP: Recommendation = {
    id: 'cycle-f1827a4e',
    rank: 1,
    kind: 'cycle',
    source: 'static',
    score: 0.9995,
    activity: 0.9995,
    badness: 1,
    impact: 0.6463,
    title: 'Cut 1 import core → hyperion',
    why: 'core and hyperion depend on each other (1 vs 212 imports); the weaker direction is the cheapest cut',
    action: 'Remove the import of hyperion from core listed below, or invert it, so that core no longer depends on hyperion.',
    locations: [{
        path: 'src/main/webapp/app/core/navbar/navbar.component.ts',
        line: 64,
        targetPath: 'src/main/webapp/app/hyperion/activity-tray/hyperion-activity-tray.component.ts',
        codeUrl: 'https://github.com/ls1intum/Artemis/blob/d8fc4519563de28366e80edd77d2020a2c7a5157/src/main/webapp/app/core/navbar/navbar.component.ts#L64',
    }],
    target: { modules: ['core', 'hyperion'] },
    graphHash: '#lens=arch&fix=1',
};

/** The spec's Artemis run (default options), with the top finding and 99 more ranked items, 72 of them at 0.5 or more. */
export function artemisAnalysis(): Analysis {
    const filler = (i: number): Recommendation => ({ ...ARTEMIS_TOP, id: `hotspot-${String(i).padStart(8, '0')}`, rank: i + 1, kind: 'hotspot', score: i < 73 ? 0.6 : 0.2 });
    return {
        target: {
            name: 'artemis', root: '/home/me/src/artemis', scope: '', commit: 'd8fc4519563de28366e80edd77d2020a2c7a5157',
            sourceBase: 'https://github.com/ls1intum/Artemis/blob/d8fc4519563de28366e80edd77d2020a2c7a5157/',
        },
        totals: { files: 12237, loc: 1413288, modules: 41, largestCycle: { groups: 38, of: 41 } },
        history: { months: 12, commits: 2189, truncated: false },
        stages: [{ name: 'depgraph', status: 'ok', detail: '' }],
        warnings: [],
        recommendations: [ARTEMIS_TOP, ...Array.from({ length: 99 }, (_, i) => filler(i + 1))],
        viewerDir: null,
        llm: null,
    };
}

/** The spec's run on this repository with --history-months 0: three drift items, best 0.22. */
export function noHistoryAnalysis(): Analysis {
    const drift = (rank: number, score: number): Recommendation => ({
        ...ARTEMIS_TOP, id: `drift-0000000${rank}`, rank, kind: 'drift', score, target: {}, graphHash: `#lens=arch&fix=${rank}`,
    });
    return {
        target: { name: 'hackatum26', root: '/home/me/src/hackatum26', scope: '', commit: '4f467fdd0000000000000000000000000000000', sourceBase: null },
        totals: { files: 174, loc: 26735, modules: 5, largestCycle: { groups: 3, of: 5 } },
        history: null,
        stages: [{ name: 'depgraph', status: 'ok', detail: '' }],
        warnings: ['no git history in the window, so hotspots, rule breaks, cycles and change coupling cannot be ranked'],
        recommendations: [drift(1, 0.22), drift(2, 0.2), drift(3, 0.1)],
        viewerDir: null,
        llm: null,
    };
}
