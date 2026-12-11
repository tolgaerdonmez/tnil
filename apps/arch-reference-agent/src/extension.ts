/**
 * pi extension: the swarm's tools. Each session has a role (orchestrator, mapper, reducer, comparer) and may call only
 * that role's tools (ROLE_TOOLS); a tool_call hook blocks any other call, so the orchestrator, which has no reading
 * tool, can never open the notes its mappers write. Mappers read code only: no metrics, lint, signals or rule checks.
 */
import { Type } from 'typebox';
import { normalise } from '../../arch-agent/src/analysis.ts';
import * as T from '../../arch-agent/src/tools.ts';
import { addRejected } from '../../arch-agent/src/run-state.ts';
import { moduleOf, scopeFiles } from './graph.ts';
import { CATEGORIES, INTENDED, validateItem, validateProposal, writeNotes, type NoteItem, type Proposal } from './notes.ts';
import { ACTIONS, EXTERNAL_KINDS, GAP_KINDS, MODULE_KINDS, SEVERITY, validateReference } from './reference.ts';
import { validateRanking } from './compare.ts';
import { validateAssignments } from './assign.ts';
import { FINDING_KINDS, validateFindings } from './findings.ts';
import { getRef, ROLE_TOOLS, type RefRun, type SessionState } from './state.ts';

const Str = (description: string) => Type.String({ description });
const OptStr = (description: string) => Type.Optional(Type.String({ description }));
const OptNum = (description: string) => Type.Optional(Type.Number({ description }));
const Strs = (description: string) => Type.Array(Type.String(), { description });
const Lit = (xs: readonly string[]) => Type.Union(xs.map((x) => Type.Literal(x)));

const text = (t: string, details: Record<string, unknown> = {}) => ({ content: [{ type: 'text' as const, text: t }], details });

const sid = (ctx: any): string => ctx?.sessionManager?.getSessionId?.();
function stateOf(run: RefRun, ctx: any): SessionState {
    const s = run.ref.sessions.get(sid(ctx));
    if (!s) throw new Error('this session has no role in the run');
    return s;
}
function reject(run: RefRun, errors: string[], input: unknown) {
    addRejected(run, { at: new Date().toISOString(), errors, input });
    return text('REJECTED, nothing written. Fix and call again:\n- ' + errors.join('\n- '), { rejected: true });
}
/** A reading tool's output: what it showed becomes citable for this session. */
function shown(s: SessionState, o: T.Out) {
    o.locs.forEach((x) => s.seen.add(x));
    o.paths.forEach((x) => s.paths.add(x));
    return text(o.text());
}

const LOC = Type.Object({ path: Str('repository-relative path'), line: Type.Number({ description: 'first line' }), end_line: OptNum('last line (at most 80 lines)') });
const ITEM = Type.Object({
    category: Lit(CATEGORIES),
    module: Str('the module of your group the note is about'),
    title: Str('one line'),
    detail: Str('what you saw in the code and why it matters for the module structure'),
    from_module: OptStr('dependency: importing module'),
    to_module: OptStr('dependency: imported module'),
    intended: Type.Optional(Lit(INTENDED)),
    actual: OptStr('dependency: what the code actually uses it for'),
    should_be_in: OptStr('misplaced_responsibility: the module (or module/layer, or a new module) where it belongs'),
    other_modules: Type.Optional(Strs('duplication: the other modules with the same logic')),
    evidence: Type.Array(LOC, { minItems: 1, description: 'lines you read that show it' }),
});

