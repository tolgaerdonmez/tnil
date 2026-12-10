"""The ``.tnil/`` config directory: the ``lint:`` section of ``config.yml`` and the tools it configures.

The directory is shared by the three tnil apps; the general reference is ``apps/depgraph/README.md``. This module reads
only ``version`` and ``lint:`` strictly; the other known top-level sections belong to depgraph, arch-agent and tnil and are
accepted without inspection. Every problem is a :class:`ConfigError` whose message reads
``<file>: <key path>: <message>``; the command line turns it into exit code 2.
"""

import dataclasses
import json
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

from .backends import REGISTRY, get_backend
from .backends.base import Backend, BackendOutput, ScanContext, SkipRun
from .files import LANGUAGE_BY_EXT, SourceFile
from .ignore import IgnoreError, compile_glob, parse_yaml
from .model import RULESETS, SEVERITIES, Finding
from .sarif import parse_sarif

CONFIG_DIR = ".tnil"
CONFIG_FILE = "config.yml"
IGNORE_FILE = "ignore.yml"
VERSION = 1
# Top-level sections other apps own; accepted here without inspection.
OTHER_SECTIONS = ("history", "clustering", "groups", "drift", "signals", "fixFirst", "rules", "agent", "llm")
LANGUAGES = tuple(sorted(set(LANGUAGE_BY_EXT.values())))
UNTRUSTED = "untrusted config: pass --trust-config"

_LINT_KEYS = ("backends", "rulesets", "tests", "exclude", "rules", "toolsByLanguage", "tools")
_TOOL_KEYS = ("enabled", "rulesets", "timeout", "include", "exclude")
_CUSTOM_KEYS = ("command", "output", "languages", "rootMarkers")
_RULE_KEYS = ("enabled", "severity")


class ConfigError(ValueError):
    pass


@dataclass
class ToolConfig:
    name: str
    custom: bool
    enabled: Optional[bool] = None
    rulesets: Optional[List[str]] = None
    timeout: Optional[float] = None
    include: List[str] = field(default_factory=list)
    exclude: List[str] = field(default_factory=list)
    command: List[str] = field(default_factory=list)
    output: str = "sarif"
    languages: List[str] = field(default_factory=list)
    root_markers: List[str] = field(default_factory=list)


@dataclass
class RuleOverride:
    enabled: bool = True
    severity: Optional[str] = None


@dataclass
class LintConfig:
    backends: Optional[List[str]] = None
    rulesets: Optional[List[str]] = None
    tests: Optional[bool] = None
    exclude: Optional[List[str]] = None
    rules: Dict[str, RuleOverride] = field(default_factory=dict)  # "<backend>/<rule>" -> override, sorted by key
    tools_by_language: Optional[Dict[str, List[str]]] = None
    tools: Dict[str, ToolConfig] = field(default_factory=dict)  # in file order
    keys: List[str] = field(default_factory=list)  # sorted dotted keys set in the file


@dataclass
class LoadedConfig:
    dir: Optional[Path]
    file: Optional[Path]  # config.yml, None when the directory has none
    lint: LintConfig


# ---------------------------------------------------------------- locating and reading


def find_config_dir(target: Path, flag: Optional[str] = None, no_config: bool = False) -> Optional[Path]:
    """``--config`` dir if given, else ``<target>/.tnil`` if it exists, else None. None with ``--no-config``."""
    if no_config:
        return None
    if flag:
        path = Path(flag)
        if not path.is_dir():
            raise ConfigError("%s: --config: not a directory" % flag)
        return path
    path = Path(target) / CONFIG_DIR
    return path if path.is_dir() else None


def ignore_file(dir: Optional[Path]) -> Optional[Path]:
    """``<dir>/ignore.yml`` when it exists."""
    if dir is None:
        return None
    path = dir / IGNORE_FILE
    return path if path.is_file() else None


def load_config(dir: Optional[Path]) -> LoadedConfig:
    """Read and validate ``<dir>/config.yml``; an absent directory or file means all defaults."""
    if dir is None or not (dir / CONFIG_FILE).is_file():
        return LoadedConfig(dir=dir, file=None, lint=LintConfig())
    path = dir / CONFIG_FILE
    try:
        raw = parse_yaml(path.read_text(encoding="utf-8"), extended=True)
    except (OSError, UnicodeDecodeError) as exc:
        raise ConfigError("%s: cannot read: %s" % (path, exc))
    except IgnoreError as exc:
        raise ConfigError("%s: %s" % (path, exc))
    return LoadedConfig(dir=dir, file=path, lint=validate(raw, str(path)))


