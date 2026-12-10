import contextlib
import io
import json
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

from lintagg import cli
from lintagg import config as tnil
from lintagg.backends import REGISTRY
from lintagg.backends.base import ScanContext
from lintagg.files import SourceFile
from lintagg.ignore import IgnoreError, parse_yaml
from lintagg.model import Finding
from lintagg.runner import scan

from .helpers import FakeBackend, make_repo

# The example of the design contract, including the addendum (explicit tool configuration).
EXAMPLE = textwrap.dedent("""\
    version: 1
    history: { months: 12, maxCommitFiles: 50, minShared: 5, minDegree: 0.3 }
    clustering: { seeds: 10 }
    groups:
      genericNames: { add: [platform], remove: [app] }
      structuralNames: { add: [], remove: [] }
      minShare: 0.6
      minAffinity: 2
    drift: { minDegree: 4, minStable: 0.6, splitShare: 0.6, mixShare: 0.15, minGroupFiles: 20, minClusterFiles: 20 }
    signals:
      entryLayers: [web, rest, controller]
      dataLayers: [repository, dao]
    fixFirst:
      limit: 100
      kinds:
        hotspot: { enabled: true, max: 30, minScore: 0 }
        coupling: { enabled: false }
      suppress:
        - kind: boundary          # optional
          rule: module-access     # optional
          paths: ["src/main/java/**/legacy/**"]   # picomatch globs, required
          reason: "Legacy package is being deleted in Q1"   # required
    rules:
      module-access: { enabled: true }     # ids of rules in rules.yml
    lint:
      backends: [eslint, pmd, lizard]
      rulesets: [baseline]
      tests: true
      exclude: ["**/migrations/**"]
      rules:
        "pmd/GodClass": { severity: error }
        "eslint/no-console": { enabled: false }
      toolsByLanguage:
        java: [pmd, lizard]
        typescript: [eslint]
        python: []
      tools:
        eslint:
          enabled: true              # false: never run, even if toolsByLanguage or --backends name it
          rulesets: [repo]           # overrides lint.rulesets for this tool
          timeout: 600               # seconds, overrides --timeout for this tool
          include: ["apps/web/**"]   # only files matching (globs)
          exclude: ["**/*.gen.ts"]
        semgrep:                     # custom tool
          command: [semgrep, scan, --sarif, --quiet, --config, p/default, "."]   # argv list
          output: sarif              # the only supported format: SARIF 2.1.0 on stdout
          languages: [python, typescript]    # like lspconfig filetypes
          rootMarkers: [".semgrep.yml"]      # optional
          timeout: 600
    agent: { scope: server, candidates: 6, pairs: 3, freeReads: 6, budgetUsd: 2 }
    """)

FAKE_TOOL = textwrap.dedent("""\
    import json, sys
    findings = []
    for path in ("src/app.py", "src/other.py", "docs/conf.py"):
        findings.append({"ruleId": "fake-rule", "level": "error", "message": {"text": "fake  issue in " + path},
                         "locations": [{"physicalLocation": {"artifactLocation": {"uri": path}, "region": {"startLine": 1}}}]})
    findings.append({"ruleId": "noisy", "level": "note", "message": {"text": "noise"},
                     "locations": [{"physicalLocation": {"artifactLocation": {"uri": "src/app.py"}, "region": {"startLine": 2}}}]})
    json.dump({"version": "2.1.0", "runs": [{"tool": {"driver": {"name": "fake", "version": "9.9"}}, "results": findings}]},
              sys.stdout)
    """)


def quiet(_):
    pass


def validate(text: str) -> tnil.LintConfig:
    return tnil.validate(parse_yaml(text, extended=True), "config.yml")


def files(*specs):
    return [SourceFile(path=p, language=lang, is_test=False) for p, lang in specs]


def ctx_for(file_list):
    return ScanContext(root=Path("/nonexistent"), files=file_list, cache=Path("/tmp"), work=Path("/tmp"), jobs=1, timeout=10)


