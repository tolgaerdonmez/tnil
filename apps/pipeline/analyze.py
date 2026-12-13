"""Analyse a repository checkout with one command.

Detects the languages of the checkout, picks the linters for them and the repository's configuration files, then runs
the lint aggregator, depgraph and (when the repository has a rule registry) arch-agent's deterministic rule checks.
By default it uses no LLM; --review adds arch-agent's reviewers and --reference the arch-reference-agent swarm.
Everything that was not analysed is listed in ``coverage.md``. See README.md.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Dict, List, Optional, Tuple

APP = Path(__file__).resolve().parent
ROOT = APP.parents[1]
LINT = ROOT / "apps" / "lint-aggregator"
DEPGRAPH = ROOT / "apps" / "depgraph"
AGENT = ROOT / "apps" / "arch-agent"
REFERENCE = ROOT / "apps" / "arch-reference-agent"
REPLAY = ROOT / "apps" / "pipeline-replay"
sys.path.insert(0, str(LINT / "src"))

from lintagg import config as tnil_config  # noqa: E402
from lintagg import ignore as ignore_file  # noqa: E402
from lintagg import trace as pipeline_trace  # noqa: E402
from lintagg.backends import REGISTRY, get_backends  # noqa: E402
from lintagg.detect import detect, render  # noqa: E402
from lintagg.files import LANGUAGE_BY_EXT, discover_with_ignored, is_excluded  # noqa: E402
from lintagg.runner import describe_target  # noqa: E402

# Languages whose file dependencies depgraph resolves (apps/depgraph/src/imports/index.ts), by lintagg language id.
DEPENDENCY_LANGUAGES = frozenset({"java", "typescript", "javascript", "python", "dart", "c", "cpp"})
# Source files the pipeline does not fully analyse, reported so that nobody mistakes them for clean code: those depgraph
# reads for dependencies but no linter analyses, and those neither analyses.
UNLINTED_EXTENSIONS = {".mm": "Objective-C++", ".vue": "Vue", ".svelte": "Svelte", ".astro": "Astro"}
UNREAD_EXTENSIONS = {
    ".gd": "GDScript", ".glsl": "GLSL", ".hlsl": "HLSL", ".metal": "Metal", ".m": "Objective-C", ".lua": "Lua",
    ".zig": "Zig", ".ex": "Elixir", ".exs": "Elixir", ".clj": "Clojure", ".jl": "Julia", ".r": "R", ".hs": "Haskell",
    ".ml": "OCaml", ".fs": "F#", ".kts": "Kotlin script", ".groovy": "Groovy", ".pl": "Perl", ".asm": "Assembly",
    ".s": "Assembly",
}
# Ignore categories a generated profile does not apply: detect-ignores marks them for review, and they can hold product
# code (webpack's command line lives in bin/).
UNSAFE_CATEGORIES = frozenset({"tooling"})
# Marks an output directory as this tool's, so that a run never deletes folders somebody else made.
MARKER = ".pipeline-output"
# The run's progress (run id, what it runs on, the stages it finished), rewritten after every stage, so that --resume
# continues an interrupted run where it stopped.
PROGRESS = "progress.json"
# Arguments that may differ between a run and its resume: they change neither what is analysed nor how.
# A resume may raise the budget (a stage the budget stopped continues with more) and change what is printed.
RESUME_FREE = frozenset({"resume", "verbose", "no_viewer", "budget_usd"})
# Lines of an LLM stage that the user sees without --verbose: warnings, what the provider does to the run (OpenRouter's
# limits, the Claude login and its extra usage) and why a run stopped ("stopped: ..." or "<phase> stopped: ...").
NOTICE = re.compile(r"(warning|openrouter|claude): |([\w-]+ )?stopped: ")
# Program a backend needs on PATH when the repository has files of its language.
REQUIRED_PROGRAMS = {"eslint": ("npm",), "pmd": ("java",), "checkstyle": ("java",), "ruff": ("uvx",), "dart": ("dart",)}


class Trace:
    """The run's pipeline trace (apps/pipeline-replay/README.md, "Event log"), off unless --trace.

    The run is the root span (component pipeline), each stage a span below it; a stage's process gets
    PIPELINE_PARENT_SPAN_ID set to its span, so the lint aggregator's, depgraph's and arch-agent's own events hang below
    it in the same log, under one run id and one trace id.
    """

    def __init__(self, path: Optional[Path], project: str = "hackatum26-pipeline"):
        self.path = path
        self.run_id = "pipeline-" + time.strftime("%Y-%m-%dT%H-%M-%S", time.gmtime())
        self.trace_id = pipeline_trace.new_trace_id()
        self.project = project
        self.tracer = pipeline_trace.Tracer(str(path) if path else None, self.run_id, None, self.trace_id, component="pipeline")

    def stage(self, name: str, component: str, args: Optional[dict] = None):
        return self.tracer.span(name, "stage.run", target=component, target_kind="component", args=args)

    def child_env(self, span, base: Optional[dict] = None) -> dict:
        """The environment of a stage's process: the trace variables, or tracing switched off."""
        env = dict(base if base is not None else os.environ)
        if not self.tracer.enabled:
            env["PIPELINE_TRACE"] = "0"
            return env
        env.pop("PIPELINE_TRACE", None)
        env.update(PIPELINE_TRACE_FILE=str(self.path), PIPELINE_RUN_ID=self.run_id, PIPELINE_TRACE_ID=self.trace_id,
                   PIPELINE_PARENT_SPAN_ID=span.id, PHOENIX_PROJECT_NAME=self.project)
        return env


