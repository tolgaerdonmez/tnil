/**
 * The Claude Agent SDK backend with a fake SDK: no process, no login, no plan usage. Checks the session facade, the
 * tool bridge (pi tools as in-process MCP tools, their tool_call hooks), cost from the stream events and the SDK's running
 * totals, and the pause-and-ask before paid extra usage.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, beforeEach, test } from 'node:test';
import { Type } from 'typebox';
import { z } from 'zod';
import { checkClaudeModel, claudeModel, setClaudeSdk, usageDelta } from '../src/backends/claude.ts';
import { collectTools, zodShape } from '../src/backends/tool-bridge.ts';
import { ANSWER_FILE, ASK_DIR_ENV, askOnTerminal, askThroughDir, DECLINED, QUESTION_FILE, readRateLimit, setUsageGate, UsageGate, writeJsonAtomic } from '../src/backends/usage-gate.ts';
import { newSession, modelRuntime } from '../src/session.ts';
import { setRun, type RunState } from '../src/run-state.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'arch-agent-claude-'));
const TRACE = path.join(tmp, 'trace.jsonl');
process.env.PIPELINE_TRACE_FILE = TRACE;
delete process.env.PIPELINE_TRACE;
after(() => { rmSync(tmp, { recursive: true, force: true }); setClaudeSdk(undefined); setUsageGate(undefined); });

function newRun(budgetUsd = 5): RunState {
    const run = {
        mode: 'review', runId: 'test', outDir: tmp, analysis: {} as any, scope: 'server', part: 'server', modules: null, budget: { usd: budgetUsd, tokens: 1e9 }, startedAt: Date.now(),
        evidence: new Map(), findings: [], ruleResults: [], coverageTarget: 0, units: new Map(), compactions: [], parentSpans: new Map(), rejected: [], llmCalls: [],
        sessions: new Map(), openSubagentSpans: [],
    } as RunState;
    setRun(run);
    return run;
}

/** A pi extension like arch-agent's: two tools and a hook that refuses one of them. */
const calls: { tool: string; args: any; session: string }[] = [];
function testExtension(pi: any) {
    pi.on('tool_call', async (e: any) => (e.toolName === 'shout' && e.input?.text === 'no' ? { block: true, reason: 'not allowed' } : undefined));
    pi.registerTool({
        name: 'echo', label: 'Echo', description: 'Echoes the text.',
        parameters: Type.Object({ text: Type.String({ description: 'text' }), n: Type.Optional(Type.Number()) }),
        execute: async (_id: string, p: any, _s: any, _u: any, ctx: any) => {
            calls.push({ tool: 'echo', args: p, session: ctx.sessionManager.getSessionId() });
            return { content: [{ type: 'text', text: 'echo: ' + p.text }], details: { evidenceId: 'E1' } };
        },
    });
    pi.registerTool({
        name: 'shout', label: 'Shout', description: 'Shouts.', parameters: Type.Object({ text: Type.String() }),
        execute: async (_id: string, p: any) => { calls.push({ tool: 'shout', args: p, session: '' }); return { content: [{ type: 'text', text: p.text.toUpperCase() }] }; },
    });
    pi.registerProvider?.('ignored', {});
}

type Turn = (text: string, x: { call: (name: string, args: any) => Promise<any>; emit: (m: any) => void; spend: (model: string, u: Partial<Record<'in' | 'out' | 'cost', number>>) => void; interrupted: () => boolean; wait: (ms: number) => Promise<void>; exit: () => void }) => Promise<void>;