def run_cli(argv):
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        code = cli.main(argv)
    return code, err.getvalue()


class ParseTest(unittest.TestCase):
    def test_full_example_parses_and_validates(self):
        raw = parse_yaml(EXAMPLE, extended=True)
        self.assertEqual(raw["history"], {"months": 12, "maxCommitFiles": 50, "minShared": 5, "minDegree": 0.3})
        self.assertEqual(raw["groups"]["genericNames"], {"add": ["platform"], "remove": ["app"]})
        self.assertEqual(raw["fixFirst"]["suppress"][0]["paths"], ["src/main/java/**/legacy/**"])
        self.assertEqual(raw["lint"]["tools"]["semgrep"]["command"][-1], ".")
        lint = tnil.validate(raw, "config.yml")
        self.assertEqual(lint.backends, ["eslint", "pmd", "lizard"])
        self.assertEqual(lint.exclude, ["**/migrations/**"])
        self.assertEqual(lint.rules["pmd/GodClass"].severity, "error")
        self.assertFalse(lint.rules["eslint/no-console"].enabled)
        self.assertEqual(lint.tools_by_language, {"java": ["pmd", "lizard"], "typescript": ["eslint"], "python": []})
        self.assertEqual(lint.tools["eslint"].timeout, 600.0)
        self.assertFalse(lint.tools["eslint"].custom)
        semgrep = lint.tools["semgrep"]
        self.assertTrue(semgrep.custom)
        self.assertEqual(semgrep.command, ["semgrep", "scan", "--sarif", "--quiet", "--config", "p/default", "."])
        self.assertEqual((semgrep.languages, semgrep.root_markers), (["python", "typescript"], [".semgrep.yml"]))
        self.assertIn("lint.rules.pmd/GodClass.severity", lint.keys)
        self.assertEqual(lint.keys, sorted(lint.keys))

    def test_extended_yaml_features(self):
        self.assertEqual(parse_yaml('a: {b: [1, 2], "c/d": {e: f}, g: 1.5}\n', extended=True),
                         {"a": {"b": [1, 2], "c/d": {"e": "f"}, "g": 1.5}})
        self.assertEqual(parse_yaml('"x/y": 1\n\'a b\': [c]\n', extended=True), {"x/y": 1, "a b": ["c"]})
        self.assertEqual(parse_yaml("a: {}\n", extended=True), {"a": {}})

    def test_ignore_files_stay_strict(self):
        for text in ("a: {x: 1}\n", '"q": 1\n', "a: [[1]]\n"):
            with self.assertRaises(IgnoreError, msg=text):
                parse_yaml(text)
        self.assertEqual(parse_yaml("a: 0.3\n"), {"a": "0.3"})  # unchanged for ignore files

    def test_extended_errors(self):
        for text in ("a: {x: 1\n", "a: {x 1}\n", "a: {x: 1, x: 2}\n", "a: [1, {b: 2]\n"):
            with self.assertRaises(IgnoreError, msg=text):
                parse_yaml(text, extended=True)


