import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import analyze


class SelectionTest(unittest.TestCase):
    def test_linters_follow_the_languages(self):
        self.assertEqual(analyze.select_backends(["cpp", "c"]), ["lizard"])
        self.assertEqual(analyze.select_backends(["java"]), ["pmd", "checkstyle", "lizard"])
        self.assertEqual(analyze.select_backends(["typescript"]), ["eslint", "lizard"])
        self.assertIn("ruff", analyze.select_backends(["python"]))

    def test_missing_programs_are_named(self):
        self.assertEqual(analyze.missing_programs(["pmd", "ruff"], which=lambda p: "/bin/x" if p == "java" else None),
                         {"ruff": "uvx"})

    def test_configuration_is_found_by_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "analysis" / "ignore").mkdir(parents=True)
            (root / "analysis" / "ignore" / "shop.yml").write_text("version: 1\n")
            config = analyze.configuration("shop", root)
            self.assertEqual(config["ignore"], root / "analysis" / "ignore" / "shop.yml")
            self.assertIsNone(config["rules"])


    def test_the_config_directory_wins_per_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "analysis" / "ignore").mkdir(parents=True)
            (root / "analysis" / "ignore" / "shop.yml").write_text("version: 1\n")
            (root / "analysis" / "rules").mkdir(parents=True)
            (root / "analysis" / "rules" / "shop.yml").write_text("rules: []\n")
            directory = root / "repo" / ".tnil"
            directory.mkdir(parents=True)
            (directory / "rules.yml").write_text("rules: []\n")
            (directory / "registry.yml").write_text("rules: []\n")
            config = analyze.configuration("shop", root, directory)
            self.assertEqual(config["ignore"], root / "analysis" / "ignore" / "shop.yml")
            self.assertEqual(config["rules"], directory / "rules.yml")
            self.assertEqual(config["registry"], directory / "registry.yml")
            self.assertEqual(analyze.shown(directory / "rules.yml", root / "repo"), ".tnil/rules.yml")

    def test_the_config_directory_is_found_as_the_tools_find_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp).resolve()
            self.assertIsNone(analyze.config_dir(repo))
            (repo / ".tnil").mkdir()
            self.assertEqual(analyze.config_dir(repo), repo / ".tnil")
            self.assertIsNone(analyze.config_dir(repo, no_config=True))
            (repo / "other").mkdir()
            self.assertEqual(analyze.config_dir(repo, str(repo / "other")), repo / "other")
            with self.assertRaises(analyze.PipelineError):
                analyze.config_dir(repo, str(repo / "missing"))


class OutputTest(unittest.TestCase):
    def test_a_run_replaces_its_own_results_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            analyze.prepare_output(out)
            (out / "lint").mkdir()
            (out / "coverage.md").write_text("old")
            analyze.prepare_output(out)
            self.assertFalse((out / "lint").exists())
            self.assertFalse((out / "coverage.md").exists())

    def test_a_foreign_directory_is_left_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "graph").mkdir()
            with self.assertRaises(analyze.PipelineError):
                analyze.prepare_output(Path(tmp))
            self.assertTrue((Path(tmp) / "graph").is_dir())


class HistoryTest(unittest.TestCase):
    def test_only_a_history_shorter_than_the_window_counts(self):
        self.assertFalse(analyze.history_truncated({"history": {"truncated": False}}))
        self.assertTrue(analyze.history_truncated({"history": {"truncated": True}}))
        self.assertTrue(analyze.history_truncated({"history": None}))


class CoverageTest(unittest.TestCase):
    def test_unread_and_unlinted_files_leave_third_party_code_out(self):
        paths = ["a.gd", "b.gd", "thirdparty/c.gd", "s.glsl", "x.mm", "y.cpp"]
        self.assertEqual(analyze.count_sources(paths, analyze.UNREAD_EXTENSIONS), {"GDScript": 2, "GLSL": 1})
        self.assertEqual(analyze.count_sources(paths, analyze.UNLINTED_EXTENSIONS), {"Objective-C++": 1})

    def test_gaps_name_what_was_not_analysed(self):
        findings = {"source_files": {"cpp": 2, "csharp": 1}, "runs": [
            {"backend": "lizard", "ruleset": "baseline", "status": "ok", "reason": ""},
            {"backend": "pmd", "ruleset": "repo", "status": "skipped", "reason": "no PMD ruleset found"},
            {"backend": "ruff", "ruleset": "baseline", "status": "skipped", "reason": "uvx is not on PATH"},
        ]}
        graph = {"files": [{"id": "a.cpp"}, {"id": "a.h"}, {"id": "b.cpp"}], "edges": [{"from": "a.cpp", "to": "a.h"}]}
        rows = analyze.coverage_rows(findings, graph, {"lizard": ("cpp",)})
        self.assertEqual([(r["language"], r["with_dependencies"], r["linters"]) for r in rows],
                         [("cpp", 1, ["lizard (baseline)"]), ("csharp", 0, [])])
        config = {"ignore": "generated", "modules": None, "rules": None}
        text = "\n".join(analyze.gaps(rows, findings["runs"], config, {}, {}, True, None))
        for expected in ("ruff (baseline) skipped", "csharp: 1 files, but dependencies", "csharp: no linter",
                         "nobody reviewed", "history is shorter"):
            self.assertIn(expected, text)
        self.assertNotIn("no PMD ruleset", text)