/** A fake @anthropic-ai/claude-agent-sdk: query() runs `turns` in order, one per user message, with running usage totals. */
function fakeSdk(turns: Turn[], seen: { options?: any; prompts: string[] } = { prompts: [] }) {
    const sdk = {
        tool: (name: string, description: string, shape: any, handler: any) => ({ name, description, shape, handler }),
        createSdkMcpServer: (o: any) => ({ type: 'sdk', name: o.name, tools: o.tools }),
        query: ({ prompt, options }: any) => {
            seen.options = options;
            const tools = new Map<string, any>(options.mcpServers.tnil.tools.map((t: any) => [t.name, t]));
            const out: any[] = [];
            let wake = null as (() => void) | null;
            let done = false;
            let interrupted = false;
            let exiting = false;
            const totals: Record<string, any> = {};
            const emit = (m: any) => { out.push(m); wake?.(); };
            (async () => {
                let k = 0;
                for await (const m of prompt) {
                    const text = m.message.content;
                    seen.prompts.push(text);
                    interrupted = false;
                    const turn = turns[k++] ?? (async () => {});
                    await turn(text, {
                        call: async (name, args) => {
                            const t = tools.get(name);
                            if (!t) return { isError: true, content: [{ type: 'text', text: 'no such tool' }] };
                            z.object(t.shape).parse(args);
                            return t.handler(args, {});
                        },
                        emit,
                        spend: (model, u) => {
                            const x = (totals[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
                            x.inputTokens += u.in ?? 0; x.outputTokens += u.out ?? 0; x.costUSD += u.cost ?? 0;
                        },
                        interrupted: () => interrupted,
                        wait: (ms) => new Promise((r) => setTimeout(r, ms)),
                        exit: () => { exiting = true; },
                    });
                    emit({ type: 'assistant', message: { id: 'm' + k, content: [{ type: 'text', text: 'reply ' + k }] } });
                    emit(interrupted
                        ? { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], num_turns: 1, modelUsage: structuredClone(totals) }
                        : { type: 'result', subtype: 'success', is_error: false, result: 'reply ' + k, num_turns: 1, modelUsage: structuredClone(totals) });
                    if (exiting) break;
                }
                done = true;
                wake?.();
            })();
            return {
                interrupt: async () => { interrupted = true; },
                close: () => { done = true; wake?.(); },
                accountInfo: async () => ({ subscriptionType: 'max', email: 'never-printed@example.invalid' }),
                async *[Symbol.asyncIterator]() {
                    for (;;) {
                        if (out.length) { yield out.shift(); continue; }
                        if (done) return;
                        await new Promise<void>((r) => { wake = r; });
                        wake = null;
                    }
                },
            };
        },
    };
    return sdk as any;
}

beforeEach(() => { calls.length = 0; setUsageGate(new UsageGate(async () => false, () => {})); });

test('model ids: full Claude ids only; aliases and Fable are refused', () => {
    for (const id of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5']) assert.doesNotThrow(() => checkClaudeModel(id));
    for (const id of ['haiku', 'opus', 'best', 'default', 'fable', 'claude-fable-5-2', 'claude-sonnet-latest', '']) assert.throws(() => checkClaudeModel(id), /full Claude model id/);
    assert.deepEqual(claudeModel('claude-haiku-5-5'), { provider: 'claude-code', id: 'claude-haiku-5-5', name: 'claude-haiku-5-5', contextWindow: 200000 });
});

test('modelRuntime: claude-code needs no pi runtime; openrouter-env needs OPENROUTER_API_KEY', async () => {
    const r = await modelRuntime('claude-code/claude-sonnet-5-5');
    assert.equal(r.runtime, null);
    assert.equal(r.model.provider, 'claude-code');
    await assert.rejects(modelRuntime('claude-code/fable'), /full Claude model id/);
    const key = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try { await assert.rejects(modelRuntime('openrouter-env/openai/gpt-6-luna'), /needs OPENROUTER_API_KEY/); }
    finally { if (key !== undefined) process.env.OPENROUTER_API_KEY = key; }
});

test('tool bridge: collects tools and hooks; TypeBox parameters become Zod shapes', () => {
    const { tools, hooks } = collectTools([testExtension]);
    assert.deepEqual([...tools.keys()], ['echo', 'shout']);
    assert.equal(hooks.length, 1);
    const shape = zodShape(tools.get('echo')!.parameters);
    const schema = z.object(shape);
    assert.deepEqual(schema.parse({ text: 'a' }), { text: 'a' });
    assert.deepEqual(schema.parse({ text: 'a', n: 2 }), { text: 'a', n: 2 });
    assert.throws(() => schema.parse({ n: 2 }));
    assert.throws(() => schema.parse({ text: 3 }));
    const lit = z.object(zodShape(Type.Object({ k: Type.Union([Type.Literal('x'), Type.Literal('y')]), xs: Type.Array(Type.Object({ p: Type.String() }), { minItems: 1 }) })));
    assert.doesNotThrow(() => lit.parse({ k: 'x', xs: [{ p: 'a' }] }));
    assert.throws(() => lit.parse({ k: 'z', xs: [{ p: 'a' }] }));
    assert.throws(() => lit.parse({ k: 'x', xs: [] }));
});

test('a session: isolated options, tools through the bridge, hooks, cost from the running totals', async () => {
    const run = newRun();
    const seen: { options?: any; prompts: string[] } = { prompts: [] };
    const events: any[] = [];
    setClaudeSdk(fakeSdk([
        async (_t, x) => {
            assert.deepEqual(await x.call('echo', { text: 'hi' }), { content: [{ type: 'text', text: 'echo: hi' }] });
            const blocked = await x.call('shout', { text: 'no' });
            assert.equal(blocked.isError, true);
            assert.match(blocked.content[0].text, /blocked: not allowed/);
            x.spend('claude-haiku-5-5', { in: 1000, out: 100, cost: 0.002 });
        },
        async (_t, x) => { x.spend('claude-haiku-5-5', { in: 500, out: 50, cost: 0.001 }); },
    ], seen));
    const { model } = await modelRuntime('claude-code/claude-haiku-5-5');
    const s = await newSession({ key: 'session-1', runtime: null, model, thinking: 'medium', systemPrompt: 'You review code.', tools: ['echo', 'shout', 'missing'], extensions: [testExtension] });
    run.sessions.set(s.sessionId, { agent: 'reviewer:a' });
    s.subscribe((e: any) => events.push(e));
    await s.prompt('first');
    await s.prompt('second');
    s.dispose();

    const o = seen.options;
    assert.equal(o.model, 'claude-haiku-5-5');
    assert.equal(o.systemPrompt, 'You review code.');
    assert.deepEqual(o.tools, [], "no Claude Code built-in tool");
    assert.deepEqual(o.allowedTools, ['mcp__tnil__echo', 'mcp__tnil__shout']);
    assert.deepEqual(o.settingSources, []);
    assert.equal(o.strictMcpConfig, true);
    // Persisted under a session id tnil chose, so an interrupted run can resume it.
    assert.equal(o.persistSession, true);
    assert.match(String(o.sessionId), /^[0-9a-f-]{36}$/);
    assert.equal(o.permissionMode, 'dontAsk');
    assert.equal(o.effort, 'medium');
    assert.equal(o.fallbackModel, undefined, 'no fallback model: a run never bills a model it did not name');
    assert.equal(o.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.equal(o.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, '1', "no session-title requests on the user's plan");
    assert.equal(o.env.CLAUDE_AGENT_SDK_CLIENT_APP, 'tnil');
    assert.equal(o.env.CLAUDE_CODE_RETRY_WATCHDOG, undefined);
    assert.equal(o.maxBudgetUsd, undefined, 'the run accounts the stage budget itself, across all sessions');
    assert.equal(o.maxTurns, undefined);
    assert.equal(o.includePartialMessages, true, 'the final usage of each request comes with its stream events');
    assert.deepEqual(seen.prompts, ['first', 'second']);

    assert.deepEqual(calls.map((c) => [c.tool, c.args, c.session]), [['echo', { text: 'hi' }, s.sessionId]], 'the hook kept shout from running');
    assert.deepEqual(events.filter((e) => e.type === 'tool_execution_start').map((e) => e.toolName), ['echo']);
    // One LLM call per turn: the increase of the running totals, priced at the SDK's estimate.
    assert.deepEqual(run.llmCalls.map((c) => [c.agent, c.model, c.input, c.output, +c.cost.toFixed(4), c.costBasis]), [
        ['reviewer:a', 'claude-code/claude-haiku-5-5', 1000, 100, 0.002, 'api-equivalent estimate'],
        ['reviewer:a', 'claude-code/claude-haiku-5-5', 500, 50, 0.001, 'api-equivalent estimate'],
    ]);
});

test('usage deltas: the increase per model of the cumulative totals', () => {
    const a = { 'claude-haiku-5-5': { inputTokens: 10, outputTokens: 5, costUSD: 0.1 } };
    const b = { 'claude-haiku-5-5': { inputTokens: 25, outputTokens: 5, costUSD: 0.3 }, 'claude-opus-5-5': { inputTokens: 1, outputTokens: 1, costUSD: 0.05 } };
    assert.deepEqual(usageDelta(a, b).map((r) => [r.model, r.input, r.output, +r.cost.toFixed(3)]), [['claude-haiku-5-5', 15, 0, 0.2], ['claude-opus-5-5', 1, 1, 0.05]]);
    assert.deepEqual(usageDelta(b, b), []);
});

test('the stage budget stops the run like a pi session', async () => {
    const run = newRun(0.001);
    setClaudeSdk(fakeSdk([async (_t, x) => x.spend('claude-haiku-5-5', { in: 10, cost: 0.002 })]));
    const s = await newSession({ key: 'session-2', runtime: null, model: claudeModel('claude-haiku-5-5'), thinking: 'low', systemPrompt: 's', tools: ['echo'], extensions: [testExtension] });
    await s.prompt('go');
    assert.match(run.budgetExceeded ?? '', /reached the cap of \$0.001/);
    await s.prompt('again');
    s.dispose();
});

/**
 * One model request as the SDK streams it: message_start with the input and a first output token, an assistant message
 * per content block (its usage not final), then message_delta with the final output tokens.
 */
async function request(x: Parameters<Turn>[1], id: string, o: { input: number; output?: number; tools?: string[]; model?: string }) {
    const model = o.model ?? 'claude-haiku-5-5';
    const usage = { input_tokens: o.input, output_tokens: 1 };
    x.emit({ type: 'stream_event', event: { type: 'message_start', message: { id, model, usage } } });
    await x.wait(5);
    for (const name of o.tools ?? []) x.emit({ type: 'assistant', message: { id, model, content: [{ type: 'tool_use', name: `mcp__tnil__${name}` }], usage } });
    x.emit({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: o.tools ? 'tool_use' : 'end_turn' }, usage: { input_tokens: null, output_tokens: o.output ?? 1 } } });
}

const open = (tools: string[] = [], extension: (pi: any) => void = testExtension) =>
    newSession({ key: 'session-3', runtime: null, model: claudeModel('claude-haiku-5-5'), thinking: 'low', systemPrompt: 's', tools, extensions: [extension] });

test('each request counts when it ends; the result adds only what was not counted, whatever it calls the model', async () => {
    const run = newRun();
    let midTurn: number[][] = [];
    setClaudeSdk(fakeSdk([async (_t, x) => {
        await request(x, 'r1', { input: 1000, output: 100, model: 'claude-haiku-5-5-20261001' });
        await request(x, 'r2', { input: 2000, output: 200, model: 'claude-haiku-5-5-20261001' });
        await x.wait(20);
        midTurn = run.llmCalls.map((c) => [c.input, c.output]);
        x.spend('claude-haiku-5-5', { in: 3000, out: 500, cost: 0.01 });
    }, async (_t, x) => {
        await request(x, 'r3', { input: 100, output: 10 });
        x.spend('claude-haiku-5-5', { in: 100, out: 10, cost: 0.001 });
    }]));
    const s = await open();
    await s.prompt('go');
    const sum = (k: 'input' | 'output' | 'cost') => run.llmCalls.reduce((t, c) => t + c[k], 0);
    assert.deepEqual(midTurn, [[1000, 100], [2000, 200]]);
    assert.deepEqual([sum('input'), sum('output'), +sum('cost').toFixed(6)], [3000, 500, 0.01]);
    await s.prompt('more');
    s.dispose();
    assert.deepEqual([sum('input'), sum('output'), +sum('cost').toFixed(6)], [3100, 510, 0.011]);
});

test("each request's trace record names its own tool calls and lasts as long as the request", async () => {
    const run = newRun();
    setClaudeSdk(fakeSdk([async (_t, x) => {
        await request(x, 'r1', { input: 10, tools: ['echo'] });
        await x.wait(5);
        await request(x, 'r2', { input: 10, tools: ['shout'] });
    }]));
    const s = await open();
    run.sessions.set(s.sessionId, { agent: 'reviewer:trace' });
    await s.prompt('go');
    s.dispose();
    const records = readFileSync(TRACE, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.agent === 'reviewer:trace' && e.action === 'llm.call');
    const ended = records.filter((e) => e.kind !== 'start');
    assert.deepEqual(ended.map((e) => e.result.tool_calls), [['echo'], ['shout']]);
    assert.ok(ended.every((e) => e.kind === 'end' && e.duration_ms > 0), JSON.stringify(ended));
    assert.equal(records.filter((e) => e.kind === 'start').length, ended.length);
});

test('the stage budget reached mid-turn by output tokens interrupts every running session, and none starts another turn', async () => {
    const run = newRun(0.001);
    let stopped = 0;
    const untilInterrupted: Turn = async (_t, x) => { for (let i = 0; i < 200 && !x.interrupted(); i++) await x.wait(5); if (x.interrupted()) stopped++; };
    const seenA = { prompts: [] as string[] }, seenB = { prompts: [] as string[] };
    setClaudeSdk(fakeSdk([untilInterrupted], seenB));
    const b = await open();
    setClaudeSdk(fakeSdk([async (t, x) => { await request(x, 'r1', { input: 10, output: 5000 }); await untilInterrupted(t, x); }], seenA));
    const a = await open();
    await Promise.all([b.prompt('b1'), a.prompt('a1')]);
    assert.equal(stopped, 2);
    assert.match(run.budgetExceeded ?? '', /reached the cap of \$0.001/);
    await a.prompt('a2');
    await b.prompt('b2');
    a.dispose(); b.dispose();
    assert.deepEqual([seenA.prompts, seenB.prompts], [['a1'], ['b1']]);
});

for (const answer of [true, false]) {
    test(`a session paused inside a tool call ${answer ? 'resumes' : 'returns'} only after the tool has finished`, async () => {
        newRun();
        setUsageGate(new UsageGate(async () => answer, () => {}));
        const order: string[] = [];
        const slow = (pi: any) => pi.registerTool({
            name: 'slow', label: 'Slow', description: 'Takes a while.', parameters: Type.Object({}),
            execute: async () => { await new Promise((r) => setTimeout(r, 40)); order.push('tool finished'); return { content: [] }; },
        });
        setClaudeSdk(fakeSdk([
            async (_t, x) => { void x.call('slow', {}); await x.wait(5); x.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: true } }); await x.wait(5); },
            async () => { order.push('resumed'); },
        ]));
        const s = await open(['slow'], slow);
        await s.prompt('go');
        order.push('returned');
        s.dispose();
        assert.deepEqual(order, answer ? ['tool finished', 'resumed', 'returned'] : ['tool finished', 'returned']);
    });
}