def validate(raw, file: str) -> LintConfig:
    """Check ``version`` and the ``lint:`` section; reject unknown top-level keys."""
    if raw is None:
        return LintConfig()

    def err(key: str, message: str) -> ConfigError:
        return ConfigError("%s: %s: %s" % (file, key, message))

    if not isinstance(raw, dict):
        raise err("(top level)", "must be a mapping")
    for key in raw:
        if key not in ("version", "lint") + OTHER_SECTIONS:
            raise err(key, "unknown key (known: %s)" % ", ".join(("version", "lint") + OTHER_SECTIONS))
    if "version" in raw and (raw["version"] != VERSION or isinstance(raw["version"], bool)):
        raise err("version", "must be %d, got %r" % (VERSION, raw["version"]))
    if raw.get("lint") is None:
        return LintConfig()
    return _lint(raw["lint"], err)


# ---------------------------------------------------------------- validation of lint:


def _str_list(value, key: str, err, allowed: Optional[Sequence[str]] = None, globs: bool = False,
              non_empty: bool = False) -> List[str]:
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        raise err(key, "must be a list of non-empty strings")
    if non_empty and not value:
        raise err(key, "must not be empty")
    if len(set(value)) != len(value):
        raise err(key, "lists %r twice" % next(v for v in value if value.count(v) > 1))
    for v in value:
        if allowed is not None and v not in allowed:
            raise err(key, "unknown value %r (known: %s)" % (v, ", ".join(allowed)))
        if globs:
            try:
                compile_glob(v)
            except IgnoreError as exc:
                raise err(key, str(exc))
    return list(value)


def _mapping(value, key: str, err, allowed: Optional[Sequence[str]] = None) -> dict:
    if not isinstance(value, dict):
        raise err(key, "must be a mapping")
    if allowed is not None:
        for k in value:
            if k not in allowed:
                raise err("%s.%s" % (key, k), "unknown key (known: %s)" % ", ".join(allowed))
    return value


def _bool(value, key: str, err) -> bool:
    if not isinstance(value, bool):
        raise err(key, "must be true or false")
    return value


def _lint(raw, err) -> LintConfig:
    raw = _mapping(raw, "lint", err, _LINT_KEYS)
    cfg = LintConfig()
    keys: List[str] = []
    # Tools first: custom tool names are valid wherever a backend name is.
    builtins = {name: get_backend(name) for name in REGISTRY}
    if raw.get("tools") is not None:
        for name, value in _mapping(raw["tools"], "lint.tools", err).items():
            cfg.tools[name] = _tool(name, value, "lint.tools.%s" % name, err, builtins.get(name))
            keys.extend("lint.tools.%s.%s" % (name, k) for k in value)
    known = list(REGISTRY) + [n for n, t in cfg.tools.items() if t.custom]
    if raw.get("backends") is not None:
        cfg.backends = _str_list(raw["backends"], "lint.backends", err, known)
        keys.append("lint.backends")
    if raw.get("rulesets") is not None:
        cfg.rulesets = _str_list(raw["rulesets"], "lint.rulesets", err, RULESETS, non_empty=True)
        keys.append("lint.rulesets")
    if raw.get("tests") is not None:
        cfg.tests = _bool(raw["tests"], "lint.tests", err)
        keys.append("lint.tests")
    if raw.get("exclude") is not None:
        cfg.exclude = _str_list(raw["exclude"], "lint.exclude", err)
        keys.append("lint.exclude")
    if raw.get("rules") is not None:
        rules = _mapping(raw["rules"], "lint.rules", err)
        for rule_key in sorted(rules):
            where = "lint.rules.%s" % rule_key
            backend, _, rule = rule_key.partition("/")
            if not rule:
                raise err(where, "name a rule as <backend>/<rule id>, for example pmd/GodClass")
            if backend not in known:
                raise err(where, "unknown backend %r (known: %s)" % (backend, ", ".join(known)))
            value = _mapping(rules[rule_key], where, err, _RULE_KEYS)
            if not value:
                raise err(where, "set enabled or severity")
            override = RuleOverride()
            if "enabled" in value:
                override.enabled = _bool(value["enabled"], where + ".enabled", err)
            if "severity" in value:
                if value["severity"] not in SEVERITIES:
                    raise err(where + ".severity", "must be one of %s, got %r" % (", ".join(SEVERITIES), value["severity"]))
                if not override.enabled:
                    raise err(where + ".severity", "has no effect on a disabled rule")
                override.severity = value["severity"]
            cfg.rules[rule_key] = override
            keys.extend("%s.%s" % (where, k) for k in sorted(value))
    if raw.get("toolsByLanguage") is not None:
        by_lang = _mapping(raw["toolsByLanguage"], "lint.toolsByLanguage", err)
        cfg.tools_by_language = {}
        for lang, tools in by_lang.items():
            where = "lint.toolsByLanguage.%s" % lang
            if lang not in LANGUAGES:
                raise err(where, "unknown language (known: %s)" % ", ".join(LANGUAGES))
            names = _str_list(tools if tools is not None else [], where, err)
            for name in names:
                if name not in known:
                    raise err(where, "unknown tool %r: neither a built-in backend (%s) nor defined under lint.tools"
                              % (name, ", ".join(REGISTRY)))
                langs = cfg.tools[name].languages if name in cfg.tools and cfg.tools[name].custom else builtins[name].languages
                if lang not in langs:
                    raise err(where, "%s does not analyse %s (it analyses %s)" % (name, lang, ", ".join(langs)))
            cfg.tools_by_language[lang] = names
            keys.append(where)
    cfg.keys = sorted(keys)
    return cfg


