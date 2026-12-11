# Replay fixtures

Real `tnil check` runs, recorded once, so the replay tests (`tests/replay-e2e.test.ts`) can run the whole CLI again with no model call and no spend.

| Path | Holds |
| --- | --- |
| `cylinder/` | Two crates of cylinder's open-source preparation (MIT OR Apache-2.0), the repository the runs analysed, with tnil's `.tnil/` configuration for it |
| `recordings/<provider>.jsonl` | One line per model answer of the recorded run: the review unit, the answer's turn in its session, its text, its tool calls, its token usage and how it ended |
| `recordings/expected-<provider>.json` | What the recorded run produced: its verdicts, findings and journaled tool calls in order |
| `recordings/meta.json` | The fixture's commit and, per provider, the model, budget and parallelism of the recorded run, which the replay repeats |
| `record.mjs`, `record-hooks.mjs`, `record-claude-sdk.mjs` | The recorder |

Only normalized answers are recorded: no request headers, keys, prompts or tool results.
A replay answers each request with the recorded answer for the same unit and turn (`tests/fixtures/fake-llm/replay.mjs`); OpenRouter requests go to a fake server in the test, and the Claude Agent SDK is replaced by the fake SDK (`tests/fixtures/fake-llm/fake-claude-sdk.mjs`).
A request with no recorded answer is logged as a divergence and fails the test.

## Recording a run again

The test rebuilds `cylinder/` as a git repository with one commit at a fixed time, so the commit in `meta.json` is the one a recording must be made on; change a file in `cylinder/` and update that commit.
Build the repository the same way, then run `tnil check` with the recorder loaded and the arguments the test uses (`--name cylinder --json --no-preview --top all --min-score 0` plus the model, `--budget-usd` and `--max-parallel-subagents 1` you put in `meta.json`):

```sh
TNIL_RECORD=<recording directory> NODE_OPTIONS="--import <this directory>/record.mjs" \
  node apps/tnil/bin/tnil.mjs check <repository> --name cylinder --json --no-preview --top all --min-score 0 \
  --out <work directory> --model openrouter-env/openai/gpt-6-luna --budget-usd 1 --max-parallel-subagents 1
```

Copy `<recording directory>/<provider>.jsonl` into `recordings/` and write `expected-<provider>.json` from the run's `pipeline/agent/verdicts.json`, `findings.json` and `journal.jsonl`, in the shape `outputs()` in the test reads.
Use a temporary OpenRouter key with a small limit and delete it afterwards.
Before committing, scan the fixtures for anything about the machine or account (gitleaks, and a search for home paths, user and host names).

## Recorded runs

| Provider | Model | Date | Answers | Findings |
| --- | --- | --- | --- | --- |
| OpenRouter | `openrouter-env/openai/gpt-6-luna` | 2026-12-11 | 9 | 1 |
| Claude Code | `claude-code/claude-haiku-5-5` | 2026-12-11 | 10 | 2 |
