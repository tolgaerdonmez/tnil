/**
 * The pi implementation of the harness interface, on @earendil-works/pi-durable (pinned; see package.json).
 *
 * One Harness per stage process over one SQLite store in the stage's output directory (sessions.sqlite): pi-durable
 * commits every conversation entry, model turn and tool call before it shows it, so a process that dies continues where
 * it stopped once the store is reopened. tnil's pieces map onto it like this:
 * - a session is a conversation, found again on a resume through the session record of its key in tnil's journal;
 * - a prompt is a submission with a stable request id (`<key>#<prompt id>`): an answered prompt is journaled as done and
 *   never sent again, an interrupted one continues from its last committed turn, and a request the process died during is
 *   sent again once (pi-durable keeps its partial answer as an aborted entry);
 * - tools are pi-durable tools (`replay: "safe"`) that run through tnil's durable tool layer (src/harness/common.ts),
 *   which runs each call at most once per call id and journals its effect;
 * - model requests are counted from the generation hooks (beforeRequest, afterResponse): spend and budget go through
 *   the recorder into tnil's journal, and the budget stops every conversation (abort) once it is reached;
 * - compaction (--compact-at) is pi-durable's, with Jev deciding what to drop through the beforeCompact hook when
 *   TYPESAFE_API_KEY is set (fast-jev-compaction's engine), else pi-durable's summary on the session's model.
 *
 * pi-durable's own extension system replaces pi-coding-agent's here (earendil-works/pi#10386): tnil's pi extensions
 * keep their registerTool shape and are adapted by collecting their tools (src/backends/tool-bridge.ts).
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT as C } from '@earendil-works/chord/context';
import { AssistantEntry, CompactionTask, GenerationTask, Harness as PiHarness, createRegistry, defineExtension, defineTool, hook } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { MutableModels } from '@earendil-works/pi-ai';
import { getRun } from '../run-state.ts';
import { crashPoint } from '../crash.ts';
import { textOf } from '../recorder.ts';
import type { PiTool, ToolCallHook } from '../backends/tool-bridge.ts';
import { CONTINUE, llmStarted, rec, runTool, scopeOf, sessionRecord, toolContext, toolsOf } from './common.ts';
import { jevCompaction } from './jev-compaction.ts';
import type { Harness, HarnessSession, SessionSpec } from './types.ts';

export const STORE = 'sessions.sqlite';

/** The stream of a model request is given up after this long without data, then retried (pi-durable's retry policy). */
const STREAM_TIMEOUT_MS = Number(process.env.TNIL_STREAM_TIMEOUT_MS) || 300_000;

/** fetch whose response body fails once no data arrives for STREAM_TIMEOUT_MS (the SDKs' timeout ends at the headers). */
const idleFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!res.body) return res;
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
        async pull(out) {
            let timer: NodeJS.Timeout | undefined;
            const idle = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`model stream timed out: no data for ${STREAM_TIMEOUT_MS} ms`)), STREAM_TIMEOUT_MS); });
            try {
                const { done, value } = await Promise.race([reader.read(), idle]);
                if (done) out.close(); else out.enqueue(value);
            } catch (e) {
                void reader.cancel(e).catch(() => {});
                throw e;
            } finally {
                clearTimeout(timer);
            }
        },
        cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
};

/** The catalog with every model request, of a turn or of a compaction summary, going through idleFetch. */
const withIdleTimeout = (models: MutableModels): MutableModels => new Proxy(models, {
    get(target: any, name) {
        const v = target[name];
        if (typeof v !== 'function') return v;
        if (name !== 'streamSimple' && name !== 'completeSimple') return v.bind(target);
        return (model: unknown, context: unknown, options: object) => v.call(target, model, context, { ...options, fetch: idleFetch });
    },
});

