/**
 * Filter phase: TypeSafe's Jev judges every map note item, keep or drop, by "relevant to designing the reference
 * architecture" (a probability), and names why with a choice question. Runs through jev-axi (npx), which caches its
 * answers, so a rerun on the same notes gives the same split. No other model sees the notes in between.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { allItems, type NoteItem, type NotesFile } from './notes.ts';

const run = promisify(execFile);

export const WHY = ['structure', 'dependency-direction', 'interface', 'local-code-detail', 'unsupported', 'restates-the-obvious'] as const;

export const JEV_QUESTIONS = {
    relevant: {
        type: 'noul',
        instructions: 'The state is one note a code reviewer wrote while reading one module of a codebase (category, title, detail, the modules involved, file:line evidence). We will use the notes to design the reference architecture: the optimal target structure of the codebase (modules and their boundaries, responsibilities, layering, allowed dependencies between modules, public interfaces). Is this note relevant to designing that reference architecture?',
        criteria: {
            yes: 'The note says what a module is responsible for, where a responsibility belongs, which dependency between modules should or should not exist, how modules should talk to each other (interface, contract, events), duplicated logic across modules, or proposes the shape of a module, and it rests on code evidence.',
            no: 'The note is about code-level detail with no bearing on module structure (naming, formatting, a long method, a local bug, a missing null check, test quality), is speculation without evidence, or only restates generic facts without consequence for the structure.',
        },
    },
    why: {
        type: 'choice',
        instructions: 'Which description fits this note best?',
        criteria: {
            structure: 'It is about module boundaries, what a module owns, or where a responsibility belongs.',
            'dependency-direction': 'It is about a dependency between modules: whether it should exist, its direction, or a cycle.',
            interface: 'It is about the public interface or contract between modules (APIs, DTOs, events, shared types).',
            'local-code-detail': 'It is about code quality inside one class or method, with no consequence for the module structure.',
            unsupported: 'It is speculation or a claim the cited evidence does not support.',
            'restates-the-obvious': 'It only restates what the module obviously is, adding nothing for the design.',
        },
    },
} as const;

export function jevState(it: NoteItem, modules: string[]) {
    const s: Record<string, unknown> = {
        module: it.module, groupModules: modules, category: it.category, title: it.title, detail: it.detail,
        evidence: it.evidence.map((l) => l.path + ':' + l.line + (l.end_line && l.end_line !== l.line ? '-' + l.end_line : '')),
    };
    if (it.category === 'dependency') Object.assign(s, { from: it.from_module, to: it.to_module, intended: it.intended, actual: it.actual });
    if (it.should_be_in) s.belongsIn = it.should_be_in;
    if (it.other_modules?.length) s.alsoIn = it.other_modules;
    return s;
}

export interface JevAnswer { relevant: number; why: string; whyConfidence: number; cost: number; cached: boolean; input: number }

export function parseJev(out: string): JevAnswer {
    const j = JSON.parse(out) as { answers: { id: string; answer: unknown; confidence: number }[]; usage?: string; raw?: { cached?: boolean; usage?: { input_tokens?: number; output_tokens?: number } }[] };
    const by = new Map(j.answers.map((a) => [a.id, a]));
    const rel = by.get('relevant'), why = by.get('why');
    if (!rel || typeof rel.answer !== 'number') throw new Error('jev: no relevant answer');
    const cost = /\$([0-9.]+)/.exec(j.usage ?? '');
    return {
        relevant: rel.answer, why: typeof why?.answer === 'string' ? why.answer : 'unknown', whyConfidence: why?.confidence ?? 0,
        cost: cost ? +cost[1] : 0, cached: !!j.raw?.every((r) => r.cached), input: (j.raw ?? []).reduce((s, r) => s + (r.usage?.input_tokens ?? 0), 0),
    };
}

export function loadNotes(dir: string): NotesFile[] {
    return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'))).filter((n) => n && typeof n.group === 'string' && Array.isArray(n.items)) as NotesFile[];
}

export interface FilterResult { before: number; after: number; dropped: number; failed: number; cost: number; calls: number; cached: number; byCategory: Record<string, { before: number; after: number }>; min: number }

/** Asks Jev the two questions about one note state file (jev-axi through npx); tests pass their own. */
export type AskJev = (stateFile: string) => Promise<JevAnswer>;

const askJevAxi: AskJev = async (sf) => {
    const { stdout } = await run('npx', ['-y', 'jev-axi', 'ask', '--json', '--questions', JSON.stringify(JEV_QUESTIONS), '--state', sf], { maxBuffer: 1 << 24 });
    return parseJev(stdout);
};