test('a prompt after the Claude Code process has ended fails instead of waiting forever', { timeout: 5000 }, async () => {
    newRun();
    setClaudeSdk(fakeSdk([async (_t, x) => x.exit()]));
    const s = await open();
    await s.prompt('first');
    await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(s.prompt('second'), /session ended/);
    s.dispose();
});

test('a no to extra usage given to an earlier stage of the tnil run: a later process sends nothing', async () => {
    const run = newRun();
    const dir = path.join(tmp, 'declined');
    writeJsonAtomic(path.join(dir, ANSWER_FILE), { continue: false });
    const seen = { prompts: [] as string[] };
    setClaudeSdk(fakeSdk([], seen));
    process.env[ASK_DIR_ENV] = dir;
    try {
        setUsageGate(undefined);
        const s = await open();
        await s.prompt('go');
        s.dispose();
    } finally { delete process.env[ASK_DIR_ENV]; }
    assert.deepEqual(seen.prompts, []);
    assert.equal(run.budgetExceeded, DECLINED);
});

test('the terminal question: y is yes; Ctrl-D and Ctrl-C are no, and Ctrl-C still interrupts', { timeout: 5000 }, async () => {
    const terminal = () => {
        const input = new PassThrough(), output = Object.assign(new PassThrough(), { isTTY: true });
        output.resume();
        return { input, answer: askOnTerminal('continue?', input, output) };
    };
    const yes = terminal();
    yes.input.write('y\r');
    assert.equal(await yes.answer, true);
    const eof = terminal();
    eof.input.write('\x04');
    assert.equal(await eof.answer, false);
    let interrupts = 0;
    const onInterrupt = () => { interrupts++; };
    process.on('SIGINT', onInterrupt);
    try {
        const ctrlC = terminal();
        ctrlC.input.write('\x03');
        assert.equal(await ctrlC.answer, false);
        for (let i = 0; i < 100 && !interrupts; i++) await new Promise((r) => setTimeout(r, 5));
    } finally { process.off('SIGINT', onInterrupt); }
    assert.equal(interrupts, 1);
});

