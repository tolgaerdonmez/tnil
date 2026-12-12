---
name: tnil
description: Find the most important code-quality problem of this repository to fix first, with its file and line. Use when asked what to fix or refactor first, to judge the code quality or architecture of the repository, or to check a change with tnil.
---

# Fix first with tnil

`tnil check` analyses the repository's dependency graph and git history and ranks what to fix first. When the repository has a rule registry and a model key is set, it also runs LLM reviewers by default; `--no-llm` leaves them out (no key, no network).

## Run it

```sh
tnil check --json --no-preview            # the top finding
tnil check --json --no-preview --top 5    # the top five
```

Always pass `--no-preview`: without it `tnil check` keeps a preview server running and never returns.
If `tnil` is not on PATH, tell the user; do not install it yourself.

## Read the result

Each entry of `findings` has:

- `title`, `why`: what is wrong and the numbers behind it.
- `action`: what to do about it.
- `locations[]`: `path` (relative to `target.root`) and `line`. Start at `locations[0]`.
- `score`: 0 to 1. Findings below 0.5 are left out unless `--min-score` lowers the bar.
- `id`: stays the same between runs while the finding exists.

`findings` can be empty: then nothing scores at or above the bar; read `warnings` for the reason.

## Act on it

1. Take `findings[0]` only, unless the user asked for more.
2. Open `locations[0].path` at `line` and confirm the problem in the code before changing anything.
3. Make the smallest change that follows `action`. Do not fix unrelated findings on the way.
4. Run `tnil check --json --no-preview --top all --min-score 0` again: the finding's `id` should be gone or its `score` lower. Only tracked files are analysed, so `git add` new files first.
5. Report the finding, what you changed and the score before and after.

Exit codes: 0 analysis done (also with no findings), 1 analysis failed, 2 wrong usage.
A run that was interrupted or failed partway can be continued with the same command plus `--resume`: finished work and the money already spent are kept.
