# One-command analysis (`pipeline`)

Analyses a repository checkout with one command: it detects the languages, picks the matching linters and the repository's configuration, builds the dependency graph and viewer, checks the architecture rules and lists everything it did **not** analyse.
It uses no LLM unless `--review` or `--reference` asks for one (tnil asks for the review by default); with `--trace` it records every step of the run for the [pipeline replay](../pipeline-replay/README.md).
[tnil](../tnil/README.md) runs it for `tnil check`.

## Usage

Needs what the stages need: Python 3.9+ **with SSL**, Node.js with npm, and Java for repositories with Java code.

```sh
(cd apps/depgraph && npm ci)
(cd apps/arch-agent && npm ci)        # only for repositories with a rule registry
python3 apps/pipeline/analyze.py /path/to/checkout
```

| Option | Meaning |
| --- | --- |
| `<repo>` | Git checkout to analyse |
| `--out <dir>` | Output directory (default `apps/pipeline/out/<name>/`, git-ignored). It must be new, empty or from an earlier run, whose results are replaced |
| `--name <name>` | Repository name that picks the configuration (default: from the `origin` remote, else the directory name) |
| `--config <dir>` | [`.tnil` configuration directory](../depgraph/README.md) for every tool, instead of `<repo>/.tnil` (see [Configuration](#configuration)) |
| `--no-config` | Use no `.tnil` directory, only the files chosen by name |
| `--strict` | Stop when a linter of a detected language cannot run (for example `uvx` is missing for Python) |
| `--allow-partial` | Continue when a linter fails (by default the run stops, so an incomplete result is never taken for a full one) |
| `--no-lint` | Leave the linters out (no Java, `uvx` or network needed) |
| `--lint-findings <file>` | Use the `findings.json` of an earlier lint aggregator run instead of linting |
| `--history-months <n>` | Git history window of depgraph (default 12; 0 = off) |
| `--no-viewer` | Write depgraph's JSON files only, no viewer |
| `--review` | Run arch-agent's LLM reviewers instead of the rule checks alone (needs a rule registry and a model key) |
| `--reference` | With `--review`: run the [arch-reference-agent](../arch-reference-agent/README.md) swarm; its `ranked.json` feeds depgraph's Fix first instead of arch-agent's findings |
| `--model <p/id>`, `--budget-usd <n>`, `--scope <part>` | Model of every LLM role (default `openrouter-env/openai/gpt-6-luna`, needs `OPENROUTER_API_KEY`; `claude-code/<model>` runs on the Claude Agent SDK, `anthropic-env/<model>` on Anthropic's API with `ANTHROPIC_API_KEY`), cost cap of each LLM stage (default 1) and part of the declared modules (default `server`) for `--review` and `--reference` |
| `--reviewer-model`, `--orchestrator-model`, `--mapper-model`, `--reducer-model`, `--assigner-model`, `--finder-model`, `--synthesizer-model` | Model of one role (default `--model`): arch-agent's reviewers, then the swarm's roles |
| `--max-parallel-subagents <n>` | Cap on the LLM sessions of a stage running at once (default: each stage's own) |
| `--trace` | Write the [pipeline trace](../pipeline-replay/README.md) `trace.jsonl` (every stage and every step of the lint aggregator, depgraph, arch-agent and arch-reference-agent, under one run id), send its spans to Phoenix (`--phoenix URL`, default `http://localhost:6006`; `--no-phoenix`; `--project NAME`, default `hackatum26-pipeline`) and pack the replay page `replay/index.html`. Needs `npm ci` in `apps/pipeline-replay` for the export and the page |
| `--verbose` | Also print every stage's output to stderr, as `[stage] line` (without it only the warnings and stop reasons of the LLM stages) |
| `--resume` | Continue the interrupted run in `--out` instead of replacing its results: stages it finished are kept, and an LLM stage it was in continues from its journal (arch-agent and arch-reference-agent `--resume`: finished units kept, the spend so far counted against `--budget-usd`). A stage the budget or a Claude plan limit stopped (`partial`) continues too, with a higher `--budget-usd` if the budget stopped it. When the review runs again, what was built from its findings (the swarm's ranking, the graph's join) is redone. Refused (exit code 2) when there is no unfinished run, its process still runs, or the commit, the arguments (all but `--budget-usd`, `--verbose` and `--no-viewer`) or the configuration files differ (budgets in `config.yml` may change) |

Clone with enough history for churn and hotspots (see [REFERENCE.md](../../REFERENCE.md)); `coverage.md` says when the clone's history is shorter than the analysed window.

## Configuration

The run uses one `.tnil` configuration directory for all tools, found as they find it: `--config <dir>`, else `<repo>/.tnil` when it exists, none with `--no-config`.
Its `config.yml` reaches the lint aggregator, depgraph and arch-agent, and per file kind (`ignore`, `modules`, `rules`, `features`, `registry`) the directory's `<kind>.yml` wins over this repository's file chosen by name:

| Kind | File in the `.tnil` directory | Otherwise, by name |
| --- | --- | --- |
| ignore | `ignore.yml` | `analysis/ignore/<name>.yml`, else a generated `profile/ignore.yml` |
| modules | `modules.yml` | `apps/depgraph/modules/<name>.yml` |
| rules | `rules.yml` | `apps/depgraph/rules/<name>.yml` |
| features | `features.yml` | `apps/depgraph/features/<name>.yml` |
| registry | `registry.yml` | `analysis/rules/<name>.yml` |

A file from the directory reaches the tools through `--config` (or their own lookup of `<repo>/.tnil`), so their configuration echo names its origin; a file by name is passed as an explicit flag.
The group loader `group-loader.js` does not run, since the pipeline does not pass `--trust-config`.
`coverage.md` and `manifest.json` list the directory (`config_dir`) and each file used, relative to this repository or to the checkout.

## Stages

1. **Profile.** The repository's name comes from its `origin` remote, so the folder it was cloned into does not change the result.
   With no curated [ignore file](../../analysis/ignore/README.md), one is generated with `lintagg detect-ignores` into `profile/ignore.yml`, without the `tooling` category (it can hold product code).
   Review it and copy it to `analysis/ignore/<name>.yml`.
   The languages of the remaining files select the linters.
2. **Linters** ([lint aggregator](../lint-aggregator/README.md), rulesets `baseline` and `repo`).
3. **Dependency graph** ([depgraph](../depgraph/README.md)) with the findings and the declared modules, rules and feature groups, where they exist.
4. **Rule checks** ([arch-agent](../arch-agent/README.md) `analyze --no-review`), only with a rule registry `analysis/rules/<name>.yml`; with `--review` arch-agent's reviewers run too.
5. **Reference architecture** (`--reference`): [arch-reference-agent](../arch-reference-agent/README.md) `run` on the graph and the arch-agent run; its ranked list replaces arch-agent's findings as the agent findings of the graph.
   The viewer is then rebuilt with the agent findings of step 4 or 5.

## Output

| Path | Holds |
| --- | --- |
| `coverage.md` | What was not analysed, per language and as a list, and which configuration was used |
| `manifest.json` | Commit, configuration files with their hashes, tool versions and status: what a run depends on; also the stages that ran, the gaps of `coverage.md` and the output paths, which [tnil](../tnil/README.md) reads |
| `profile/` | Detected languages, selected linters and the generated ignore file |
| `lint/` | `findings.json`, `summary.md`, `report.html` |
| `graph/index.html` | The viewer |
| `agent/` | Rule-check findings and reviewer dossiers |
| `reference/` | The arch-reference-agent run (`--reference`): `reference.md`, `ranked.json`, `ranked.md` |
| `logs/` | Output of every stage |
| `progress.json` | The run's id, commit, arguments, configuration hashes, the status of each stage (`started`, `done`, `partial`) and of the run (`running`, `done`, `stopped` when a stage ended partial), rewritten after every stage: what `--resume` continues from |
| `agent/journal.jsonl`, `reference/journal.jsonl` | The LLM stages' journals: every model request, tool call, session and finished unit of work (see arch-agent's [Durable runs](../arch-agent/README.md#durable-runs)) |
| `agent/sessions.sqlite`, `reference/sessions.sqlite` | pi-durable's store of the stages' agent sessions (pi models), for a resume mid-session |
| `trace.jsonl`, `replay/` | With `--trace`: the event log and the replay page ([pipeline-replay](../pipeline-replay/README.md)) |

## Language support

| Language | Dependencies | Linters |
| --- | --- | --- |
| Java | yes | PMD, Checkstyle, lizard |
| TypeScript, JavaScript | yes | ESLint, lizard |
| Python | yes | ruff (needs `uvx`), lizard |
| Dart | yes | dart analyze (needs the Dart SDK), lizard |
| C, C++ | yes ([include resolution](../depgraph/README.md)) | lizard (complexity and size only) |
| Objective-C++, Vue, Svelte, Astro | yes | none |
| Kotlin, C#, Go, Rust, Swift, PHP, Ruby, Scala | no | lizard |

## Known limits

- The AI review and the reference swarm run only when asked for (`--review`, `--reference`; tnil asks for the review unless `--no-llm`): they cost budget. A swarm that stops early (budget, Claude plan limit, declined paid extra usage) is a partial `reference` stage, and Fix first keeps the review's findings.
- A rule registry has to be derived once per repository (`arch-agent rules`, which calls an LLM) and reviewed; arch-agent checks the part `server` of the declared modules.
- A generated ignore file comes from heuristics; it can leave out too much or too little until someone reviews it.

## Tests

```sh
cd apps/pipeline && python3 -m unittest discover -s tests -t .
```
