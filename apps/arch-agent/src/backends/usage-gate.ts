/**
 * The pause-and-ask before paid extra usage, for Claude Agent SDK sessions on a Claude plan.
 *
 * When the SDK reports that the next calls would bill usage credits (paid extra usage beyond the plan), the gate stops
 * every Claude session of the process: no new session starts, the running ones are interrupted, and the user is asked
 * once whether to continue. Yes: the interrupted sessions resume. No (or no one to ask): the run ends like a budget stop
 * and writes a partial report. A plan limit that is reached with no extra usage allowed stops the run the same way,
 * without waiting for the reset.
 *
 * The question goes to whoever can answer it:
 * - under tnil (TNIL_ASK_DIR set), tnil owns the terminal: the stage writes `extra-usage.question.json` into that
 *   directory and waits for `extra-usage.answer.json`; tnil asks on its terminal, or answers no without one. The answer
 *   holds for the rest of the tnil run, so later stages do not ask again, and after a no they send nothing.
 * - run directly on a terminal, the stage asks on stdin/stderr;
 * - otherwise the answer is no.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const ASK_DIR_ENV = 'TNIL_ASK_DIR';
export const QUESTION_FILE = 'extra-usage.question.json';
export const ANSWER_FILE = 'extra-usage.answer.json';

export type Asker = (question: string) => Promise<boolean>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readAnswer(file: string): boolean {
    try { return JSON.parse(readFileSync(file, 'utf8')).continue === true; } catch { return false; }
}

/** Writes a JSON file atomically (a reader never sees half of it). */
export function writeJsonAtomic(file: string, data: unknown): void {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data) + '\n');
    renameSync(tmp, file);
}

/** Asks through the directory tnil watches; an answer given earlier in the same tnil run is reused. */
export async function askThroughDir(dir: string, question: string, pollMs = 500): Promise<boolean> {
    const answer = path.join(dir, ANSWER_FILE);
    if (!existsSync(answer)) {
        writeJsonAtomic(path.join(dir, QUESTION_FILE), { question, pid: process.pid, at: new Date().toISOString() });
        while (!existsSync(answer)) await sleep(pollMs);
    }
    return readAnswer(answer);
}

/** A yes/no question on the terminal: y or yes is yes; anything else, Ctrl-D and Ctrl-C (which still interrupts) are no. */
export function askOnTerminal(question: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<boolean> {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input, output });
        let yes = false;
        rl.on('close', () => resolve(yes));
        rl.on('SIGINT', () => { rl.close(); process.kill(process.pid, 'SIGINT'); });
        rl.question(`${question} [y/N] `, (a) => { yes = /^y(es)?$/i.test(a.trim()); rl.close(); });
    });
}

export function defaultAsker(env: Record<string, string | undefined> = process.env): Asker {
    const dir = env[ASK_DIR_ENV];
    if (dir) return (q) => askThroughDir(dir, q);
    if (process.stdin.isTTY && process.stderr.isTTY) return (q) => askOnTerminal(q);
    return async () => false;
}

/** What a rate-limit event means for the run: paid extra usage next, the plan limit reached with none allowed, or nothing. */
export function readRateLimit(info: any): 'extra-usage' | 'plan-limit' | null {
    if (!info) return null;
    const overageOk = info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning';
    if (info.isUsingOverage || info.overageInUse) return 'extra-usage';
    if (info.rateLimitType === 'overage' && info.status !== 'rejected') return 'extra-usage';
    if (info.status === 'rejected') return overageOk ? 'extra-usage' : 'plan-limit';
    return null;
}

export const EXTRA_USAGE_QUESTION = 'tnil: the Claude plan\'s usage limit is reached and the next calls would bill paid extra usage (usage credits). '
    + 'All Claude sessions are paused. Continue with extra usage?';
export const DECLINED = 'paid extra usage was declined, so the Claude sessions stopped';

/** A session the gate can interrupt. */
export interface Interruptible { interrupt(): unknown }

type State = 'open' | 'asking' | 'continue' | 'declined';

export class UsageGate {
    private state: State;
    private decision: Promise<boolean> | null = null;
    readonly sessions = new Set<Interruptible>();

    constructor(private readonly ask: Asker, private readonly log: (line: string) => void = (l) => console.log(l), declined = false) {
        this.state = declined ? 'declined' : 'open';
    }

    get declined(): boolean { return this.state === 'declined'; }
    get asking(): boolean { return this.state === 'asking'; }

    /** Interrupts every registered session. */
    interruptAll(): void {
        for (const s of this.sessions) { try { void s.interrupt(); } catch { /* already ended */ } }
    }

    /** Paid extra usage is next: pause every session and ask once. Resolves with the answer (true: continue). */
    trip(): Promise<boolean> {
        if (this.state === 'continue') return Promise.resolve(true);
        if (this.state === 'declined') return Promise.resolve(false);
        if (!this.decision) {
            this.state = 'asking';
            this.log('claude: paid extra usage is next; pausing every Claude session to ask');
            this.interruptAll();
            this.decision = this.ask(EXTRA_USAGE_QUESTION).catch(() => false).then((yes) => {
                this.state = yes ? 'continue' : 'declined';
                this.log(yes ? 'claude: continuing with paid extra usage' : `claude: ${DECLINED}`);
                return yes;
            });
        }
        return this.decision;
    }

    /** Resolves when work may go on (true) or must stop (false); waits while the question is open. */
    wait(): Promise<boolean> {
        if (this.state === 'asking') return this.decision!;
        return Promise.resolve(this.state !== 'declined');
    }
}

let gate: UsageGate | undefined;

/** Whether an earlier stage of this tnil run was told no. */
function declinedEarlier(env: Record<string, string | undefined>): boolean {
    const dir = env[ASK_DIR_ENV];
    if (!dir) return false;
    const answer = path.join(dir, ANSWER_FILE);
    return existsSync(answer) && !readAnswer(answer);
}

/** The process's gate. */
export function usageGate(): UsageGate {
    return (gate ??= new UsageGate(defaultAsker(), undefined, declinedEarlier(process.env)));
}

/** Replaces the process's gate (tests). */
export function setUsageGate(g: UsageGate | undefined): void {
    gate = g;
}