class ValidationTest(unittest.TestCase):
    def assertConfigError(self, text, message):
        with self.assertRaises(tnil.ConfigError) as cm:
            validate(text)
        self.assertEqual(str(cm.exception), message)

    def test_errors_name_file_and_key(self):
        cases = [
            ("version: 2\n", "config.yml: version: must be 1, got 2"),
            ("lnit: {}\n", "config.yml: lnit: unknown key (known: version, lint, history, clustering, groups, drift, signals, fixFirst, rules, agent, llm)"),
            ("lint: {backend: [pmd]}\n", "config.yml: lint.backend: unknown key (known: backends, rulesets, tests, exclude, rules, toolsByLanguage, tools)"),
            ("lint: {backends: pmd}\n", "config.yml: lint.backends: must be a list of non-empty strings"),
            ("lint: {backends: [pdm]}\n", "config.yml: lint.backends: unknown value 'pdm' (known: eslint, pmd, checkstyle, lizard, ruff, dart)"),
            ("lint: {rulesets: [strict]}\n", "config.yml: lint.rulesets: unknown value 'strict' (known: baseline, repo)"),
            ("lint: {tests: yes}\n", "config.yml: lint.tests: must be true or false"),
            ('lint: {rules: {"GodClass": {enabled: false}}}\n', "config.yml: lint.rules.GodClass: name a rule as <backend>/<rule id>, for example pmd/GodClass"),
            ('lint: {rules: {"pdm/GodClass": {enabled: false}}}\n', "config.yml: lint.rules.pdm/GodClass: unknown backend 'pdm' (known: eslint, pmd, checkstyle, lizard, ruff, dart)"),
            ('lint: {rules: {"pmd/GodClass": {severity: fatal}}}\n', "config.yml: lint.rules.pmd/GodClass.severity: must be one of error, warning, note, got 'fatal'"),
            ('lint: {rules: {"pmd/GodClass": {level: error}}}\n', "config.yml: lint.rules.pmd/GodClass.level: unknown key (known: enabled, severity)"),
            ("lint: {toolsByLanguage: {jav: [pmd]}}\n", "config.yml: lint.toolsByLanguage.jav: unknown language (known: c, cpp, csharp, dart, go, java, javascript, kotlin, php, python, ruby, rust, scala, swift, typescript)"),
            ("lint: {toolsByLanguage: {java: [semgrep]}}\n", "config.yml: lint.toolsByLanguage.java: unknown tool 'semgrep': neither a built-in backend (eslint, pmd, checkstyle, lizard, ruff, dart) nor defined under lint.tools"),
            ("lint: {toolsByLanguage: {java: [eslint]}}\n", "config.yml: lint.toolsByLanguage.java: eslint does not analyse java (it analyses typescript, javascript)"),
            ("lint: {tools: {semgrep: {languages: [python]}}}\n", "config.yml: lint.tools.semgrep.command: required for a custom tool (semgrep is not a built-in backend: eslint, pmd, checkstyle, lizard, ruff, dart)"),
            ("lint: {tools: {semgrep: {command: [semgrep]}}}\n", "config.yml: lint.tools.semgrep.languages: required for a custom tool"),
            ("lint: {tools: {semgrep: {command: [semgrep], languages: [python], output: json}}}\n", "config.yml: lint.tools.semgrep.output: only sarif is supported, got 'json'"),
            ("lint: {tools: {eslint: {command: [x]}}}\n", "config.yml: lint.tools.eslint.command: only a custom tool takes command; eslint is a built-in backend"),
            ("lint: {tools: {eslint: {timeout: 0}}}\n", "config.yml: lint.tools.eslint.timeout: must be a positive number of seconds"),
            ("lint: {tools: {lizard: {rulesets: [repo]}}}\n", "config.yml: lint.tools.lizard.rulesets: unknown value 'repo' (known: baseline)"),
            ("lint: {tools: {eslint: {include: ['/abs/**']}}}\n", "config.yml: lint.tools.eslint.include: glob '/abs/**' must be a non-empty repository-relative path"),
            ("lint: {tools: {eslint: {enable: false}}}\n", "config.yml: lint.tools.eslint.enable: unknown key (known: enabled, rulesets, timeout, include, exclude, command, output, languages, rootMarkers)"),
        ]
        for text, message in cases:
            with self.subTest(text=text):
                self.assertConfigError(text, message)

    def test_other_sections_are_not_inspected(self):
        lint = validate("history: {months: banana}\nagent: {scope: 7}\n")
        self.assertIsNone(lint.backends)

    def test_custom_tool_names_are_valid_backends(self):
        lint = validate(textwrap.dedent("""\
            lint:
              backends: [pmd, semgrep]
              rules: {"semgrep/x": {severity: note}}
              tools:
                semgrep: {command: [semgrep], languages: [python]}
              toolsByLanguage: {python: [semgrep, ruff]}
            """))
        self.assertEqual(lint.backends, ["pmd", "semgrep"])

    def test_missing_file_and_dir_mean_defaults(self):
        self.assertIsNone(tnil.load_config(None).file)
        empty = Path(tempfile.mkdtemp())
        loaded = tnil.load_config(empty)
        self.assertEqual((loaded.dir, loaded.file, loaded.lint.keys), (empty, None, []))

    def test_load_reports_yaml_errors_with_path(self):
        d = Path(tempfile.mkdtemp())
        (d / "config.yml").write_text("lint:\n  backends: [pmd\n")
        with self.assertRaises(tnil.ConfigError) as cm:
            tnil.load_config(d)
        self.assertTrue(str(cm.exception).startswith(str(d / "config.yml") + ": line 2"))

    def test_find_config_dir(self):
        root = make_repo({"a.py": ""})
        self.assertIsNone(tnil.find_config_dir(root))
        (root / ".tnil").mkdir()
        self.assertEqual(tnil.find_config_dir(root), root / ".tnil")
        self.assertIsNone(tnil.find_config_dir(root, no_config=True))
        other = Path(tempfile.mkdtemp())
        self.assertEqual(tnil.find_config_dir(root, str(other)), other)
        with self.assertRaises(tnil.ConfigError):
            tnil.find_config_dir(root, str(other / "missing"))