test('rate-limit events: extra usage next, the plan limit reached, or nothing', () => {
    assert.equal(readRateLimit({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.95 }), null, 'no usage-percentage threshold');
    assert.equal(readRateLimit({ status: 'allowed_warning', rateLimitType: 'seven_day' }), null);
    assert.equal(readRateLimit({ status: 'allowed', isUsingOverage: true }), 'extra-usage');
    assert.equal(readRateLimit({ status: 'allowed', overageInUse: true }), 'extra-usage');
    assert.equal(readRateLimit({ status: 'allowed', rateLimitType: 'overage' }), 'extra-usage');
    assert.equal(readRateLimit({ status: 'rejected', rateLimitType: 'five_hour', overageStatus: 'allowed' }), 'extra-usage');
    assert.equal(readRateLimit({ status: 'rejected', rateLimitType: 'five_hour', overageStatus: 'rejected' }), 'plan-limit');
    assert.equal(readRateLimit({ status: 'rejected', rateLimitType: 'seven_day' }), 'plan-limit');
});

/** Two sessions in one process; the first one's second turn announces paid extra usage while both are working. */
async function extraUsageRun(answer: boolean) {
    const run = newRun();
    const questions: string[] = [];
    let release!: () => void;
    const asked = new Promise<void>((r) => { release = r; });
    setUsageGate(new UsageGate(async (q) => { questions.push(q); release(); return answer; }, () => {}));
    const slow: Turn = async (_t, x) => { for (let i = 0; i < 50 && !x.interrupted(); i++) await x.wait(5); x.spend('claude-haiku-5-5', { in: 10, cost: 0.0001 }); };
    const seenA = { prompts: [] as string[] }, seenB = { prompts: [] as string[] };
    setClaudeSdk(fakeSdk([async (_t, x) => { x.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: true, rateLimitType: 'overage' } }); await asked; }, async () => {}], seenA));
    const a = await newSession({ key: 'session-4', runtime: null, model: claudeModel('claude-haiku-5-5'), thinking: 'low', systemPrompt: 's', tools: ['echo'], extensions: [testExtension] });
    setClaudeSdk(fakeSdk([slow, async () => {}], seenB));
    const b = await newSession({ key: 'session-5', runtime: null, model: claudeModel('claude-haiku-5-5'), thinking: 'low', systemPrompt: 's', tools: ['echo'], extensions: [testExtension] });
    await Promise.all([a.prompt('a1'), b.prompt('b1')]);
    a.dispose(); b.dispose();
    return { run, questions, seenA, seenB };
}

