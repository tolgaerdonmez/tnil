# tnil

**tnil tells you what to fix first in a large codebase.**
One command, `tnil check`, analyses a git checkout and prints a short ranked list of problems, each with the file and line, why it ranks and what to do.
Every finding opens on its place in the dependency graph and on the lines of code behind it.
With `--no-llm` the run is deterministic: no LLM, no key, no network, and two runs on the same commit print identical bytes. Without it, LLM reviewers add their findings when their prerequisites are there ([LLM stages](apps/tnil/README.md)).

![The tnil graph view: Fix first item 1 selected, its file highlighted in the module graph, the lines of code and what to do on the right](docs/images/fix-first-graph.jpg)

*Fix first in the graph view that tnil serves: the top finding, the file it sits in and the lines behind it (run on this repository).*

## What you get

- **Fix first:** one ranked list over every analysis (hotspots, rule violations, dependency cycles, change coupling, architecture drift and, when enabled, the AI reviewers' findings), each scored 0 to 1 within the repository, with the file, the line and one concrete action.
- **The dependency graph:** the modules and how they connect, coloured by priority, churn, findings or blast radius, so someone new sees the main parts of a codebase within minutes.
- **Architecture, current vs reference:** with `--reference`, a swarm of agents designs the architecture the code should have; the Reference page draws today's and the target architecture as two layered diagrams in the same units, with the gaps between them.
- **The animated replay:** every step of an analysis run, played back on the module graph: files lighting up as tools scan them, rule violations flashing, reviewers moving through the code, with the tokens, cost and time of each component.

![The pipeline replay of a full Artemis run: the module graph with reviewers at work, the Fix first list, and per-component counters and timelines](docs/images/replay-artemis.jpg)

*The replay of a full analysis of [Artemis](https://github.com/ls1intum/Artemis): 51,329 events, 24 minutes, $1.61 of LLM calls.*

## Quickstart

Needs Node.js with npm and Python 3.9 or newer.

```sh
git clone https://github.com/tolgaerdonmez/hackatum26.git && cd hackatum26
(cd apps/depgraph && npm ci)              # the engine
(cd apps/arch-agent && npm ci)            # optional: rule checks and the AI reviewers
(cd apps/tnil && npm ci && npm link)      # puts tnil on PATH
tnil check path/to/repo                   # the top finding, then the graph view until Ctrl-C
```

Output on this repository (`tnil check . --top 3 --no-preview`):

```text
hackatum26 @ 77e2adf4 · 253 files, 38,775 lines of code · 6 modules, no dependency cycle between them
33 findings score 0.50 or more (100 ranked). Fix first:

1. lenses.js                                                             hotspot · score 0.98
   Why:    19 changes in 12 months, lines of code 1083; impact: 0 files depend on it
   Do:     Split lenses.js: move one responsibility into its own class or module. It changed 19 times in 12 months.
   Where:  apps/depgraph/src/viewer/assets/lenses.js:435
...
```

More of `tnil`:

```sh
tnil check path/to/repo --top 5           # the top five
tnil check --json --no-preview            # machine-readable, returns at once
tnil check --lint                         # add the linters of the detected languages
tnil check --reference                    # add the reference architecture to the AI reviewers (on by default; need OPENROUTER_API_KEY)
tnil check --ai-provider claude-code      # run the AI stages on this machine's Claude Code login instead
tnil check --no-llm                       # static analysis only: no LLM, no key, no network
tnil agent-skill --install                # teach a coding agent to use tnil
```

To watch the replay of the recorded Artemis run, without running anything else:

```sh
(cd apps/pipeline-replay && npm ci && npm run replay) && open apps/pipeline-replay/traces/artemis-full/replay/index.html
```

Every option, exit code and configuration file is in the [tnil README](apps/tnil/README.md).

## How it works

Deterministic analysis produces the evidence; AI is used only where it cannot do the job: arch-agent's reviewers run by default when a model key and a rule registry are there, and `--no-llm` leaves them out.

```mermaid
flowchart LR
  R["git checkout"] --> P["profile<br/>languages, ignore file"]
  P --> L["lint aggregator<br/>(--lint)"]
  P --> D["depgraph<br/>graph, metrics, rules, history"]
  L --> D
  D --> A["arch-agent<br/>rule checks; reviewers"]
  A --> X["arch-reference-agent<br/>(--reference)"]
  A --> F["depgraph Fix first<br/>one ranked list"]
  X --> F
  F --> T["tnil report<br/>and graph view"]
  F -. trace .-> Y["pipeline replay"]
```

| Step | Component | What it does |
| --- | --- | --- |
| 1 | [pipeline](apps/pipeline/README.md) | Runs everything below with one command: detects the languages, picks the linters and the repository's configuration, and lists what it did not analyse |
| 2 | [lint aggregator](apps/lint-aggregator/README.md) | Runs existing linters (ESLint, PMD, Checkstyle, ruff, lizard and more) and merges their findings into one file (`--lint`) |
| 3 | [depgraph](apps/depgraph/README.md) | Builds the file-level dependency graph, feature groups, architecture metrics, git history (churn, hotspots, change coupling), declared rules and drift, ranks **Fix first** and writes the offline graph viewer |
| 4 | [arch-agent](apps/arch-agent/README.md) | Checks the repository's architecture rules deterministically; unless `--no-llm`, reviewers start from a dossier of depgraph's signals and confirm or reject each candidate with the lines that show it |
| 5 | [arch-reference-agent](apps/arch-reference-agent/README.md) | With `--reference`: a swarm reads the code module by module, designs the reference architecture, and merges its gaps with arch-agent's findings into Fix first |
| 6 | [tnil](apps/tnil/README.md) | The command: runs the pipeline, prints the head of Fix first and serves the graph view |
| – | [pipeline replay](apps/pipeline-replay/README.md) | Traces every step of a run into one event log and replays it as an animation |

## Results

All numbers come from the component READMEs and research pages linked here; most are single runs.

**Artemis golden set.** 19 architecture problems in three Artemis modules (quiz, lecture, plagiarism), written by one model and checked by a second ([golden sets](analysis/goldens/README.md)).
arch-agent with the dossier found all 19 in each of three runs, its reviewers alone 79 to 84%, at $0.08 to $0.09 per run ([arch-agent](apps/arch-agent/README.md)).
The signals were designed after reading this set, so the recall is optimistic.

**Documented architectures.** The reference architecture swarm, scored against architectures their developers documented ([arch-reference-agent](apps/arch-reference-agent/README.md), one run each, 2026-11-29):

| Repository | Component recall | Component F1 | Edge F1 | Layer direction | Cost |
| --- | ---: | ---: | ---: | ---: | ---: |
| TEAMMATES (ArDoCo) | 1.00 | 0.95 | 0.75 | 1.00 | $0.26 |
| Spring Framework (ArchEval) | 1.00 | 0.71 | – | 0.92 | $0.27 |
| ZooKeeper (ArchEval) | 1.00 | 0.24 | – | – | $0.24 |

**Cost per run.**

| Run | LLM cost | Time |
| --- | ---: | ---: |
| `tnil check --no-llm` | $0 | – |
| arch-agent reviewers on three Artemis modules | $0.08 to $0.09 | about 2 min |
| Reference swarm on the Artemis server | $0.37 | 10 min |
| Full Artemis server run: linters, graph, 68 reviewer units and the reference swarm ([the replay above](apps/pipeline-replay/README.md)) | $1.61 | 24 min |

**Robustness.** The run without an LLM is deterministic: `tnil check --no-llm --json` prints identical bytes on two runs of the same commit, and the end-to-end test checks it ([tnil](apps/tnil/README.md)).

## Repository layout

| Path | What |
| --- | --- |
| [apps/](apps/tnil/README.md) | tnil and the components it runs, one folder each with its own README |
| [analysis/](analysis/goldens/README.md) | Per-repository configuration: [ignore files](analysis/ignore/README.md), [rule registries](analysis/rules/README.md) and [golden sets](analysis/goldens/README.md) |
| [docs/](docs/README.md) | Product documentation: architecture decisions, glossary |
| [hackathon/](hackathon/README.md) | How tnil came to be: the challenge brief, research, meeting and working notes, presentations, OpenSpec changes |
| [REFERENCE.md](REFERENCE.md) | The repositories we analysed (Artemis, webpack, Godot) and how to set up local clones |
| [AGENTS.md](AGENTS.md) | Instructions for AI coding agents working in this repository; most tools read it on their own |

## Built at HackaTUM 2026

tnil was built at HackaTUM 2026 for the CHECK24 challenge: judge the code quality of three large repositories ([Artemis](https://github.com/ls1intum/Artemis) and two of our choice, [webpack](https://github.com/webpack/webpack) and [Godot](https://github.com/godotengine/godot)) and deliver an interactive visualization and a quality report for each.
The judges asked for actionability, traceability, understandability, robustness and efficiency; the [challenge brief](hackathon/project/check24-challenge.md) has the details, and the [Devpost page](https://devpost.com/software/tnil) the submission.

Team:

- Dylan Cetin ([dylancetin](https://github.com/dylancetin))
- Tolga Erdönmez ([tolgaerdonmez](https://github.com/tolgaerdonmez))
- Francisco Javier Hernández Fernández ([fhernandez04](https://github.com/fhernandez04))