class PlanTest(unittest.TestCase):
    def plan(self, text, explicit=None, trusted=False, rulesets_flag=False):
        return tnil.plan_tools(validate(text), explicit, trusted, rulesets_flag)

    def test_no_config_runs_every_registered_backend_unwrapped(self):
        backends, echo = self.plan("")
        self.assertEqual([b.name for b in backends], list(REGISTRY))
        self.assertFalse(any(isinstance(b, tnil.ConfiguredBackend) for b in backends))
        self.assertTrue(all(set(e["languages"].values()) == {"auto"} for e in echo))

    def test_tools_by_language_narrows_backends(self):
        backends, echo = self.plan("lint: {toolsByLanguage: {java: [pmd], python: []}}\n")
        by_name = {b.name: b for b in backends}
        echo = {e["tool"]: e for e in echo}
        # checkstyle and lizard are not listed for java: they lose it; lizard keeps its other languages (auto).
        self.assertNotIn("checkstyle", by_name)
        self.assertEqual(echo["checkstyle"]["status"], "not-run")
        self.assertNotIn("java", by_name["lizard"].languages)
        self.assertNotIn("python", by_name["lizard"].languages)
        self.assertEqual(echo["lizard"]["languages"]["typescript"], "auto")
        self.assertEqual(echo["pmd"]["languages"], {"java": "config"})
        self.assertNotIn("ruff", by_name)  # python: [] runs nothing on python
        self.assertIn("eslint", by_name)  # unlisted languages stay automatic
        self.assertEqual(echo["eslint"]["languages"], {"typescript": "auto", "javascript": "auto"})
        fs = files(("A.java", "java"), ("b.ts", "typescript"), ("c.py", "python"))
        self.assertEqual([f.path for f in by_name["pmd"].select_files(ctx_for(fs))], ["A.java"])
        self.assertEqual([f.path for f in by_name["lizard"].select_files(ctx_for(fs))], ["b.ts"])

    def test_tools_by_language_beats_lint_backends(self):
        backends, echo = self.plan("lint: {backends: [eslint], toolsByLanguage: {java: [pmd]}}\n")
        self.assertEqual([b.name for b in backends], ["eslint", "pmd"])
        self.assertEqual({e["tool"]: e["languages"] for e in echo}["pmd"], {"java": "config"})

    def test_explicit_backends_win_but_enabled_false_still_applies(self):
        text = "lint: {toolsByLanguage: {java: [pmd]}, tools: {checkstyle: {enabled: false}}}\n"
        backends, echo = self.plan(text, explicit=["checkstyle", "lizard"])
        self.assertEqual([b.name for b in backends], ["lizard"])
        self.assertIn("java", backends[0].languages)  # toolsByLanguage ignored with --backends
        self.assertEqual(echo[0], {"tool": "checkstyle", "status": "disabled", "reason": "lint.tools.checkstyle.enabled is false"})

    def test_disabled_tool_named_in_tools_by_language_never_runs(self):
        backends, _ = self.plan("lint: {toolsByLanguage: {java: [pmd]}, tools: {pmd: {enabled: false}}}\n")
        self.assertNotIn("pmd", [b.name for b in backends])

    def test_enabled_true_adds_a_tool_to_lint_backends(self):
        backends, _ = self.plan("lint: {backends: [eslint], tools: {ruff: {enabled: true}}}\n")
        self.assertEqual([b.name for b in backends], ["eslint", "ruff"])

    def test_include_exclude(self):
        backends, echo = self.plan('lint: {backends: [eslint], tools: {eslint: {include: ["apps/web/**"], exclude: ["**/*.gen.ts"]}}}\n')
        fs = files(("apps/web/a.ts", "typescript"), ("apps/web/x/b.gen.ts", "typescript"), ("lib/c.ts", "typescript"))
        self.assertEqual([f.path for f in backends[0].select_files(ctx_for(fs))], ["apps/web/a.ts"])
        self.assertEqual(echo[0]["include"], ["apps/web/**"])

    def test_tool_rulesets_unless_flag(self):
        backends, _ = self.plan("lint: {backends: [eslint], tools: {eslint: {rulesets: [repo]}}}\n")
        self.assertEqual(backends[0].run_rulesets, ("repo",))
        backends, _ = self.plan("lint: {backends: [eslint], tools: {eslint: {rulesets: [repo]}}}\n", rulesets_flag=True)
        self.assertIsNone(backends[0].run_rulesets)