def finish_trace(trace: Trace, out: Path, phoenix: Optional[str]) -> None:
    """Checks the event log, exports its non-LLM spans to Phoenix and packs the replay page (apps/pipeline-replay)."""
    tsx = REPLAY / "node_modules" / ".bin" / "tsx"
    if not tsx.is_file():
        log("trace: %s written; for the replay page and the Phoenix export run npm ci in %s, then "
            "npm run pipeline -- finish --trace %s --graph %s" % (trace.path, REPLAY, trace.path, out / "graph"))
        return
    command = [str(tsx), "src/cli.ts", "finish", "--trace", str(trace.path), "--graph", str(out / "graph"),
               "--out", str(out / "replay"), "--project", trace.project] + (["--phoenix", phoenix] if phoenix else ["--no-phoenix"])
    result = subprocess.run(command, cwd=str(REPLAY), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
    for line in result.stdout.strip().splitlines():
        log(line)


class PipelineError(Exception):
    """A problem that stops the run; the message says what to do."""


class ResumeError(PipelineError):
    """--resume refused: no interrupted run, or not the same run (exit code 2)."""


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def slug_of(root: Path, name: Optional[str] = None) -> str:
    """The repository's identity: lower-cased name of its origin remote, so the folder name of the checkout does not
    decide which configuration applies. Falls back to the directory name without a remote."""
    return describe_target(root, name).name.lower()


def select_backends(languages: List[str]) -> List[str]:
    """Backends that analyse at least one of the detected languages, in registry order."""
    return [b.name for b in get_backends(list(REGISTRY)) if set(b.languages) & set(languages)]


def missing_programs(backends: List[str], which=shutil.which) -> Dict[str, str]:
    """backend -> the program it needs that is not on PATH."""
    out = {}
    for backend in backends:
        for program in REQUIRED_PROGRAMS.get(backend, ()):
            if backend == "dart" and (os.getenv("LINTAGG_DART") or os.getenv("LINTAGG_FLUTTER") or which("flutter")):
                continue
            if not which(program):
                out[backend] = program
    return out


def config_dir(repo: Path, flag: Optional[str] = None, no_config: bool = False) -> Optional[Path]:
    """The .tnil configuration directory of the run, found as the tools find it: ``--config`` if given, else
    ``<repo>/.tnil`` when it exists; None with ``--no-config``."""
    try:
        found = tnil_config.find_config_dir(repo, flag, no_config)
    except tnil_config.ConfigError as exc:
        raise PipelineError(str(exc))
    return found.resolve() if found else None


def configuration(slug: str, root: Path = ROOT, directory: Optional[Path] = None) -> Dict[str, Optional[Path]]:
    """The configuration files of a repository, per kind the file in the .tnil directory, else the curated file of
    this repository chosen by name; None where neither exists."""
    by_name = {
        "ignore": root / "analysis" / "ignore" / ("%s.yml" % slug),
        "modules": root / "apps" / "depgraph" / "modules" / ("%s.yml" % slug),
        "rules": root / "apps" / "depgraph" / "rules" / ("%s.yml" % slug),
        "features": root / "apps" / "depgraph" / "features" / ("%s.yml" % slug),
        "registry": root / "analysis" / "rules" / ("%s.yml" % slug),
    }
    out = {}  # type: Dict[str, Optional[Path]]
    for key, path in by_name.items():
        own = directory / ("%s.yml" % key) if directory else None
        out[key] = own if own and own.is_file() else (path if path.is_file() else None)
    return out


def shown(path: Path, repo: Path) -> str:
    """A configuration file as the coverage report and the manifest name it: relative to this repository or to the
    analysed checkout, so that neither holds a path of this machine; absolute only for a directory outside both."""
    for base in (ROOT, repo):
        try:
            return path.relative_to(base).as_posix()
        except ValueError:
            pass
    return str(path)


def count_sources(paths: List[str], extensions: Dict[str, str]) -> Dict[str, int]:
    """language -> own (not third-party) tracked files with one of ``extensions``, largest first."""
    count: Counter = Counter()
    for path in paths:
        ext = os.path.splitext(path)[1].lower()
        if ext in extensions and not is_excluded(path):
            count[extensions[ext]] += 1
    return dict(sorted(count.items(), key=lambda kv: (-kv[1], kv[0])))


def coverage_rows(findings: dict, graph: dict, backend_languages: Dict[str, tuple]) -> List[dict]:
    """One row per source language: files, files with at least one dependency and the linters that analysed it."""
    connected = {e["from"] for e in graph["edges"]} | {e["to"] for e in graph["edges"]}
    with_edges: Counter = Counter()
    in_graph: Counter = Counter()
    for file in graph["files"]:
        language = LANGUAGE_BY_EXT.get(os.path.splitext(file["id"])[1].lower())
        if language:
            in_graph[language] += 1
            with_edges[language] += file["id"] in connected
    rows = []
    for language, files in sorted(findings["source_files"].items(), key=lambda kv: (-kv[1], kv[0])):
        linters = sorted({
            "%s (%s)" % (r["backend"], r["ruleset"]) for r in findings["runs"]
            if r["status"] == "ok" and language in backend_languages.get(r["backend"], ())
        })
        rows.append({
            "language": language, "files": files, "graph_files": in_graph[language],
            "with_dependencies": with_edges[language], "resolver": language in DEPENDENCY_LANGUAGES, "linters": linters,
        })
    return rows


def gaps(rows: List[dict], runs: List[dict], config: Dict[str, Optional[str]], unread: Dict[str, int],
         unlinted: Dict[str, int], truncated: bool, agent: Optional[str]) -> List[str]:
    """Plain sentences for everything the result does not cover."""
    out = []
    for r in runs:
        # A repository without a ruleset of its own for a tool ("no PMD ruleset found ...") leaves nothing uncovered.
        own_config_absent = r["ruleset"] == "repo" and r.get("reason", "").startswith("no ")
        if r["status"] != "ok" and not own_config_absent:
            out.append("Linter %s (%s) %s: %s" % (r["backend"], r["ruleset"], r["status"], " ".join(r.get("reason", "").split())[:300]))
    for row in rows:
        if not row["resolver"]:
            out.append("%s: %d files, but dependencies are not resolved for this language." % (row["language"], row["files"]))
        elif row["graph_files"] and not row["with_dependencies"]:
            out.append("%s: %d files and not one dependency found." % (row["language"], row["graph_files"]))
        if not row["linters"]:
            out.append("%s: no linter analysed it." % row["language"])
    for language, files in unlinted.items():
        out.append("%s: %d files read for dependencies only; no linter analyses them." % (language, files))
    for language, files in unread.items():
        out.append("%s: %d files that neither a linter nor the dependency resolver analyses." % (language, files))
    if config["ignore"] == "generated":
        out.append("The ignore file was generated and nobody reviewed it (profile/ignore.yml).")
    if not config["modules"]:
        out.append("No declared modules: groups are inferred from directories, and there is no entry-layer signal.")
    if not config["rules"]:
        out.append("No declared architecture rules: rule violations are not checked in the graph.")
    if agent:
        out.append(agent)
    if truncated:
        out.append("The clone's history is shorter than the analysed window, so churn, hotspots and coupling are unreliable.")
    return out


def history_truncated(architecture: dict) -> bool:
    """True when depgraph found the clone's history shorter than its window. A shallow clone that covers the window
    (git clone --shallow-since) is complete for the analysis."""
    history = architecture.get("history")
    return history is None or bool(history.get("truncated"))


def render_coverage(slug: str, commit: str, rows: List[dict], missing: List[str], config: Dict[str, Optional[str]],
                    left_out: Optional[Dict[str, int]] = None) -> str:
    out = ["# Analysis coverage: %s @ %s" % (slug, commit[:10]), "", "## Not covered", ""]
    out += ["- %s" % m for m in missing] or ["- Nothing: every detected language has dependencies and linters."]
    out += ["", "## Languages", "", "| Language | Files | With dependencies | Linters |", "| --- | ---: | ---: | --- |"]
    for r in rows:
        deps = "%d" % r["with_dependencies"] if r["resolver"] else "not resolved"
        out.append("| %s | %d | %s | %s |" % (r["language"], r["files"], deps, ", ".join(r["linters"]) or "none"))
    if left_out:
        out += ["", "## Source files the ignore file leaves out", "", "| Category | Files |", "| --- | ---: |"]
        out += ["| %s | %d |" % kv for kv in sorted(left_out.items(), key=lambda kv: (-kv[1], kv[0]))]
    out += ["", "## Configuration", ""] + ["- %s: %s" % (k, v or "none") for k, v in config.items()]
    return "\n".join(out) + "\n"


def run(command: List[str], cwd: Path, logfile: Path, env: Optional[dict] = None, echo: Optional[str] = None,
        only: Optional["re.Pattern"] = None) -> int:
    """Runs ``command`` with its output in ``logfile`` (appended); with ``echo``, every line also goes to stderr as
    ``[echo] line``, or only the lines that start with ``only``."""
    with open(str(logfile), "a", encoding="utf-8") as handle:
        if echo is None:
            return subprocess.run(command, cwd=str(cwd), stdout=handle, stderr=subprocess.STDOUT, env=env).returncode
        with subprocess.Popen(command, cwd=str(cwd), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env,
                              universal_newlines=True, encoding="utf-8", errors="replace") as child:
            for line in child.stdout:
                handle.write(line)
                if only is None or only.match(line):
                    log("[%s] %s" % (echo, line.rstrip("\n")))
        return child.returncode


def tail(path: Path, lines: int = 15) -> str:
    return "\n".join(path.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:])