class OptionsTest(unittest.TestCase):
    def usage_error(self, argv):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            analyze.main(argv)
        return raised.exception.code

    def test_invalid_combinations_are_usage_errors(self):
        self.assertEqual(self.usage_error(["repo", "--reference"]), 2)
        self.assertEqual(self.usage_error(["repo", "--no-lint", "--lint-findings", "f.json"]), 2)
        self.assertEqual(self.usage_error(["repo", "--budget-usd", "0"]), 2)
        self.assertEqual(self.usage_error(["repo", "--history-months", "-1"]), 2)
        self.assertEqual(self.usage_error(["repo", "--config", "c", "--no-config"]), 2)

    def test_a_review_that_stopped_early_is_partial_only_with_its_findings(self):
        with tempfile.TemporaryDirectory() as tmp:
            findings = Path(tmp) / "findings.json"
            self.assertIsNone(analyze.agent_status(0, findings, False))
            findings.write_text("[]")
            self.assertEqual(analyze.agent_status(0, findings, False), "ok")
            self.assertEqual(analyze.agent_status(1, findings, True), "partial")
            self.assertIsNone(analyze.agent_status(1, findings, False))
            self.assertIsNone(analyze.agent_status(2, findings, True))


@unittest.skipUnless((analyze.DEPGRAPH / "node_modules").is_dir(), "depgraph is not installed (npm ci in apps/depgraph)")
class RunTest(unittest.TestCase):
    def test_without_linters_the_graph_is_built_and_the_manifest_lists_the_stages(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp).resolve()  # macOS: /var is a symlink to /private/var
            repo = tmp / "shop"
            (repo / "src").mkdir(parents=True)
            (repo / "src" / "a.ts").write_text("import { b } from './b';\nexport const a = b;\n")
            (repo / "src" / "b.ts").write_text("export const b = 1;\n")
            git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]
            subprocess.run(git + ["init", "-q"], check=True)
            subprocess.run(git + ["add", "."], check=True)
            subprocess.run(git + ["commit", "-q", "-m", "one"], check=True)
            out = tmp / "out"
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(analyze.main([str(repo), "--no-lint", "--no-viewer", "--out", str(out)]), 0)
            manifest = json.loads((out / "manifest.json").read_text())
            self.assertEqual(manifest["stages"], [{"name": "depgraph", "status": "ok", "detail": ""}])
            self.assertEqual(manifest["outputs"]["graph"], str(out / "graph"))
            self.assertIn("Linters were left out (--no-lint).", manifest["gaps"])
            self.assertTrue((out / "graph" / "architecture.json").is_file())
            self.assertFalse((out / "graph" / "index.html").exists())