def _tool(name: str, raw, where: str, err, builtin: Optional[Backend]) -> ToolConfig:
    custom = builtin is None
    raw = _mapping(raw if raw is not None else {}, where, err, _TOOL_KEYS + _CUSTOM_KEYS)
    if not custom:
        for k in raw:
            if k in _CUSTOM_KEYS:
                raise err("%s.%s" % (where, k), "only a custom tool takes %s; %s is a built-in backend" % (k, name))
    tool = ToolConfig(name=name, custom=custom)
    if "enabled" in raw:
        tool.enabled = _bool(raw["enabled"], where + ".enabled", err)
    if "rulesets" in raw:
        supported = RULESETS if custom else builtin.rulesets
        tool.rulesets = _str_list(raw["rulesets"], where + ".rulesets", err, supported, non_empty=True)
    if "timeout" in raw:
        t = raw["timeout"]
        if isinstance(t, bool) or not isinstance(t, (int, float)) or t <= 0:
            raise err(where + ".timeout", "must be a positive number of seconds")
        tool.timeout = float(t)
    if "include" in raw:
        tool.include = _str_list(raw["include"], where + ".include", err, globs=True)
    if "exclude" in raw:
        tool.exclude = _str_list(raw["exclude"], where + ".exclude", err, globs=True)
    if custom:
        if not re.fullmatch(r"[a-z][a-z0-9_-]*", name):
            raise err(where, "a custom tool name must be lower case letters, digits, '-' or '_'")
        if "command" not in raw:
            raise err(where + ".command", "required for a custom tool (%s is not a built-in backend: %s)"
                      % (name, ", ".join(REGISTRY)))
        if not isinstance(raw["command"], list) or not raw["command"] or not all(
                isinstance(a, (str, int, float)) and not isinstance(a, bool) and str(a) for a in raw["command"]):
            raise err(where + ".command", "must be a non-empty list of arguments")
        tool.command = [str(a) for a in raw["command"]]
        if raw.get("output", "sarif") != "sarif":
            raise err(where + ".output", "only sarif is supported, got %r" % raw.get("output"))
        if "languages" not in raw:
            raise err(where + ".languages", "required for a custom tool")
        tool.languages = _str_list(raw["languages"], where + ".languages", err, LANGUAGES, non_empty=True)
        if "rootMarkers" in raw:
            tool.root_markers = _str_list(raw["rootMarkers"], where + ".rootMarkers", err)
    return tool


# ---------------------------------------------------------------- tools to run