export async function openPiDurable(o: { dir: string; resume: boolean; models: MutableModels }): Promise<Harness> {
    const file = path.join(o.dir, STORE);
    // A fresh run starts with an empty store; a resume reopens the interrupted one.
    if (!o.resume) for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
    const run = getRun();
    const scope = () => scopeOf(getRun());
    // conversation id -> session key, from the journal (also for conversations pi-durable resumes before their stage asks).
    const keyOf = new Map<string, string>();
    for (const r of run.journal?.records(undefined, 'session') ?? []) if (r.harness === 'pi-durable') keyOf.set(r.id, r.key);
    const tools = new Map<string, PiTool>();
    const hooks: ToolCallHook[] = [];
    const registered = new Map<string, any>();
    const registry = createRegistry();
    const extensions: any[] = [];
    const live = new Map<string, { abort(): void }>();
    const subscribers = new Map<string, Set<(e: any) => void>>();
    const fire = (key: string) => (e: any) => { for (const f of subscribers.get(key) ?? []) { try { f(e); } catch { /* a logger must not stop the session */ } } };
    const keyFor = (conversationId: string) => keyOf.get(conversationId) ?? `conversation:${conversationId}`;

    let harness: any;
    const interruptAll = () => { for (const c of live.values()) c.abort(); };

    // Generation hooks: every request attempt starts an LLM span and a journaled llm-start; every terminal provider
    // message is a finished request (its usage and cost), also a failed attempt the provider billed.
    const Observe = defineExtension({
        name: 'tnil-observe',
        hooks: [
            hook(GenerationTask, {
                beforeRequest: (req: any, api: any) => {
                    const key = keyFor(api.conversationId);
                    llmStarted(key);
                    const model = modelOf.get(key) ?? { provider: '', id: '' };
                    rec.llmStart(key, { provider: model.provider, modelId: model.id, thinking: thinkingOf.get(key), messages: req.messages as any[] });
                    return undefined;
                },
                afterResponse: (message: any, api: any) => {
                    const key = keyFor(api.conversationId);
                    if (rec.llmEnd(key, message, { request: true })) setImmediate(interruptAll);
                },
            } as any),
            hook(CompactionTask, {
                beforeCompact: async (c: any, api: any) => {
                    crashPoint('compaction');
                    return jevCompaction(keyFor(api.conversationId), c);
                },
            } as any),
        ],
    });
    registry.install(Observe);

    /** Installs the tools of a session's extensions that are not installed yet (one pi-durable extension per new set). */
    const install = (spec: SessionSpec) => {
        const got = toolsOf(spec.extensions);
        for (const h of got.hooks) if (!hooks.includes(h)) hooks.push(h);
        const fresh = [...got.tools.values()].filter((t) => !registered.has(t.name));
        if (!fresh.length) return;
        const defs = fresh.map((t) => {
            tools.set(t.name, t);
            const def = defineTool({
                name: t.name,
                description: t.description,
                parameters: JSON.parse(JSON.stringify(t.parameters ?? { type: 'object', properties: {} })),
                replay: 'safe',
                execute: async (args: any, api: any) => {
                    const key = keyFor(api.conversationId);
                    const ctx = toolContext(key, () => live.get(key)?.abort(), modelOf.get(key));
                    const r = await runTool({ key, callId: api.callId, name: t.name, args, tool: tools.get(t.name), hooks, ctx, fire: fire(key) });
                    return { output: (r.content ?? []).length ? r.content : [{ type: 'text', text: '' }], details: r.details ?? {}, ...(r.isError ? { isError: true } : {}) };
                },
            } as any);
            registered.set(t.name, def);
            return def;
        });
        const ext = defineExtension({ name: `tnil-tools-${extensions.length + 1}`, tools: defs });
        registry.install(ext);
        extensions.push(ext);
    };
    const modelOf = new Map<string, { provider: string; id: string }>();
    const thinkingOf = new Map<string, string>();

    harness = await PiHarness.open(await openNodeSqliteStorage(file), {
        models: withIdleTimeout(o.models),
        registry,
        identity: { attribution: { name: 'tnil', url: 'https://github.com/tolgaerdonmez/tnil' } },
        settings: {
            get extensions() { return [Observe, ...extensions]; },
            stream: { timeoutMs: STREAM_TIMEOUT_MS },
            retry: { maxRetries: 3 },
        },
        onReport: (r: any) => { if (r.kind !== 'listener_error') console.error(`pi-durable: ${r.kind}${r.reason ? ` (${r.reason})` : ''}: ${String(r.error?.message ?? r.error ?? '')}`.slice(0, 500)); },
    } as any, C);

    // A llm_end crash point after the answer is committed (afterResponse runs before the commit): the tests' D4.
    const crashOnCommit = /\bllm_end:/.test(process.env.TNIL_CRASH_AT ?? '');

    const session = async (spec: SessionSpec): Promise<HarnessSession> => {
        install(spec);
        const key = spec.key;
        modelOf.set(key, { provider: spec.model.provider, id: spec.model.id });
        thinkingOf.set(key, spec.thinking);
        const prev = run.journal?.session(scope(), key);
        let conv = prev?.harness === 'pi-durable' ? await harness.conversation(prev.id, C) : undefined;
        const c = spec.compaction;
        const compaction = c && c.compactAt > 0 && c.compactAt < spec.model.contextWindow
            ? { enabled: true, reserveTokens: spec.model.contextWindow - c.compactAt, keepRecentTokens: c.keepRecent, backgroundTokens: 0 }
            : { enabled: false };
        const agent = {
            model: { provider: spec.model.provider, modelId: spec.model.id },
            thinkingLevel: spec.thinking,
            tools: spec.tools.filter((n) => registered.has(n)).map((n) => registered.get(n)),
            instructions: spec.systemPrompt,
            compaction,
        };
        if (!conv) {
            conv = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent }, C);
            keyOf.set(conv.id, key);
            sessionRecord(key, 'pi-durable', conv.id, spec.state);
        } else {
            keyOf.set(conv.id, key);
            await conv.configure(agent, C);
        }
        const theConv = conv;
        live.set(key, { abort: () => { void theConv.abort(C).catch(() => {}); } });
        if (!subscribers.has(key)) subscribers.set(key, new Set());
        let watch: any;
        if (crashOnCommit) {
            watch = await theConv.watch(C);
            const known = new Set<string>(watch.value.entries.filter((e: any) => e.kind === 'pi.assistant').map((e: any) => e.id));
            watch.start(async (call: any) => {
                if (call.kind !== 'value') return;
                for (const e of call.value.entries) if (e.kind === 'pi.assistant' && !known.has(e.id)) { known.add(e.id); crashPoint('llm_end'); }
            });
        }
        harness.resume();
        let n = 0;
        const attempt = run.journal?.resumes(scope()) ?? 0;
        return {
            sessionId: key,
            subscribe(fn) { subscribers.get(key)!.add(fn); return () => subscribers.get(key)!.delete(fn); },
            async prompt(text: string, id?: string) {
                const rid = `${key}#${id ?? ++n}`;
                const earlier = run.journal?.records(scope(), 'prompt').filter((r) => r.id === rid) ?? [];
                if (earlier.some((r) => r.status === 'done') || getRun().budgetExceeded) return;
                // The prompt's latest submission: its own, or the last continuation of it.
                let request: string = earlier.at(-1)?.request ?? rid;
                const journal = (status: 'sent' | 'done') => run.journal?.append({ t: 'prompt', scope: scope(), key, id: rid, status, request, at: new Date().toISOString() });
                const submit = async () => (await theConv.submit({ type: 'input', content: request === rid ? text : CONTINUE, requestId: request }, C)).wait(C);
                rec.agentStart(key, text);
                let settled: any;
                try {
                    settled = await submit();
                    // Stopped by the budget (or a crash loop) in an earlier attempt: a resume with room left continues it.
                    if (settled.status === 'unanswered' && attempt > 0 && !getRun().budgetExceeded) {
                        request = `${rid}:resume-${attempt}`;
                        journal('sent');
                        settled = await submit();
                    }
                    if (settled.status === 'done') journal('done');
                } finally {
                    let answer = '';
                    if (settled?.status === 'done' && settled.answer) {
                        try { const e = await theConv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), C); answer = textOf(e?.model?.[0]?.content); } catch { /* no text */ }
                    }
                    rec.settled(key, answer);
                }
                if (settled.status === 'unanswered' && !getRun().budgetExceeded) {
                    throw new Error(`pi session ${key} ended without an answer (${settled.reason ?? 'unknown'}${settled.detail ? `: ${String(settled.detail).slice(0, 300)}` : ''})`);
                }
            },
            dispose() {
                live.delete(key);
                void watch?.stop();
            },
        };
    };

    return {
        id: 'pi-durable',
        session,
        async close() { await harness.close(C); },
    };
}