class TraceTest(unittest.TestCase):
    def test_off_switches_the_stages_off_too(self):
        trace = analyze.Trace(None)
        with trace.stage("lint-aggregator", "lint-aggregator") as span:
            env = trace.child_env(span, {"PIPELINE_TRACE_FILE": "/elsewhere.jsonl"})
        self.assertEqual(env["PIPELINE_TRACE"], "0")

    def test_stages_hang_below_the_run_and_hand_their_span_to_the_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "trace.jsonl"
            trace = analyze.Trace(path)
            with trace.tracer.span("pipeline", "pipeline.run", target="shop", target_kind="repo", root=True) as root:
                with trace.stage("depgraph", "depgraph", {"findings": True}) as span:
                    env = trace.child_env(span, {"PIPELINE_TRACE": "0"})
                    span.result = {"exit_code": 0}
            trace.tracer.close()
            events = [json.loads(line) for line in path.read_text().splitlines()]
        self.assertEqual([(e["kind"], e["action"]) for e in events],
                         [("start", "pipeline.run"), ("start", "stage.run"), ("end", "stage.run"), ("end", "pipeline.run")])
        self.assertTrue(all(e["component"] == "pipeline" and e["run_id"] == trace.run_id for e in events))
        self.assertEqual(events[0]["trace_id"], trace.trace_id)
        self.assertEqual(events[1]["parent_id"], root.id)
        self.assertEqual(events[2]["result"], {"exit_code": 0})
        self.assertNotIn("PIPELINE_TRACE", env)
        self.assertEqual((env["PIPELINE_PARENT_SPAN_ID"], env["PIPELINE_TRACE_ID"], env["PIPELINE_RUN_ID"], env["PIPELINE_TRACE_FILE"]),
                         (span.id, trace.trace_id, trace.run_id, str(path)))



class LlmArgumentsTest(unittest.TestCase):
    @staticmethod
    def args(**kw):
        import argparse
        base = dict(model=analyze.DEFAULT_MODEL, scope="server", budget_usd=1.0, max_parallel_subagents=None)
        base.update({role + "_model": None for role in analyze.ROLES})
        base.update(kw)
        return argparse.Namespace(**base)

    def test_the_default_model_is_luna_on_openrouter(self):
        self.assertEqual(analyze.DEFAULT_MODEL, "openrouter-env/openai/gpt-6-luna")
        self.assertEqual(analyze.agent_llm_args(self.args()),
                         ["--scope", "server", "--model", "openrouter-env/openai/gpt-6-luna", "--budget-usd", "1.0"])

    def test_each_role_gets_its_model_and_the_cap_reaches_both_agents(self):
        haiku, sonnet, opus = ("claude-code/claude-%s-5-5" % m for m in ("haiku", "sonnet", "opus"))
        a = self.args(model=haiku, reducer_model=sonnet, synthesizer_model=opus, budget_usd=10.0, max_parallel_subagents=3)
        self.assertEqual(analyze.agent_llm_args(a), ["--scope", "server", "--model", haiku, "--budget-usd", "10.0", "--max-parallel-subagents", "3"])
        self.assertEqual(analyze.reference_llm_args(a), [
            "--model", haiku, "--orchestrator-model", haiku, "--map-model", haiku, "--reduce-model", sonnet,
            "--assign-model", haiku, "--findings-model", haiku, "--synthesis-model", opus,
            "--budget-usd", "10.0", "--max-parallel-subagents", "3"])
        self.assertEqual(analyze.models_text(analyze.role_models(a), analyze.ROLES[1:]),
                         "models orchestrator %s, mapper %s, reducer %s, assigner %s, finder %s, synthesizer %s"
                         % (haiku, haiku, sonnet, haiku, haiku, opus))
        self.assertEqual(analyze.models_text(analyze.role_models(self.args()), analyze.ROLES), "model " + analyze.DEFAULT_MODEL)

    def test_a_swarm_that_stopped_early_is_a_partial_stage_not_a_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp) / "run.json"
            self.assertIsNone(analyze.reference_stop(run))
            run.write_text(json.dumps({"phases": {"map": {"status": "finished"}, "reduce": {"status": "error: boom"}}}))
            self.assertIsNone(analyze.reference_stop(run))
            run.write_text(json.dumps({"phases": {"map": {"status": "finished"},
                                                  "reduce": {"status": "stopped: paid extra usage was declined, so the Claude sessions stopped"}}}))
            self.assertEqual(analyze.reference_stop(run), "reduce stopped: paid extra usage was declined, so the Claude sessions stopped")

    def test_warnings_and_stop_reasons_of_an_llm_stage_show_without_verbose(self):
        notices = [
            "warning: the budget of $1 is above what is left on the OpenRouter key ($0.10)",
            "openrouter: 1 sessions at a time instead of 6",
            "claude: paid extra usage is next; pausing every Claude session to ask",
            "stopped: the Claude plan's five_hour limit is reached: 0 findings (0 rejected writes)",
            "map stopped: cost $1.01 reached the cap of $1: 3 calls",
        ]
        output = ["run pipeline: analyze shop", "  unit alpha: done"] + notices + ["finished: 0 findings"]
        with tempfile.TemporaryDirectory() as tmp:
            logfile = Path(tmp) / "stage.log"
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                code = analyze.run([sys.executable, "-c", "print(%r)" % "\n".join(output)], Path(tmp), logfile,
                                   echo="arch-agent", only=analyze.NOTICE)
            self.assertEqual(code, 0)
            self.assertEqual(stderr.getvalue().splitlines(), ["[arch-agent] " + line for line in notices])
            self.assertEqual(logfile.read_text(encoding="utf-8").splitlines(), output)



