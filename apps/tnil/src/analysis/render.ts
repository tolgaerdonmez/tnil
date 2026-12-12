/**
 * The report of `tnil check`: one object (CheckReport) printed as text for a person or as JSON for a program. The JSON
 * holds no timestamps, timings or temporary paths, and every object is built with a fixed key order, so two runs on the
 * same commit print the same bytes.
 */
import path from 'node:path';
import type { Analysis, CheckReport, Location, Recommendation, Selection } from '../contract.ts';

type Finding = CheckReport['findings'][number];

function copyLocation(l: Location): Location {
    return { path: l.path, line: l.line, ...(l.targetPath !== undefined ? { targetPath: l.targetPath } : {}), codeUrl: l.codeUrl };
}

function copyFinding(r: Recommendation, previewUrl: string | null): Finding {
    const target: Recommendation['target'] = {};
    if (r.target.file !== undefined) target.file = r.target.file;
    if (r.target.module !== undefined) target.module = r.target.module;
    if (r.target.modules !== undefined) target.modules = [r.target.modules[0], r.target.modules[1]];
    return {
        id: r.id, rank: r.rank, kind: r.kind, source: r.source,
        score: r.score, activity: r.activity, badness: r.badness, impact: r.impact,
        title: r.title, why: r.why, action: r.action,
        locations: r.locations.map(copyLocation),
        target,
        graphHash: r.graphHash,
        graphUrl: previewUrl ? previewUrl + r.graphHash : null,
    };
}

export function buildReport(a: Analysis, s: Selection, options: CheckReport['options'], previewUrl: string | null): CheckReport {
    const t = a.target;
    return {
        schemaVersion: 1,
        target: { name: t.name, root: t.root, scope: t.scope, commit: t.commit, sourceBase: t.sourceBase },
        options: { top: options.top, minScore: options.minScore, lint: options.lint, llm: options.llm, reference: options.reference, aiProvider: options.aiProvider, historyMonths: options.historyMonths },
        totals: {
            files: a.totals.files, loc: a.totals.loc, modules: a.totals.modules,
            largestCycle: { groups: a.totals.largestCycle.groups, of: a.totals.largestCycle.of },
        },
        history: a.history ? { months: a.history.months, commits: a.history.commits, truncated: a.history.truncated } : null,
        stages: a.stages.map((st) => ({ name: st.name, status: st.status, detail: st.detail })),
        warnings: [...a.warnings],
        summary: { ranked: s.ranked, eligible: s.eligible, shown: s.shown.length, best: s.best },
        findings: s.shown.map((r) => copyFinding(r, previewUrl)),
        preview: previewUrl ? { url: previewUrl } : null,
    };
}

export function renderJson(r: CheckReport): string {
    return JSON.stringify(r, null, 2) + '\n';
}

// ---- text ----

/** 1234567 -> "1,234,567", independent of the process locale. */
const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const plural = (n: number, one: string, many = `${one}s`): string => `${grouped(n)} ${n === 1 ? one : many}`;
/** Two decimals, more only when the value needs them (0.5 -> 0.50, 0.125 -> 0.125). */
const threshold = (x: number): string => (Number(x.toFixed(2)) === x ? x.toFixed(2) : String(x));
/** The headline's right part ("cycle · score 1.00") ends at this column when the title leaves room. */
const HEAD_WIDTH = 93;
const INDENT = '   ';
const LABEL = 8;
const MAX_LOCATIONS = 3;

/** The repository's own spelling ("Artemis") when the source URL names it, else the configuration name. */
function displayName(t: CheckReport['target']): string {
    const m = t.sourceBase ? /\/([^/]+)\/blob\//.exec(t.sourceBase) : null;
    return m && m[1].toLowerCase() === t.name.toLowerCase() ? m[1] : t.name;
}

