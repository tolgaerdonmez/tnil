# Reference architecture swarm (`arch-reference-agent`)

A swarm of agents reads a repository's code module by module, without any static-analysis metric, and designs its **reference architecture**: the optimal structure the codebase should have. The reference is a static view (modules and packages, responsibilities, layering, allowed static dependencies, public interfaces); runtime behaviour (request or data flow, threads, deployment) is out of scope. A final agent then compares the gaps between the code and that design with [arch-agent](../arch-agent/README.md)'s findings and curates one ranked list of fixes.

It uses arch-agent's providers (GPT-6 Luna through OpenRouter by default), session factory (sessions on pi-durable, or on the Claude Agent SDK for `claude-code/<model>`), code-reading tools and tracing: every model call, tool call and Jev call is a span in a local [Arize Phoenix](https://github.com/Arize-ai/phoenix), project `arch-reference-agent`.

## How it works

```text
depgraph out dir ─> module graph (modules, sizes, imports between modules; no metrics)          src/graph.ts
                    deterministic partition into N = min(#modules, 15) groups

1 map      orchestrator agent (tools: dispatch_mappers only) ─ checks the partition, writes a brief per group
             └ N map subagents in parallel (list_files, read_file, search_code, ast_search; no metrics, lint, signals or rules)
                 record_notes / record_proposal (validated) ─> notes/<group>.json
             the orchestrator gets back only paths and acks
2 filter   TypeSafe Jev per note item: relevant to the reference architecture? (p) and why (choice) ─> filtered/, dropped.json, log.md
3 reduce   a fresh architect agent: filtered notes + paradigm and rules of analysis/rules/<repo>.yml + module graph
             record_reference (validated) ─> reference.json, reference.md
4 assign   every current file (or top-level symbol) to the target module it becomes: deterministic, then agents
             record_assignment (validated), then import neighbours ─> current_files/current_symbols in reference.json, assignment.json
5 findings a fresh finder agent (no reading tools): reference design + gaps + filtered notes
             record_findings (validated: evidence rule) ─> findings-reference.json (arch-agent findings.json shape), .md
6 synthesis a fresh agent: arch-agent findings.json/verdicts.json + reference findings
             record_ranking (validated); bundled, scored on arch-agent's scale ─> ranked.json (+ every uncited arch-agent finding: one list for depgraph's Fix first), ranked.md
(compare  the earlier step 6, still a command: arch-agent findings + reference gaps instead of reference findings)
eval       golden-set location match (analysis/goldens/<repo>)              score   documented architecture (dataset) match
```