def preflight(root: Path, lint: bool = True) -> None:
    if lint:
        try:
            import ssl  # noqa: F401  (lintagg downloads its pinned tools over https)
        except ImportError:
            raise PipelineError("%s was built without SSL, so the linters cannot be downloaded; run this with another "
                                "Python, for example /usr/bin/python3" % sys.executable)
    if not shutil.which("npm"):
        raise PipelineError("npm is not on PATH; depgraph needs Node.js")
    if not (DEPGRAPH / "node_modules").is_dir():
        raise PipelineError("depgraph is not installed: run `npm ci` in %s" % DEPGRAPH)
    if subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL).returncode:
        raise PipelineError("%s is not a git checkout with a commit" % root)


def prepare_output(out: Path) -> None:
    """Creates ``out``, or empties what an earlier run left in it so that its results are never read again."""
    if out.exists() and (not out.is_dir() or (any(out.iterdir()) and not (out / MARKER).is_file())):
        raise PipelineError("%s exists and was not written by this tool; choose an empty or new --out directory" % out)
    out.mkdir(parents=True, exist_ok=True)
    (out / MARKER).write_text("Written by apps/pipeline; the next run replaces these results.\n", encoding="utf-8")
    for stale in ("profile", "lint", "graph", "agent", "reference", "logs"):
        shutil.rmtree(str(out / stale), ignore_errors=True)
    shutil.rmtree(str(out / "replay"), ignore_errors=True)
    for name in ("coverage.md", "manifest.json", "trace.jsonl", PROGRESS):
        if (out / name).exists():
            (out / name).unlink()
    for name in ("profile", "logs"):
        (out / name).mkdir()


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def settings_hash(directory: Optional[Path]) -> Optional[str]:
    """The hash of what the .tnil directory's config.yml says about the analysis, without the budgets, which a resume may
    raise; None when it says nothing else. A file outside the YAML subset read here is hashed whole."""
    path = directory / tnil_config.CONFIG_FILE if directory else None
    if not path or not path.is_file():
        return None
    try:
        raw = ignore_file.parse_yaml(path.read_text(encoding="utf-8"), extended=True)
    except ignore_file.IgnoreError:
        return sha256(path)
    if not isinstance(raw, dict):
        return None
    raw.pop("version", None)
    for name in ("agent", "llm"):
        section = raw.get(name)
        if isinstance(section, dict):
            section.pop("budgetUsd", None)
        if not section:
            raw.pop(name, None)
    return hashlib.sha256(json.dumps(raw, sort_keys=True).encode("utf-8")).hexdigest() if raw else None


def fingerprint(args: argparse.Namespace, root: Path) -> dict:
    """What a resume must share with the interrupted run: every argument but those in RESUME_FREE, paths absolute."""
    out = {}
    for key, value in sorted(vars(args).items()):
        if key in RESUME_FREE:
            continue
        if key in ("repo", "out", "config", "lint_findings") and value:
            value = str(root) if key == "repo" else str(Path(value).resolve())
        out[key] = value
    return out