export default function arcRefExtension(pi: any) {
    pi.on('tool_call', async (e: any, ctx: any) => {
        const run = getRef();
        const s = run.ref.sessions.get(sid(ctx));
        if (!s) return { block: true, reason: 'session has no role' };
        if (!ROLE_TOOLS[s.role].includes(e.toolName)) return { block: true, reason: e.toolName + ' is not a tool of the ' + s.role };
        return undefined;
    });

    // ---- orchestrator ---------------------------------------------------------------------------------
    pi.registerTool({
        name: 'dispatch_mappers', label: 'Dispatch the map subagents',
        // It runs the mappers: a resume restores them from the map phase's groups.json and journal, never by running it again.
        replay: false,
        description: 'Start one map subagent per group, all in parallel, and wait for them. Give exactly the required number of groups; every module in exactly one group, each with a brief. Returns only the path of each group\'s notes file and its status: you never see what the subagents write.',
        parameters: Type.Object({
            groups: Type.Array(Type.Object({
                id: OptStr('short id; default the module names joined by +'),
                modules: Strs('module names'),
                brief: Str('what this subagent should look at beyond its own modules: the strongest dependencies to other groups, responsibilities you suspect are shared or misplaced, interfaces to check (2-5 sentences)'),
            }), { minItems: 1 }),
        }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            stateOf(run, ctx);
            if (run.ref.dispatched) return reject(run, ['the mappers were dispatched already; reply with a one-line summary'], p);
            const known = new Set(run.ref.graph.modules.map((m) => m.name));
            const errors: string[] = [];
            const n = run.ref.expectedGroups!;
            if (p.groups.length !== n) errors.push('give exactly ' + n + ' groups (min(#modules, max)), got ' + p.groups.length);
            const seen = new Map<string, number>();
            for (const g of p.groups) {
                if (!g.modules?.length) errors.push('a group without modules');
                for (const m of g.modules ?? []) { if (!known.has(m)) errors.push('unknown module ' + m); seen.set(m, (seen.get(m) ?? 0) + 1); }
                if (String(g.brief ?? '').trim().length < 40) errors.push('group ' + (g.modules ?? []).join('+') + ': the brief needs 2-5 sentences');
            }
            const missing = [...known].filter((m) => !seen.has(m)), twice = [...seen].filter(([, k]) => k > 1).map(([m]) => m);
            if (missing.length) errors.push('modules in no group: ' + missing.join(', '));
            if (twice.length) errors.push('modules in several groups: ' + twice.join(', '));
            if (errors.length) return reject(run, errors, p);
            run.ref.dispatched = true;
            const acks = await run.ref.dispatch!(p.groups);
            // Only paths and acks go back to the orchestrator; the notes stay unread by it.
            return text('dispatched ' + acks.length + ' map subagents:\n' + acks.map((a) => a.group + ': ' + a.status + ', notes at ' + a.notes).join('\n'), { acks: acks.length });
        },
    } as any);

    // ---- code reading (mappers, reducer, comparer) ---------------------------------------------------
    pi.registerTool({
        name: 'list_files', label: 'List module files',
        description: 'The production files of one module: path, lines and layer/package. No metrics.',
        parameters: Type.Object({ module: Str('module name'), layer: OptStr('only this layer/package'), contains: OptStr('only paths containing this text'), limit: OptNum('files listed (default 150)') }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            const s = stateOf(run, ctx);
            const a = run.analysis;
            const fs = scopeFiles(a, run.part).filter((f) => moduleOf(a, f) === p.module && (!p.layer || f.layer === p.layer) && (!p.contains || f.path.includes(p.contains)))
                .sort((x, y) => x.path.localeCompare(y.path));
            const o = new T.Out();
            if (!fs.length) o.push('no files for module ' + p.module + (p.layer ? ' layer ' + p.layer : '') + '; modules: ' + run.ref.graph.modules.map((m) => m.name).join(', '));
            else o.push(fs.length + ' files of ' + p.module + (p.layer ? '/' + p.layer : '') + ' (path lines layer):');
            for (const f of fs.slice(0, p.limit ?? 150)) o.push(o.ref(f.path) + ' ' + f.loc + ' ' + (f.layer ?? '-'));
            if (fs.length > (p.limit ?? 150)) o.push('... ' + (fs.length - (p.limit ?? 150)) + ' more (filter by layer or contains)');
            return shown(s, o);
        },
    } as any);
    pi.registerTool({
        name: 'read_file', label: 'Read file',
        description: 'A source file, up to 500 lines per call (continue with start); ask for several files in one turn. Distinct files count against your reading allowance.',
        parameters: Type.Object({ path: Str('repository-relative path'), start: OptNum('first line (default 1)'), lines: OptNum('lines (default 400, max 500)') }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            const s = stateOf(run, ctx);
            const rel = normalise(p.path ?? '');
            const o = new T.Out();
            if (run.budgetExceeded) { o.push('budget exhausted; record what you have and reply'); return shown(s, o); }
            if (!s.reads.has(rel) && s.reads.size >= s.readLimit) {
                s.refused++;
                o.push('not read: your reading allowance (' + s.readLimit + ' files) is used up. Record what you found (notes, proposals), then reply.');
                return shown(s, o);
            }
            if (run.analysis.lineCount(rel) !== undefined && !run.analysis.isHidden(rel)) s.reads.add(rel);
            return shown(s, run.analysis.isHidden(rel) ? (o.push(rel + ': not readable (outside the scope)'), o) : T.readFile(run.analysis, rel, p.start ?? 1, p.lines ?? 400, undefined, 500));
        },
    } as any);
    const searchGuard = (run: RefRun, s: SessionState) => {
        if (s.searches >= s.searchLimit) { const o = new T.Out(); o.push('search allowance (' + s.searchLimit + ') used up; read or record'); return o; }
        s.searches++;
        return null;
    };
    pi.registerTool({
        name: 'search_code', label: 'Search code (grep)',
        description: 'ripgrep regex over the code in the scope: match counts by module and layer, first matches with file:line. Counts against your search allowance.',
        parameters: Type.Object({ pattern: Str('ripgrep regex'), path_glob: OptStr('glob to restrict files'), limit: OptNum('matches listed (default 25)') }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            const s = stateOf(run, ctx);
            return shown(s, searchGuard(run, s) ?? T.searchCode(run.analysis, p.pattern, p));
        },
    } as any);
    pi.registerTool({
        name: 'ast_search', label: 'Structural search (ast-grep)',
        description: 'ast-grep pattern search ($X one node, $$$ any), e.g. "@Transactional $$$" in java. Counts against your search allowance.',
        parameters: Type.Object({ pattern: Str('ast-grep pattern'), lang: Str('java, typescript, html, kotlin, python or dart'), path_glob: OptStr('glob'), limit: OptNum('matches listed (default 25)') }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            const s = stateOf(run, ctx);
            return shown(s, searchGuard(run, s) ?? T.astSearch(run.analysis, p.pattern, p.lang, p));
        },
    } as any);

    // ---- mapper records ------------------------------------------------------------------------------
    pi.registerTool({
        name: 'record_notes', label: 'Record notes',
        description: 'Record note items about your modules (appended to your notes file). Each needs evidence: lines a reading tool showed you. Invalid items are rejected one by one with the reason; valid ones are kept.',
        parameters: Type.Object({ items: Type.Array(ITEM, { minItems: 1 }) }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            const s = stateOf(run, ctx);
            const g = s.group!;
            const known = new Set(run.ref.graph.modules.map((m) => m.name));
            const ok: string[] = [], bad: string[] = [];
            for (const it of p.items) {
                const errs = validateItem(run.analysis, s, g, known, it);
                if (errs.length) { bad.push(...errs); continue; }
                const clean = Object.fromEntries(Object.entries(it).filter(([, v]) => v !== '' && v !== null && !(Array.isArray(v) && !v.length)));
                const item: NoteItem = { id: g.id + '-N' + (s.items.length + 1), group: g.id, ...clean, title: it.title.trim(), detail: it.detail.trim() } as NoteItem;
                s.items.push(item);
                ok.push(item.id);
            }
            if (bad.length) addRejected(run, { at: new Date().toISOString(), errors: bad, input: p });
            writeNotes(run.ref.dir, g, s);
            return text((ok.length ? 'recorded ' + ok.join(', ') + '. ' : '') + (bad.length ? 'REJECTED ' + (p.items.length - ok.length) + ' item(s), fix and record them again:\n- ' + bad.join('\n- ') : '') + '\nNotes so far: ' + s.items.length + '; proposals for ' + (s.proposals.map((x) => x.module).join(', ') || 'none') + ' of ' + g.modules.join(', ') + '. Reading: ' + s.reads.size + '/' + s.readLimit + ' files.', { recorded: ok.length, rejected: bad.length > 0 });
        },
    } as any);
    pi.registerTool({
        name: 'record_proposal', label: 'Record module proposal',
        description: 'Your proposal for the ideal shape of one of your modules (one per module; a second call for the same module replaces it). Evidence: lines a reading tool showed you.',
        parameters: Type.Object({
            module: Str('one of your modules'),
            purpose: Str('what the module is for, in one or two sentences'),
            responsibilities: Strs('what it should own'),
            should_not_own: Strs('what it holds today that belongs elsewhere (and where)'),
            public_interface: Strs('what other modules should use: services/APIs/DTOs/events, by name'),
            allowed_dependencies: Strs('modules it should be allowed to depend on'),
            moves: Type.Array(Type.Object({ what: Str('class, package or responsibility'), to: Str('target module, layer or new module'), why: Str('reason') }), { description: 'changes that get it there' }),
            rationale: Str('why this shape, from what you read'),
            evidence: Type.Array(LOC, { minItems: 1 }),
        }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            const s = stateOf(run, ctx);
            const g = s.group!;
            const known = new Set(run.ref.graph.modules.map((m) => m.name));
            const errs = validateProposal(run.analysis, s, g, known, p);
            if (errs.length) return reject(run, errs, p);
            const prop: Proposal = { id: g.id + '-P-' + p.module, group: g.id, ...p };
            s.proposals = [...s.proposals.filter((x) => x.module !== p.module), prop];
            writeNotes(run.ref.dir, g, s);
            const open = g.modules.filter((m) => !s.proposals.some((x) => x.module === m));
            return text('recorded ' + prop.id + '. ' + (open.length ? 'Still without a proposal: ' + open.join(', ') : 'Every module of your group has a proposal.'));
        },
    } as any);

    // ---- assigner ------------------------------------------------------------------------------------
    pi.registerTool({
        name: 'record_assignment', label: 'Record file assignments',
        description: 'Assign current files (or top-level symbols of a file) to the target module each becomes. Several calls add up; a later assignment of the same file replaces the earlier one. A path ending in "/" assigns every listed file below it. Validated: only the listed files, only target modules of the file\'s current module, only symbols the listing shows.',
        parameters: Type.Object({
            assignments: Type.Array(Type.Object({ path: Str('a listed file, or a directory prefix ending in "/" for every listed file below it'), symbol: OptStr('a top-level symbol of the file, when only that part goes to the target'), target: Str('the target module') }), { minItems: 1 }),
        }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            stateOf(run, ctx);
            const open = run.ref.assignOpen!, mapped = run.ref.assignTargets!;
            const items: { path: string; symbol?: string; target: string }[] = [];
            const errors: string[] = [];
            for (const it of p.assignments ?? []) {
                if (typeof it.path === 'string' && it.path.endsWith('/')) {
                    const under = [...open.keys()].filter((x) => x.startsWith(it.path));
                    if (!under.length) errors.push(it.path + ': no listed file below this directory');
                    under.forEach((x) => items.push({ path: x, target: it.target }));
                } else items.push(it);
            }
            errors.push(...validateAssignments(items, open, mapped));
            if (errors.length) return reject(run, errors.slice(0, 30), p);
            for (const it of items) run.ref.assigned!.set(it.path + (it.symbol ? '#' + it.symbol : ''), it.target);
            const left = [...open.keys()].filter((x) => !run.ref.assigned!.has(x) && ![...run.ref.assigned!.keys()].some((k) => k.startsWith(x + '#')));
            return text('recorded ' + items.length + ' assignments. ' + (left.length ? left.length + ' listed files still open.' : 'Every listed file is assigned.'));
        },
    } as any);

    // ---- reducer -------------------------------------------------------------------------------------
    const MOD = Type.Object({
        name: Str('target module name'), kind: Lit(MODULE_KINDS), responsibility: Str('what it owns, one or two sentences'),
        owns: Strs('domain concepts / capabilities it owns'), public_interface: Strs('what others may use (APIs, services, DTOs, events)'),
        may_depend_on: Strs('target modules it may depend on (acyclic)'), current: Strs('current modules (wholly or partly) that map here; empty for a new module'),
        current_files: Type.Optional(Strs('for a split current module: repository-relative paths of the current files that become this module (only those you are sure of)')),
        current_symbols: Type.Optional(Type.Array(Type.Object({ path: Str('file'), symbol: Str('top-level class or function of that file') }), { description: 'for a current file that is itself split: its top-level classes/functions that become this module' })),
    });
    pi.registerTool({
        name: 'record_reference', label: 'Record the reference architecture',
        description: 'Record the complete reference architecture (replaces an earlier one). Validated: target module dependencies acyclic and naming target modules, every current module mapped exactly once, every gap citing note ids and locations from those notes\' evidence.',
        parameters: Type.Object({
            paradigm: Str('the target architecture style, e.g. "modular monolith with hexagonal feature modules"'),
            summary: Str('the target structure in a paragraph'),
            principles: Strs('the principles the design follows'),
            layers: Type.Array(Type.Object({ name: Str('layer'), responsibility: Str('what it holds'), may_depend_on: Strs('layers it may use') }), { description: 'layering inside a module' }),
            modules: Type.Array(MOD, { minItems: 1 }),
            externals: Type.Array(Type.Object({ name: Str('external system, e.g. "PostgreSQL", "Kafka topics", "Google Cloud Datastore"'), kind: Lit(EXTERNAL_KINDS), purpose: Str('what the system is used for'), used_by: Strs('target modules that talk to it directly') }), { description: 'external systems the code runs against: datastores, message brokers, cloud and third-party services (not libraries)' }),
            rules: Type.Array(Type.Object({ id: Str('short id'), statement: Str('the rule'), kind: Str('dependency, layering, interface or placement'), rationale: Str('why') })),
            mapping: Type.Array(Type.Object({ current: Str('current module'), target: Strs('target module(s)'), action: Lit(ACTIONS), detail: Str('what moves where') })),
            gaps: Type.Array(Type.Object({
                title: Str('one line'), kind: Lit(GAP_KINDS), modules: Strs('modules involved'), current: Str('how the code is today'), target: Str('how the reference wants it'),
                fix: Str('the change that closes the gap'), severity: Lit(SEVERITY), notes: Strs('note ids it rests on'),
                locations: Type.Array(Type.Object({ path: Str('path'), start_line: Type.Number(), end_line: OptNum('last line') }), { minItems: 1 }),
            }), { minItems: 1 }),
            rationale: Str('why this is the optimal structure for this codebase'),
        }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            stateOf(run, ctx);
            const current = run.ref.graph.modules.map((m) => m.name);
            const errs = validateReference(run.analysis, p, current, run.ref.notes!);
            if (errs.length) return reject(run, errs, { modules: p.modules?.length, gaps: p.gaps?.length });
            run.ref.reference = p;
            return text('recorded the reference architecture: ' + p.modules.length + ' target modules, ' + p.mapping.length + ' mappings, ' + p.gaps.length + ' gaps (' + p.gaps.map((g: any) => g.id).join(', ') + '). Reply with one line.');
        },
    } as any);

    // ---- finder --------------------------------------------------------------------------------------
    pi.registerTool({
        name: 'record_findings', label: 'Record reference-side findings',
        description: 'Record findings (several calls add up; a finding with the same title replaces the earlier one) and gaps that need no finding. Validated: known note and gap ids, every location in the evidence of the notes the finding cites (or of the notes of a gap it cites), same file within 10 lines.',
        parameters: Type.Object({
            findings: Type.Array(Type.Object({
                title: Str('one line naming the problem'), kind: Lit(FINDING_KINDS), severity: Lit(SEVERITY),
                explanation: Str('what is wrong in the current code and what it costs, two or three sentences'),
                suggested_fix: Str('the concrete change toward the reference architecture (where the code should end up)'),
                confidence: Type.Number({ minimum: 0, maximum: 1 }),
                gap_ids: Strs('reference gaps (G<n>) this finding makes concrete; empty for a problem no gap covers'),
                note_ids: Strs('the map notes it rests on (at least one)'),
                locations: Type.Array(Type.Object({ path: Str('path'), start_line: Type.Number(), end_line: OptNum('last line') }), { minItems: 1 }),
            })),
            dropped_gaps: Type.Optional(Type.Array(Type.Object({ id: Str('gap id'), reason: Str('why it needs no finding of its own') }))),
        }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            stateOf(run, ctx);
            const gaps = run.ref.reference?.gaps ?? [];
            const errs = (p.findings ?? []).length ? validateFindings(p.findings, run.ref.notes!, gaps) : [];
            for (const d of p.dropped_gaps ?? []) { if (!gaps.some((g: any) => g.id === d.id)) errs.push('dropped_gaps: unknown gap ' + d.id); if (String(d.reason ?? '').trim().length < 15) errs.push('dropped_gaps ' + d.id + ': give the reason'); }
            if (!(p.findings ?? []).length && !(p.dropped_gaps ?? []).length) errs.push('nothing to record');
            if (errs.length) return reject(run, errs.slice(0, 30), { findings: p.findings?.length, dropped_gaps: p.dropped_gaps?.length });
            const cur = run.ref.refFindings ?? (run.ref.refFindings = []);
            for (const f of p.findings ?? []) { const k = cur.findIndex((x) => x.title === f.title); if (k >= 0) cur[k] = f; else cur.push(f); }
            const dr = run.ref.droppedGaps ?? (run.ref.droppedGaps = []);
            for (const d of p.dropped_gaps ?? []) if (!dr.some((x) => x.id === d.id)) dr.push(d);
            const covered = new Set([...cur.flatMap((f) => f.gap_ids ?? []), ...dr.map((d) => d.id)]);
            const open = gaps.filter((g: any) => !covered.has(g.id)).map((g: any) => g.id);
            return text('recorded; ' + cur.length + ' findings so far. ' + (open.length ? 'Gaps without a finding or a drop reason: ' + open.join(', ') + '.' : 'Every gap is covered.'));
        },
    } as any);

    // ---- comparer ------------------------------------------------------------------------------------
    pi.registerTool({
        name: 'record_ranking', label: 'Record the curated findings',
        description: 'Record the curated list (replaces an earlier one): each item merges the arch-agent findings and reference gaps that are one problem, with the best fix and your impact, effort and confidence. Every gap and every listed top arch-agent finding must be in an item or in dropped with the reason. Origin, locations and rank are computed from the sources.',
        parameters: Type.Object({
            items: Type.Array(Type.Object({
                title: Str('one line'), kind: Str('forbidden_dependency, cycle, misplaced_responsibility, god_class, leaky_boundary, duplication, contract_mismatch, layering or other'),
                arch_agent_ids: Strs('arch-agent finding ids this item stands for'), gap_ids: Strs('reference-side ids this item stands for: gap ids (G<n>) in compare, reference finding ids (F-...) in synthesis'),
                explanation: Str('what is wrong and what it costs, two or three sentences'),
                fix: Str('the best fix: the concrete change, consistent with the reference architecture'),
                impact: Lit(['high', 'medium', 'low']), effort: Lit(['small', 'medium', 'large']), confidence: Type.Number({ minimum: 0, maximum: 1 }),
            }), { minItems: 1 }),
            dropped: Type.Array(Type.Object({ id: Str('finding or gap id'), reason: Str('why it is not worth fixing or not a problem') })),
        }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            const run = getRef();
            stateOf(run, ctx);
            const errs = validateRanking(p, run.ref.archFindings!, run.ref.reference?.gaps ?? [], run.ref.requiredArch ?? []);
            if (errs.length) return reject(run, errs, { items: p.items?.length, dropped: p.dropped?.length });
            run.ref.ranking = p;
            return text('recorded ' + p.items.length + ' curated findings and ' + p.dropped.length + ' dropped. Reply with one line.');
        },
    } as any);
}