class ConfiguredRunTest(unittest.TestCase):
    """ConfiguredBackend around a fake backend, through the real runner."""

    def setUp(self):
        self.root = make_repo({"src/A.java": "// TODO a\n", "other/B.java": "// TODO b\n", "legacy/C.java": "// TODO c\n"})

    def test_include_exclude_timeout_rulesets(self):
        tool = tnil.ToolConfig(name="fake", custom=False, timeout=7, include=["src/**", "legacy/**"], exclude=["legacy/**"])
        seen = {}

        class Recording(FakeBackend):
            def run(self, ctx, ruleset, fs):
                seen[ruleset] = ctx.timeout
                return super().run(ctx, ruleset, fs)

        backend = tnil.ConfiguredBackend(Recording("fake", ("java",)), ["java"], tool, run_rulesets=("repo",))
        result, _ = scan(self.root, [backend], rulesets=("baseline",), timeout=99, log=quiet)
        self.assertEqual([(r.ruleset, r.files_analyzed) for r in result.runs], [("repo", 1)])
        self.assertEqual(seen, {"repo": 7})
        self.assertEqual([f.path for f in result.findings], ["src/A.java"])

    def test_rule_overrides(self):
        backends = [FakeBackend("javalint", ("java",), "TODO"), FakeBackend("other", ("java",), "TODO")]
        rules = {"javalint/no-todo": tnil.RuleOverride(enabled=False), "other/no-todo": tnil.RuleOverride(severity="error"),
                 "other/missing": tnil.RuleOverride(severity="note")}
        overrides = tnil.RuleOverrides(rules)
        result, _ = scan(self.root, backends, log=quiet, postprocess=overrides)
        self.assertEqual({f.backend for f in result.findings}, {"other"})
        self.assertEqual({f.severity for f in result.findings}, {"error"})
        self.assertEqual([r.finding_count for r in result.runs], [0, 3])
        self.assertEqual(overrides.echo(), [
            {"rule": "javalint/no-todo", "enabled": False, "dropped": 3},
            {"rule": "other/missing", "severity": "note", "relevelled": 0},
            {"rule": "other/no-todo", "severity": "error", "relevelled": 3},
        ])

    def test_rule_overrides_on_a_findings_list(self):
        def f(backend, rule, sev):
            return Finding(backend=backend, ruleset="baseline", rule=rule, severity=sev, category="other", path="a", start_line=1, message="m")
        overrides = tnil.RuleOverrides({"eslint/no-console": tnil.RuleOverride(enabled=False),
                                        "pmd/GodClass": tnil.RuleOverride(severity="error"),
                                        "eslint/@typescript-eslint/no-explicit-any": tnil.RuleOverride(severity="note")})
        kept = overrides([f("eslint", "no-console", "warning"), f("pmd", "GodClass", "warning"), f("pmd", "GodClass", "error"),
                          f("eslint", "@typescript-eslint/no-explicit-any", "warning"), f("pmd", "Other", "warning")])
        self.assertEqual([(k.rule, k.severity) for k in kept], [("GodClass", "error"), ("GodClass", "error"),
                                                               ("@typescript-eslint/no-explicit-any", "note"), ("Other", "warning")])
        self.assertEqual(overrides.relevelled, {"pmd/GodClass": 1, "eslint/@typescript-eslint/no-explicit-any": 1})
        self.assertEqual(overrides.dropped, {"eslint/no-console": 1})


