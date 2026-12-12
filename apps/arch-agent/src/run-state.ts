/**
 * State shared by the sessions of one run: the rule-derivation session (rules) or the reviewer sessions (review).
 *
 * pi loads the tool and tracing extensions once per session, possibly as separate module instances,
 * so the state lives on globalThis under one key.
 * The CLI creates it before the first session starts; the extensions only read and append.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Analysis, FileRec } from './analysis.ts';
import type { Coverage } from './coverage.ts';
import type { Dossier } from './dossier.ts';
import type { Journal } from './journal.ts';
import type { Registry, RuleResult } from './registry.ts';
import type { LintFinding } from './tools.ts';

/** A slice of the code one reviewer covers: a module, or part of a large module. */
export interface Unit { id: string; module: string; layers: string[] | null; files: FileRec[]; lines: number }

export interface Evidence {
    id: string;
    tool: string;
    args: unknown;
    sessionId: string;
    /** Repository-relative paths the result mentioned. */
    paths: Set<string>;
    /** "path:line" locations the result mentioned. */
    lines: Set<string>;
    chars: number;
}

export interface LlmCall {
    sessionId: string;
    agent: string;
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    totalTokens: number;
    cost: number;
    ms: number;
    at: string;
    /** How `cost` was priced when it is not a provider's bill, e.g. "api-equivalent estimate" for Claude plan sessions. */
    costBasis?: string;
}

export interface Budget { usd: number; tokens: number }

export interface RunState {
    /** rules: derive the rule registry once; review: check the stored registry and review the code. */
    mode: 'rules' | 'review';
    runId: string;
    outDir: string;
    analysis: Analysis;
    scope: string;
    /** The declared part analysed ("server", "client") and, with --modules, the modules reviewed. */
    part: string;
    modules: string[] | null;
    budget: Budget;
    startedAt: number;
    evidence: Map<string, Evidence>;
    findings: any[];
    registry?: Registry;
    ruleResults: RuleResult[];
    coverage?: Coverage;
    /** How reviewers work. dossier: each starts from its unit's candidates (depgraph's signals) and gives a verdict per
     *  candidate; tools: each explores with the full analysis toolset until the coverage target. Default tools. */
    interface?: 'dossier' | 'tools';
    /** depgraph's signals.json (dossier interface). */
    signals?: any;
    /** Unit id -> its dossier (dossier interface). */
    dossiers?: Map<string, Dossier>;
    coverageTarget: number;
    lint?: Map<string, LintFinding[]>;
    /** Reviewer session id -> the unit it covers. */
    units: Map<string, Unit>;
    /** Context compactions (engine jev or built-in summary), in order. */
    compactions: any[];
    /** Session id -> the span its agent span is parented to (reviewer sessions sit under the review phase span). */
    parentSpans: Map<string, any>;
    rejected: { at: string; errors: string[]; input: unknown }[];
    llmCalls: LlmCall[];
    /** Session id -> agent label ("rule-deriver", "reviewer:<unit>", ...). */
    sessions: Map<string, { agent: string; parentToolCallId?: string }>;
    rootSessionId?: string;
    budgetExceeded?: string;
    /** Open OpenTelemetry spans for `subagent` tool calls (most recent last), used to parent child sessions. */
    openSubagentSpans: { toolCallId: string; span: any; agentName?: string; task?: string }[];
    rootSpan?: any;
    /** The run journal (journal.ts): every LLM call, read, refused write and finished unit as it happens, for --resume. */
    journal?: Journal;
    /** The scope of this run's journal records: review, rules, or a phase of the reference swarm. */
    journalScope?: string;
    /** This process continues an interrupted run (--resume): the harness reopens its store instead of starting over. */
    resumed?: boolean;
    /** Model requests of the stage's attempts that started and never finished (an interruption cut them off). */
    lostRequests?: number;
}

const KEY = Symbol.for('hackatum26.arch-agent.run');

export function setRun(state: RunState): void {
    (globalThis as any)[KEY] = state;
}

export function getRun(): RunState {
    const s = (globalThis as any)[KEY] as RunState | undefined;
    if (!s) throw new Error('arch-agent run state is not initialised; start the agent through src/cli.ts');
    return s;
}

const scopeOf = (run: RunState) => run.journalScope ?? run.mode;

/**
 * Adds one finished LLM call to the run and to its journal, so its cost counts again after a resume. `request`: a model
 * request of a session, which a journaled llm-start opened (src/harness/common.ts counts the ones that never ended).
 */
export function addLlmCall(run: RunState, call: LlmCall, request = false): void {
    run.llmCalls.push(call);
    run.journal?.append({ t: 'llm', scope: scopeOf(run), call, ...(request ? { req: true } : {}) });
}

/** Records a refused write (rejected.json), in the journal too. */
export function addRejected(run: RunState, entry: { at: string; errors: string[]; input: unknown }): void {
    run.rejected.push(entry);
    run.journal?.append({ t: 'rejected', scope: scopeOf(run), entry });
}

/** Records a read_file range for the review coverage, in the journal too. */
export function recordRead(run: RunState, p: string, start: number, end: number): void {
    if (!run.coverage) return;
    run.coverage.record(p, start, end);
    run.journal?.append({ t: 'read', scope: scopeOf(run), path: p, start, end });
}

/** The next free evidence id (E<n>); ids restored by a resume may leave gaps, which are never reused. */
export function nextEvidenceId(run: RunState): string {
    let n = run.evidence.size + 1;
    while (run.evidence.has(`E${n}`)) n++;
    return `E${n}`;
}

export function totals(run: RunState) {
    const t = { calls: run.llmCalls.length, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 };
    for (const c of run.llmCalls) {
        t.input += c.input; t.output += c.output; t.cacheRead += c.cacheRead; t.cacheWrite += c.cacheWrite; t.reasoning += c.reasoning;
        t.totalTokens += c.totalTokens; t.cost += c.cost;
    }
    return t;
}

/** Checks the budget after an LLM call; returns the reason once it is exceeded. */
export function checkBudget(run: RunState): string | undefined {
    if (run.budgetExceeded) return run.budgetExceeded;
    const t = totals(run);
    if (t.cost >= run.budget.usd) run.budgetExceeded = `cost $${t.cost.toFixed(4)} reached the cap of $${run.budget.usd}`;
    else if (t.totalTokens >= run.budget.tokens) run.budgetExceeded = `${t.totalTokens} tokens reached the cap of ${run.budget.tokens}`;
    return run.budgetExceeded;
}

export function writeJson(run: RunState, name: string, data: unknown): void {
    mkdirSync(run.outDir, { recursive: true });
    writeFileSync(path.join(run.outDir, name), JSON.stringify(data, null, 2) + '\n');
}
