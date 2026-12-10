import type { LlmFlags, Role } from './analysis/settings.ts';

export type Kind = 'hotspot' | 'boundary' | 'cycle' | 'coupling' | 'drift' | 'agent';
export type Source = 'static' | 'rule-check' | 'review' | 'agent-discovered' | 'reference';

export interface Location {
    /** Repository-relative posix path. */
    path: string;
    line: number;
    /** The imported or coupled file, when the location is a dependency. */
    targetPath?: string;
    codeUrl: string | null;
}

export interface Recommendation {
    id: string;
    /** 1-based position in depgraph's arch.fixFirst; the viewer's fix=<rank>. */
    rank: number;
    kind: Kind;
    source: Source;
    /** FixItem.score, activity, badness and reach, each 0..1. */
    score: number;
    activity: number;
    badness: number;
    impact: number;
    title: string;
    why: string;
    action: string;
    locations: Location[];
    target: { file?: string; module?: string; modules?: [string, string] };
    /** '#lens=arch&fix=<rank>' */
    graphHash: string;
}

export interface Target { name: string; root: string; scope: string; commit: string | null; sourceBase: string | null }
export interface StageInfo { name: 'lint' | 'depgraph' | 'agent' | 'reference'; status: 'ok' | 'partial'; detail: string }

export interface Analysis {
    target: Target;
    totals: { files: number; loc: number; modules: number; largestCycle: { groups: number; of: number } };
    history: { months: number; commits: number; truncated: boolean } | null;
    stages: StageInfo[];
    warnings: string[];
    /** Every ranked item in rank order, not filtered. */
    recommendations: Recommendation[];
    /** Directory with index.html, or null when built without the viewer. */
    viewerDir: string | null;
    /** How the LLM stages ran, or null when they did not run (--no-llm, or skipped for a missing prerequisite). */
    llm: { provider: string; models: Record<Role, string>; budgetUsd: number; maxParallelSubagents: number | null; reference: boolean } | null;
}

export interface AnalysisOptions {
    directory: string;
    name?: string;
    /** .tnil configuration directory for every tool (absolute); default `<root>/.tnil` when it exists. */
    config?: string;
    /** Use no .tnil directory, only the configuration files chosen by name. */
    noConfig?: boolean;
    workDir?: string;
    viewer: boolean;
    lint: boolean;
    lintFindings?: string;
    /** The LLM flags as given; the repository's and the user's `llm:` config fill in the rest (analysis/settings.ts). */
    llm: LlmFlags;
    scope: string;
    historyMonths: number;
    verbose: boolean;
    /** Progress and forwarded tool output; the caller sends it to stderr. */
    log(line: string): void;
    /** Aborting it stops the running child process. */
    signal?: AbortSignal;
    /** Asks the user a yes/no question on the terminal; absent without one (the answer is then no). */
    confirm?: (question: string) => Promise<boolean>;
    /** Continue the interrupted run in the working directory instead of starting a new one (--resume). */
    resume?: boolean;
}

export interface Selection { shown: Recommendation[]; eligible: number; ranked: number; best: number | null }

export interface CheckReport {
    schemaVersion: 1;
    target: Target;
    options: { top: number | 'all'; minScore: number; lint: boolean; llm: boolean; reference: boolean; aiProvider: string | null; historyMonths: number };
    totals: Analysis['totals'];
    history: Analysis['history'];
    stages: StageInfo[];
    warnings: string[];
    summary: { ranked: number; eligible: number; shown: number; best: number | null };
    findings: (Recommendation & { graphUrl: string | null })[];
    preview: { url: string } | null;
}

export interface PreviewOptions { dir: string; host: string; /** null: 7317, falling back to a free port. */ port: number | null }
export interface Preview { url: string; host: string; port: number; close(): Promise<void> }

export interface Io {
    stdout: { write(s: string): unknown; isTTY?: boolean };
    stderr: { write(s: string): unknown };
    env: Record<string, string | undefined>;
    cwd: string;
    /** A yes/no question on the terminal; absent when stdin or stderr is not a terminal. */
    confirm?: (question: string) => Promise<boolean>;
}

/** An error with the exit code it should end the process with: 1 failure, 2 usage. */
export class TnilError extends Error {
    constructor(message: string, readonly exitCode: 1 | 2 = 1) { super(message); }
}
