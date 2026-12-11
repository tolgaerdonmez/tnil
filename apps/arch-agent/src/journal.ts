/**
 * The run journal: what an LLM stage has done and spent, appended one JSON line at a time as it happens, so that an
 * interrupted or crashed run can be resumed (--resume) without redoing finished work or spending its budget twice.
 *
 * One file per output directory (journal.jsonl). Every record has a type (t) and a scope: arch-agent's review (or rules),
 * or the phase of the reference swarm.
 *   meta       what the stage runs on (commit, model, harness, ...); a resume against another one is refused
 *   resume     one resume of the scope (its count numbers the continuation prompts a resume sends)
 *   session    an agent session opened under a stable key, with the harness's own id for it and what the stage needs
 *              to rebuild its state (the unit, the role)
 *   ask        a prompt a stage gave a session, with its id and text: a reopened session gets them again, in order
 *   prompt     a prompt of a session sent (status sent) or answered (done), by its stable request id
 *   llm-start  a model request started (a request that starts and never ends is a lost request)
 *   llm        one finished LLM request with its tokens and cost, the moment it ends
 *   tool       one tool call that ran, by its call id, with its arguments and result: resume replays these in order to
 *              rebuild the stage's state, and a call the harness delivers again gets the stored result (exactly once)
 *   read       a read_file range (review coverage)
 *   rejected   a write a validator refused
 *   unit       one finished unit of work: a reviewer's unit, a mapper's group (its notes file), an assign job
 *   jev        one Jev answer of the filter phase
 *   pause      the stage stopped for a reason a resume can clear (budget, a Claude plan limit)
 *
 * Lines are written with appendFileSync, so a record is on disk before the next step starts; a line a crash tore is
 * skipped when the journal is read.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const JOURNAL_FILE = 'journal.jsonl';

export type RecordType = 'meta' | 'resume' | 'session' | 'ask' | 'prompt' | 'llm-start' | 'llm' | 'tool' | 'read' | 'rejected' | 'unit' | 'jev' | 'pause';
export interface JournalRecord { t: RecordType; scope: string; [k: string]: any }

export class Journal {
    readonly file: string;
    /** While true (a resume replays the journal), appends are dropped: the replayed steps are in the journal already. */
    muted = false;
    private cache: JournalRecord[] | null = null;
    private tools = new Map<string, JournalRecord>();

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

    private load(): JournalRecord[] {
        if (this.cache) return this.cache;
        const out: JournalRecord[] = [];
        if (existsSync(this.file)) {
            for (const line of readFileSync(this.file, 'utf8').split('\n')) {
                if (!line.trim()) continue;
                let r: JournalRecord;
                try { r = JSON.parse(line); } catch { continue; }
                if (!r || typeof r !== 'object' || typeof r.t !== 'string') continue;
                out.push(r);
            }
        }
        this.cache = out;
        this.tools = new Map(out.filter((r) => r.t === 'tool').map((r) => [`${r.scope}\u0000${r.callId}`, r]));
        return out;
    }

    /** Starts over: drops the records of `scope` (but those of the types in `keep`), or every record. */
    reset(scope?: string, keep: RecordType[] = []): void {
        if (scope === undefined) { rmSync(this.file, { force: true }); this.cache = []; this.tools.clear(); return; }
        const left = this.load().filter((r) => r.scope !== scope || keep.includes(r.t));
        writeFileSync(this.file, left.map((r) => JSON.stringify(r) + '\n').join(''));
        this.cache = null;
    }

    append(r: JournalRecord): void {
        if (this.muted) return;
        const all = this.load();
        appendFileSync(this.file, JSON.stringify(r) + '\n');
        all.push(r);
        if (r.t === 'tool') this.tools.set(`${r.scope}\u0000${r.callId}`, r);
    }

    /** The records, oldest first, of one scope and type when given. */
    records(scope?: string, t?: RecordType): JournalRecord[] {
        return this.load().filter((r) => (scope === undefined || r.scope === scope) && (t === undefined || r.t === t));
    }

    /** The finished units of a scope by id (a later record of the same id wins). */
    units(scope: string): Map<string, JournalRecord> {
        return new Map(this.records(scope, 'unit').map((r) => [String(r.id), r]));
    }

    /** The tool call `callId` of a scope when it ran before. */
    tool(scope: string, callId: string): JournalRecord | undefined {
        this.load();
        return this.tools.get(`${scope}\u0000${callId}`);
    }

    /** The latest session record of a key. */
    session(scope: string, key: string): JournalRecord | undefined {
        return this.records(scope, 'session').filter((r) => r.key === key).at(-1);
    }

    /** The status of a prompt by request id: done, sent, or undefined (never sent). */
    prompt(scope: string, id: string): 'done' | 'sent' | undefined {
        const rs = this.records(scope, 'prompt').filter((r) => r.id === id);
        return rs.some((r) => r.status === 'done') ? 'done' : rs.length ? 'sent' : undefined;
    }

    /** How often the scope was resumed so far. */
    resumes(scope: string): number {
        return this.records(scope, 'resume').length;
    }
}

/**
 * Checks a resumed stage against the meta record it started with: the same commit, model, harness, ... Returns what
 * differs, or [] (also when the journal has no meta record yet). Writes the meta record when there is none.
 */
export function checkMeta(j: Journal, scope: string, meta: Record<string, unknown>): string[] {
    const prev = j.records(scope, 'meta').at(-1);
    if (!prev) { j.append({ t: 'meta', scope, ...meta }); return []; }
    return Object.entries(meta).filter(([k, v]) => JSON.stringify(prev[k]) !== JSON.stringify(v)).map(([k, v]) => `${k} ${JSON.stringify(prev[k])} (now ${JSON.stringify(v)})`);
}
