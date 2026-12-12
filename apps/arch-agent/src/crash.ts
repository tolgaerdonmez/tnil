/**
 * Crash injection for the durability tests: TNIL_CRASH_AT=<event>:<n>[,<event>:<n>...] kills the run with SIGKILL at
 * the n-th time this process reaches `event`, as a power cut would: no cleanup, no flush, nothing but what is on disk.
 * Under the pipeline (PIPELINE_PGID set) the whole pipeline's process group dies, tnil's pipeline included; otherwise
 * only this process. Events: llm_start, llm_end, tool_start, tool_effect, tool_end, unit_done, stage_done, compaction.
 * Unset (always outside the tests), it does nothing.
 */
const points = new Map<string, number>();
for (const part of (process.env.TNIL_CRASH_AT ?? '').split(',')) {
    const m = /^([a-z_]+):(\d+)$/.exec(part.trim());
    if (m) points.set(m[1], Number(m[2]));
}
const seen = new Map<string, number>();

export function crashPoint(event: string): void {
    const at = points.get(event);
    if (at === undefined) return;
    const n = (seen.get(event) ?? 0) + 1;
    seen.set(event, n);
    if (n !== at) return;
    const pgid = Number(process.env.PIPELINE_PGID);
    try { if (pgid > 0) process.kill(-pgid, 'SIGKILL'); } catch { /* not ours any more */ }
    process.kill(process.pid, 'SIGKILL');
}