/**
 * Asks Jev about every item of every notes file; writes filtered/<group>.json, filtered/dropped.json, filtered/log.md.
 * known: answers from before an interruption (--resume), by item id; those items are not asked again.
 */
export async function runFilter(notesDir: string, outDir: string, opts: { min: number; concurrency: number; known?: Map<string, JevAnswer>; ask?: AskJev; onCall?: (it: NoteItem, a: JevAnswer | null, ms: number, err?: string) => void }): Promise<FilterResult> {
    const files = loadNotes(notesDir);
    const stateDir = path.join(outDir, 'jev-states');
    mkdirSync(stateDir, { recursive: true });
    const jobs = files.flatMap((n) => allItems(n).map((it) => ({ n, it })));
    const answers = new Map<string, JevAnswer | null>();
    const queue = [...jobs];
    const worker = async () => {
        for (let j = queue.shift(); j; j = queue.shift()) {
            const prior = opts.known?.get(j.it.id);
            if (prior) { answers.set(j.it.id, prior); continue; }
            const sf = path.join(stateDir, j.it.id + '.json');
            writeFileSync(sf, JSON.stringify(jevState(j.it, j.n.modules), null, 2));
            const t0 = Date.now();
            let a: JevAnswer | null = null, err: string | undefined;
            for (let attempt = 0; attempt < 2 && !a; attempt++) {
                try {
                    a = await (opts.ask ?? askJevAxi)(sf);
                } catch (e) { err = String((e as Error).message).slice(0, 300); }
            }
            answers.set(j.it.id, a);
            opts.onCall?.(j.it, a, Date.now() - t0, a ? undefined : err);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
    const res: FilterResult = { before: jobs.length, after: 0, dropped: 0, failed: 0, cost: 0, calls: 0, cached: 0, byCategory: {}, min: opts.min };
    const dropped: any[] = [];
    for (const n of files) {
        const keep = (x: { id: string }) => { const a = answers.get(x.id); return !a || a.relevant >= opts.min; };
        const tag = <X extends { id: string }>(x: X) => { const a = answers.get(x.id); return a ? { ...x, jev: { relevant: +a.relevant.toFixed(3), why: a.why, whyConfidence: +a.whyConfidence.toFixed(3) } } : { ...x, jev: null }; };
        const items = n.items.filter(keep).map(tag);
        const proposals = n.proposals.filter(keep).map(tag);
        writeFileSync(path.join(outDir, n.group + '.json'), JSON.stringify({ ...n, items, proposals }, null, 2) + '\n');
        for (const it of allItems(n)) {
            const a = answers.get(it.id);
            const c = (res.byCategory[it.category] ??= { before: 0, after: 0 });
            c.before++;
            if (!a) res.failed++;
            else { res.calls++; res.cost += a.cost; if (a.cached) res.cached++; }
            if (keep(it)) { c.after++; res.after++; }
            else { res.dropped++; dropped.push({ id: it.id, group: n.group, module: it.module, category: it.category, title: it.title, relevant: +a!.relevant.toFixed(3), why: a!.why, whyConfidence: +a!.whyConfidence.toFixed(3) }); }
        }
    }
    res.cost = +res.cost.toFixed(5);
    writeFileSync(path.join(outDir, 'dropped.json'), JSON.stringify(dropped, null, 2) + '\n');
    writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(res, null, 2) + '\n');
    const L = ['# Jev filter', '', 'Question: is the note relevant to designing the reference architecture? Kept when p >= ' + opts.min + '. ' + res.before + ' items, ' + res.after + ' kept, ' + res.dropped + ' dropped' + (res.failed ? ', ' + res.failed + ' kept because Jev failed on them' : '') + '. Jev cost $' + res.cost + ' (' + res.calls + ' calls, ' + res.cached + ' cached).', '',
        '| Category | Before | Kept |', '| --- | ---: | ---: |', ...Object.entries(res.byCategory).map(([k, v]) => '| ' + k + ' | ' + v.before + ' | ' + v.after + ' |'), '', '## Dropped', '', '| Item | Category | p(relevant) | Why (Jev) | Title |', '| --- | --- | ---: | --- | --- |',
        ...dropped.sort((x, y) => x.relevant - y.relevant).map((d) => '| ' + d.id + ' | ' + d.category + ' | ' + d.relevant + ' | ' + d.why + ' (' + d.whyConfidence + ') | ' + String(d.title).replace(/\|/g, '/') + ' |'), ''];
    writeFileSync(path.join(outDir, 'log.md'), L.join('\n'));
    return res;
}