test('paid extra usage next: every session pauses, the user is asked once; yes resumes the interrupted ones', async () => {
    const { run, questions, seenA, seenB } = await extraUsageRun(true);
    assert.equal(questions.length, 1);
    assert.match(questions[0], /paid extra usage/);
    assert.equal(run.budgetExceeded, undefined);
    // Both turns were interrupted and continued where they stopped.
    assert.deepEqual(seenA.prompts, ['a1', 'You were paused for a moment. Continue your task where you stopped.']);
    assert.deepEqual(seenB.prompts, ['b1', 'You were paused for a moment. Continue your task where you stopped.']);
});

test('paid extra usage declined (or no one to ask): the run stops like a budget stop, nothing resumes', async () => {
    const { run, questions, seenA, seenB } = await extraUsageRun(false);
    assert.equal(questions.length, 1);
    assert.equal(run.budgetExceeded, DECLINED);
    assert.deepEqual(seenA.prompts, ['a1']);
    assert.deepEqual(seenB.prompts, ['b1']);
    // A new session after the answer does not start working.
    const seenC = { prompts: [] as string[] };
    setClaudeSdk(fakeSdk([], seenC));
    const c = await newSession({ key: 'session-6', runtime: null, model: claudeModel('claude-haiku-5-5'), thinking: 'low', systemPrompt: 's', tools: [], extensions: [testExtension] });
    await c.prompt('c1');
    c.dispose();
    assert.deepEqual(seenC.prompts, []);
});

