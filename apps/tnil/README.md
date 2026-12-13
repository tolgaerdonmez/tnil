# One command over the analysis tools (`tnil`)

`tnil check` analyses a git checkout and prints what to fix first, with the file and line, then serves the graph view so each finding opens on its place in the dependency graph.
It runs the team's [one-command analysis](../pipeline/README.md) (`apps/pipeline/analyze.py`) as a child process and prints the head of depgraph's "Fix first" list, which already ranks the findings of all the tools with a 0 to 1 score per item.
The pipeline picks the configuration files and an ignore file for the repository, builds the graph with [depgraph](../depgraph/README.md) and runs [arch-agent](../arch-agent/README.md)'s deterministic rule checks when the repository has a rule registry.
The LLM stages run by default: arch-agent's reviewers on GPT-6 Luna through OpenRouter, or on Claude through the Claude Agent SDK with `--ai-provider claude-code` or on Anthropic's API with `--ai-provider anthropic` (see [LLM stages](#llm-stages)); `--no-llm` leaves them out, and then the run uses no LLM, no key and no network.
`--lint` adds the linters of the detected languages ([lint aggregator](../lint-aggregator/README.md)), and `--reference` adds the [arch-reference-agent](../arch-reference-agent/README.md) swarm, whose ranked fixes then make up Fix first's agent findings.
`tnil agent-skill` prints or installs a `SKILL.md` that teaches a coding agent to use `tnil`.
Designed in the working note [tnil-cli-spec.md](../../hackathon/notes/tnil-cli-spec.md).

## Install

Needs Node.js 20.11 or newer with npm and Python 3.9 or newer (`python3`, or the interpreter in `TNIL_PYTHON`), which runs the pipeline.

From a release: every push to `main` publishes one with the package `tnil.tgz` (workflow [release.yml](../../.github/workflows/release.yml), packed by [pack.mjs](../../.github/release/pack.mjs)), and its notes carry the install command.

```sh
# while the repository is private, download with your GitHub login
gh release download --repo tolgaerdonmez/hackatum26 --pattern tnil.tgz --dir /tmp --clobber && npm install -g /tmp/tnil.tgz
# once it is public
npm install -g https://github.com/tolgaerdonmez/hackatum26/releases/latest/download/tnil.tgz
```

The package holds the tools tnil runs in the repository's layout; its postinstall runs `npm ci` for depgraph, arch-agent and arch-reference-agent from their lockfiles, so npm must be allowed to run install scripts.

From a checkout:

```sh
cd apps/depgraph && npm ci          # the engine the pipeline calls
cd ../arch-agent && npm ci          # optional: rule checks for repositories with a rule registry, and the LLM stages
cd ../tnil && npm ci && npm link    # puts tnil on PATH
```

`npm link` creates `<npm prefix>/bin/tnil`, a symlink to [bin/tnil.mjs](bin/tnil.mjs), which loads the TypeScript sources through tsx; there is no build step.
Without linking, run it as `npm run tnil -- <command>` in `apps/tnil`.
`--lint` additionally needs Python with SSL and the programs of the linters (see the [pipeline's language table](../pipeline/README.md)).
The LLM stages need `npm ci` in `apps/arch-agent`, a rule registry (`analysis/rules/<name>.yml` or `registry.yml` in the `.tnil` directory) and, for the default provider, `OPENROUTER_API_KEY`; without one of these they are skipped with a warning (an error when the run asked for them explicitly).
`--reference` also needs `npm ci` in `apps/arch-reference-agent` and the Jev access of its filter phase (`TYPESAFE_API_KEY`).

## Usage

```sh
tnil check                         # the current checkout: the top finding, then the graph view until Ctrl-C
tnil check path/to/repo --top 5    # the top five
tnil check --json --no-preview     # machine-readable, returns at once
tnil check src/server              # the whole checkout, findings inside src/server only
tnil check --config ~/cfg/shop     # use that .tnil directory instead of <checkout>/.tnil
tnil check --no-llm                # static analysis only: no LLM, no key, no network
tnil check --ai-provider claude-code --reference   # the LLM stages on this machine's Claude Code login
tnil check --resume                # continue the run that was interrupted or crashed (same options)
tnil agent-skill --install         # writes .agents/skills/tnil/SKILL.md
tnil help check                    # every option
```

| Command | Meaning |
| --- | --- |
| `check [directory]` | Analyse the git checkout holding the directory (default `.`) and print what to fix first |
| `agent-skill` | Print the skill text, or install it with `--install [--dir <path>] [--target agents\|claude\|both] [--force]` |
| `help [command]` | Usage of tnil or of a command; `-h`/`--help` after a command does the same |
| `-V`, `--version` | Version from `package.json` |

Options of `check`:

| Option | Default | Meaning |
| --- | --- | --- |
| `-n, --top <n>` | `1` | Recommendations to print: a positive integer or `all` |
| `--min-score <x>` | `0.5` | Leave out findings scoring below `x` (0 to 1) |
| `--no-preview` | off | Start no server and write no viewer; print and exit |
| `--preview` | off | Start the preview even when stdout is not a terminal or `CI` is set |
| `--port <n>` | `7317` | Preview port; `0` takes any free port. The default falls back to a free port when taken; an explicit port that is taken is an error |
| `--host <addr>` | `127.0.0.1` | Address the preview binds to |
| `--json` | off | Print the report as JSON; implies `--no-preview` unless `--preview` is given |
| `--lint` | off | Run the linters of the detected languages and feed their findings into the ranking |
| `--lint-findings <file>` | none | Use an existing lint `findings.json` instead of running the aggregator |
| `--no-llm` | LLM stages on | Leave out the LLM stages (arch-agent's reviewers and the swarm) |
| `--reference`, `--no-reference` | off | Run the arch-reference-agent swarm after the review; its ranked list (the reviewers' findings merged with the gaps to the reference architecture) feeds Fix first |
| `--ai-provider <p>` | `openrouter` | `openrouter` (pi, GPT-6 Luna through OpenRouter), `claude-code` (the Claude Agent SDK with this machine's Claude Code login) or `anthropic` (pi on Anthropic's API with `ANTHROPIC_API_KEY`); see [LLM stages](#llm-stages) |
| `--model <provider/id>` | the provider's | Model of every LLM role, e.g. `openrouter-env/openai/gpt-6-luna`, `claude-code/claude-sonnet-5-5` or `anthropic-env/claude-sonnet-5-5` |
| `--role-model <role>=<provider/id>` | the provider's | Model of one role (repeatable): `reviewer`, `orchestrator`, `mapper`, `reducer`, `assigner`, `finder`, `synthesizer` |
| `--budget-usd <n>` | `1` (`claude-code`, `anthropic`: `10`) | Cost cap of each LLM stage (the review and the swarm each get it); for `claude-code` an API-equivalent estimate |
| `--max-parallel-subagents <n>` | each stage's own | At most n LLM sessions of a stage at once (the review's default is 6 reviewers, the swarm's 15 mappers and 4 assigners) |
| `--scope <part>` | `server` | Part of the modules file the LLM stages review |
| `--history-months <n>` | `12` | Git history window; `0` turns history off |
| `--name <name>` | from the `origin` remote | Name used to find the repository's configuration files |
| `--config <dir>` | `<checkout>/.tnil` when it exists | [`.tnil` configuration directory](../depgraph/README.md) for every tool; its files win over the ones chosen by `--name` (see below) |
| `--no-config` | off | Use no `.tnil` directory, only the files chosen by `--name` |
| `--out <dir>` | `${XDG_CACHE_HOME:-~/.cache}/tnil/<name>-<hash>` | Working directory for the analysis files; tnil never writes into the analysed checkout |
| `--resume` | off | Continue the interrupted or crashed run in the working directory, with the same options; see [Durable runs](#durable-runs) |
| `-v, --verbose` | off | Forward the output of the tools to stderr |
| `-q, --quiet` | off | No progress lines on stderr |
| `--no-color` | colour on a terminal | Plain text; `NO_COLOR` and a non-terminal stdout do the same |

**Preview.** `--preview` forces it on; `--no-preview` and `--json` turn it off; it is off when `CI` is set to anything other than an empty string, `0` or `false`; otherwise it runs exactly when stdout is a terminal.
So a pipe, a redirect, a git hook or a coding agent's shell gets a report that returns, never a blocking server; `check` says on stderr why the preview is off.
The preview serves only the viewer's HTML, JavaScript and CSS (on `127.0.0.1` unless `--host` says otherwise), without the "Full report" page, and stops on Ctrl-C (exit code 0).

**Configuration.** One `.tnil` directory applies to every tool of the run: `--config <dir>`, else `<checkout>/.tnil` when it exists, none with `--no-config`.
Its `config.yml` sets the knobs of the lint aggregator, depgraph and arch-agent and how tnil runs its LLM stages (`llm:`, below), and per kind its `ignore.yml`, `modules.yml`, `rules.yml`, `features.yml` and `registry.yml` win over this repository's file chosen by name (`analysis/ignore/<name>.yml`, `apps/depgraph/{modules,rules,features}/<name>.yml`, `analysis/rules/<name>.yml`); so the LLM stages also work with a `registry.yml` in the directory.
The group loader does not run. The [pipeline README](../pipeline/README.md) has the table; `coverage.md` in the working directory lists the files a run used.

### LLM stages

How tnil runs its LLM stages comes from, key by key, the first of: a flag of `tnil check`, the `llm:` section of the repository's `.tnil/config.yml`, the `llm:` section of your own `${XDG_CONFIG_HOME:-~/.config}/tnil/config.yml` (only `version` and `llm:` there), the built-in default. The one exception is `budgetUsd`, which is your money: yours wins over the repository's.
An unknown key or a wrong type in either file is an error (exit 2).

```yaml
llm:
  enabled: true                 # false: like --no-llm
  reference: false              # true: like --reference
  provider: openrouter          # or claude-code, anthropic (--ai-provider)
  model: openrouter-env/openai/gpt-6-luna   # every role (--model)
  models:                       # one role (--role-model); reviewer, orchestrator, mapper, reducer, assigner, finder, synthesizer
    synthesizer: openrouter-env/openai/gpt-6-sol
  budgetUsd: 1                  # per LLM stage (--budget-usd)
  maxParallelSubagents: 4       # (--max-parallel-subagents)
```

A model belongs to the provider its id names: `openrouter-env/...` is openrouter, `claude-code/...` is claude-code, `anthropic-env/...` is anthropic, and any other id (`google/...`) is its own provider, run on pi with your credential for it and reported under its name (pi's own `openrouter/...` as `pi-openrouter`; pi's own `anthropic/...` is `pi-anthropic` and never runs, see below); a configured model of another provider than the one in use is left out with a note, while a `--model` or `--role-model` flag of another provider is a usage error (exit 2).
`--reference`, `--ai-provider`, `--model` and `--role-model` turn the LLM stages on even where a file says `enabled: false`.
A file's `budgetUsd` counts only when the run uses the provider that file selects (a file that selects none takes the one below it: your config, then the default); otherwise, for example with `--ai-provider` or an unconfirmed claude-code, the provider's default budget applies unless a flag or another file sets one for it.
When neither a flag nor your config sets the budget and the repository's file asks for more than the provider's default per stage ($1; claude-code and anthropic $10), tnil asks once per repository on the terminal and remembers a yes; with no terminal, or after a no, the default applies. The repository's choice of model stays.
The progress output names the provider, the models and the budget in use, and the JSON report's `options.aiProvider` says which provider ran (`null` when no LLM stage ran).

| Provider | Models | Budget per stage | Needs |
| --- | --- | --- | --- |
| `openrouter` (default) | every role `openrouter-env/openai/gpt-6-luna` | $1 | `OPENROUTER_API_KEY` |
| `claude-code` | reviewers, mappers, finder, orchestrator, assigners `claude-haiku-5-5`; reducer `claude-sonnet-5-5`; synthesizer `claude-opus-5-5` | $10, an API-equivalent estimate | a Claude Code login on this machine (`claude auth login`) |
| `anthropic` | the same roles on `anthropic-env/claude-haiku-5-5`, `anthropic-env/claude-sonnet-5-5` and `anthropic-env/claude-opus-5-5` | $10, at Anthropic's API prices | `ANTHROPIC_API_KEY`, an API key of a Claude Console organization |

**OpenRouter.** OpenRouter reserves each request's worst-case cost (its input plus the 128k output tokens it may return) from the key's in-flight budget. A `402 in_flight_budget_exhausted` is retried after its `Retry-After`, and before the run tnil reads the key's remaining limit: it warns when the stage budget is above it and lowers the number of parallel sessions so that their worst-case holds fit in half of it ([arch-agent](../arch-agent/README.md#openrouter-default)).

**claude-code.** The stages run on the Claude Agent SDK with the Claude Code login of this machine; tnil never reads or stores a Claude credential.
If you are signed in with a Claude plan, the run draws from your plan's usage limits; this is meant for your own use on your own machine.
If you run tnil for other people, as a service or in shared CI, use the `anthropic` provider (an Anthropic API key) instead: Anthropic does not allow products to offer claude.ai login without its approval.
The sessions are isolated from your Claude Code setup (no built-in tools, settings files, CLAUDE.md or memory; only tnil's own tools), model ids are full (`claude-haiku-5-5`, never an alias or Fable) and no fallback model is set.
Cost is the SDK's API-equivalent estimate: on a plan it weighs usage rather than bills it, and the stage budget caps it like a bill.
When the next calls would bill paid extra usage (usage credits), tnil pauses every Claude session and asks on the terminal whether to continue; with no terminal the answer is no, and the run ends with a partial report, as after a budget stop. A plan limit reached with no extra usage stops the run the same way, without waiting for the reset.

**anthropic.** The stages run on pi, like the default, and call Anthropic's API (Messages) with `ANTHROPIC_API_KEY` from the environment: an API key of a [Claude Console](https://console.anthropic.com) organization. tnil reads it at request time and never writes it; it never uses a Claude login or pi's stored credentials. pi's own `anthropic` provider is left out, since its login is a Claude subscription's OAuth, which pi sends as Claude Code. For the same reason a Claude subscription OAuth token (`sk-ant-oat...`) in `ANTHROPIC_API_KEY` is refused before any request (exit 2).
The requests bill the key's organization at Anthropic's API prices, which are also the prices tnil counts against the budget (from pi's catalog of Anthropic's models), so `cost.json` is close to the bill rather than an estimate. They do not use a Claude plan's usage limits.
Anthropic's [support page](https://support.claude.com/en/articles/15036540) (update of 2026-10-07) says that Claude Max, Ultra and Team plans now include monthly API credits, which cover Claude Agent SDK and `claude -p` usage with an API key from the plan's linked Claude Console organization. tnil's calls are ordinary API calls with such a key; how much of them the credit covers is up to Anthropic's billing and shown on the Console's billing page, which tnil does not read.
How it differs from claude-code: claude-code runs the Claude Agent SDK on this machine's Claude Code login and draws from the plan's usage limits (5-hour and weekly), with a pause before paid extra usage; anthropic runs pi on an API key and spends API money (or credit), with a stage budget in real dollars and no plan limits. Every pi extension of tnil runs unchanged on it, and its sessions are pi-durable's, so `--resume` works as for the default.
Rate limits (429) and overloaded responses are retried by pi. `ANTHROPIC_BASE_URL` sends the requests to an Anthropic-compatible endpoint (a proxy or gateway) instead of Anthropic's API; there `ANTHROPIC_AUTH_TOKEN` works as the key too.

**A repository's `.tnil` and your credentials.** A repository's file alone must not put a run on your Claude plan or send its code out on another credential of yours: when only the repository's `llm:` selects claude-code or anthropic, or names a model that is not `openrouter-env/...`, tnil asks once per repository and provider on the terminal and remembers a yes (in `${XDG_CONFIG_HOME:-~/.config}/tnil/trusted-repositories.json`). With no terminal, or after a no, the run leaves out those choices and the budget written for them, and uses the rest of the repository's `llm:`, else yours, else GPT-6 Luna. No question is asked when your own config or a flag selects that provider too, be it as the provider, the model or one role's model (`llm.models.<role>`, `--role-model`).

### Durable runs

A run can be stopped anywhere, by Ctrl-C, a crash, a killed process, the budget or a Claude plan limit, and continued with `tnil check --resume` and the same options. A resume does not redo finished work and does not spend the budget twice. Everything it needs is in the working directory (`--out`):

- `pipeline/progress.json`: the run id, commit, options, the hashes of the configuration files and the status of each stage (`started`, `done`, `partial` when the budget or a plan limit stopped it), rewritten after every stage;
- each LLM stage's `journal.jsonl` (`pipeline/agent/`, `pipeline/reference/`): every model request as it starts and ends (tokens and cost), every tool call with its effect, every session and every finished unit;
- each stage's agent sessions, on a durable harness: pi-durable's `sessions.sqlite` next to the journal, or Claude Code's own persisted sessions (titled `tnil · <stage> · <unit> · <run>`, tagged `tnil`, under `<repo>/.tnil/`; tnil never deletes them).

A resume keeps the finished stages and units, continues an interrupted agent session where it stopped (pi-durable without asking the model again, Claude with one continuation message), and rebuilds the stage's state by replaying the journaled tool calls, so the report is the one an uninterrupted run would have written. The spend before the interruption counts against each stage's budget. A higher `--budget-usd` is allowed on a resume and continues a stage the budget stopped. A run that stopped partial prints the same `--resume` hint as one that was interrupted. A request in flight when the process died is sent again at most once and counted as lost (`lostRequests` in the stage's `cost.json`). The layers, the harness interface and the journal are described in arch-agent's [Durable runs](../arch-agent/README.md#durable-runs).

A resume is refused (exit code 2) when the working directory has no unfinished run, its pipeline still runs, the checkout moved to another commit, a configuration file changed, or the options differ in what the analysis runs (the models and provider, `--lint`, `--scope`, `--history-months`, `--config`, ...). The budget and the output options (`--top`, `--min-score`, `--json`, the preview, `--verbose`) may differ. Without `--resume`, a run replaces the working directory's results and sessions.

**pi.** The pi path runs on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) (pinned to 1.9.1, an experimental API, upgraded by hand after checking), with pi-ai from arch-agent's own dependencies, never a pi binary or pi settings from the machine. pi-durable cannot load pi coding-agent extensions ([earendil-works/pi#10386](https://github.com/earendil-works/pi/issues/10386)), so tnil's tools, cost recorder and Jev compaction are adapted onto its tools and hooks.

**Score.** A finding's score is depgraph's `activity x badness`, two percentiles within the repository, unchanged; the rank is its position in depgraph's Fix-first list, the same number the viewer's `#lens=arch&fix=<rank>` link opens.
0.5 needs both percentiles at about 0.71, roughly the top 30% of the repository on both axes.
The formulas per kind are in the [depgraph README](../depgraph/README.md).

**Output streams.** stdout carries only the result (report, skill text, usage, version); progress, warnings, errors and the preview URL go to stderr.
The JSON report has no timestamps, timings or temporary paths, so two runs on the same commit print identical bytes.

| Exit code | Meaning |
| --- | --- |
| 0 | The analysis ran, also when no finding reaches the threshold and after Ctrl-C ended the preview |
| 1 | The analysis or the preview failed: a tool crashed or is not installed, an explicit port is taken, LLM stages asked for explicitly could not run |
| 2 | Usage error: unknown command or option, invalid value, conflicting options (`--reference` with `--no-llm`, a model of another provider than `--ai-provider`), directory not found or not in a git checkout, a bad `.tnil` or user config, LLM stages asked for explicitly without a registry or key, a `--resume` that is refused (see [Durable runs](#durable-runs)) |
| 130 | Interrupted with Ctrl-C while the analysis was running (143 for SIGTERM) |

`check` never fails because of findings: the score is relative to the repository, so every repository of some size has findings above 0.5.

## How it works

```text
tnil check ─> src/cli.ts (dispatch, help, version)
           ─> src/commands/check.ts (options, preview decision, signals, exit codes)
                ├─ runAnalysis   src/analysis/pipeline.ts   apps/pipeline/analyze.py: profile ─> lint (--lint) ─> depgraph
                │                                           ─> arch-agent (rule checks; reviewers unless --no-llm)
                │                                           ─> arch-reference-agent (--reference) ─> depgraph again
                ├─ select        src/analysis/recommend.ts  FixItem ─> Recommendation, ids, actions, threshold, scope
                ├─ startPreview  src/preview.ts             static node:http server over depgraph's viewer
                └─ buildReport, renderText / renderJson     src/analysis/render.ts
```

- `src/analysis/settings.ts` resolves the LLM settings (flags, the repository's and the user's `llm:`, defaults) and keeps the per-repository confirmations (see [LLM stages](#llm-stages)); `runAnalysis` passes each role's model, the budget and the cap to the pipeline, and answers the stages' question about paid extra usage (a file in `<--out>/ask/`) on the terminal.
- `src/contract.ts` holds the shared types (`Analysis`, `Recommendation`, `CheckReport`, `Io`) and `TnilError`, an error carrying its exit code.
- tnil maps its options onto the pipeline's (`pipelineArgs`) and reads its `manifest.json` (stages, gaps, output paths); the pipeline writes into `<--out>/pipeline/`, and `coverage.md` there lists everything the run did not analyse.
- `check` gets its collaborators through `CheckDeps`; only `src/cli.ts` imports the analysis and preview modules, lazily, so `help` and `--version` load none of them.
- Order with a preview: analysis, then the server binds, then the report is printed (it carries the graph URLs), then one stderr line with the URL of the first printed finding.
- During the analysis Ctrl-C aborts the pipeline and the tool it is running (the pipeline runs in its own process group) through an `AbortSignal`; while the preview serves it closes the server. A second Ctrl-C exits at once.
- `--resume` is passed to the pipeline, which checks the interrupted run in `<--out>/pipeline/progress.json` and passes it on to the LLM stage it was in (see [Durable runs](#durable-runs)); a refusal is a usage error.

## Tests

```sh
cd apps/tnil
npm run typecheck
npm test
```

Tests use `node:test`. `tests/settings.test.ts` covers the LLM settings (precedence, roles per provider, the per-repository confirmations); `tests/check.test.ts` drives `check` with fake `CheckDeps` (the preview decision for every flag, `CI` and terminal combination, option validation, ordering, signals); `tests/cli.test.ts` covers dispatch, help and version.
`tests/e2e.test.ts` spawns `bin/tnil.mjs` on a temporary git repository: two JSON runs must print identical bytes, and a `--preview --port 0` run must serve the page and exit 0 on SIGINT. It is skipped when `apps/depgraph/node_modules` is missing.
`tests/durable-e2e.test.ts` tests durability end to end, requirement by requirement (D1-D18): it runs `bin/tnil.mjs` with the LLM review, kills it at a chosen point (`TNIL_CRASH_AT=<event>:<n>`: `llm_start`, `llm_end`, `tool_start`, `tool_effect`, `tool_end`, `unit_done`, `stage_done`, which kill the pipeline's process group with SIGKILL), interrupts it with Ctrl-C, or stops it with the budget or a Claude plan limit. It then resumes the run and compares the result, the requests and the spend with an uninterrupted run. Every test runs on four harnesses with no real model (`tests/fixtures/fake-llm/`, loaded with `node --import`; one scripted reviewer, `scenario.mjs`, answers on all four): the fake harness in place of pi-durable, pi-durable with OpenRouter requests sent to a fake server in the test, pi-durable on the anthropic provider with Anthropic requests sent to a fake Messages server, and the Claude harness on a fake Claude Agent SDK that persists and resumes its sessions. It takes a few minutes and is skipped without `npm ci` in `apps/depgraph` and `apps/arch-agent`.
`tests/replay-e2e.test.ts` replays real runs: one `tnil check` with OpenRouter and one with Claude Code on two crates of cylinder, recorded once (`tests/fixtures/replay/`, see its [README](tests/fixtures/replay/README.md)). Each must replay exactly, with the same tool calls in the same order and the same findings, also when the replay is killed mid-session and resumed. It calls no model and spends nothing.
