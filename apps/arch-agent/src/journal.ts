/**
 * The run journal: what an LLM stage has done and spent, appended one JSON line at a time as it happens, so that an
 * interrupted or crashed run can be resumed (--resume) without redoing finished work or spending its budget twice.
 *
 * One file per output directory (journal.jsonl). Every record has a type (t) and a scope: arch-agent's review (or rules),
 * or the phase of the reference swarm.
 *   meta      what the stage runs on (commit, model, ...); a resume against another one is refused
 *   llm       one finished LLM request with its tokens and cost, the moment it ends
 *   read      a read_file range (review coverage)
 *   rejected  a write a validator refused
 *   unit      one finished unit of work with what it produced: a reviewer's unit (findings, verdicts, evidence), a mapper's
 *             group (its notes file), an assign job (its assignments)
 *   jev       one Jev answer of the filter phase
 *
 * Lines are written with appendFileSync, so a record is on disk before the next step starts; a line a crash tore is
 * skipped when the journal is read. A request that was in flight when the process died is not in it: its cost never
 * reached tnil.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const JOURNAL_FILE = 'journal.jsonl';

export interface JournalRecord { t: 'meta' | 'llm' | 'read' | 'rejected' | 'unit' | 'jev'; scope: string; [k: string]: any }

export class Journal {
    readonly file: string;

    /** The journal of `dir`; a torn last line (a crash mid-write) is closed off, so the next record starts on its own line. */
    constructor(dir: string) {
        mkdirSync(dir, { recursive: true });
        this.file = path.join(dir, JOURNAL_FILE);
        if (existsSync(this.file) && statSync(this.file).size > 0) {
            const fd = openSync(this.file, 'r');
            const last = Buffer.alloc(1);
            readSync(fd, last, 0, 1, statSync(this.file).size - 1);
            closeSync(fd);
            if (last[0] !== 0x0a) appendFileSync(this.file, '\n');
        }
    }

    /** Starts over: drops the records of `scope`, or every record. */
    reset(scope?: string): void {
        if (scope === undefined) { rmSync(this.file, { force: true }); return; }
        if (!existsSync(this.file)) return;
        writeFileSync(this.file, this.records().filter((r) => r.scope !== scope).map((r) => JSON.stringify(r) + '\n').join(''));
    }

    append(r: JournalRecord): void {
        appendFileSync(this.file, JSON.stringify(r) + '\n');
    }

    /** The records, oldest first, of one scope and type when given. */
    records(scope?: string, t?: JournalRecord['t']): JournalRecord[] {
        if (!existsSync(this.file)) return [];
        const out: JournalRecord[] = [];
        for (const line of readFileSync(this.file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            let r: JournalRecord;
            try { r = JSON.parse(line); } catch { continue; }
            if (!r || typeof r !== 'object' || typeof r.t !== 'string') continue;
            if ((scope === undefined || r.scope === scope) && (t === undefined || r.t === t)) out.push(r);
        }
        return out;
    }

    /** The finished units of a scope by id (a later record of the same id wins). */
    units(scope: string): Map<string, JournalRecord> {
        return new Map(this.records(scope, 'unit').map((r) => [String(r.id), r]));
    }

    /** What the scope's spend was so far: the sum of its LLM calls' cost. */
    spent(scope?: string): number {
        return this.records(scope, 'llm').reduce((s, r) => s + (Number(r.call?.cost) || 0), 0);
    }
}

/**
 * Checks a resumed stage against the meta record it started with: the same commit, model, ... Returns what differs,
 * or [] (also when the journal has no meta record yet). Writes the meta record when there is none.
 */
export function checkMeta(j: Journal, scope: string, meta: Record<string, unknown>): string[] {
    const prev = j.records(scope, 'meta').at(-1);
    if (!prev) { j.append({ t: 'meta', scope, ...meta }); return []; }
    return Object.entries(meta).filter(([k, v]) => JSON.stringify(prev[k]) !== JSON.stringify(v)).map(([k, v]) => `${k} ${JSON.stringify(prev[k])} (now ${JSON.stringify(v)})`);
}
