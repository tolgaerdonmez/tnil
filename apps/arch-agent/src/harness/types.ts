/**
 * The harness-agnostic agent interface. A harness runs the inside of agent sessions (the conversation: model requests,
 * tool results, compaction) and keeps it durable on its own store; tnil's run journal (src/journal.ts) stays above every
 * harness and owns the stages, the units, the tool effects and the spend.
 *
 * Implementations: pi-durable (src/harness/pi-durable.ts, every pi provider), the Claude Agent SDK
 * (src/harness/claude.ts, claude-code/<model>), and the tests' fake harness (tests/fixtures/fake-llm/fake-harness.mjs in
 * apps/tnil), which stands in for pi-durable.
 */
import type { CompactionOptions } from '../session.ts';

export type HarnessId = 'pi-durable' | 'claude-agent-sdk' | 'fake';

export interface Capabilities {
    /** The harness compacts on its own (Claude); otherwise tnil configures compaction. */
    ownCompaction: boolean;
    /** A request the process died during is sent again by the harness itself, with nothing to add (pi-durable). */
    retriesInFlightRequest: boolean;
    /** An interrupted turn continues where it stopped without a continuation message from tnil. */
    resumesTurnsSilently: boolean;
}

/** What a session runs with. The key is stable across resumes: the same key reopens the same durable session. */
export interface SessionSpec {
    key: string;
    /** What the stage needs to rebuild the session's state on a resume (journaled with the session). */
    state?: Record<string, unknown>;
    model: { provider: string; id: string; contextWindow: number };
    /** pi: the model catalog (pi-ai Models); claude: unused. */
    runtime: unknown;
    thinking: string;
    systemPrompt: string;
    /** Tool names the session may call. */
    tools: string[];
    /** The pi extension factories that define the tools. */
    extensions: ((pi: any) => void)[];
    compaction?: CompactionOptions;
}

/** A session as the stages use it; sessionId is the stable key. */
export interface HarnessSession {
    readonly sessionId: string;
    /**
     * Sends a prompt and resolves when it is answered (or stopped by the budget or a plan limit). `id` names the prompt
     * within the session (default: its position); the same id after a resume never sends it twice: an answered prompt
     * resolves at once, an interrupted one continues where it stopped.
     */
    prompt(text: string, id?: string): Promise<void>;
    subscribe(fn: (e: any) => void): () => void;
    dispose(): void;
}

export interface Harness {
    readonly id: HarnessId;
    readonly capabilities: Capabilities;
    session(spec: SessionSpec): Promise<HarnessSession>;
    /** Stops every running turn (the budget is reached). */
    interruptAll(): void;
    close(): Promise<void>;
}
