// fast-jev-compaction-pi's engine (src/harness/jev-compaction.ts uses it as a library) names two pi-coding-agent types in
// type-only imports; tnil runs on pi-durable and does not install pi-coding-agent.
declare module '@earendil-works/pi-coding-agent' {
    export type FileOperations = any;
    export type SessionEntry = any;
}
