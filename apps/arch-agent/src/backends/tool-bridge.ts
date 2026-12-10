/**
 * Hands tnil's pi tools to the Claude Agent SDK. The pi extensions that define the tools (arch-agent's
 * extension.ts, arch-reference-agent's extension.ts) run against a small shim that collects their registerTool calls
 * and their tool_call hooks; each tool keeps its pi handler and becomes an in-process MCP tool of the SDK.
 *
 * The SDK takes tool parameters as Zod shapes, so the TypeBox (JSON Schema) parameters are converted with Zod's
 * z.fromJSONSchema, property by property; a property Zod cannot convert accepts any value, and the pi handler's own
 * validation still applies.
 */
import { z } from 'zod';

/** A pi tool as an extension registers it. */
export interface PiTool {
    name: string;
    label?: string;
    description: string;
    parameters: any;
    execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: unknown, ctx: any): Promise<{ content?: any[]; details?: Record<string, any> }>;
}

/** A pi `tool_call` hook: returns { block: true, reason } to refuse the call. */
export type ToolCallHook = (e: { toolName: string; toolCallId: string; input: any }, ctx: any) => Promise<{ block?: boolean; reason?: string } | undefined | void>;

/** Runs pi extension factories against a shim and returns the tools and tool_call hooks they registered. */
export function collectTools(factories: ((pi: any) => void)[]): { tools: Map<string, PiTool>; hooks: ToolCallHook[] } {
    const tools = new Map<string, PiTool>();
    const hooks: ToolCallHook[] = [];
    const base: Record<string, unknown> = {
        registerTool: (t: PiTool) => { tools.set(t.name, t); },
        on: (event: string, fn: ToolCallHook) => { if (event === 'tool_call') hooks.push(fn); },
    };
    // Any other part of pi's extension API (providers, commands, ...) is a no-op here.
    const shim = new Proxy(base, { get: (t, k: string) => (k in t ? t[k] : () => undefined) });
    for (const f of factories) f(shim);
    return { tools, hooks };
}

/** The first hook that refuses the call, as its reason; undefined when every hook lets it run. */
export async function blockedByHooks(hooks: ToolCallHook[], e: { toolName: string; toolCallId: string; input: any }, ctx: any): Promise<string | undefined> {
    for (const h of hooks) {
        const r = await h(e, ctx);
        if (r?.block) return r.reason ?? 'blocked';
    }
    return undefined;
}

function toZod(schema: any): z.ZodType {
    const plain = JSON.parse(JSON.stringify(schema ?? {}));
    try {
        return (z as any).fromJSONSchema(plain) as z.ZodType;
    } catch {
        const any = z.any();
        return typeof plain.description === 'string' ? any.describe(plain.description) : any;
    }
}

/** The Zod raw shape of an object JSON Schema (TypeBox Type.Object): one Zod type per property, optional unless required. */
export function zodShape(schema: any): Record<string, z.ZodType> {
    const props: Record<string, any> = schema?.properties ?? {};
    const required = new Set<string>(schema?.required ?? []);
    const shape: Record<string, z.ZodType> = {};
    for (const [k, v] of Object.entries(props)) shape[k] = required.has(k) ? toZod(v) : toZod(v).optional();
    return shape;
}