class CliTest(unittest.TestCase):
    """The scan command end to end with a custom tool only (no built-in backend runs: lint.backends is empty)."""

    REPO = {"src/app.py": "x = 1\ny = 2\n", "src/other.py": "z = 3\n", "docs/conf.py": "a = 1\n", "web/a.ts": "export {};\n",
            ".tnil/helper.py": "b = 1\n"}

    def setUp(self):
        self.root = make_repo(self.REPO, git=True)
        self.tool_dir = Path(tempfile.mkdtemp(prefix="lintagg-faketool-"))
        (self.tool_dir / "fake_tool.py").write_text(FAKE_TOOL)
        self.out = Path(tempfile.mkdtemp(prefix="lintagg-out-"))

    def write_config(self, extra_lint="", ignore=None, where=None):
        d = where or (self.root / ".tnil")
        d.mkdir(exist_ok=True)
        (d / "config.yml").write_text(textwrap.dedent("""\
            version: 1
            lint:
              backends: []
              rules:
                "fake/noisy": {enabled: false}
              tools:
                fake:
                  command: [%s, "%s"]
                  languages: [python]
                  timeout: 30
            %s""") % (json.dumps(sys.executable), self.tool_dir / "fake_tool.py", extra_lint))
        if ignore is not None:
            (d / "ignore.yml").write_text(ignore)
        return d

    def scan(self, *flags):
        code, err = run_cli(["scan", str(self.root), "--out", str(self.out), "--no-report", "--no-ignore"] + list(flags))
        data = json.loads((self.out / "findings.json").read_text()) if (self.out / "findings.json").exists() else None
        return code, err, data

    def test_custom_tool_needs_trust(self):
        self.write_config()
        code, err, data = self.scan()
        self.assertEqual(code, 0)
        self.assertEqual([(r["backend"], r["status"], r["reason"]) for r in data["runs"]],
                         [("fake", "skipped", tnil.UNTRUSTED)])
        self.assertEqual(data["findings"], [])
        self.assertIn("fake: skipped, untrusted config: pass --trust-config", err)
        self.assertFalse(data["config"]["trusted"])

    def test_custom_tool_end_to_end(self):
        self.write_config()
        code, err, data = self.scan("--trust-config")
        self.assertEqual(code, 0, err)
        run = data["runs"][0]
        self.assertEqual((run["backend"], run["status"], run["tool_version"], run["finding_count"], run["files_analyzed"]),
                         ("fake", "ok", "9.9", 3, 3))  # .tnil/helper.py is never source
        self.assertEqual(data["source_files"], {"python": 3, "typescript": 1})
        self.assertEqual([(f["path"], f["rule"], f["severity"], f["message"]) for f in data["findings"]], [
            ("docs/conf.py", "fake-rule", "error", "fake issue in docs/conf.py"),
            ("src/app.py", "fake-rule", "error", "fake issue in src/app.py"),
            ("src/other.py", "fake-rule", "error", "fake issue in src/other.py"),
        ])
        echo = data["config"]
        self.assertEqual(echo["dir"], ".tnil")
        self.assertEqual(echo["file"], ".tnil/config.yml")
        self.assertEqual(echo["rules"], [{"rule": "fake/noisy", "enabled": False, "dropped": 1}])
        self.assertEqual(echo["tools"], [{"tool": "fake", "languages": {"python": "auto"}, "custom": True,
                                          "timeout": 30.0, "status": "planned"}])
        log = json.loads((self.out / "run-log.json").read_text())
        self.assertEqual(log["config"], echo)
        first = (self.out / "findings.json").read_bytes()
        self.scan("--trust-config")
        self.assertEqual((self.out / "findings.json").read_bytes(), first)

    def test_custom_tool_per_tool_include_and_tools_by_language(self):
        self.write_config('  toolsByLanguage: {python: [fake]}\n')
        cfg = self.root / ".tnil" / "config.yml"
        cfg.write_text(cfg.read_text().replace("      timeout: 30\n", '      timeout: 30\n      exclude: ["docs/**"]\n'))
        code, err, data = self.scan("--trust-config")
        self.assertEqual(code, 0, err)
        self.assertEqual([f["path"] for f in data["findings"]], ["src/app.py", "src/other.py"])
        self.assertEqual(data["config"]["tools"][0]["languages"], {"python": "config"})

    def test_root_markers(self):
        cfg = self.write_config() / "config.yml"
        cfg.write_text(cfg.read_text().replace("      timeout: 30\n", '      timeout: 30\n      rootMarkers: [".fake.yml"]\n'))
        code, _, data = self.scan("--trust-config")
        self.assertEqual((data["runs"][0]["status"], data["runs"][0]["reason"]),
                         ("skipped", "no root marker at the repository root (.fake.yml)"))
        (self.root / ".fake.yml").write_text("")
        _, _, data = self.scan("--trust-config")
        self.assertEqual(data["runs"][0]["status"], "ok")

    def test_failing_custom_tool_is_reported(self):
        (self.tool_dir / "fake_tool.py").write_text("import sys\nprint('boom', file=sys.stderr)\nsys.exit(3)\n")
        self.write_config()
        code, _, data = self.scan("--trust-config")
        self.assertEqual(code, 1)
        self.assertEqual(data["runs"][0]["status"], "failed")
        self.assertIn("exited with 3 and printed no SARIF 2.1.0 document: boom", data["runs"][0]["reason"])

    def test_flags_beat_config(self):
        self.write_config('  tests: false\n  exclude: ["src/other.py"]\n  rulesets: [repo]\n')
        code, err, data = self.scan("--trust-config", "--exclude", "docs/*", "--rulesets", "baseline")
        self.assertEqual(code, 0, err)
        self.assertEqual([f["path"] for f in data["findings"]], ["src/app.py", "src/other.py"])
        self.assertEqual(data["config"]["superseded_by_flags"], ["lint.exclude", "lint.rulesets"])
        self.assertIn("lint.tests", data["config"]["overrides"])

    def test_config_values_apply_without_flags(self):
        self.write_config('  exclude: ["src/other.py"]\n  rulesets: [repo]\n')
        _, _, data = self.scan("--trust-config")
        self.assertEqual(data["runs"], [])  # fake supports baseline only; lint.rulesets: [repo] plans nothing
        self.write_config('  exclude: ["src/other.py"]\n')
        _, _, data = self.scan("--trust-config")
        self.assertEqual([f["path"] for f in data["findings"]], ["docs/conf.py", "src/app.py"])

    def test_explicit_backends_can_name_a_custom_tool(self):
        self.write_config()
        code, err, data = self.scan("--trust-config", "--backends", "fake")
        self.assertEqual(code, 0, err)
        self.assertEqual(len(data["findings"]), 3)
        code, err, _ = self.scan("--backends", "nope")
        self.assertEqual(code, 2)
        self.assertIn("unknown backend(s): nope", err)

    def test_config_error_exits_2(self):
        d = self.root / ".tnil"
        d.mkdir(exist_ok=True)
        (d / "config.yml").write_text("lint:\n  backend: [pmd]\n")
        code, err = run_cli(["scan", str(self.root), "--out", str(self.out), "--no-report"])
        self.assertEqual(code, 2)
        self.assertIn("%s: lint.backend: unknown key" % (d / "config.yml"), err)
        code, err = run_cli(["scan", str(self.root), "--out", str(self.out), "--no-report", "--config", str(self.root / "nope")])
        self.assertEqual(code, 2)

    def test_tnil_ignore_preferred_and_flags_win(self):
        ignore = "version: 1\nrepo: demo\nignore:\n  - category: docs\n    reason: Docs\n    globs: [docs/**]\n"
        self.write_config(ignore=ignore)
        code, err = run_cli(["scan", str(self.root), "--out", str(self.out), "--no-report", "--trust-config"])
        self.assertEqual(code, 0, err)
        data = json.loads((self.out / "findings.json").read_text())
        self.assertEqual(data["ignored"]["source"], "ignore.yml")
        self.assertEqual(data["config"]["ignore"], ".tnil/ignore.yml")
        self.assertEqual([f["path"] for f in data["findings"]], ["src/app.py", "src/other.py"])
        explicit = self.root / "explicit.yml"
        explicit.write_text(ignore.replace("docs/**", "src/other.py"))
        run_cli(["scan", str(self.root), "--out", str(self.out), "--no-report", "--trust-config", "--ignore", str(explicit)])
        data = json.loads((self.out / "findings.json").read_text())
        self.assertEqual(data["ignored"]["source"], "explicit.yml")
        self.assertIsNone(data["config"]["ignore"])
        self.assertEqual([f["path"] for f in data["findings"]], ["docs/conf.py", "src/app.py"])

    def test_config_dir_flag_and_no_config(self):
        elsewhere = Path(tempfile.mkdtemp(prefix="lintagg-cfg-"))
        self.write_config(where=elsewhere)
        _, _, data = self.scan("--trust-config", "--config", str(elsewhere))
        self.assertEqual(data["config"]["dir"], str(elsewhere))
        self.assertEqual(len(data["findings"]), 3)
        self.write_config()
        code, err = run_cli(["scan", str(self.root), "--out", str(self.out), "--no-report", "--no-ignore",
                             "--no-config", "--backends", "dart", "--quiet"])
        data = json.loads((self.out / "findings.json").read_text())
        self.assertNotIn("config", data)


class NoConfigEquivalenceTest(unittest.TestCase):
    def test_without_tnil_scan_inputs_match_the_old_defaults(self):
        root = make_repo({"a.py": ""})
        args = cli.build_parser().parse_args(["scan", str(root)])
        self.assertEqual((args.backends, args.rulesets, args.exclude, args.tests, args.config, args.no_config, args.trust_config),
                         (None, None, None, None, None, False, False))
        cfg = tnil.load_config(tnil.find_config_dir(root, args.config, args.no_config))
        self.assertIsNone(cfg.dir)
        backends, _ = tnil.plan_tools(cfg.lint, None, False, False)
        self.assertEqual([type(b) for b in backends], [type(b) for b in __import__("lintagg.backends", fromlist=["x"]).get_backends(list(REGISTRY))])

    def test_findings_json_has_no_config_key_without_tnil(self):
        root = make_repo({"src/A.java": "// TODO\n"})
        result, log = scan(root, [FakeBackend("javalint", ("java",))], log=quiet)
        self.assertNotIn('"config"', result.dumps())
        self.assertNotIn("config", log)


if __name__ == "__main__":
    unittest.main()
