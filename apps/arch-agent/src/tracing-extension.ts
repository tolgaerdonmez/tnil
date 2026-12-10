/**
 * pi extension: feeds a pi session's events into the recorder (recorder.ts), which writes the OpenInference spans
 * (Phoenix), the run's LLM calls with cost and the budget, and the pipeline trace. Loaded into the orchestrator and
 * every subagent session; Claude Agent SDK sessions feed the same recorder from src/backends/claude.ts.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRecorder, textOf } from './recorder.ts';

export default function tracingExtension(pi: ExtensionAPI) {
    const rec = createRecorder();
    const sid = (ctx: any): string => ctx.sessionManager.getSessionId();
    const messages = (ctx: any): any[] => ctx.sessionManager.getBranch?.()?.filter((e: any) => e.type === 'message').map((e: any) => e.message) ?? [];

    pi.on('agent_start', async (_e: any, ctx: any) => {
        const lastUser = [...messages(ctx)].reverse().find((m) => m.role === 'user');
        rec.agentStart(sid(ctx), textOf(lastUser?.content));
    });

    pi.on('context', async (e: any, ctx: any) => {
        rec.llmStart(sid(ctx), { provider: ctx.model?.provider ?? '', modelId: ctx.model?.id ?? '', thinking: ctx.thinkingLevel, messages: e.messages });
    });

    pi.on('message_end', async (e: any, ctx: any) => {
        if (e.message?.role !== 'assistant') return;
        if (rec.llmEnd(sid(ctx), e.message)) ctx.abort?.();
    });

    pi.on('tool_call', async (e: any) => {
        const reason = rec.blocked(e.toolName);
        return reason ? { block: true, reason } : undefined;
    });

    pi.on('tool_execution_start', async (e: any, ctx: any) => {
        rec.toolStart(sid(ctx), e.toolCallId, e.toolName, e.args);
    });

    pi.on('tool_execution_end', async (e: any, ctx: any) => {
        rec.toolEnd(sid(ctx), e.toolCallId, e.toolName, e.result, !!e.isError);
    });

    pi.on('agent_settled', async (_e: any, ctx: any) => {
        const lastAssistant = [...messages(ctx)].reverse().find((m) => m.role === 'assistant');
        rec.settled(sid(ctx), textOf(lastAssistant?.content));
    });
}