test('the plan limit reached with no extra usage stops the run without waiting for the reset', async () => {
    const run = newRun();
    setClaudeSdk(fakeSdk([async (_t, x) => { x.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1800000000 } }); await x.wait(20); }]));
    const s = await newSession({ key: 'session-7', runtime: null, model: claudeModel('claude-haiku-5-5'), thinking: 'low', systemPrompt: 's', tools: [], extensions: [testExtension] });
    await s.prompt('go');
    s.dispose();
    assert.match(run.budgetExceeded ?? '', /five_hour limit is reached; it resets at 2027-01-15/);
});

test('under tnil the question goes through the ask directory; the answer holds for later stages', async () => {
    const dir = path.join(tmp, 'ask');
    const pending = askThroughDir(dir, 'continue?', 10);
    for (let i = 0; i < 100 && !readQuestion(dir); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(readQuestion(dir)?.question, 'continue?');
    writeJsonAtomic(path.join(dir, ANSWER_FILE), { continue: true });
    assert.equal(await pending, true);
    assert.equal(await askThroughDir(dir, 'again?', 10), true, 'answered already in this tnil run');
});

function readQuestion(dir: string): any {
    try { return JSON.parse(readFileSync(path.join(dir, QUESTION_FILE), 'utf8')); } catch { return null; }
}