class ConfiguredBackend(Backend):
    """A built-in backend narrowed to some languages and globs, with its own timeout and rulesets."""

    def __init__(self, inner: Backend, languages: Sequence[str], tool: Optional[ToolConfig], run_rulesets=None):
        self.inner = inner
        self.name, self.tool, self.rulesets = inner.name, inner.tool, inner.rulesets
        self.languages = tuple(languages)
        self.run_rulesets = run_rulesets
        self.timeout = tool.timeout if tool else None
        self.include = [compile_glob(g) for g in (tool.include if tool else [])]
        self.exclude = [compile_glob(g) for g in (tool.exclude if tool else [])]

    def _ctx(self, ctx: ScanContext) -> ScanContext:
        return dataclasses.replace(ctx, timeout=self.timeout) if self.timeout else ctx

    def select_files(self, ctx: ScanContext) -> List[SourceFile]:
        return _narrow(self.inner.select_files(self._ctx(ctx)), self.languages, self.include, self.exclude)

    def run(self, ctx: ScanContext, ruleset: str, files: Sequence[SourceFile]) -> BackendOutput:
        return self.inner.run(self._ctx(ctx), ruleset, files)


def _narrow(files, languages, include, exclude) -> List[SourceFile]:
    return [f for f in files if f.language in languages
            and (not include or any(g.match(f.path) for g in include))
            and not any(g.match(f.path) for g in exclude)]


def _sarif_category(rule_id: str, rule: dict) -> str:
    return "other"


class CustomBackend(Backend):
    """A tool from ``lint.tools`` with a ``command``: run in the repository root, SARIF 2.1.0 read from stdout."""

    def __init__(self, tool: ToolConfig, languages: Sequence[str], trusted: bool, run_rulesets=None):
        self.config = tool
        self.name = self.tool = tool.name
        self.languages = tuple(languages)
        # A custom tool's command does not depend on the ruleset: it runs once per ruleset it names (default baseline).
        self.rulesets = tuple(tool.rulesets or ["baseline"])
        self.run_rulesets = run_rulesets
        self.trusted = trusted
        self.timeout = tool.timeout
        self.include = [compile_glob(g) for g in tool.include]
        self.exclude = [compile_glob(g) for g in tool.exclude]

    def select_files(self, ctx: ScanContext) -> List[SourceFile]:
        if not self.trusted:
            raise SkipRun(UNTRUSTED)
        if self.config.root_markers and not any((ctx.root / m).exists() for m in self.config.root_markers):
            raise SkipRun("no root marker at the repository root (%s)" % ", ".join(self.config.root_markers))
        return _narrow(ctx.files, self.languages, self.include, self.exclude)

    def run(self, ctx: ScanContext, ruleset: str, files: Sequence[SourceFile]) -> BackendOutput:
        timeout = self.timeout or ctx.timeout
        try:
            proc = subprocess.run(self.config.command, cwd=str(ctx.root), stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, timeout=timeout, shell=False)
        except subprocess.TimeoutExpired:
            raise RuntimeError("timed out after %ss: %s" % (timeout, self.config.command[0]))
        try:
            doc = json.loads(proc.stdout.decode("utf-8"))
            if not isinstance(doc, dict) or not isinstance(doc.get("runs"), list):
                raise ValueError("no runs")
        except ValueError:
            tail = proc.stderr.decode("utf-8", "replace").strip().splitlines()[-3:]
            raise RuntimeError("%s exited with %d and printed no SARIF 2.1.0 document%s" % (
                self.config.command[0], proc.returncode, (": " + " | ".join(tail)) if tail else ""))
        selected = {f.path for f in files}
        findings = [f for f in parse_sarif(doc, self.name, ruleset, ctx.root, _sarif_category) if f.path in selected]
        driver = (doc["runs"][0].get("tool", {}).get("driver", {}) if doc["runs"] else {})
        version = str(driver.get("semanticVersion") or driver.get("version") or "")
        return BackendOutput(tool_version=version, findings=findings)