- **Module graph and partition** (`src/graph.ts`): modules are depgraph's declared modules (its modules file) when the build has them, else its feature groups. The partition merges, until N groups remain, the two groups with the strongest coupling (imports both ways / sqrt(LOC x LOC)) whose merged size stays below 1.5 x the mean group size; with no coupled pair that fits, the two smallest. Ties by name, so a graph always gives the same groups. Each group's reading allowance is `--reads` scaled by sqrt(group LOC / mean LOC) within [0.6, 2].
- **Orchestrator isolation, in code**: each session has a role (`src/state.ts` ROLE_TOOLS). The orchestrator's only tool is `dispatch_mappers`, a `tool_call` hook blocks any other call, and the tool returns group ids, note paths and statuses, never note content or the mappers' replies (`tests/isolation.test.ts`).
- **Notes** (`src/notes.ts`): items of category responsibility, dependency (from, to, intended: needed / remove / invert / via_api / unclear, actual use), misplaced_responsibility (should_be_in), interface_contract, duplication (other modules) or other, and one proposal per module (purpose, responsibilities, what it should not own, public interface, allowed dependencies, moves). Every item cites file:line evidence that a reading tool showed that session (at most 80 lines), in the scope; invalid items are rejected one by one with the reason.
- **Filter** (`src/filter.ts`): one `jev-axi ask` per item with two questions in one call (Noul "relevant to designing the reference architecture" and a choice of why: structure, dependency direction, interface, local code detail, unsupported, restates the obvious); kept when p >= `--keep-min` (0.5). jev-axi caches answers, so a rerun gives the same split. Needs `TYPESAFE_API_KEY` (the same Jev setup the git co-change work used).
- **Reference** (`src/reference.ts`): paradigm, principles, layering inside a module, target modules (kind, responsibility, owned concepts, public interface, allowed dependencies, current modules), external systems with the modules that use them, rules, a mapping of every current module (keep, split, merge, move-parts, rename, extract, dissolve) and the gaps. `record_reference` rejects a target dependency cycle, a mapping that misses or repeats a current module, and a gap whose note ids do not exist or whose locations are not in those notes' evidence. `reference.md` adds a deterministic check: the current module dependencies the target forbids.
- **Assign** (`src/assign.ts`): projects the reference onto today's code so the current architecture can be drawn in the same units. Top-level symbols come from a line scan (Java, Kotlin, TypeScript, Dart declarations; Python `def`, `class` and module-level assignments). In order: `current_files`/`current_symbols` the reduce agent recorded itself; every file of a current module that becomes one target module; a file whose name or every symbol is an identifier exactly one of its targets names; then one assign agent per split module and batch of at most 300 files (no reading tools, only paths and symbols; `record_assignment` accepts only listed files and symbols, targets of the file's current module, and directory prefixes for whole folders); then the target most of a file's import neighbours went to. Writes `current_files` and `current_symbols` per target module into `reference.json` (`assignment_source: "assign"`, so a rerun starts over) and every assignment with how it was made into `assignment.json`. On Artemis (2026-11-29): 4302 server files, 2141 from one-target modules, 18 by name, 2266 by the agents in 14 sessions, none left, $0.03.
- **Findings** (`src/findings.ts`): the reference side as its own findings list, from the reference agent's work only. The finder sees the reference design, its gaps (with the note ids they rest on) and the filtered notes, and reads no code. A gap becomes one finding per change a developer would make (a gap that spans several modules or places becomes several), and notes no gap covers (misplaced responsibility, duplication, interface problems, dependencies to remove or invert) can become findings too. `record_findings` checks the kind, severity, confidence, text, the cited note and gap ids, and the evidence rule: every location lies in the evidence of a note the finding cites, or of the notes of a gap it cites (same file, within 10 lines). Every gap ends up in a finding or in `dropped_gaps` with the reason. Output: `findings-reference.json` in the shape of arch-agent's `findings.json` (id `F-<hash of title and first location>`, origin `reference`, kind, title, explanation, suggested_fix, confidence, severity, gap_ids, note_ids, modules, locations with module) and `findings-reference.md`.
- **Synthesis** (`synthesis` in `src/cli.ts`, `src/synthesis.ts`): replaces compare as the last step. The agent gets the reference gaps (each is one change the design proposes), arch-agent's findings (as in compare) and the reference findings, merges duplicates and findings one change fixes, and records the list with `record_ranking` (reference finding ids in `gap_ids`); every reference finding and each of the 30 best shown arch-agent findings must be in an item or dropped with the reason. The code then bundles the items one change fixes, as compare's agent did: items whose arch-agent findings share a forbidden target file, and dependency items whose import locations mostly cross the same pair of modules (the agent's first item names the bundle). **One list:** the order that counts is depgraph's Fix first, so `ranked.json` holds the curated items and every arch-agent finding no item cites, and depgraph's ranker (merging same-line items, kind diversity, activity) ranks them with its own items. Each curated item's `score` is on arch-agent's deterministic scale, because Fix first compares the scores as a percentile: the sum of the scores of the arch-agent findings it fixes, else arch-agent's review score at its first location, x 1.25 when both sides found it (the agent's impact/effort score stays as `synthesis_score`). An item's locations take each source's first location first, so the five Fix first shows open at every problem a bundle fixes. An item lists the reference findings it merges in `reference_ids` and the gaps they rest on in `gap_ids`, so depgraph's Reference page still links gaps to the list. `ranked.md` explains the curated items in the order of that score and points to Fix first. `--reuse-ranking` redoes this deterministic part from the recorded `ranking-input.json` without an LLM call (its own `synthesis-reuse` record in `run.json`).
- **Compare** (`src/compare.ts`, the earlier last step): the agent sees the 60 best review findings and the 40 best rule-check findings of the arch-agent run (by arch-agent's rank), the reference gaps and the candidates arch-agent's reviewers rejected. Each curated item cites the arch-agent ids and gap ids it merges, the best fix, impact, effort and confidence; every gap and each of the 30 best shown findings must be in an item or dropped with a reason. The code then sets the source (arch-agent, reference, both), the locations (from the sources), and the rank:

  ```text
  score = impact (high 3, medium 2, low 1) x (0.5 + 0.5 x confidence) x (1.25 when both sides found it) / effort (small 1, medium 1.25, large 1.6)
  ```

  Ties by the best arch-agent rank, then gap severity, then id. Item ids hash their sources, so the same sources keep the same id.
- **ranked.json** is read by `depgraph --agent-findings`: reference-only findings have origin `reference`, the others keep the origin of their best arch-agent finding (uncited arch-agent findings pass through unchanged, `source: arch-agent`); `source`, `impact` and `effort` are shown in the viewer.
- **The run in the viewer**: `depgraph --reference <run directory>` adds depgraph's [Reference page](../depgraph/README.md#reference-page), which draws the current and the reference architecture as two layered architecture diagrams (ELK layout) with the mapping and the gaps; with the assign phase's projection the current side shows each current module cut into the parts that become each target module; `npm run diagrams` in depgraph exports both as SVG.

## Usage

Build the graph with depgraph and, for the compare phase, run arch-agent first. With `OPENROUTER_API_KEY` in the environment (as for [arch-agent](../arch-agent/README.md#openrouter-default)), or with `--model claude-code/<model>` and the per-role flags on the Claude Code login of this machine:

```sh
cd apps/arch-reference-agent && npm ci     # apps/arch-agent needs npm ci too (shared code and node_modules)
npm run arch-reference -- run --graph ../depgraph/out/artemis --arch-run ../arch-agent/out/artemis/<run> --out out/artemis/ref-1
npm run arch-reference -- eval --out out/artemis/ref-1                              # golden-set location match, no LLM
npm run arch-reference -- score --out <run> --truth <truth.json> --matches <judge.json>  # dataset score, no LLM
```

Each phase also runs alone (`map`, `filter`, `reduce`, `assign`, `findings`, `synthesis`, and the earlier `compare`) on the same `--out` directory; `run` does map to synthesis (synthesis only with an arch-agent run), or the phases `--phases` lists. `--from-run <saved run>` seeds a new `--out` directory from a saved run (run.json, groups, notes, filtered notes, reference, assignment; not its cost files, so `--budget-usd` counts only the new phases), so the last steps rerun without map and reduce:

```sh
npm run arch-reference -- run --from-run out/artemis/ref-1 --out out/artemis/ref-1-synth --phases findings,synthesis --arch-run ../arch-agent/out/artemis/<run> --budget-usd 1
```

`--reuse-ranking` (with `--phases synthesis`) recomputes `ranked.json` and `ranked.md` from the recorded ranking, without an LLM call.

| Option | Meaning |
| --- | --- |
| `--graph <dir>` | depgraph output (also read from `run.json` of an existing run directory) |
| `--out <dir>` | run directory (default `out/<repo>/ref-<timestamp>`, git-ignored) |
| `--arch-run <dir>` | arch-agent run directory (compare, eval) |
| `--scope <part>` | part of the declared modules (default `server`; ignored without a modules file) |
| `--max-groups <n>`, `--reads <n>`, `--searches <n>`, `--concurrency <n>` | at most n map groups (15), base reading allowance in files (20, scaled per group), searches per mapper (12), mappers at a time (15) |
| `--max-parallel-subagents <n>` | a cap on the sessions of one pool at once, mappers and assigners alike (default none: 15 mappers, 4 assigners); on OpenRouter the key's remaining limit can lower both further |
| `--no-orchestrator` | dispatch the deterministic partition without the orchestrator agent |
| `--keep-min <p>`, `--jev-concurrency <n>` | Jev keep threshold (0.5), parallel Jev calls (8) |
| `--model`, `--orchestrator-model`, `--map-model`, `--reduce-model`, `--assign-model`, `--findings-model`, `--synthesis-model`, `--compare-model` | models (default `openrouter-env/openai/gpt-6-luna` for all; the orchestrator defaults to the map model). `claude-code/<model>` runs a role on the Claude Agent SDK; `anthropic-env/<model>` runs it on Anthropic's API with `ANTHROPIC_API_KEY`. tnil's `--ai-provider claude-code` (or `anthropic`) gives the orchestrator, mappers, assigners and finder `claude-haiku-5-5`, the reducer `claude-sonnet-5-5` and the synthesizer `claude-opus-5-5` |
| `--budget-usd <n>` | cap for all phases of the run directory together (default 1; earlier phases' `cost-<phase>.json` count) |
| `--resume` | continue the interrupted run in `--out` from its `journal.jsonl` (arch-agent's [Durable runs](../arch-agent/README.md#durable-runs)): phases that finished are kept, except that synthesis and compare run again when the `--arch-run` findings or verdicts changed since they ran; map dispatches the groups of `groups.json` again without the orchestrator and keeps the notes of the mappers that finished, filter keeps the Jev answers it has, assign the jobs it finished; a session that was interrupted (a mapper, the reducer, an assigner, the finder, the comparer or synthesizer) continues where it stopped, its tool calls replayed from the journal. The interrupted phase's calls count against the budget. Without `--resume`, a phase starts its journal records over |
| `--registry <file>`, `--goldens <dir>`, `--truth`, `--matches` | rule registry, golden set, dataset ground truth and judge matching |

Output per run directory: `groups.json`, `notes/`, `filtered/` (with `dropped.json`, `log.md`, `jev-states/`), `reference.json`, `reference.md`, `assignment.json`, `findings-reference.json`, `findings-reference.md`, `ranked.json`, `ranked.md`, `ranking-input.json`, `cost-<phase>.json` (every model and Jev call with tokens and cost), `rejected-<phase>.json` (every rejected record with the reasons), `run.json` (status, time, cost, trace id and counts per phase), `journal.jsonl` (every call and finished unit of work as it happens, for `--resume`), `eval.json`, `score.json`.

## Evaluation

- **Golden set** (`eval`): the location match of arch-agent's eval (same file, lines within 10 of a golden item) for the ranked list (all, by source, top 15, the curated items alone), the reference findings, the reference gaps, the notes before and after the filter, the arch-agent run and the part of it the compare agent was shown.
- **Documented architectures** (`score`): a judge matches each ground-truth component to the target modules or external systems that implement it (at most one component per module, with a reason and a naming grade); `src/score.ts` then computes component recall, precision (over the non-peripheral modules) and F1, naming (exact 1, synonym 0.5), edge precision, recall and F1 over the matched components, and layer direction (pairs of documented layers, or layer groups, whose lower layer the target never lets depend on the upper one). A ground truth without edges scores no edges. Documented architectures are what the developers intend, a proxy for "optimal", not the same thing.

## Measured

### Findings and synthesis, ranked in Fix first (2026-11-29)

Artemis, from the saved static run (`--from-run`, `--phases findings,synthesis`, GPT-6 Luna): 53 reference findings (42 high, 11 medium; $0.024, 81 s), 49 curated items (15 both / 24 arch-agent / 10 reference, 2 dropped; $0.026, 513 s); `ranked.json` adds the 1011 arch-agent findings no item cites. Golden items (19, at the cited lines) in depgraph's Fix first, built the same way (`--findings` lint, the same checkout) with `--agent-findings` arch-agent's `findings.json` (main) or this `ranked.json`:

| Fix first places | 5 | 10 | 15 | 20 | 50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| main, arch-agent only: at the lines / by file | 0 / 1 | 0 / 3 | 0 / 3 | 0 / 4 | 1 / 6 |
| main + reference synthesis: at the lines / by file | 0 / 2 | 1 / 4 | 1 / 4 | 1 / 4 | 4 / 6 |
| main, items in quiz, lecture, plagiarism only: at the lines / by file | 0 / 7 | 5 / 9 | 6 / 10 | 6 / 10 | 6 / 10 |
| + reference synthesis, the same | 1 / 6 | 4 / 9 | 5 / 10 | 5 / 10 | 5 / 10 |

The bundles put a golden item at place 6 (quiz-G08, through a bundle of account, enrollment and authorization fixes) where main has none in its first 50 at the lines. Within the golden modules' items it is one item up at 5 and one down from 10 on. Fix first shows 100 items, 13 of them in the golden modules, so these counts move by single items. The curated list alone (its own score order): 7 of 19 golden items, 5 in its first 15 (the first synthesis without bundling: 0 of 15; compare: 6).

### Static rework (2026-11-29, current prompts)

The prompts were narrowed to a static view (no runtime flow, threads or pipelines; see above), and the evaluation now uses static ground truths only. One run per repository:

| Repository | Ground truth (static) | Component recall | Component F1 | Naming | Edge F1 | Layer direction | Target modules | Cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| TEAMMATES (ArDoCo) | 6 components, 7 usage edges, 4 layers | 1.00 | 0.95 | 0.17 | 0.75 | 1.00 | 79 | $0.26 |
| ZooKeeper (ArchEval) | 3 components; the diagram's arrows are runtime flow and are not scored | 1.00 | 0.24 | 0.00 | – | – | 48 | $0.24 |
| Spring Framework (ArchEval) | 14 in-repository components in 3 layer groups; no arrows | 1.00 | 0.71 | 0.57 | – | 0.92 | 46 | $0.27 |

Kafka Streams was dropped: its ArchEval picture is a runtime view (threads, consumers, producers). Spring Framework (its Gradle subprojects as the declared modules) replaced it; boxes for projects outside the repository (Spring Data, Security, Integration, Batch, Cloud, Portlet, Struts) are out of scope. Three of Spring's four wrong layer pairs have spring-context depending on AOP, transactions and JDBC, and spring-context does depend on spring-aop in the code; the diagram puts AOP above the core container.

Artemis (golden set) with the static prompts: 246 notes (Jev kept all), 53 target modules, 25 gaps, 33 ranked findings (16 both / 10 arch-agent only / 7 reference only); golden items in the ranked list 8 of 19, in its top 15 6, in the reference gaps alone 4 (the best of all runs), in reference-only findings 0. $0.37, 10 min.

### Earlier runs (2026-11-28, prompts that also modelled runtime components)

Artemis server (33 declared modules, 15 subagents, gpt-6-luna for every phase), compared with a full arch-agent dossier run (1,083 findings). One run per row; the golden set has 19 items (quiz, lecture, plagiarism), matched by location.

| Run | Notes kept / before | Target modules | Gaps | Ranked (both / arch-agent / reference) | Golden: ranked / top 15 / gaps | Cost | Time |
| --- | ---: | ---: | ---: | --- | --- | ---: | ---: |
| Baseline | 228 / 228 | 41 | 27 | 55 (15 / 31 / 9) | 7 / 4 / 1 | $0.39 | 13 min |
| Iteration 1 | 258 / 258 | 56 | 25 | 33 (16 / 13 / 4) | 9 / 8 / 3 | $0.41 | 11 min |
| Iteration 2 | 267 / 267 | 59 | 29 | 40 (18 / 12 / 10) | 8 / 7 / 3 | $0.41 | 16 min |

The arch-agent run alone hits all 19 golden items, and the 100 findings the compare agent is shown hit 8. The reference side added no golden item arch-agent had not found; it adds design gaps across modules and the target each fix moves toward.

| Repository | Component F1 (baseline / it1 / it2) | Edge F1 (baseline / it1 / it2) |
| --- | --- | --- |
| TEAMMATES | 0.91 / 0.91 / 0.93 | 0.50 / 0.67 / 0.67 |
| ZooKeeper (components only, edges not scored now) | 0.29 / 0.51 / 0.42 | – |

Iteration 1 made mappers name the components inside large modules (including runtime parts, since removed) and the reducer decompose and name modules by responsibility; iteration 2 added external systems and the softer effort weight. A per-module quota for the arch-agent findings shown to the compare agent was measured (golden items shown 8 to 7) and not kept.

## Known limits

- The swarm sees code only through its reading allowance: a 40,000-line module gets one subagent with at most 40 files.
- Jev judged every note relevant in every run (13 runs, 101 to 267 items each, lowest p 0.53, Artemis p >= 0.89), so the filter removed nothing at the default threshold: the mapper prompt and the evidence validation already keep notes about structure. It stays as a cheap guard (about $0.01 per run) and logs its judgments.
- The reference is one model's design from filtered notes; two runs differ in module names and splits. Gap locations come from note evidence, so every gap is traceable, but a gap is not checked against the code beyond that.
- The compare agent sees 100 of arch-agent's findings (the best by rank); the golden recall of the ranked list is bounded by what it is shown.
- Dataset ground truths are documented, conceptual architectures transcribed by hand from images (ArchEval) and scored only on their static content; matching them to code modules needs a judge, here Claude Sonnet, whose grades vary. ZooKeeper's three boxes against 30 non-peripheral target modules keep its precision low.