class ResumeTest(unittest.TestCase):
    """--resume continues an interrupted run only: the same commit and arguments, a run that did not finish and is not running."""

    def parse(self, argv):
        captured = {}
        real = analyze.analyse
        analyze.analyse = lambda a: captured.setdefault("args", a) and 0
        try:
            analyze.main(argv)
        finally:
            analyze.analyse = real
        return captured["args"]

    def interrupted(self, out, args, root, commit="c0ffee"):
        out.mkdir(parents=True)
        (out / analyze.MARKER).write_text("")
        analyze.save_progress(out, {"run_id": "run-1", "status": "running", "pid": 2 ** 22 + 7, "commit": commit,
                                    "fingerprint": analyze.fingerprint(args, root), "stages": {"depgraph": {"status": "done"}}})

    def test_the_interrupted_run_is_resumed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, out = Path(tmp), Path(tmp) / "out"
            args = self.parse([tmp, "--out", str(out), "--review", "--budget-usd", "0.5"])
            self.interrupted(out, args, root)
            again = self.parse([tmp, "--out", str(out), "--review", "--budget-usd", "0.5", "--resume", "--verbose"])
            progress = analyze.resume_progress(out, again, root, "c0ffee")
            self.assertEqual(progress["run_id"], "run-1")
            p = analyze.Progress(out, progress, True)
            self.assertEqual(p.done("depgraph"), {"status": "done"})
            self.assertIsNone(p.done("agent"))
            p.mark("agent", "started")
            self.assertTrue(p.started("agent"))
            self.assertEqual(analyze.load_progress(out)["stages"]["agent"], {"status": "started"})
            # A fresh run's Progress never skips a stage.
            self.assertIsNone(analyze.Progress(out, progress, False).done("depgraph"))

    def test_other_arguments_another_commit_or_a_finished_run_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, out = Path(tmp), Path(tmp) / "out"
            args = self.parse([tmp, "--out", str(out), "--review", "--budget-usd", "0.5"])
            self.interrupted(out, args, root)
            other = self.parse([tmp, "--out", str(out), "--review", "--budget-usd", "0.5", "--scope", "client", "--resume"])
            with self.assertRaisesRegex(analyze.ResumeError, r'other settings \(scope "server", now "client"\)'):
                analyze.resume_progress(out, other, root, "c0ffee")
            # A higher budget continues a stage the budget stopped.
            raised = self.parse([tmp, "--out", str(out), "--review", "--budget-usd", "0.9", "--resume"])
            self.assertEqual(analyze.resume_progress(out, raised, root, "c0ffee")["run_id"], "run-1")
            same = self.parse([tmp, "--out", str(out), "--review", "--budget-usd", "0.5", "--resume"])
            with self.assertRaisesRegex(analyze.ResumeError, r"analysed commit c0ffee, the checkout is at beef"):
                analyze.resume_progress(out, same, root, "beef")
            progress = analyze.load_progress(out)
            progress["pid"] = os.getppid()
            analyze.save_progress(out, progress)
            with self.assertRaisesRegex(analyze.ResumeError, r"still running"):
                analyze.resume_progress(out, same, root, "c0ffee")
            progress.update(status="done")
            analyze.save_progress(out, progress)
            with self.assertRaisesRegex(analyze.ResumeError, r"finished; run without --resume"):
                analyze.resume_progress(out, same, root, "c0ffee")
            with self.assertRaisesRegex(analyze.ResumeError, r"no interrupted run"):
                analyze.resume_progress(Path(tmp) / "nothing", same, root, "c0ffee")

    def test_a_refused_resume_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            git = ["git", "-C", tmp, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]
            subprocess.run(git + ["init", "-q"], check=True)
            subprocess.run(git + ["commit", "-q", "--allow-empty", "-m", "c"], check=True)
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                code = analyze.main([tmp, "--out", str(Path(tmp) / "out"), "--no-lint", "--resume"])
            self.assertEqual(code, 2, stderr.getvalue())
            self.assertIn("--resume: no interrupted run", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
