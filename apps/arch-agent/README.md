# Architecture analysis agent (`arch-agent`)

Architecture analysis of a repository on top of our own static analysis, in three steps:

1. **`rules`, once per repository:** an LLM session chooses the architecture style(s) from a fixed [rubric](rubric/styles.md) and writes the repository's rule registry: every rule the repository states itself (its architecture tests, with their exemptions), the rubric rules of its style and observed conventions, each precise enough to check mechanically. A person reviews it; it is stored as `analysis/rules/<repo>.yml`.
2. **`analyze`, every run:** every stored rule is checked deterministically over the whole scope and each review unit (a module or a slice of a large one) gets a [dossier](#reviewer-dossier) of candidates from depgraph's combined signals (no LLM). Then one reviewer session per unit gives every candidate a verdict with the lines that show the problem, or the reason it is none, and records what it finds beyond the metrics. The report then ranks every finding deterministically ([Ranking](#ranking-and-report)): no model ranks anything.
3. **`eval`:** scores runs against the [golden sets](../../analysis/goldens/README.md) (recall, recall of the serious items, look-alikes reported, overlap between runs).

Its agent sessions run on a durable harness (`src/harness/`): [pi](https://github.com/earendil-works/pi) through `@earendil-works/pi-durable`, or the Claude Agent SDK for `claude-code/<model>`, and every model call and tool call is traced to a local [Arize Phoenix](https://github.com/Arize-ai/phoenix). See [Durable runs](#durable-runs).

## How it works

```text
depgraph out dir (graph.json, architecture.json, ─┐
                  signals.json)                    │
checkout (read-only) + analysis/ignore/<repo>.yml ┴─> Analysis (src/analysis.ts): agent scope = production code,
lint aggregator findings.json (optional) ─────────────> dossier evidence            tests hidden except rule sources

rules    rule-deriver session (prompts/rules.md + rubric/styles.md)
           orient, list_rule_sources + read_file on the architecture tests, check_rule on every draft rule
           record_registry (validated, every rule run once) ─> registry.yml (--write: analysis/rules/<repo>.yml)

analyze  analysis/rules/<repo>.yml ─> checkRule for every dependency / content / cycle rule (src/registry.ts, no LLM)
           ─> one finding per forbidden target file, cycle pair or file (origin rule-check)
         planUnits: modules, large ones split by layer (≤ --unit-lines)
         buildDossier per unit (src/dossier.ts, no LLM): candidates K1..Kn from signals.json with their evidence ─> dossiers.md
         reviewer sessions, --concurrency at a time (prompts/reviewer-dossier.md), each starting from its dossier:
           read_file the candidates, record_verdict per candidate (origin review, with candidate, verdict, signals)
           candidates without a verdict ─> named again (twice at most)
           exploration round over files no signal named ─> record_finding (origin agent-discovered)
         rank every finding (src/rank.ts, no LLM) ─> findings.json, findings.md, rules.json, verdicts.json, coverage.json,
           cost.json, evidence.json, rejected.json, run.json

         --interface tools: the earlier reviewer (prompts/reviewer.md) with 17 analysis tools and a coverage target

eval     findings.json of one or more runs + analysis/goldens/<repo>/ ─> eval-<runs>.json
every LLM and tool call ─> src/recorder.ts (from the harnesses: src/harness/pi-durable.ts, src/harness/claude.ts,
                           src/harness/common.ts) ─> OpenInference spans ─> Phoenix (http://localhost:6006)
```

- **Scope**: every tool hides what `analysis/ignore/<repo>.yml` ignores (generated code, docs, exercise templates, migrations, translations, ...) and what its `agent` section hides from agents: by default test code, plus content the file lists (for Artemis the problem-statement assets). The `rule_sources` globs (for Artemis the ArchUnit architecture tests) stay readable so the `rules` step can read the rules they state. depgraph's graph is used without the hidden files and every edge touching them.
- **Reviewer tools** (`src/extension.ts`), seven with the dossier interface: `read_file`, `search_code` (ripgrep), `ast_search` ([ast-grep](https://ast-grep.github.io), pinned in `package.json`; Java, TypeScript, HTML, Kotlin, Python and Dart), `candidate` (everything the analysis has on one candidate), `neighbors` (what a file imports and what imports it, with lines), `record_verdict` and `record_finding`.
- **Analysis tools** (the `rules` step and `--interface tools`): `repo_overview`, `list_dir`, `list_modules`, `module_summary`, `module_dependencies`, `layer_matrix`, `file_info` (Layer 1 metrics, god-class data), `rule_violations` (depgraph's declared rules), `clusters`, `hotspots` (depgraph's Fix-first list), `read_file`, `search_code`, `ast_search` and `lint_findings` (PMD, Checkstyle, ESLint, lizard via the [lint aggregator](../lint-aggregator/README.md)). The `rules` step adds `list_rule_sources`, `check_rule` and `record_registry`; reviewers of the tools interface add `rule_hits`, `coverage_status` and `record_finding`.
  A layer is the package or folder directly below a module root (`api`, `service`, `web`, `repository`, ...), taken from depgraph's declared modules file (`apps/depgraph/modules/<repo>.yml`).
- **Read-only**: pi's built-in `read`, `bash`, `edit` and `write` tools are not enabled. The only writes are `record_registry`, `record_verdict` and `record_finding`, which validate their input and write fixed files in the run's output directory.
- **Evidence and validation**: each analysis tool result, and the dossier itself, gets an id (`E<n>`) and remembers the paths and `file:line` locations it showed. `record_verdict` and `record_finding` reject a finding (and tells the model what to fix) when an evidence id does not exist, a cited path is missing or outside the scope or not shown by the cited evidence, a line range is outside the file or overlaps no line the cited evidence showed, a `target_path` is not a file in the scope, an `import_line` is not a real dependency to `target_path`, or `rule_id` is not a registry rule. With the dossier interface a location may span at most 120 lines (the lines that show the problem, not the file), a confirmed verdict must cite lines in its candidate, and a rejected verdict needs its reason. A `target_path` given as a class name resolves to the one file of that name the citing file imports; two rule ids in one field keep the first as `rule_id` and the rest as `related_rules`. `record_registry` rejects an invalid registry, a declared rule without a `path:line` source, and a dependency, content or cycle rule that checks nothing.
- **Cost and budget**: every assistant message's token usage and pi's catalog cost go into the LLM span, `cost.json` (per call, per agent, reviewers together) and the run summary. When `--budget-usd` or `--budget-tokens` is reached, running sessions are aborted, further tool calls are blocked, waiting units are skipped and the report is written with what was recorded. Phoenix's trace total equals `cost.json` (LLM spans report prompt tokens as input + cache reads + cache writes; roll-ups on agent and run spans use `arch.*` names).
- **Jev compaction** (`--compact-at N`): every session the agent starts (the rule deriver and each reviewer) compacts its context once it passes N tokens, keeping the newest `--keep-recent` tokens untouched.
  pi-durable compacts; its `beforeCompact` hook (`src/harness/jev-compaction.ts`) hands the span to the engine of [fast-jev-compaction-pi](https://github.com/zaycruz/fast-jev-compaction-pi), pinned in `package.json` and used as a library (its pi-coding-agent extension cannot load into pi-durable). TypeSafe's Jev decides which old tool calls and results to drop or truncate, and everything kept stays verbatim. Settings are in `.pi/fast-jev-compaction.json`.
  It needs `TYPESAFE_API_KEY` in the environment. When the key is missing, or Jev declines or fails, pi-durable's own summary runs on the session's model, so every model call stays on the session's provider. A Claude session compacts on its own.
  Each compaction goes into `cost.json` (`compactions`: engine, tokens before and after, Jev's keep/drop counts) and `run.json`. Jev's tokens are priced at its catalogue price ($0.042 per 1M input).
  Evidence ids stay valid after a compaction, because the evidence registry lives in the run state, not in the model's context.
  Measured on the three golden modules (2026-11-28, on the pi-coding-agent runtime tnil used before pi-durable), compacting at 40,000 tokens:

  | Setting | Tokens | Cost | Time | Review findings | Review-only recall |
  | --- | ---: | ---: | ---: | ---: | ---: |
  | Off (4 runs) | 3.7M | $0.113 | 107 s | 12.8 | 46% |
  | On, 11 compactions per run (2 runs) | 1.1M | $0.086 | 76 s | 8 | 26% |

  Jev truncates nearly every file the reviewer read, so it records fewer problems. A looser keep threshold (0.25) gave no saving ($0.114) and no better recall (16%, 1 run). Compaction is therefore off by default.

## Rule registry

`analysis/rules/<repo>.yml`, written by `rules --write` and reviewed by a person (set `reviewed: true`). Every later run checks exactly these rules, so the same commit gives the same rule violations.

```yaml
version: 1
repo: artemis
commit: d8fc451956
reviewed: false
styles:
  - { id: server-modular-layered, part: server, name: Modular monolith, description: ..., sources: [...] }
rules:
  - id: repository-no-service
    style: server-modular-layered
    origin: declared                  # declared (the repository states it) | rubric | inferred
    source: src/test/java/.../ArchitectureTest.java:120
    statement: Repositories must not depend on services
    kind: dependency                  # dependency | content | cycle | manual
    from: { annotations: [Repository] }
    to: { annotations: [Service] }
    except_from: ["**/DistributedSomething.java"]   # the repository's own exemptions
  - id: module-access
    kind: dependency
    from: { parts: [server] }
    to: { parts: [server] }
    relation: cross_module            # any | cross_module | same_module
    allow: [{ layers: [api, domain, dto] }, { modules: [core] }]
  - id: no-transactional-in-resources
    kind: content
    files: { annotations: [RestController] }
    forbid: '^\s*@Transactional'      # or require: <regex>
  - id: no-module-cycles
    kind: cycle
    level: module                     # module | package: no two depend on each other
    files: { parts: [server] }
  - id: thin-controllers
    kind: manual
    review: business rules belong in services; controllers validate, delegate and map
```

A selector's fields (`paths` globs, `parts`, `modules`, `layers`, `annotations` on the main type or Angular decorators, `name` regex on the class name) must all match; the values inside one field are alternatives.

## Reviewer dossier

The reviewers do not start from an empty context. depgraph combines its metrics into four signals ([`signals.json`](../depgraph/README.md)): architectural hotspot, god class and fat controller per file, boundary erosion per pair of modules. `src/dossier.ts` turns the signals of a review unit into its dossier, without a model:

- **Candidates**: the unit's files by the three file signals in turn (the best of each, then the second best, ...), at most `--candidates` (default 6) and only files with a score of at least 0.25; then the module's pairs with a boundary signal of at least two kinds of evidence, at most `--pairs` (default 3). The same build gives the same candidates in the same order.
- **Evidence per candidate**: the signals and scores; the numbers behind them (complexity, files and other modules imported, data-access files imported, changes; fan-in as impact); the god class declaration and the most complex functions with their lines; the registry violations already recorded in the file with their lines; for an entry-layer file the repositories it imports; for a pair the rule-breaking imports with their lines, the most imported internals, files that change together and files the clustering places in the other module; and one question per signal that the numbers cannot answer.
- **Verdicts**: `record_verdict` answers a candidate. `confirmed` is a finding with kind, lines, the broken rule, explanation and fix (origin `review`, with `candidate`, `verdict` and `signals`); a candidate with several distinct problems gets one per problem. `rejected` needs the reason (the role, rule or exemption that makes the code fine) and is no finding; it is kept in `verdicts.json`.
- **Reading allowance and stop rule**: the candidates' files are free; beyond them a reviewer may read `--free-reads` files (default 6): half as context while it judges, the rest in one exploration round after its verdicts, over a stable sample of the unit's files that are below the threshold of every signal. A reviewer is done when every candidate has a verdict and the exploration round is over; candidates left open are named again, twice at most.
- **Beyond the metrics**: a finding recorded with `record_finding` gets origin `agent-discovered` only when no cited file reaches the threshold of any signal and the finding does not land on a recorded rule violation. A finding in a candidate's file counts as a confirmed verdict on that candidate; one in a file a signal names below the dossier's cut stays origin `review` with `pointed_by: signal`; one that lands on a recorded rule violation gets `pointed_by: rule-check`. Each carries `static_gap`: what a deterministic check would have to look at to catch it.
- **Output**: `dossiers.md` (what each reviewer started from; also written with `--no-review`), `verdicts.json` (every candidate with its verdict, and per signal how many candidates were confirmed and rejected: the measured precision of a signal) and the "Candidates and verdicts" section of `findings.md`. `depgraph --agent-findings` shows a verdict with its candidate and signals.

Measured on the three golden modules of Artemis (quiz, lecture, plagiarism; GPT-6 Luna, concurrency 4, 2026-11-28), three runs each on the same build ([metrics study](../../hackathon/research/2026-11-28-metrics-study.md)):

| Per run | `--interface tools` | `--interface dossier` |
| --- | --- | --- |
| Tool calls | 182 / 172 / 167 | 97 / 113 / 93 |
| Model calls | 53 / 54 / 49 | 48 / 49 / 50 |
| Tokens | 2.57M / 2.34M / 2.12M | 1.95M / 2.21M / 1.89M |
| Cost | $0.094 / 0.087 / 0.085 | $0.081 / 0.094 / 0.080 |
| Time | 75 / 99 / 89 s | 111 / 106 / 125 s |
| Files read | 94 / 89 / 90 | 54 / 52 / 49 |
| Golden recall (19 items) | 84 / 84 / 89% | 100 / 100 / 100% |
| Golden recall, reviewer findings only | 42 / 47 / 47% | 84 / 84 / 79% |
| Reviewer findings | 12 / 13 / 12 | 29 / 32 / 28 |
| Verdicts (39 candidates) | - | 28 / 28 / 27 confirmed, 11 / 11 / 12 rejected, none open |
| Findings beyond the metrics (`agent-discovered`) | - | 0 / 0 / 0 |

How to read it:

- The dossier halves the reading and the tool calls and more than doubles what the reviewers record; cost stays about the same, and a run takes longer because the reviewers write more.
- The recall on this golden set is optimistic for the dossier: the signals were designed after reading the set. Matching is by location (same file, lines within 10); of the three items the dossier gained, two describe the golden problem and one (lecture-G06) only cites the same lines for a different reason.
- 33 of the 39 candidates got the same verdict in all three runs. Every fat-controller and boundary candidate was confirmed in every run, which may also mean the reviewer agrees too easily with these two signals; 11 or 12 of the 30 god-class candidates were rejected.
- No finding met the bar for `agent-discovered`. The exploration rounds read 15 to 18 files per run that no signal names and recorded nothing there; the 4 findings reviewers recorded outside their candidates sit in files a signal names below the dossier's cut. In these modules only 19 of the 272 files no signal names have 60 lines or more.

## Ranking and report

Registry violations become one finding per thing to fix: a dependency rule's violations are grouped by the forbidden target file (one fix: expose it through the module's api or move it), a cycle rule's per pair of modules or packages (located at the weaker direction, the cheapest cut), a content rule's per file. Every finding, reviewer findings included, then gets a deterministic impact (dependents, modules spanned, hotspot, LOC, effort), a score and a rank (`src/rank.ts`):

```text
dependency  w x log2(1 + importing files) x (1 + hotspot(target))
cycle       w x level x log2(1 + imports kept) x (1 + 1 / imports to cut)        level: module 1, package 0.5
content     w x log2(1 + matching lines) x (1 + hotspot(file))
review      log2(2 + fan-in + fan-out(primary)) x (1 + hotspot(primary)) x (1 + 0.25 x min(4, modules depending on primary - 1))
w           rule origin: declared 1, rubric 0.6, inferred 0.4
```

A review finding's primary file is the cited file of the reviewed module with the highest structural weight, not the model's first location, and the model's confidence is shown but not scored: what a reviewer reports varies between runs, how a file ranks does not. A review finding that cites the same import line (or a short range containing it) or forbidden target as a rule-check finding confirms it; both keep their own score and the report shows each under the other. An import the importer uses only in comments (Javadoc `{@link}`) is marked `comment_only` and does not count; a dependency or cycle finding made only of such imports scores 0 and is listed as a likely false positive (bytecode-based tests such as ArchUnit do not see these imports). Ties are broken by id; rule-check ids are hashes of the rule and the target, pair or file, so they stay the same across runs, and review ids hash the kind and primary location. Findings of origin `agent-discovered` are reviewer findings and are scored like origin `review`.

`findings.md` does not rank a list of its own: the one list of what to fix first is depgraph's Fix first, which these findings join through `depgraph --agent-findings` (merged with the graph's items on the same line), and the report's "Where to start" section says so. After that come the modules in scope (size and imports within the analysed part, cycles, findings, each finding counted for its target module, both modules of a cycle, else its primary location's module), the ranked review findings, the candidates with their verdicts (dossier interface), the five highest-ranked findings of each rule, the likely false positives, the registry, coverage and styles. `run.json` keeps the run's ten leading findings as `top10` (the highest-ranked rule-check findings, at most three per rule, then the highest-ranked review findings, one per primary file, at most half; rule-check ids, `review|<primary file>` for review entries) only to measure stability: `eval` recomputes them for each run with the current formula and reports how many two runs share. Every location links to the code at the analysed commit (`code_url`, from depgraph's `sourceBase`) and to the file in depgraph's viewer (`graph_url`, relative to the run directory); both are stored per location in `findings.json`. A failed or stopped run, or a unit that was not reviewed completely, says so at the top of the report, and the CLI exits with 1.

## Review coverage

With `--interface tools` a reviewer reads until a coverage target; with the dossier interface there is no target, and `coverage.json` and the report only say what was read. A unit's coverage is weighted by structural importance:

```text
weight(file)      = sqrt(LOC) x (1 + log2(1 + fan-in)) x (1 + hotspot)
weighted coverage = sum(weight x share of the file's lines read) / sum(weight)
```

so reading the files a module is built around (its central services, APIs, entities) reaches the target first; the default target is 40% per unit (`--coverage`). `coverage.json` reports per unit and module the weighted and the plain line coverage and the files read. Which target is enough is measured with `eval`: recall against the golden sets at different targets.

## Setup

Needs Node.js with npm, [uv](https://docs.astral.sh/uv/) for Phoenix (nothing is installed globally; without a running Phoenix the run still writes all its files and only loses the trace) and a model: `OPENROUTER_API_KEY` for the default (below), or a Claude Code login for `claude-code/<model>`. Other pi providers work with the user's pi credentials in `~/.pi/agent/auth.json`, read in place and never copied. Claude through pi is provider `anthropic-env` with `ANTHROPIC_API_KEY` (below), e.g. `--model anthropic-env/claude-opus-5-5`.

```sh
cd apps/arch-agent
npm ci
scripts/phoenix.sh start                # http://localhost:6006, keeps running in the background
```

pi comes from this package's own dependencies (`@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/chord`, pinned to exact versions), never from a pi installation on the machine: no pi agent directory, settings, packages or extensions of the user load into the agent. Provider keys come from the environment only (`OPENROUTER_API_KEY`, or the key variable of a pi-ai provider such as `GEMINI_API_KEY`).

`scripts/phoenix.sh start|stop|status|logs` runs Phoenix with `uvx` as a background process that survives the shell; `PHOENIX_DIR` sets its data directory (default `~/.local/share/arch-agent-phoenix`), `PHOENIX_PORT` the port (default 6006).

### OpenRouter (default)

`openrouter-env` (`src/providers.ts`) sends every request to [OpenRouter](https://openrouter.ai): it is registered when `OPENROUTER_API_KEY` is set, which is read at request time and never written anywhere (the repository owner's cylinder profile `hackatum26-openrouter` provides it; see the [cylinder store](../../.cylinder/README.md)). The default model of every command is `openrouter-env/openai/gpt-6-luna` ($0.10 / $0.50 per 1M tokens); `openrouter-env/anthropic/claude-haiku-5.5` and `openrouter-env/openai/gpt-6-sol` are there too, priced from OpenRouter's model list. Compaction is off by default, and its fallback runs on the session's model, so nothing else leaves for another endpoint.

OpenRouter reserves each request's worst-case cost up front (the input plus the `max_tokens` pi sends, 128k) from the key's in-flight budget, a fraction of its remaining credit ([limits](https://openrouter.ai/docs/api/reference/limits.md)). So on a low-limit key parallel requests get `402 in_flight_budget_exhausted`, which no SDK retries. `src/openrouter.ts` handles both sides:

- A 402 `in_flight_budget_exhausted` from openrouter.ai is retried after its `Retry-After` (default 5 s, at most 60 s), up to 5 times; every other response passes through.
- Before the reviewers (and the swarm's mappers and assigners) start, `GET /api/v1/key` reads what is left on the key. A stage budget above it is a warning, and the number of parallel sessions drops to what half of it holds at the worst case (100k tokens of context plus 128k of output per request): Sol on a key with $2 left runs one session at a time, Luna 13.

### Anthropic API (`anthropic-env/<model>`)

`anthropic-env` (`src/anthropic.ts`) runs pi sessions on Anthropic's Messages API (`https://api.anthropic.com`) with `ANTHROPIC_API_KEY`, an API key of a Claude Console organization, read from the environment at request time and never written; no login or stored credential is consulted. Its models are those of pi-ai's catalog of Anthropic's models (`anthropic-env/claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` and the rest), priced at Anthropic's list prices, so `cost.json` follows the bill of the key's organization. pi retries rate limits (429) and overloaded responses (each refused attempt is journaled as a request of $0); on Anthropic's API the requests use its message threads, so a turn sends only the new messages.

pi's own `anthropic` provider is removed from the catalog (`anthropic/<model>` is refused with a pointer to `anthropic-env`), and a Claude subscription OAuth token (`sk-ant-oat...`) in the key variable is refused: pi sends such a token as Claude Code, which draws on a Claude plan instead of an API key. A Claude plan is used only through `claude-code/<model>` (below). With `ANTHROPIC_BASE_URL` set, `anthropic-env` is that Anthropic-compatible endpoint (a proxy or gateway), where `ANTHROPIC_AUTH_TOKEN` also works as the key.

### Claude Agent SDK (`claude-code/<model>`)

A model id `claude-code/<model>` (`claude-code/claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`) runs the session on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) instead of pi, with the Claude Code login of this machine (`claude auth login`); arch-agent never reads or stores a Claude credential. `newSession()` in `src/session.ts` picks the harness from the model; `src/harness/claude.ts` gives the session the same members as a pi-durable session (`sessionId`, `prompt`, `subscribe`, `dispose`) over one streaming-input `query()`.

- **Tools**: the pi extensions that define the tools (`src/extension.ts`, the swarm's `extension.ts`) run against a shim (`src/backends/tool-bridge.ts`) that collects their tools and `tool_call` hooks; each tool keeps its handler and becomes an in-process MCP tool, its TypeBox parameters converted to Zod. The hooks (the budget block, the swarm's per-role tool check) run before every call.
- **Sessions** (see [Durable runs](#durable-runs)): every session is persisted by Claude Code under a session id arch-agent chooses and journals before the first prompt, runs in `<analysed repo>/.tnil/` (an empty directory is created when missing, which git does not list), is titled `tnil · <stage> · <unit> · <run>` and tagged `tnil` (`listSessions`, `claude --resume` show them in their own entry beside the project). The transcripts are the user's: arch-agent never deletes them and never changes `CLAUDE_CONFIG_DIR`, so no second login is needed. Claude Code removes them after its `cleanupPeriodDays`; a resume of a session it has removed starts that session's work over and says so.
- **Isolation**: no Claude Code built-in tool (`tools: []`), only the session's own tools (`allowedTools`, `permissionMode: dontAsk`), no settings files, CLAUDE.md or auto memory, arch-agent's own system prompt; the app identifies itself (`CLAUDE_AGENT_SDK_CLIENT_APP=tnil`). Model ids must be full: aliases (`haiku`, `best`, `default`) and Fable are refused, and no fallback model is set, so a run never bills a model it did not name. Thinking levels map to the SDK's `effort`.
- **Cost**: each model request is an LLM call in `cost.json` as soon as it ends, from the final usage of its `message_delta` stream event (`includePartialMessages`), priced from its tokens (`CLAUDE_PRICES` in `src/providers.ts`). The SDK's result then carries running totals per model (`modelUsage`, cumulative across the turns of a streaming-input session), and what their sum holds beyond the sum already counted is added. All of it is labelled `costBasis: "api-equivalent estimate"`: on a Claude plan a weight, not a bill. `--budget-usd` caps it like one: once it is reached, every running Claude session is interrupted and none starts another turn. Spans, the pipeline trace and the replay are the same as for pi sessions: both backends feed `src/recorder.ts`.
- **Plan limits** (`src/backends/usage-gate.ts`): when a rate-limit event says that the next calls would bill paid extra usage (usage credits), every Claude session of the process pauses: no new one starts, the running ones are interrupted, and the user is asked once whether to continue. An interrupted session waits for any tool it still runs before it resumes or returns. Yes resumes the interrupted sessions where they stopped; no ends the run like a budget stop, with a partial report. Under tnil the question goes to tnil's terminal through files in `TNIL_ASK_DIR` (the answer holds for the rest of the tnil run); run directly, it is asked on this process's terminal; with neither the answer is no. A plan limit reached with no extra usage allowed stops the run the same way, without waiting for the reset. There is no usage-percentage threshold. The console prints which login the SDK uses (for example "Claude plan (max)"), never the account's email, and warns when `ANTHROPIC_API_KEY` is set, since Claude Code then bills that key.
- **Terms**: on a Claude plan the run draws from that plan's usage limits; this is meant for your own use on your own machine. For a service or shared CI use an Anthropic API key (`anthropic-env/<model>`): Anthropic does not allow products to offer claude.ai login without its approval.

## Usage

Build the analysis first, then derive the registry once, review it, and analyse:

```sh
ARTEMIS=/path/to/artemis   # the Artemis checkout listed in .references, see REFERENCE.md
cd apps/lint-aggregator && PYTHONPATH=src python3 -m lintagg scan "$ARTEMIS" --rulesets baseline,repo --out /tmp/lintagg-artemis
cd ../depgraph && npm run depgraph -- "$ARTEMIS" --findings /tmp/lintagg-artemis/findings.json --out out/artemis
cd ../arch-agent
npm run arch-agent -- rules --graph ../depgraph/out/artemis --scope server --write          # needs OPENROUTER_API_KEY, see above
npm run arch-agent -- analyze --graph ../depgraph/out/artemis --lint /tmp/lintagg-artemis/findings.json
npm run arch-agent -- analyze --graph ../depgraph/out/artemis --no-review                    # rule checks only, no LLM
npm run arch-agent -- eval --run out/artemis/<run 1> --run out/artemis/<run 2>
```

| Option | Meaning |
| --- | --- |
| `--graph <dir>` | depgraph output directory (`rules`, `analyze`) |
| `--repo <dir>`, `--ignore <file>`, `--registry <file>` | Checkout (default `repo.root` in `graph.json`), ignore file (default `.tnil/ignore.yml`, else `analysis/ignore/<repo>.yml`), registry (default `.tnil/registry.yml`, else `analysis/rules/<repo>.yml`) |
| `--config <dir>`, `--no-config` | `.tnil` configuration directory instead of `<repo>/.tnil`, or none; see [.tnil configuration](#tnil-configuration) |
| `--lint <file>` | Lint aggregator `findings.json`: the complex functions in the dossiers, and the `lint_findings` tool |
| `--interface <dossier\|tools>` | How reviewers work: `dossier` (default) or the earlier `tools` interface |
| `--candidates <n>`, `--pairs <n>`, `--free-reads <n>` | Dossier: most file candidates per unit (default 6), most module-pair candidates per module (default 3), files a reviewer may read beyond its candidates (default 6) |
| `--scope <part>`, `--modules <a,b>` | Part to analyse (`server` or `client`, default `server`) and optionally only some modules |
| `--coverage <x>`, `--unit-lines <n>`, `--concurrency <n>` | Weighted coverage target per unit of the tools interface (default 0.4), largest unit before a module is split (default 12,000 lines), reviewers at a time (default 6) |
| `--max-parallel-subagents <n>` | A cap below `--concurrency` on the sessions running at once (default none; tnil's `--max-parallel-subagents`) |
| `--no-review` | `analyze` without reviewers: the deterministic rule checks and the dossiers (`dossiers.md`) only |
| `--compact-at <n>`, `--keep-recent <n>` | Compact a session's context with Jev once it passes n tokens (default 0, off), keeping the newest n tokens (default 12,000) |
| `--write` | `rules`: also store the registry as `analysis/rules/<repo>.yml` (or the `--registry` / `.tnil/registry.yml` file that `analyze` reads) |
| `--model <provider/id>`, `--thinking <level>` | Model (default `openrouter-env/openai/gpt-6-luna`; `claude-code/<model>` runs on the Claude Agent SDK) and thinking level (default `high` for `rules`, `medium` for reviewers) |
| `--budget-usd <n>`, `--budget-tokens <n>` | Stop when the run's LLM cost or tokens reach the cap (defaults 1 and 40,000,000; for `claude-code` the cost is the SDK's API-equivalent estimate) |
| `--out <dir>`, `--run-id <id>` | Output directory (default `out/<repo>/<run id>/`, git-ignored) |
| `--resume` | `rules`, `analyze`: continue the interrupted run in `--out` (see [Durable runs](#durable-runs)); refused (exit code 2) when the journal is of another commit, model, reviewer interface, scope, `--unit-lines` or dossier size (`--candidates`, `--pairs`, `--free-reads`) |
| `--run <dir>` (repeatable), `--goldens <dir>` | `eval`: runs to score and the golden directory (default `analysis/goldens/<repo>`) |
| `--phoenix <url>` | Phoenix collector (default `http://localhost:6006`) |

The console prints the Phoenix trace id; open Phoenix, project `arch-agent`, to see a run as one trace: the run span, the rule-deriver or the review phase with one agent span per reviewer, and every LLM and tool call under it.

## Durable runs

A run can be stopped anywhere (Ctrl-C, a crash, a killed process, the budget, a Claude plan limit) and continued with `--resume` without redoing finished work or spending the budget twice. Four layers, each with one owner:

| Layer | What is kept | Owner |
| --- | --- | --- |
| Stage | which stages finished, and their outputs | the pipeline's `progress.json` ([tnil](../tnil/README.md#durable-runs)) |
| Unit | each finished reviewer unit (and mapper group, assign job) and the stage's spend | the run journal, `journal.jsonl` (`src/journal.ts`) |
| Session | the conversation: model answers, tool results, compaction | the harness (`src/harness/`): pi-durable's SQLite store `sessions.sqlite` in the output directory, or Claude Code's persisted session |
| Tool call | each tool call's effect (evidence, reads, verdicts, findings, notes), once per call id | the run journal |

**The harness interface** (`src/harness/types.ts`): a harness opens a session under a stable key (`review:<unit>`, `rules`, `map:mapper:<group>`, ...) and sends prompts under stable ids; the same key reopens the same session after a restart, an answered prompt is never sent again, and an interrupted one continues. Its implementations:

- **pi-durable** (`src/harness/pi-durable.ts`, `@earendil-works/pi-durable` 1.9.1): commits every turn and tool call before it goes on, so a session continues from its last committed turn without asking the model again; a request the process died during is sent again once (and counted as lost, see below). tnil's tools are pi-durable tools (`replay: "safe"`), the spend comes from its generation hooks, the budget aborts the conversations, and compaction goes through `beforeCompact`.
- **Claude Agent SDK** (`src/harness/claude.ts`): Claude Code persists the session under the id the journal holds; a prompt the process died during continues on the resumed session (`resume`) with one continuation message that repeats the prompt, so it costs one more request than pi-durable.
- The tests' **fake harness** (`apps/tnil/tests/fixtures/fake-llm/fake-harness.mjs`) is the reference of the interface.

**The journal** appends one JSON line per event, before the next step starts (`appendFileSync`; a line a crash tore is skipped):

- `meta` (commit, model, interface, scope, unit and dossier size: a resume against another is refused), `resume` (each resume, with what it restored);
- `session`: a session key with the harness's id for it and what the stage needs to rebuild its state; `ask`: each prompt a stage gives a session (a reopened session gets them again, in order); `prompt`: a prompt sent or answered by its harness;
- `llm-start` and `llm`: each model request as it starts and as it ends, with its tokens and cost (both harnesses, compactions and Jev's filter calls too);
- `tool`: each tool call that ran, by its call id, with its arguments and result; `read`, `rejected`: coverage reads and refused writes;
- `unit`: each finished unit; `jev`: the filter's Jev answers; `pause`: a Claude plan limit.

**A resume** (`--resume` with the same `--out`) rebuilds the deterministic part (rule checks, dossiers), then replays the journal in order (`src/harness/common.ts`): the spend, the sessions, and every tool call run again on the run state, so evidence ids, reads, verdicts and findings end exactly where the interrupted run left them. Finished units are not reviewed again; a session that was interrupted continues in its harness; a tool call the harness delivers again gets its stored result instead of running twice. The console says what was restored, for example `resumed: 1 units, 1 sessions continued, 12 tool calls replayed, $0.4000 spent before`, and the pipeline trace gets a `run.resumed` event. The spend before counts against `--budget-usd`, so a resume continues the budget; a resume with a higher `--budget-usd` continues a stage the budget stopped. A request that started and never ended (the process died while it ran) is counted in `cost.json` as `lostRequests`: its cost never reached arch-agent. A run without `--resume` starts the journal and the session store over.
[arch-reference-agent](../arch-reference-agent/README.md) keeps the same journal and harness per run directory, and [tnil](../tnil/README.md#durable-runs) `check --resume` resumes both through the pipeline.

## Pipeline trace

With `PIPELINE_TRACE_FILE` set, a run also appends its steps to that JSONL event log (the [pipeline trace](../pipeline-replay/README.md#event-log); `src/pipeline-trace.ts`): the run, the deterministic phases (rule checks with every rule and up to 3,000 violations, unit plan, dossiers with their candidates, report), the review phase, and from `src/recorder.ts` (for both session backends) every agent session, model call (tokens and cost), tool call (with the file or candidate it is about) and every verdict and finding a reviewer records.
Each event of a span carries that span's OpenTelemetry span id, and the phases are Phoenix spans too. With `PIPELINE_TRACE_ID` and `PIPELINE_PARENT_SPAN_ID` (set by [`analyze.py --trace`](../pipeline/README.md)) the run's root span is a child of the pipeline's span, so Phoenix shows the whole pipeline as one trace. `PIPELINE_TRACE=0` turns the event log off; the Phoenix spans are written either way.

## .tnil configuration

The analysed checkout can carry a `.tnil/` directory: `<repo>/.tnil`, where `<repo>` is `--repo` or `repo.root` in `graph.json`. Pass another directory with `--config <dir>`, or skip it with `--no-config`.
It is shared with depgraph and the lint aggregator; the general reference (layout, precedence, `depgraph init`) is the [depgraph README](../depgraph/README.md).
arch-agent reads, through depgraph's `src/config.ts` (`findConfigDir`, `resolveFile`, `loadConfig`), so the three apps agree:

| File | Used as | Instead of |
| --- | --- | --- |
| `ignore.yml` | ignore file with the `agent` section | `analysis/ignore/<repo>.yml` |
| `registry.yml` | rule registry (`analyze`, `rules --write`) | `analysis/rules/<repo>.yml` |
| `modules.yml` | modules and layers | the modules file depgraph used, else `apps/depgraph/modules/<repo>.yml` |
| `config.yml`, `agent:` section | defaults of `--scope`, `--candidates`, `--pairs`, `--free-reads`, `--budget-usd` | the built-in defaults |

```yaml
# .tnil/config.yml (other sections belong to depgraph and the lint aggregator)
version: 1
agent: { scope: server, candidates: 6, pairs: 3, freeReads: 6, budgetUsd: 1 }
```

Precedence, per file and per option: an explicit flag (`--ignore`, `--registry`, `--scope`, ...) > `--config <dir>` > `<repo>/.tnil/` > today's default. Files are never merged.
`config.yml` is validated as a whole by depgraph's loader: an unknown key, a wrong type or `version` other than 1 stops the run with exit code 2 and `config error: <file>: <key path>: <message>`.
With a config directory, `run.json` gets a `config` entry. It records the directory, `config.yml`, the files taken from the directory, which options came from the config and which from a flag that beat it, and the `agent.*` keys that differ from the built-ins. The console prints the same in one line.
Without a `.tnil/` directory nothing changes.
`eval` reads no `.tnil/` directory unless `--config` names one, because it has no checkout to look in.

## Known limits

- Layers and modules come from depgraph's declared modules file; a repository without one has no layers, and rules then select by path globs and annotations only.
- Dependencies are depgraph's: static imports, Angular templates and matched HTTP calls; dependency injection by type and reflection are not seen. An import used only in Javadoc counts as a dependency, which ArchUnit (bytecode) does not count.
- Annotations are read from the lines above a Java file's first type declaration, Angular decorators anywhere in the file, decorators above a Python file's first top-level class and annotations above a Dart file's first class, mixin or enum (for example `injectable`, `LazySingleton`, `freezed`); meta-annotations are not resolved.
- Modules and layers come from the modules file depgraph used (`graph.json` `modules.file`, else `apps/depgraph/modules/<repo>.yml`); `--scope` takes any entry name of that file. In a layer-first layout (Clean architecture with `domain/`, `infrastructure/`, `presentation/` at the top) the modules are the layers and the "layers" below them are feature folders, so the rubric's layer rules are written with `modules` selectors.
- Golden sets are made and checked by models, not by the repository's maintainers.
- The dossier interface needs `signals.json` in the depgraph output (written by every build since 2026-11-28) and declared modules with layers; a repository without a modules file gets no fat-controller candidates. It was measured on three modules of one repository; the default of 6 candidates per unit was chosen on those modules (6, 8 and 10 point at the same 16 of 19 golden items before any model call, 4 at 13).
- A finding in a file that is a candidate of another unit is not linked to that candidate; it is recorded as outside the candidates (`pointed_by: signal`).
- The module root in a dossier's first line is the first eight path segments of the unit's files, which for Artemis is the parent of all modules.
- Cost is pi's catalog price for the model (for `openrouter-env`: OpenRouter's listed prices; for `anthropic-env`: Anthropic's list prices), not the provider's bill; for `claude-code` it is the Claude Agent SDK's API-equivalent estimate.
- The Claude backend was tested with a fake SDK (`tests/claude.test.ts`), not against a live Claude login: the exact rate-limit events when a plan runs out, and whether separate weekly Opus or Sonnet limits apply, are unverified.
