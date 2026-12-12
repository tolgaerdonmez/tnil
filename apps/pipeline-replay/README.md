# Pipeline trace and replay (`pipeline-replay`)

Traces every step of the pipeline (static analysis, dependency graph, the architecture agent and its subagents) into one event log under one run id, sends the same steps to Phoenix as one OpenTelemetry trace, and replays the run as an animation on the module graph: files lighting up as tools scan them, dependencies forming, feature groups and clusters coalescing, rule violations flashing, reviewers moving through the code and their verdicts appearing, with counters of tool calls, tokens, cost and time per component.
It is a demo and debugging aid for the [CHECK24 challenge](../../hackathon/project/check24-challenge.md): it shows, start to end, what every component does and where the AI is used (only in arch-agent's reviewers).

## Usage

The [one-command analysis](../pipeline/README.md) runs the pipeline; `--trace` records it, `--review` adds arch-agent's reviewers (LLM) and `--reference` the reference architecture swarm (LLM and Jev):

```sh
(cd apps/depgraph && npm ci) && (cd apps/arch-agent && npm ci) && (cd apps/arch-reference-agent && npm ci) && (cd apps/pipeline-replay && npm ci)
apps/arch-agent/scripts/phoenix.sh start                       # optional: http://localhost:6006
ARTEMIS=/path/to/artemis   # the Artemis checkout listed in .references, see REFERENCE.md
python3 apps/pipeline/analyze.py "$ARTEMIS" --trace           # no LLM
# With the LLM stages (GPT-6 Luna through OpenRouter by default):
OPENROUTER_API_KEY=... python3 apps/pipeline/analyze.py "$ARTEMIS" --trace --review --reference --budget-usd 1
open apps/pipeline/out/artemis/replay/index.html
```

Under one run id and one trace it runs the profile, the lint aggregator, depgraph, arch-agent (rule checks and dossiers; with `--review` the reviewers), with `--reference` [arch-reference-agent](../arch-reference-agent/README.md) (map subagents, Jev filter, reduce, compare), and depgraph again with the agent findings; then `npm run pipeline -- finish` here checks the log against the schema, sends its spans to Phoenix and packs the replay page.
The output directory gets `trace.jsonl` and `replay/index.html` (opens from disk) next to the analysis results.

This app's own commands work on any event log:

```sh
cd apps/pipeline-replay
npm run pipeline -- finish   --trace T.jsonl --graph GRAPH_DIR [--out DIR]   # validate, export, pack
npm run pipeline -- pack     --trace T.jsonl --graph GRAPH_DIR [--out DIR]   # GRAPH_DIR: depgraph's output (or its graph.json)
npm run pipeline -- export   --trace T.jsonl [--phoenix URL] [--project NAME]
npm run pipeline -- validate --trace T.jsonl
```

Each component also traces when it runs on its own: set `PIPELINE_TRACE_FILE` (and optionally `PIPELINE_RUN_ID`) for `lintagg scan`, `depgraph` or `arch-agent`.

## Committed runs

Two recorded runs on [Artemis](https://github.com/ls1intum/Artemis) (commit `d8fc451956`, 2026-11-28) are in [traces/](traces/), so the replay opens from a clone, without running the pipeline or an LLM. From the repository root (Node 22 or later):

```sh
(cd apps/pipeline-replay && npm ci && npm run replay) && open apps/pipeline-replay/traces/artemis-full/replay/index.html
```

| Run | What it is | Events |
| --- | --- | --- |
| [traces/artemis-full](traces/artemis-full/) | The demo run: the whole server, with arch-agent's reviewers and the reference architecture swarm | 51,329 |
| [traces/golden-modules](traces/golden-modules/) | An earlier, shorter run: arch-agent reviews only the quiz, lecture and plagiarism modules (45 LLM calls, $0.085); no reference swarm | 43,458 |

Each folder holds `trace.jsonl.gz` (the event log) and `graph.json.gz` (the compact graph the viewer draws, made from that run's `graph.json`); the packed page goes to `replay/` next to them, which git ignores. For the other run:

```sh
(cd apps/pipeline-replay && npm run pipeline -- pack --trace traces/golden-modules/trace.jsonl.gz --graph traces/golden-modules/graph.json.gz) && open apps/pipeline-replay/traces/golden-modules/replay/index.html
```

Without installing anything, open `viewer/index.html` in a browser and pick a run's two `.gz` files with "Load trace…" (or drop them on the page).

In the artemis-full log, the start and end events of the reference swarm's `step.run` spans were added after the run from Phoenix (`args.recovered_from`). The logs keep the recording machine's absolute paths in a few `args` and `result` fields.

## Event log

`trace.jsonl`: one JSON object per line, appended by every component while it runs, in the order things happen.
A component traces only when `PIPELINE_TRACE_FILE` is set; `PIPELINE_TRACE=0` turns it off. `analyze.py --trace` sets `PIPELINE_TRACE_FILE`, `PIPELINE_RUN_ID`, `PIPELINE_TRACE_ID` and, per stage, `PIPELINE_PARENT_SPAN_ID` (the stage's span), so each component's root span hangs below its stage.
The writers: [lint-aggregator](../lint-aggregator/src/lintagg/trace.py) (also used by [the one-command analysis](../pipeline/analyze.py) for the run and its stages), [depgraph](../depgraph/src/trace.ts), [arch-agent](../arch-agent/src/pipeline-trace.ts); [src/events.ts](src/events.ts) reads and validates a log and has a writer for further components.

| Field | On | Meaning |
| --- | --- | --- |
| `v` | every event | Schema version, `1` |
| `ts` | every event | ISO 8601 UTC time with milliseconds |
| `run_id` | every event | The run; one per log |
| `kind` | every event | `start` and `end` of a span, or `point` (an instant inside a span) |
| `component` | every event | `pipeline`, `lint-aggregator`, `depgraph`, `arch-agent`, `arch-reference` |
| `phase` | every event | Step of the component (`backend`, `scan`, `imports`, `clustering`, `architecture`, `review`, ...) |
| `action` | every event | What happens (tables below); a span's start and end have the same action |
| `span_id`, `parent_id` | start, end; `parent_id` on points | 16 hex digits (OpenTelemetry span ids); a point's parent is the span it happened in |
| `trace_id` | root start of the run and of each component | 32 hex digits, the OpenTelemetry trace id |
| `target`, `target_kind` | most events | What it is about: a repository-relative `file`, a `tool` (`pmd/baseline`), `rule`, `group`, `module-pair` (`a|b`), `unit`, `candidate`, `model`, `language`, ... |
| `args` | start, points | Summary of the inputs (counts and short strings, never file contents or secrets) |
| `result` | end, points | Summary of the outcome |
| `status`, `duration_ms` | end | `ok`, `error`, `skipped` or `rejected` (a write the agent's validation refused); wall time |
| `agent` | arch-agent, arch-reference | The session: `reviewer:quiz/1`, `rule-deriver`, `map:exam`, ... |
| `llm` | end of `llm.call` | `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `total_tokens`, `cost_usd` |

Actions per component:

| Component | Spans | Points |
| --- | --- | --- |
| `pipeline` | `pipeline.run`, `stage.run` per stage (`lint-aggregator`, `depgraph`, `arch-agent`, `depgraph-join`; exit code) | `profile.languages` (languages, linters, ignore file), `coverage.write` |
| `lint-aggregator` | `lintagg.scan`, `files.discover`, `backend.run` per backend and ruleset (tool, languages, files, findings, version, reason), `findings.merge`, `report.render` | `file.findings` per file with findings of a run (by severity), `findings.write` |
| `depgraph` | `depgraph.build`, `files.scan`, `imports.resolve` with `imports.java.parse`, `imports.java.resolve`, `imports.typescript`, `imports.http`, `imports.python`, `imports.dart` (edges added), `groups.build`, `clustering.run` with `cluster.seed` per algorithm and seed, `findings.join`, `history.read`, `arch.build` with `arch.declarations`, `arch.metrics`, `arch.rules` (`rule.check` per rule), `arch.history`, `arch.classlevel`, `drift.compute`, `agent-findings.join`, `fixfirst.rank`; `signals.compute`, `viewer.emit` | `scan.file` per file, `group.formed`, `files.ignored`, `cluster.run` (modularity, NMI, ARI per run), `cluster.reference`, `rule.violation` per violating import, `agent.finding` per joined finding, `fixfirst.item` (top 25), `signal.file` (strongest 150), `signal.pair` (40), `output.write` |
| `arch-agent` | `arch-agent.run`, `rules.check`, `dossier.build`, `review.run`, `report.write`; `agent.session` per session prompt, `llm.call` per model request, `tool.call` per tool call | `rule.check` per registry rule, `rule.violation` (first 3,000), `finding` per rule-check finding and per reviewer finding, `unit.plan`, `dossier` per unit (its candidates), `verdict` per recorded verdict (candidate, confirmed or rejected, title or reason, signals), `unit.done`, `registry.recorded` |
| `arch-reference` | `phase.run` per phase (`map`, `filter`, `reduce`, `compare`; cost, tokens, calls and the phase's counts); `agent.session`, `llm.call` and `tool.call` as in arch-agent, for the orchestrator, every `mapper:<group>`, the `reducer` and the `comparer` | `group.dispatch` per map subagent (its modules), `note` per recorded note and proposal (the first evidence file), `filter.decision` per note (Jev: `keep`, `p`, `why`, with its tokens and cost in `llm`), `reference.recorded`, `gap` per gap between the code and the reference (its first location), `compare.rank` per ranked fix (rank, source `arch-agent`, `reference` or `both`) |

[arch-reference-agent](../arch-reference-agent/README.md) runs its sessions through arch-agent's session and tracing code, so its model and tool calls are traced by the same extension, labelled with its component and phase; its CLI adds the phase spans and the domain events above.

Overhead and outputs: the writers append one line per event with one `write` call and keep nothing in memory; nothing reads the log back during a run. Outputs do not change: on Artemis the depgraph outputs of the traced pipeline build and an untraced build with the same inputs are byte-identical (all 17 files, 2026-11-28), and the depgraph and lint aggregator tests build both ways and compare.

## Phoenix

arch-agent and arch-reference-agent export their own spans (run or phase, agents, LLM, Jev and tool calls) to Phoenix while they run; with `PIPELINE_TRACE_ID`, `PIPELINE_PARENT_SPAN_ID` and `PHOENIX_PROJECT_NAME` their root spans are children of the pipeline's stage in the pipeline's project.
After the run, [src/otel.ts](src/otel.ts) turns the spans of the other components (pipeline, lint-aggregator, depgraph) into OTLP spans with the log's own trace and span ids, start and end times and `args` / `result` as input and output; points become span events (64 per span at most, the span counts all of them).
So Phoenix (project `hackatum26-pipeline`) shows the whole run as one trace, the deterministic steps next to the LLM calls. On the golden-modules run of Artemis that trace holds 310 spans: 5 of the pipeline, 15 of the lint aggregator, 89 of depgraph and 201 of arch-agent (run, 4 phases, 10 agent sessions, 45 LLM calls, 141 tool calls).

## Replay viewer

[viewer/](viewer/) is a static page (Canvas 2D, no libraries, no network): `model.js` computes, `replay.js` draws. `pack` copies it next to `replay-data.js` (the log and a compact graph); without that file the page asks for a `trace.jsonl` and depgraph's `graph.json`, each plain or gzipped (drag and drop or "Load trace…"; without `graph.json` files are grouped by folder). `pack` reads gzipped inputs too.

- **Graph**: every file of depgraph's graph is a dot. Until the feature groups exist the files sit in one disc in path order; when `groups.build` ends they move into one disc per feature group (non-feature buckets included), during the clustering cross-check into one disc per Louvain cluster of the reference run and back. Group-to-group dependency bundles grow with each import resolver step, and sampled file edges flicker while a step runs.
- **What lights up**: a lint backend's languages pulse while it runs, and files glow amber with their findings when it reports; depgraph's scan turns grey dots into language colours; rule violations flash as red lines from the importing file to the forbidden target; the strongest signal files get a violet ring; Fix-first items get numbered gold pins and the Fix-first panel.
- **Agents**: each reviewer session is a moving marker that goes to the file each tool call is about (a candidate resolves to its file), with a trail through what it read and a pulse while the model thinks; verdicts stay as red (confirmed problem) or green (rejected) badges, boundary verdicts as a dashed line between the two modules, findings as orange diamonds.
- **Reference swarm**: each map subagent starts on its module group and walks the files it reads; notes flash pink where their evidence is, Jev's decisions green (kept) or grey (dropped); gaps stay as pink squares and the ranked fixes as pink numbered pins with their own panel next to Fix first.
- **Side panel**: per component the time spent so far, tool runs or calls, LLM calls, tokens, cost, findings, verdicts and its own counts; below, the action log (bulk events such as 14,000 scanned files are one line); click a line to jump there.
- **Timeline**: a lane per component with its stages and steps, a row per agent session, ticks for points; click or drag to scrub. Play/pause (space), ±5 s (arrows), speed 0.5× to 64× (`[` `]`), fit (`F`), zoom and pan with wheel and drag, hover a dot for the file, its findings and verdicts.
- **Clock**: "skip idle time" (on by default) compresses gaps without events (beyond 1.2 s, 2% of the gap remains), so a tool that runs for a minute takes a second or two, and stretches short key steps (the clustering, the groups, each resolver step) to a minimum on-screen time; the clock shows real and replay time. `#t=SECONDS`, `#at=0.5` (share of the replay), `&speed=N` and `&play=1` in the URL start there.

Scale: per frame the page applies only the events since the last frame (scrubbing back replays from the start, a few milliseconds), draws dots in colour batches and the log at about 8 fps. A packed Artemis run (about 45,000 events, 12,237 files, 75,000 edges) loads in under a second and plays at 60 fps in headless Chromium on an M-series Mac.

## Measured

ARTEMIS_RESULTS

## Known limits

- The lint backends run as whole-repository batch tools, so their per-file events arrive when the backend finishes; the replay shows the backend's languages pulsing while it runs and the files with findings lighting up at its end.
- depgraph's import resolution reports per language step, not per file: the replay grows the dependency bundles over each step's duration and samples file edges for the flicker.
- Points are not OpenTelemetry spans; Phoenix shows at most 64 per span as events.
- The analysis rebuilds depgraph with the agent's findings, which repeats the whole build; the replay shows it as a second pass.
- Verdicts on module-pair candidates have no single file; they are drawn between the two modules' centres.
- The final stage's depgraph output replaces the first build's in `depgraph/`, which is what the packed replay draws.

## Tests

```sh
npm run typecheck
npm test
```

`tests/events.test.ts` covers the schema check (errors, an unended span, a component root under an outside span) and the writer; `tests/replay.test.ts` the compact graph, the replay clock (monotonic, idle gaps compressed, short steps stretched), the replay state at the end and after seeking back, the merged action log, the OpenTelemetry spans (ids kept, arch-agent and arch-reference left out, points as events, an unended span as an error), the OTLP export to a local server, the packed page and packing from gzipped inputs. Both use `tests/fixture.ts`, a run with every component, arch-reference's four phases included.
The components' own tests cover their writers: `apps/lint-aggregator/tests/test_trace.py` and `apps/depgraph/tests/trace.test.ts` (both check that outputs are byte-identical with tracing on), `apps/arch-agent/tests/pipeline-trace.test.ts`, and `apps/pipeline/tests/test_analyze.py` the run and stage spans.