function overview(r: CheckReport): string {
    const t = r.totals, c = t.largestCycle;
    const modules = t.modules === 0 ? 'no modules'
        : `${plural(t.modules, 'module')}${t.modules > 1 ? (c.groups >= 2 ? `, ${grouped(c.groups)} of them in one dependency cycle` : ', no dependency cycle between them') : ''}`;
    const commit = r.target.commit ? ` @ ${r.target.commit.slice(0, 8)}` : '';
    return `${displayName(r.target)}${commit} · ${plural(t.files, 'file')}, ${plural(t.loc, 'line')} of code · ${modules}`;
}

export function renderText(r: CheckReport, o: { color: boolean; cwd: string }): string {
    const paint = (code: string) => (s: string): string => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
    const bold = paint('1'), dim = paint('2'), note = paint('33');
    // Relative to the current directory when it lies inside the checkout, so a terminal or editor opens them; else absolute.
    const up = path.relative(r.target.root, o.cwd);
    const inside = !path.isAbsolute(up) && up !== '..' && !up.startsWith(`..${path.sep}`);
    const rel = (p: string): string => (inside ? path.relative(o.cwd, path.join(r.target.root, p)) : path.join(r.target.root, p));
    const thr = threshold(r.options.minScore);
    const scope = r.target.scope ? ` in ${r.target.scope}` : '';
    const s = r.summary;
    const lines: string[] = [overview(r)];

    if (s.eligible === 0) {
        const ranked = s.ranked === 0 ? 'none ranked' : `${grouped(s.ranked)} ranked, best ${(s.best ?? 0).toFixed(2)}`;
        lines.push(`No finding${scope} scores ${thr} or more (${ranked}).${s.ranked > 0 ? ' Show them with: tnil check --min-score 0' : ''}`);
    } else {
        lines.push(`${s.eligible === 1 ? '1 finding' : `${grouped(s.eligible)} findings`}${scope} ${s.eligible === 1 ? 'scores' : 'score'} ${thr} or more (${grouped(s.ranked)} ranked). Fix first:`);
    }

    for (const f of r.findings) {
        lines.push('');
        const left = `${f.rank}. ${f.title}`, right = `${f.kind} · score ${f.score.toFixed(2)}`;
        const gap = Math.max(2, HEAD_WIDTH - [...left].length - [...right].length);
        lines.push(`${bold(left)}${' '.repeat(gap)}${dim(right)}`);
        const row = (label: string, text: string): void => { lines.push(`${INDENT}${dim(label.padEnd(LABEL))}${text}`); };
        const more = (text: string): void => { lines.push(`${INDENT}${' '.repeat(LABEL)}${text}`); };
        row('Why:', f.why);
        row('Do:', f.action);
        // a coupling item stores both directions of the same pair; one is enough to read
        const locations = f.kind === 'coupling' ? f.locations.filter((l, i) => !f.locations.slice(0, i).some((p) => p.path === l.targetPath && p.targetPath === l.path)) : f.locations;
        locations.slice(0, MAX_LOCATIONS).forEach((l, i) => {
            const at = `${rel(l.path)}${l.line > 1 ? `:${l.line}` : ''}`;
            if (i === 0) row('Where:', at); else more(at);
            if (l.targetPath !== undefined) more(`${f.kind === 'coupling' ? 'changes with' : 'imports'} ${rel(l.targetPath)}`);
        });
        if (locations.length > MAX_LOCATIONS) more(`(+${locations.length - MAX_LOCATIONS} more)`);
        if (f.graphUrl) row('Graph:', f.graphUrl);
    }

    const rest = s.eligible - r.findings.length;
    if (rest > 0) {
        const next = s.eligible <= 10 ? String(s.eligible) : r.findings.length < 10 ? '10' : 'all';
        lines.push('', `${grouped(rest)} more: tnil check --top ${next}${r.options.minScore !== 0.5 ? ` --min-score ${thr}` : ''}`);
    }
    if (r.warnings.length && r.findings.length) lines.push('');
    for (const w of r.warnings) lines.push(`${note('note:')} ${w}`);
    return lines.join('\n') + '\n';
}