def plan_tools(lint: LintConfig, explicit: Optional[List[str]], trusted: bool,
               rulesets_from_flag: bool) -> Tuple[List[Backend], List[dict]]:
    """Backends to run and, per tool, which languages it runs on and why.

    Precedence for which tools run: explicit ``--backends`` > ``lint.toolsByLanguage`` / ``lint.tools`` >
    ``lint.backends`` > every registered backend. ``enabled: false`` always wins. Order: as ``--backends`` or
    ``lint.backends`` list them, else registry order; then the remaining tools ``lint.toolsByLanguage`` or
    ``lint.tools`` add, built-ins in registry order before custom tools in the order they are defined.
    """
    tools = lint.tools
    customs = [n for n, t in tools.items() if t.custom]
    by_lang = lint.tools_by_language if explicit is None else None
    if explicit is not None:
        base = list(explicit)
    else:
        base = list(lint.backends) if lint.backends is not None else list(REGISTRY)
        base += [n for n in customs if n not in base]
        base += [n for n, t in tools.items() if not t.custom and t.enabled is True and n not in base]
    named = set(n for names in (by_lang or {}).values() for n in names)
    backends: List[Backend] = []
    echo: List[dict] = []
    order = base + [n for n in list(REGISTRY) + customs if n not in base]
    for name in order:
        tool = tools.get(name)
        if name not in base and name not in named:
            continue
        entry: dict = {"tool": name}
        if tool is not None and tool.enabled is False:
            entry.update(status="disabled", reason="lint.tools.%s.enabled is false" % name)
            echo.append(entry)
            continue
        own = tool.languages if tool is not None and tool.custom else get_backend(name).languages
        langs: Dict[str, str] = {}
        for lang in own:
            if by_lang is not None and lang in by_lang:
                if name in by_lang[lang]:
                    langs[lang] = "config"
            elif name in base:
                langs[lang] = "auto"
        entry["languages"] = langs
        if not langs:
            entry.update(status="not-run", reason="no language left (lint.toolsByLanguage)")
            echo.append(entry)
            continue
        run_rulesets = None
        if tool is not None and tool.rulesets is not None and not rulesets_from_flag:
            run_rulesets = tuple(tool.rulesets)
            entry["rulesets"] = list(tool.rulesets)
        if tool is not None and tool.custom:
            backend: Backend = CustomBackend(tool, list(langs), trusted, run_rulesets)
            entry["custom"] = True
            if not trusted:
                entry["reason"] = UNTRUSTED
        else:
            inner = get_backend(name)
            plain = tool is None and list(langs) == list(own)
            backend = inner if plain else ConfiguredBackend(inner, list(langs), tool, run_rulesets)
        if tool is not None:
            for k in ("timeout", "include", "exclude"):
                value = getattr(tool, k)
                if value:
                    entry[k] = value
        entry["status"] = "planned"
        backends.append(backend)
        echo.append(entry)
    return backends, echo


# ---------------------------------------------------------------- rule overrides


class RuleOverrides:
    """Drops disabled rules and re-levels others; counts what it changed per rule, for the run log."""

    def __init__(self, rules: Dict[str, RuleOverride]):
        self.rules = rules
        self.dropped: Dict[str, int] = {k: 0 for k in rules if not rules[k].enabled}
        self.relevelled: Dict[str, int] = {k: 0 for k in rules if rules[k].severity}

    def __call__(self, findings: List[Finding]) -> List[Finding]:
        kept = []
        for f in findings:
            key = "%s/%s" % (f.backend, f.rule)
            override = self.rules.get(key)
            if override is None:
                kept.append(f)
                continue
            if not override.enabled:
                self.dropped[key] += 1
                continue
            if override.severity and f.severity != override.severity:
                f.severity = override.severity
                self.relevelled[key] += 1
            kept.append(f)
        return kept

    def echo(self) -> List[dict]:
        out = []
        for key in sorted(self.rules):
            o = self.rules[key]
            if not o.enabled:
                out.append({"rule": key, "enabled": False, "dropped": self.dropped[key]})
            else:
                out.append({"rule": key, "severity": o.severity, "relevelled": self.relevelled[key]})
        return out


def display_path(path: Optional[Path], root: Path) -> Optional[str]:
    """Repository-relative when inside the scanned checkout, else as given."""
    if path is None:
        return None
    try:
        return Path(path).resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return str(path)


def make_postprocess(rules: Dict[str, RuleOverride]) -> Optional[Callable[[List[Finding]], List[Finding]]]:
    return RuleOverrides(rules) if rules else None