def save_progress(out: Path, progress: dict) -> None:
    """Writes progress.json atomically, so a crash never leaves half a file."""
    tmp = out / (PROGRESS + ".tmp")
    tmp.write_text(json.dumps(progress, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(str(tmp), str(out / PROGRESS))


def load_progress(out: Path) -> Optional[dict]:
    try:
        return json.loads((out / PROGRESS).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (PermissionError, OSError):
        return True
    return True


def resume_progress(out: Path, args: argparse.Namespace, root: Path, commit: str) -> dict:
    """The progress of the interrupted run in ``out``, checked: it did not finish, it does not run any more, and it
    analysed the same commit with the same arguments."""
    progress = load_progress(out)
    if not progress or not (out / MARKER).is_file():
        raise ResumeError("--resume: no interrupted run in %s; run without --resume" % out)
    if progress.get("status") == "done":
        raise ResumeError("--resume: run %s in %s finished; run without --resume for a new one" % (progress.get("run_id"), out))
    pid = progress.get("pid")
    if isinstance(pid, int) and pid != os.getpid() and alive(pid):
        raise ResumeError("--resume: run %s is still running (pid %d)" % (progress.get("run_id"), pid))
    if progress.get("commit") != commit:
        raise ResumeError("--resume: run %s analysed commit %s, the checkout is at %s now; run without --resume"
                            % (progress.get("run_id"), str(progress.get("commit"))[:10], commit[:10]))
    now = fingerprint(args, root)
    before = progress.get("fingerprint") or {}
    differs = sorted(k for k in set(now) | set(before) if now.get(k) != before.get(k))
    if differs:
        raise ResumeError("--resume: run %s ran with other settings (%s); resume it with the same ones, or run without --resume"
                            % (progress.get("run_id"), ", ".join("%s %s, now %s" % (k, json.dumps(before.get(k)), json.dumps(now.get(k))) for k in differs)))
    return progress


class Progress:
    """The run's progress.json: which stages finished (and their manifest entries), saved after each change."""

    def __init__(self, out: Path, data: dict, resumed: bool):
        self.out = out
        self.data = data
        self.resumed = resumed

    def done(self, name: str) -> Optional[dict]:
        """The record of a stage this run finished before it was interrupted; None on a fresh run."""
        stage = self.data["stages"].get(name)
        return stage if self.resumed and stage and stage.get("status") == "done" else None

    def started(self, name: str) -> bool:
        """True when an interrupted run started this stage and did not finish it, or it stopped partial (the budget, a
        plan limit): the stage resumes its own work."""
        stage = self.data["stages"].get(name)
        return self.resumed and bool(stage) and stage.get("status") in ("started", "partial")

    def mark(self, name: str, status: str, **fields) -> None:
        self.data["stages"][name] = dict(fields, status=status)
        save_progress(self.out, self.data)
        if status in ("done", "partial"):
            crash_point("stage_done")

    def finish(self) -> None:
        """The run ended: done, or stopped when a stage stopped partial (a resume continues it)."""
        partial = any(s.get("status") == "partial" for s in self.data["stages"].values())
        self.data["status"] = "stopped" if partial else "done"
        save_progress(self.out, self.data)


_CRASH_AT = dict(p.split(":", 1) for p in os.environ.get("TNIL_CRASH_AT", "").replace(" ", "").split(",") if ":" in p)
_CRASH_SEEN = Counter()  # type: Counter


def crash_point(event: str) -> None:
    """The durability tests' crash injection (TNIL_CRASH_AT=<event>:<n>, as in arch-agent's src/crash.ts): the n-th
    time the pipeline reaches ``event``, its whole process group dies with SIGKILL. Unset, it does nothing."""
    if event not in _CRASH_AT:
        return
    _CRASH_SEEN[event] += 1
    if str(_CRASH_SEEN[event]) == _CRASH_AT[event]:
        os.killpg(os.getpgid(0), signal.SIGKILL)


ROLES = ("reviewer", "orchestrator", "mapper", "reducer", "assigner", "finder", "synthesizer")
# The arch-reference-agent flag of each role of the swarm (the reviewers are arch-agent's --model).
REFERENCE_MODEL_FLAGS = (("orchestrator", "--orchestrator-model"), ("mapper", "--map-model"), ("reducer", "--reduce-model"),
                         ("assigner", "--assign-model"), ("finder", "--findings-model"), ("synthesizer", "--synthesis-model"))
DEFAULT_MODEL = "openrouter-env/openai/gpt-6-luna"


def role_models(args: argparse.Namespace) -> Dict[str, str]:
    """The model of each LLM role: its own --<role>-model, else --model."""
    return {role: getattr(args, role + "_model", None) or args.model for role in ROLES}


def parallel_args(args: argparse.Namespace) -> List[str]:
    return ["--max-parallel-subagents", str(args.max_parallel_subagents)] if args.max_parallel_subagents else []


def agent_llm_args(args: argparse.Namespace) -> List[str]:
    """arch-agent's arguments for the review: part, the reviewers' model, the stage budget, the parallelism cap."""
    return (["--scope", args.scope, "--model", role_models(args)["reviewer"], "--budget-usd", str(args.budget_usd)]
            + parallel_args(args))


def reference_llm_args(args: argparse.Namespace) -> List[str]:
    """arch-reference-agent's model arguments: --model, then one flag per role of the swarm, the budget and the cap."""
    models = role_models(args)
    out = ["--model", args.model]
    for role, flag in REFERENCE_MODEL_FLAGS:
        out += [flag, models[role]]
    return out + ["--budget-usd", str(args.budget_usd)] + parallel_args(args)


def models_text(models: Dict[str, str], roles: Tuple[str, ...]) -> str:
    """'model M' when every role uses one model, else 'models role M, ...'."""
    used = [models[r] for r in roles]
    if len(set(used)) == 1:
        return "model %s" % used[0]
    return "models " + ", ".join("%s %s" % (r, models[r]) for r in roles)


def reference_stop(run_json: Path) -> Optional[str]:
    """The status of the swarm phase that stopped early (budget, plan limit, declined extra usage), else None."""
    try:
        phases = json.loads(run_json.read_text(encoding="utf-8")).get("phases", {})
    except (OSError, ValueError):
        return None
    for name, phase in phases.items():
        status = str(phase.get("status", ""))
        if status.startswith("stopped:"):
            return "%s %s" % (name, status)
    return None


def agent_status(code: int, findings: Path, review: bool) -> Optional[str]:
    """ok, partial (a review that stopped early or left a unit unreviewed still wrote its findings) or None (failed)."""
    if code == 0 and findings.is_file():
        return "ok"
    if code == 1 and review and findings.is_file():
        return "partial"
    return None


def analyse(args) -> int:
    root = Path(args.repo).resolve()
    if not root.is_dir():
        raise PipelineError("not a directory: %s" % root)
    lint_mode = "file" if args.lint_findings else ("off" if args.no_lint else "scan")
    preflight(root, lint_mode == "scan")
    target = describe_target(root, args.name)
    slug = slug_of(root, args.name)
    out = Path(args.out or APP / "out" / slug).resolve()
    if args.resume:
        data = resume_progress(out, args, root, target.commit)
        data.setdefault("resumed", []).append(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        for name in ("profile", "logs"):
            (out / name).mkdir(exist_ok=True)
        done = sorted(k for k, v in data["stages"].items() if v.get("status") == "done")
        log("resuming run %s (finished before the interruption: %s)" % (data["run_id"], ", ".join(done) or "nothing"))
    else:
        prepare_output(out)
        data = {"run_id": "run-" + time.strftime("%Y-%m-%dT%H-%M-%SZ", time.gmtime()), "commit": target.commit,
                "fingerprint": fingerprint(args, root), "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "stages": {}, "resumed": []}
        log("run %s" % data["run_id"])
    data.update(status="running", pid=os.getpid())
    # The stages' crash injection (TNIL_CRASH_AT) kills the pipeline's whole process group, as a power cut would.
    os.environ["PIPELINE_PGID"] = str(os.getpgid(0))
    # The run's id for the LLM stages (Claude session titles name it).
    os.environ["TNIL_RUN_ID"] = data["run_id"]
    progress = Progress(out, data, bool(args.resume))
    save_progress(out, data)
    trace = Trace(out / "trace.jsonl" if args.trace else None, args.project)
    phoenix = None if args.no_phoenix else args.phoenix
    with trace.tracer.span("pipeline", "pipeline.run", target=slug, target_kind="repo", root=True,
                           args={"repo": str(root), "commit": target.commit, "lint": lint_mode, "review": bool(args.review),
                                 "reference": bool(args.reference), "scope": args.scope,
                                 "budget_usd": args.budget_usd if args.review else None}) as span:
        code = run_stages(args, root, target, slug, out, lint_mode, trace, phoenix, progress)
        span.result = {"exit_code": code}
    if code == 0:
        progress.finish()
    trace.tracer.close()
    if args.trace:
        finish_trace(trace, out, phoenix)
    return code


def run_stages(args, root: Path, target, slug: str, out: Path, lint_mode: str, trace: Trace, phoenix: Optional[str],
               progress: Optional[Progress] = None) -> int:
    if progress is None:
        progress = Progress(out, {"stages": {}}, False)
    directory = config_dir(root, args.config, args.no_config)
    config = configuration(slug, directory=directory)
    # A resume must read the configuration files the interrupted run read.
    config_hashes = {k: sha256(v) for k, v in config.items() if v}
    settings = settings_hash(directory)
    if settings:
        config_hashes["config"] = settings
    if progress.resumed and progress.data.get("config_sha256") not in (None, config_hashes):
        changed = sorted(k for k in set(config_hashes) | set(progress.data["config_sha256"])
                         if config_hashes.get(k) != progress.data["config_sha256"].get(k))
        raise ResumeError("--resume: the configuration changed since run %s (%s); run without --resume"
                            % (progress.data.get("run_id"), ", ".join(changed)))
    progress.data["config_sha256"] = config_hashes
    # Files the tools find in the .tnil directory themselves; the others are passed as flags, as before.
    in_dir = {key for key, path in config.items() if path and directory and path.parent == directory}
    # The tools look up the directory as the pipeline did; only an explicit choice is passed on, so that their
    # configuration echo keeps saying where the directory came from (config-dir or repo).
    config_args = ["--config", str(directory)] if args.config else (["--no-config"] if args.no_config else [])
    echo = (lambda label: label) if args.verbose else (lambda label: None)
    stages = []  # type: List[dict]
    log("repository %s @ %s" % (slug, target.commit[:10]))
    if directory:
        log("config: %s%s" % (shown(directory, root), " (%s)" % ", ".join(sorted(in_dir)) if in_dir else ""))
    if args.review and not config["registry"]:
        raise PipelineError("--review needs a rule registry at %s%s (derive one once with `npm run arch-agent -- rules`)"
                            % (ROOT / "analysis" / "rules" / ("%s.yml" % slug), " or %s" % (directory / "registry.yml") if directory else ""))
    if args.review and not (AGENT / "node_modules").is_dir():
        raise PipelineError("--review needs arch-agent: run `npm ci` in %s" % AGENT)
    if args.reference and not (REFERENCE / "node_modules").is_dir():
        raise PipelineError("--reference needs arch-reference-agent: run `npm ci` in %s" % REFERENCE)
    steps = 2 + bool(config["registry"]) + bool(args.reference)
    step = iter(range(1, steps + 1))

    # 1. Profile: the ignore file, the languages that remain and the linters for them.
    ignore = config["ignore"]
    generated = ignore is None
    if generated:
        ignore = out / "profile" / "ignore.yml"
        proposal = detect(root)
        proposal.proposals = [p for p in proposal.proposals if p.category not in UNSAFE_CATEGORIES]
        ignore.write_text(render(proposal, slug, target.commit), encoding="utf-8")
        log("ignore: no curated file, generated %s (review it)" % ignore)
    # An ignore file of the .tnil directory reaches the tools through it; any other one is passed explicitly.
    ignore_args = [] if "ignore" in in_dir else ["--ignore", str(ignore)]
    files, ignored = discover_with_ignored(root, (), ignore_file.load(ignore))
    left_out = dict(Counter(ignored.values()))
    languages = Counter(f.language for f in files)
    if not languages:
        raise PipelineError("no source files of a known language")
    backends = select_backends(list(languages))
    log("languages: %s" % ", ".join("%s %d" % kv for kv in sorted(languages.items(), key=lambda kv: (-kv[1], kv[0]))))
    if lint_mode == "scan":
        absent = missing_programs(backends)
        log("linters: %s" % ", ".join(backends))
        for backend, program in absent.items():
            log("WARNING: %s cannot run, `%s` is not on PATH" % (backend, program))
        if absent and args.strict:
            raise PipelineError("--strict: install %s" % ", ".join(sorted(set(absent.values()))))
    trace.tracer.point("profile", "profile.languages", target=slug, target_kind="repo",
                       result={"languages": dict(sorted(languages.items())), "backends": backends, "lint": lint_mode,
                               "ignore": "generated" if generated else str(ignore), "ignored_files": len(ignored)})
    (out / "profile" / "profile.json").write_text(json.dumps({
        "repo": slug, "commit": target.commit, "languages": dict(sorted(languages.items())), "backends": backends,
        "ignored_files": len(ignored),
    }, indent=2) + "\n", encoding="utf-8")

    # 2. Linters: run them, read an existing findings.json (--lint-findings) or leave them out (--no-lint).
    findings_file = None  # type: Optional[Path]
    if lint_mode == "scan" and progress.done("lint") and (out / "lint" / "findings.json").is_file():
        log("[%d/%d] linting: finished before the interruption, kept" % (next(step), steps))
        findings_file = out / "lint" / "findings.json"
    elif lint_mode == "scan":
        log("[%d/%d] linting" % (next(step), steps))
        lint_log = out / "logs" / "lint.log"
        with trace.stage("lint-aggregator", "lint-aggregator", {"backends": backends, "rulesets": "baseline,repo"}) as span:
            env = trace.child_env(span, dict(os.environ, PYTHONPATH=str(LINT / "src")))
            code = run([sys.executable, "-m", "lintagg", "scan", str(root), "--name", slug, "--backends", ",".join(backends),
                        "--rulesets", "baseline,repo"] + ignore_args + config_args + ["--out", str(out / "lint")], LINT, lint_log,
                       env, echo("lint"))
            span.result = {"exit_code": code}
        findings_file = out / "lint" / "findings.json"
        if not findings_file.is_file() or code not in (0, 1):
            raise PipelineError("the lint aggregator failed (%s):\n%s" % (lint_log, tail(lint_log)))
        progress.mark("lint", "done")
    elif lint_mode == "file":
        findings_file = Path(args.lint_findings).resolve()
        if not findings_file.is_file():
            raise PipelineError("lint findings file not found: %s" % findings_file)
        log("[%d/%d] lint findings from %s" % (next(step), steps, findings_file))
    else:
        log("[%d/%d] linting left out (--no-lint)" % (next(step), steps))
    if findings_file:
        try:
            findings = json.loads(findings_file.read_text(encoding="utf-8"))
            findings["runs"], findings["source_files"], findings["findings"]
        except (ValueError, KeyError, TypeError) as exc:
            raise PipelineError("lint findings %s: %s" % (findings_file, exc))
        failed = [r for r in findings["runs"] if r["status"] == "failed"]
        if failed and not args.allow_partial:
            raise PipelineError("linters failed, so the result would be incomplete (--allow-partial continues anyway):\n%s"
                                % "\n".join("  %s (%s): %s" % (r["backend"], r["ruleset"], " ".join(r["reason"].split())[:200])
                                            for r in failed))
        stages.append({"name": "lint", "status": "partial" if failed else "ok", "detail": lint_mode,
                       "file": str(findings_file)})
    else:
        # The files the profile found, so that coverage.md lists every language as not linted.
        findings = {"source_files": dict(languages), "runs": [], "findings": []}

    # 3. Dependency graph and viewer.
    built = progress.done("depgraph")
    keep_graph = bool(built) and built.get("viewer") == (not args.no_viewer) and (out / "graph" / "graph.json").is_file()
    log("[%d/%d] building the dependency graph%s" % (next(step), steps, ": finished before the interruption, kept" if keep_graph else ""))
    command = (["npm", "run", "depgraph", "--", str(root), "--name", slug] + ignore_args + config_args
               + ["--out", str(out / "graph"), "--history-months", str(args.history_months)])
    if findings_file:
        command += ["--findings", str(findings_file)]
    if args.no_viewer:
        command += ["--no-viewer"]
    for key in ("modules", "rules", "features"):
        if config[key] and key not in in_dir:
            # Relative to depgraph, as in a manual run, so that graph.json holds no path of this machine.
            command += ["--" + key, config[key].relative_to(DEPGRAPH).as_posix()]
    graph_log = out / "logs" / "depgraph.log"
    if not keep_graph:
        # The rebuilt graph holds no agent findings until they are joined into it again.
        progress.data["stages"].pop("join", None)
        progress.mark("depgraph", "started")
        with trace.stage("depgraph", "depgraph", {"findings": bool(findings_file)}) as span:
            failed_graph = run(command, DEPGRAPH, graph_log, trace.child_env(span), echo("depgraph"))
            span.result = {"exit_code": failed_graph}
        if failed_graph:
            raise PipelineError("depgraph failed (%s):\n%s" % (graph_log, tail(graph_log)))
        progress.mark("depgraph", "done", viewer=not args.no_viewer)
    stages.append({"name": "depgraph", "status": "ok", "detail": ""})

    # 4. Rule checks (and with --review arch-agent's reviewers), then the viewer again with their findings.
    agent_gap = None
    agent_findings = None  # type: Optional[Path]
    if not config["registry"]:
        agent_gap = ("No rule registry: arch-agent rule checks and dossiers did not run (derive one once with "
                     "`npm run arch-agent -- rules`, which calls an LLM).")
    elif not (AGENT / "node_modules").is_dir():
        agent_gap = "arch-agent is not installed (`npm ci` in apps/arch-agent): rule checks did not run."
    elif progress.done("agent") and (out / "agent" / "findings.json").is_file():
        log("[%d/%d] %s: finished before the interruption, kept" % (next(step), steps, "the review" if args.review else "the rule checks"))
        agent_findings = out / "agent" / "findings.json"
        stages.append(progress.done("agent")["entry"])
    else:
        log("[%d/%d] %s" % (next(step), steps, "reviewing with arch-agent (%s, budget $%s)" % (role_models(args)["reviewer"], args.budget_usd)
                            if args.review else "checking the architecture rules"))
        agent_log = out / "logs" / "arch-agent.log"
        command_agent = (["npm", "run", "arch-agent", "--", "analyze", "--graph", str(out / "graph")] + ignore_args + config_args
                         + ([] if "registry" in in_dir else ["--registry", str(config["registry"])])
                         + ["--run-id", "pipeline", "--out", str(out / "agent")])
        if findings_file:
            command_agent += ["--lint", str(findings_file)]
        if args.review:
            command_agent += agent_llm_args(args)
            if args.trace and phoenix:
                command_agent += ["--phoenix", phoenix]
            # An interrupted review continues from its journal: finished units and the spend so far are kept.
            if progress.started("agent"):
                command_agent += ["--resume"]
                log("arch-agent: resuming the interrupted review")
        else:
            command_agent += ["--no-review"]
        # What was built from the review's findings is out of date once it runs again: the swarm resumes (it ranks
        # them again if they changed) and the graph joins them again.
        progress.data["stages"].pop("join", None)
        if "reference" in progress.data["stages"]:
            progress.data["stages"]["reference"] = {"status": "started"}
        progress.mark("agent", "started")
        agent_findings = out / "agent" / "findings.json"
        with trace.stage("arch-agent", "arch-agent", {"review": bool(args.review), "scope": args.scope,
                                                     "budget_usd": args.budget_usd if args.review else None}) as span:
            code = run(command_agent, AGENT, agent_log, trace.child_env(span),
                       "arch-agent" if args.verbose or args.review else None, None if args.verbose else NOTICE)
            span.result = {"exit_code": code}
        status = agent_status(code, agent_findings, args.review)
        if not status:
            raise PipelineError("arch-agent failed (%s):\n%s" % (agent_log, tail(agent_log)))
        count = len(json.loads(agent_findings.read_text(encoding="utf-8")))
        stages.append({"name": "agent", "status": status, "detail": "%d findings, part %s, model %s" % (count, args.scope, role_models(args)["reviewer"])
                       if args.review else "%d rule-check findings, no review" % count})
        # A review the budget or a plan limit stopped stays resumable: --resume continues its units.
        progress.mark("agent", "done" if status == "ok" else "partial", entry=stages[-1])

    # 5. The arch-reference-agent swarm: a reference architecture and one ranked list with arch-agent's findings.
    if args.reference and progress.done("reference"):
        log("[%d/%d] the reference architecture: finished before the interruption, kept" % (next(step), steps))
        done = progress.done("reference")
        stages.append(done["entry"])
        if done.get("findings"):
            agent_findings = out / done["findings"]
    elif args.reference:
        swarm_models = models_text(role_models(args), ROLES[1:])
        log("[%d/%d] designing the reference architecture with arch-reference-agent (%s, budget $%s)"
            % (next(step), steps, swarm_models, args.budget_usd))
        reference_log = out / "logs" / "arch-reference-agent.log"
        command_reference = ["npm", "run", "arch-reference", "--", "run", "--graph", str(out / "graph"), "--arch-run", str(out / "agent"),
                             "--registry", str(config["registry"]), "--scope", args.scope] + reference_llm_args(args) + [
                             "--out", str(out / "reference")]
        if args.trace and phoenix:
            command_reference += ["--phoenix", phoenix]
        # An interrupted swarm continues from its journal: finished phases, mappers and jobs are kept.
        if progress.started("reference"):
            command_reference += ["--resume"]
            log("arch-reference-agent: resuming the interrupted swarm")
        progress.data["stages"].pop("join", None)
        progress.mark("reference", "started")
        with trace.stage("arch-reference", "arch-reference", {"scope": args.scope, "budget_usd": args.budget_usd}) as span:
            code = run(command_reference, REFERENCE, reference_log, trace.child_env(span), "arch-reference",
                       None if args.verbose else NOTICE)
            span.result = {"exit_code": code}
        stopped = reference_stop(out / "reference" / "run.json") if code else None
        if stopped:
            # A stop (budget, Claude plan limit, declined extra usage) keeps the review's findings: a partial report.
            stages.append({"name": "reference", "status": "partial", "detail": "%s; Fix first uses the review's findings" % stopped})
        elif code or not (out / "reference" / "ranked.json").is_file():
            raise PipelineError("arch-reference-agent failed (%s):\n%s" % (reference_log, tail(reference_log)))
        else:
            agent_findings = out / "reference" / "ranked.json"
            ranked = json.loads(agent_findings.read_text(encoding="utf-8"))
            by = Counter(f.get("source", "arch-agent") for f in ranked)
            stages.append({"name": "reference", "status": "ok", "detail": "%d ranked (%d both, %d arch-agent, %d reference), %s"
                           % (len(ranked), by["both"], by["arch-agent"], by["reference"], swarm_models)})
        progress.mark("reference", "done" if stages[-1]["status"] == "ok" else "partial", entry=stages[-1],
                      findings=str(agent_findings.relative_to(out)) if stages[-1]["status"] == "ok" else None)

    if agent_findings and not progress.done("join"):
        with trace.stage("depgraph-join", "depgraph", {"agent_findings": str(agent_findings.relative_to(out))}) as span:
            failed_graph = run(command + ["--agent-findings", str(agent_findings)], DEPGRAPH, graph_log, trace.child_env(span),
                               echo("depgraph"))
            span.result = {"exit_code": failed_graph}
        if failed_graph:
            raise PipelineError("depgraph failed (%s):\n%s" % (graph_log, tail(graph_log)))
        progress.mark("join", "done")

    # 6. Coverage and manifest.
    graph = json.loads((out / "graph" / "graph.json").read_text(encoding="utf-8"))
    tracked = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], stdout=subprocess.PIPE, check=True).stdout
    spec = ignore_file.load(ignore)
    paths = [p for p in tracked.decode("utf-8", "surrogateescape").split("\0") if p]
    kept = [p for p in paths if spec.match(p) is None]
    by_rule = sum(1 for p in kept if os.path.splitext(p)[1].lower() in LANGUAGE_BY_EXT and is_excluded(p))
    if by_rule:
        left_out["third-party, generated or minified by path"] = by_rule
    architecture = json.loads((out / "graph" / "architecture.json").read_text(encoding="utf-8"))
    truncated = history_truncated(architecture)
    used = {k: (shown(v, root) if v else None) for k, v in config.items()}
    if generated:
        used["ignore"] = "generated"
    used["config_dir"] = shown(directory, root) if directory else None
    rows = coverage_rows(findings, graph, {b.name: b.languages for b in get_backends(list(REGISTRY))})
    missing = gaps(rows, findings["runs"], used, count_sources(kept, UNREAD_EXTENSIONS),
                   count_sources(kept, UNLINTED_EXTENSIONS), truncated, agent_gap)
    if lint_mode == "off":
        missing.insert(0, "Linters were left out (--no-lint).")
    (out / "coverage.md").write_text(render_coverage(slug, target.commit, rows, missing, used, left_out), encoding="utf-8")
    hashes = {k: sha256(v) for k, v in config.items() if v}
    if generated:
        hashes["ignore"] = sha256(ignore)
    (out / "manifest.json").write_text(json.dumps({
        "repo": slug, "commit": target.commit, "history_truncated": truncated, "configuration": used, "configuration_sha256": hashes,
        "runs": [{k: r.get(k) for k in ("backend", "ruleset", "status", "tool", "tool_version", "finding_count")} for r in findings["runs"]],
        "stages": stages, "gaps": missing,
        "outputs": {"graph": str(out / "graph"), "agent_findings": str(agent_findings) if agent_findings else None,
                    "coverage": str(out / "coverage.md")},
    }, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    log("")
    log("done. %d lint findings, %d files, %d dependencies" % (len(findings["findings"]), len(graph["files"]), len(graph["edges"])))
    if not args.no_viewer:
        log("viewer:   %s" % (out / "graph" / "index.html"))
    log("coverage: %s (%d gaps)" % (out / "coverage.md", len(missing)))
    trace.tracer.point("coverage", "coverage.write", target="coverage.md", target_kind="output", result={"gaps": len(missing)})
    for line in missing:
        log("  - %s" % line)
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="analyze", description="Analyse a repository checkout: detect its languages, run "
                                     "the matching linters, build the dependency graph and check its rules. Uses no LLM "
                                     "unless --review or --reference is given.")
    parser.add_argument("repo", help="path of a git checkout")
    parser.add_argument("--out", help="output directory (default apps/pipeline/out/<name>)")
    parser.add_argument("--name", help="repository name that picks the configuration (default: from the origin remote)")
    config = parser.add_mutually_exclusive_group()
    config.add_argument("--config", metavar="DIR", help=".tnil configuration directory for every tool "
                        "(default <repo>/.tnil when it exists); its files win over the ones chosen by name")
    config.add_argument("--no-config", action="store_true", help="use no .tnil directory, only the files chosen by name")
    parser.add_argument("--strict", action="store_true", help="stop when a linter of a detected language cannot run")
    parser.add_argument("--allow-partial", action="store_true", help="continue when a linter fails")
    lint = parser.add_mutually_exclusive_group()
    lint.add_argument("--no-lint", action="store_true", help="leave the linters out")
    lint.add_argument("--lint-findings", metavar="FILE", help="findings.json of an earlier lint aggregator run instead of linting")
    parser.add_argument("--history-months", type=int, default=12, metavar="N",
                        help="git history window for churn, hotspots and coupling (default 12; 0 = off)")
    parser.add_argument("--no-viewer", action="store_true", help="write depgraph's JSON files only, no viewer")
    parser.add_argument("--review", action="store_true", help="run arch-agent's LLM reviewers (needs a rule registry)")
    parser.add_argument("--reference", action="store_true",
                        help="run the arch-reference-agent swarm after the review; its ranked list feeds Fix first (needs --review)")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="model of every LLM role without its own --<role>-model "
                        "(default %s, needs OPENROUTER_API_KEY; claude-code/<model> runs on the Claude Agent SDK; "
                        "anthropic-env/<model> on Anthropic's API with ANTHROPIC_API_KEY)" % DEFAULT_MODEL)
    for role in ROLES:
        parser.add_argument("--%s-model" % role, metavar="P/ID", help="model of the %s role (default --model)" % role)
    parser.add_argument("--budget-usd", type=float, default=1.0, metavar="N", help="budget of each LLM stage (default 1)")
    parser.add_argument("--max-parallel-subagents", type=int, metavar="N",
                        help="cap on the LLM sessions of a stage running at once (default: each stage's own)")
    parser.add_argument("--scope", default="server", help="part of the declared modules the LLM stages review (default server)")
    parser.add_argument("--trace", action="store_true",
                        help="write the pipeline trace (trace.jsonl), export it to Phoenix and pack the replay page (apps/pipeline-replay)")
    parser.add_argument("--phoenix", default="http://localhost:6006", help="--trace: Phoenix collector (default http://localhost:6006)")
    parser.add_argument("--no-phoenix", action="store_true", help="--trace: no Phoenix export")
    parser.add_argument("--project", default="hackatum26-pipeline", help="--trace: Phoenix project (default hackatum26-pipeline)")
    parser.add_argument("--resume", action="store_true",
                        help="continue the interrupted run in --out: stages it finished are kept, an LLM stage it was in resumes from "
                        "its journal (finished units kept, its spend so far counted against --budget-usd); needs the same commit, "
                        "arguments and configuration files")
    parser.add_argument("--verbose", action="store_true", help="also print every stage's output to stderr, as [stage] line "
                        "(without it only the warnings and stop reasons of the LLM stages)")
    args = parser.parse_args(argv)
    if args.reference and not args.review:
        parser.error("--reference needs --review")
    if args.history_months < 0:
        parser.error("--history-months must be 0 or more")
    if args.budget_usd <= 0:
        parser.error("--budget-usd must be above 0")
    if args.max_parallel_subagents is not None and args.max_parallel_subagents < 1:
        parser.error("--max-parallel-subagents must be 1 or more")
    try:
        return analyse(args)
    except ResumeError as exc:
        log("error: %s" % exc)
        return 2
    except (PipelineError, ignore_file.IgnoreError) as exc:
        log("error: %s" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())