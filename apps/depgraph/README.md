# Dependency graph and quality map (`depgraph`)

Builds the file-level dependency graph of a repository checkout, groups the files into feature groups and writes a static, offline viewer for it.
With a lint aggregator result file it adds a findings layer: where findings sit, what depends on problem code, how a rule spreads and which group dependencies cross into finding-heavy code.
It always adds an architecture layer: the repository's own declared rules checked over their whole scope (`rules/<repo>.yml`), the layer 1 rules of the [architecture research](../../hackathon/research/2026-11-27-architecture-analysis/layer-1-rules.md) (graph metrics, git history, class-level metrics), the [grouping drift](#grouping-drift) between the declared modules and the dependency graph, and a ranked "Fix first" list (issue #15).
The [Full report](#full-report) page shows the Fix-first list and every number behind it in tables; with an arch-reference-agent run the [Reference page](#reference-page) compares the current architecture with the generated reference architecture as two layered architecture diagrams.
Promoted from the dependency-graph spike; planned in the OpenSpec change [add-quality-map](../../hackathon/openspec/changes/add-quality-map/proposal.md), issue #6.

## Usage

[`apps/pipeline`](../pipeline/README.md) runs the linters, depgraph and the rule checks with one command; this page describes depgraph on its own.

Needs Node.js with npm.

```sh
cd apps/depgraph
npm ci
ARTEMIS=/path/to/artemis   # the Artemis checkout listed in .references, see REFERENCE.md
npm run depgraph -- "$ARTEMIS" --out out/artemis
npm run depgraph -- "$ARTEMIS" --findings /tmp/lintagg-artemis/findings.json --out out/artemis
npm run depgraph -- --help
```

| Option | Meaning |
| --- | --- |
| `<repo>` | Git checkout to analyse (default: current directory) |
| `--name <name>` | Repository name, which picks the default config files and is stored in `graph.json` (default: the checkout's directory name) |
| `--out <dir>` | Output directory (default `out/<repo name>/`, git-ignored) |
| `--features <file>` | Declared feature groups as YAML (default `features/<repo name>.yml` when it exists) |
| `--modules <file>` | The developers' declared modules as YAML ([format](modules/README.md); default `modules/<repo name>.yml` when it exists); adds them to the [groupings comparison](#clustering-cross-check) |
| `--findings <file>` | `findings.json` of the [lint aggregator](../lint-aggregator/README.md); adds the findings layer |
| `--agent-findings <file>` | `findings.json` of [arch-agent](../arch-agent/README.md); adds rule-check and reviewer findings to Fix first and node panels. A reviewer finding that answers a candidate of the reviewer's dossier shows as "Verdict" with the candidate and the signals that named it; one that no signal and no rule violation pointed at shows as "Beyond the metrics". The `ranked.json` of [arch-reference-agent](../arch-reference-agent/README.md) is read the same way: a finding only the reference architecture raised shows as "Reference architecture", one both sides found as "+ reference", with the compare agent's impact and effort |
| `--reference <dir\|file>` | An [arch-reference-agent](../arch-reference-agent/README.md) run directory (or its `reference.json`; `ranked.json` beside it is read too); adds the [Reference page](#reference-page) |
| `--rules <file>` | Repo-declared architecture rules as YAML (default `rules/<repo name>.yml` when it exists); format in [rules/README.md](rules/README.md) |
| `--ignore <file>` | Files to leave out as YAML (default `analysis/ignore/<repo name>.yml` of this repository when it exists); [format](../../analysis/ignore/README.md) |
| `--no-ignore` | Use no ignore file |
| `--history-months <n>` | Git history window for churn, hotspots, ownership and change coupling (default 12; `0` turns history off) |
| `--seeds <n>` | Runs per algorithm for the [clustering cross-check](#clustering-cross-check) (default 10) |
| `--no-clustering` | Skip the clustering cross-check (and the grouping drift) |
| `--no-viewer` | Write only the JSON files and `features.suggested.yml`, no viewer (no `index.html`, JavaScript or CSS) |
| `--drift-baseline <file>` | `drift.json` of an earlier build, for example of an older commit, to compare the [grouping drift](#grouping-drift) with |
| `--config <dir>` | [`.tnil` configuration directory](#tnil-configuration) to use instead of `<repo>/.tnil` |
| `--no-config` | Use no `.tnil` directory (neither `--config` nor `<repo>/.tnil`); the built-ins and by-name defaults apply |
| `--trust-config` | Run the group loader found in the configuration directory; it is code from the analysed repository and runs without a sandbox |
| `--group-loader <file>` | [Group loader](#group-loader) to run; naming it is explicit consent, `--trust-config` is not needed |
| `--print-config` | Print the resolved configuration as YAML (with the files it came from as comments) and exit; runs no loader and scans nothing |
| `init [<repo>]` | Subcommand: write a starter `<repo>/.tnil/`, see [init](#init) |

The output directory gets `graph.json`, `architecture.json`, `signals.json` (the [combined signals](#combined-signals-signalsjson)), `drift.json` (with clustering), `features.suggested.yml` and the viewer (`index.html`, `app.js`, `quality.js`, `lenses.js`, `arch.js`, `groupings.js`, `clusters.js`, `boxes.js`, `metrics.js`, `styles.css`, `cytoscape.min.js`, `graph-data.js`).
Open `index.html` directly from disk; it needs no server or network.
The output is deterministic: the same checkout, findings file and rules file give byte-identical files (the history window ends at the HEAD commit, not at the time of the run).
History needs the commits of the window: a shallow clone (`--depth 1`, the default in [REFERENCE.md](../../REFERENCE.md)) has none, so clone with `--shallow-since` or full history; the build warns when the window is truncated.

## .tnil configuration

A repository can carry its own configuration for depgraph, the [lint aggregator](../lint-aggregator/README.md) and [arch-agent](../arch-agent/README.md) in a `.tnil/` directory at its root, or in any directory passed with `--config <dir>`:

```text
.tnil/
  config.yml        # knobs for all three apps (below)
  features.yml      # declared feature groups, same format as features/<repo>.yml
  rules.yml         # repo-declared architecture rules, same format as rules/<repo>.yml
  modules.yml       # the developers' declared modules, same format as modules/<repo>.yml
  ignore.yml        # files to leave out, same format as analysis/ignore/<repo>.yml
  registry.yml      # arch-agent rule registry
  group-loader.js   # ESM hook that assigns feature groups (below)
```

Every file is optional. The `.tnil/` directory itself is never analysed: its files are not nodes of the graph.

**Precedence, per list file** (`features`, `rules`, `modules`, `ignore`, `group-loader`); list files are never merged, the first one found is used whole:

1. the explicit flag (`--features`, `--rules`, `--modules`, `--ignore`, `--group-loader`);
2. the file in the `--config <dir>`;
3. the file in `<repo>/.tnil/` (not consulted when `--config` is given);
4. today's default by repository name (`features/<repo>.yml`, `rules/<repo>.yml`, `modules/<repo>.yml`, `analysis/ignore/<repo>.yml`);
5. the built-ins (no file).

`--no-config` skips steps 2 and 3. `config.yml` is deep-merged key by key over the built-in defaults, so a file that sets one key keeps every other built-in.
An explicit `--history-months` or `--seeds` still wins over `config.yml`.

**Errors.** An unknown key, a wrong type, `version` other than 1, an unknown Fix-first kind or a `rules.<id>` that names no rule of the loaded rules file stops the build with exit code 2 and the message `<file>: <key path>: <message>`, for example `.tnil/config.yml: histroy: unknown key (allowed: ...)`. A typo never silently does nothing.

**Echo.** When a configuration directory, a group loader or an override is in play, `graph.json` (and the viewer data) carries a `config` block: the directory, each file used with its origin (`flag`, `config-dir`, `repo`, `builtin-by-name`) and SHA-256, the group loader's status (`none`, `ran` with assigned and excluded counts, `skipped-untrusted`), the dotted `config.yml` keys whose value differs from the built-in (`overrides`) and the number of Fix-first items the configuration suppressed.
Without any of them the output is byte-identical to a build without `.tnil` support.

### config.yml

Every key is optional; the values shown for `history`, `clustering`, `groups.minShare`, `groups.minAffinity`, `drift` and `fixFirst.limit` are the built-ins.
The lint aggregator reads the file with its own small YAML parser, so keep to plain YAML: block mappings and sequences, flow lists and mappings, and quoted keys when a key holds characters other than letters, digits, `_`, `.` and `-` (such as the `/` of a lint rule id).

```yaml
version: 1
history:                  # git history window and change-coupling thresholds
  months: 12              # --history-months overrides it; 0 turns history off
  maxCommitFiles: 50      # commits touching more files are left out of coupling
  minShared: 5
  minDegree: 0.3
clustering:
  seeds: 10               # --seeds overrides it
groups:                   # feature group inference
  genericNames:           # folder names that match only within one package
    add: [platform]
    remove: [app]
  structuralNames:
    add: []
    remove: []
  minShare: 0.6
  minAffinity: 2
drift:                    # grouping drift thresholds
  minDegree: 4
  minStable: 0.6
  splitShare: 0.6
  mixShare: 0.15
  minGroupFiles: 20
  minClusterFiles: 20
signals:                  # folder names of the entry and data-access layers (combined signals)
  entryLayers: [web, rest, controller]
  dataLayers: [repository, dao]
fixFirst:
  limit: 100
  kinds:                  # hotspot, boundary, cycle, coupling, drift, agent; a kind left out keeps its default
    hotspot:
      enabled: true
      max: 30             # most items of this kind; null = no cap
      minScore: 0
    coupling:
      enabled: false
  suppress:               # removes matching items; their count is echoed
    - kind: boundary                          # optional
      rule: module-access                     # optional
      paths: ["src/main/java/**/legacy/**"]   # picomatch globs, required
      reason: "Legacy package is being deleted in Q1"   # required
rules:                    # ids of rules in the rules file
  module-access:
    enabled: false        # leaves the rules check
lint:                     # read by the lint aggregator, see its README
  backends: [eslint, pmd, lizard]
  rulesets: [baseline]
  tests: true
  exclude: ["**/migrations/**"]
  rules:
    "pmd/GodClass":
      severity: error
    "eslint/no-console":
      enabled: false
  toolsByLanguage:        # a listed language runs exactly these tools; [] runs none
    java: [pmd, lizard]
    typescript: [eslint]
    python: []
  tools:                  # per-tool settings; a name that is no built-in backend defines a custom SARIF tool
    eslint:
      timeout: 600
      include: ["apps/web/**"]
    semgrep:
      command: [semgrep, scan, --sarif, --quiet, --config, p/default, "."]
      output: sarif
      languages: [python, typescript]
      rootMarkers: [".semgrep.yml"]
agent:                    # read by arch-agent, see its README
  scope: server
  candidates: 6
  pairs: 3
  freeReads: 6
  budgetUsd: 2
llm:                      # read by tnil: how it runs its LLM stages, see its README; its flags win
  enabled: true
  reference: true
  provider: claude-code   # or openrouter (the default), anthropic
  models:                 # reviewer, orchestrator, mapper, reducer, assigner, finder, synthesizer
    reviewer: claude-code/claude-haiku-5-5
    synthesizer: claude-code/claude-opus-5-5
  budgetUsd: 10
  maxParallelSubagents: 4
```

Fix first has no per-kind weight: it ranks on the priority and lets at most two items of one kind stand in any five places, so `max` and `minScore` are the knobs per kind.
depgraph checks only the shape of `lint` (types and unknown keys); which tools and languages exist, how `toolsByLanguage` and `tools` select tools, and the trust rule for custom tools are described in the [lint aggregator README](../lint-aggregator/README.md).

### Group loader

`group-loader.js` is an ES module whose default export decides a file's feature group before the features file and the inference see it:

```js
// ESM, synchronous, pure
export default function groupOf(file, ctx) {
  // file: { path, lang, test, loc, package }   (frozen)
  // ctx:  { repo, packages: string[] }         (frozen)
  const m = /^services\/([^/]+)\//.exec(file.path);
  if (m) return { group: `svc/${m[1]}`, reason: 'services/<name>/ convention' };
  if (file.path.startsWith('tools/')) return false; // never a feature group: lands in a bucket
  return null; // undecided: features.yml, then inference
}
```

- A string or `{ group, reason }` assigns the file; `false` keeps it out of every feature group; `null` or `undefined` leaves it to the features file and the inference, which only see the files the loader left undecided.
- Groups it creates have `source: "loader"` and the evidence `assigned by <file> (sha256 <first 8>): <n> files` with the three most common reasons.
- The build fails (exit code 2, naming the file that triggered it) when the default export is no function, the loader returns a Promise, a group name is not a string, empty or longer than 80 characters, the loader throws, a loader group's id equals a features file key, or two passes over all files give different answers ("group-loader is not deterministic").

**Trust.** A group loader is code from the analysed repository (or the `--config` directory), and depgraph runs it in its own process with full access to the file system and network: **there is no sandbox**.
A loader found in the configuration directory therefore runs only with `--trust-config`; without it the build warns on stderr, skips the loader and records `loader.status: "skipped-untrusted"`.
Passing a file with `--group-loader <file>` is explicit consent and needs no `--trust-config`.

### init

`npm run depgraph -- init [<repo>] [--out <dir>]` writes `<repo>/.tnil/` with a `config.yml` that lists every knob with its built-in value (commented out), an example `group-loader.js` and, when the output directory (default `out/<repo name>/`) holds the `features.suggested.yml` of an earlier build, a `features.yml` copied from it to start from.
It refuses to overwrite: when any of these files exists, it writes nothing and exits with code 2.

`--print-config` shows what a build would use: the merged `config.yml` (with `--history-months` and `--seeds` applied) as YAML, preceded by comments naming the configuration directory, every resolved file with its origin and hash, whether the group loader would run, and the overrides.

## Data flow

```text
checkout ──lintagg scan──> findings.json ─┐
checkout ──depgraph: scan, imports, groups ┴─> graph.json + graph-data.js (viewer data v2) ──> index.html
                                                                  quality.js (analytics in the browser) ┘
```

1. `src/scan.ts` lists tracked source files with line counts, `src/imports/` resolves Java, TypeScript, Angular template, HTTP, Python, Dart and [C-family include](#c-and-c-includes) dependencies, `src/groups/` builds feature groups.
   TypeScript and JavaScript specifiers resolve relative paths, tsconfig `baseUrl` and `paths`, and workspace packages (`@scope/pkg/sub`) through the package's `exports` map (conditions in order, `*` patterns, a `.d.ts` target maps to its `.ts` source), then its entry fields and `src/` conventions.
   Bundler suffixes (`./guide.md?raw`) are stripped, a directory specifier (`./`) means its index file, and a root-relative `/src/x.ts` is tried from the repository root, then from the importing file's package (Vite).
   An import of a repo file that is no scanned source file (JSON, Markdown, images) is an asset import and does not count as unresolved.
   The script parts of Astro, Vue and Svelte components (Astro frontmatter, `<script>` blocks) are parsed as TypeScript with their original line numbers.
   This took unresolved internal imports on dernek-monorepo from 279 to 1 (a test importing the library's build output) and added its 47 Astro pages to the graph; on Artemis from 196 to 85 (110 JSON imports are asset imports, `@tumaet/ui-angular/set-inputs` resolves through the exports map) and on webpack from 3,610 to 1,973 (`?query` suffixes and asset files in test cases), measured 2026-11-28.
   Python (`src/imports/python.ts`): `import` and `from ... import` statements anywhere in a file, read by a small tokenizer that skips strings and comments; every directory holding the first package of a dotted name is a candidate source root (repository root, `src/` layouts, an application folder run from its own directory such as a Firebase `functions/`), the root containing the importer wins, `from a import b` resolves to the submodule `a/b` when it exists, relative imports resolve against the importer's package; a dotted name below a plain module (`langfuse.callback` next to a repository file `config/langfuse.py`) and a name that only resolves to the importer itself are third-party, not unresolved. Dart (`src/imports/dart.ts`): `import`, `export` (with `if (dart.library.x)` alternatives), `part` and `part of` directives; `package:<name>/...` resolves through every tracked `pubspec.yaml`'s `name` to `<package>/lib/...`, other packages and `dart:` libraries are external; a part and its library get one edge from the library to the part, never a two-file cycle.
   `src/ignore.ts` reads the repository's [ignore file](../../analysis/ignore/README.md): imports are resolved over every scanned file, then the ignored files and every edge touching them leave the graph, so nothing downstream (findings, metrics, history, clustering, groupings) sees them and an import of an ignored file is not counted as unresolved.
   `graph.ignored` (and the viewer data's `ignored` block) holds per category the tracked files matched, the source files and lines left out, the reasons and a few examples; the repository summary in the viewer shows it under "Left out".
2. `src/findings.ts` reads `findings.json` (`schema_version` 1), attaches each finding to the graph file with the same repository-relative path and records per file which lint aggregator runs analysed it.
   Findings on ignored files (from a scan without the ignore file) are dropped and counted apart from unmatched ones.
   The build prints attached and unmatched counts and warns when `findings.target.commit` differs from the checkout's `HEAD`; the viewer data carries that flag.
3. `src/clustering/` compares the feature groups with Louvain and Leiden groupings of the file graph and stores the result as `graph.clustering` (see below).
4. `src/viewer/emit.ts` writes the viewer data (`v: 3`): column-oriented files and edges, plus the optional `clustering` block (as in `graph.json`) and the optional `findings` block (interned rule, backend, category and message tables, one column per finding field, a coverage bitmask per file, the runs and unmatched counts).
   `graph.json` does not contain findings.
5. `src/arch/` computes the architecture layer and writes it to `architecture.json` and the viewer data (`arch` block): `rules.ts` checks the repo-declared rules, `metrics.ts` the graph metrics (with a declaration scan for abstractness) for the feature groups and the developer modules, `history.ts` reads `git log --numstat` for the window, `classlevel.ts` reuses lizard metrics and PMD GodClass findings from `findings.json`, `src/drift/` the grouping drift over every clustering run, `fixfirst.ts` ranks the root causes, `evidence.ts` adds their lines and code, and `signals.ts` combines the metrics into the per-file and per-module-pair signals of `signals.json`. `src/viewer/assets/arch.js` presents it in the Fix first view (the Architecture lens), `metrics.js` on the Full report page.
6. `src/viewer/assets/quality.js` computes every number the lenses show from the viewer data and the active filters (pure functions, no DOM; its header comment documents the API). `app.js` draws the graph and `lenses.js` the lens switch, filters, legends and lens panels.

### C and C++ includes

`src/imports/cpp.ts` reads `#include` and `#import` of C, C++ and Objective-C files, outside comments and raw strings.
Compiler include paths are not known, so a quoted include is looked up next to the including file, then from the repository root, then as a file whose path ends in it (the closest to the includer; a bare file name with several equally close candidates stays unresolved).
An angled include resolves only from the repository root (a path with a directory) or below an `include/` directory; anything else is a system or third-party header.
Every branch of a preprocessor conditional is read, includes written as macros are skipped, and an implementation file is not linked to the files that include its header.
On Godot (2026-11-28, without an ignore file) this finds 18,896 dependencies where there were 799; of 420 unresolved internal includes, 300 name generated `.gen.*` headers that are not tracked and 92 `.inc` files, which are not scanned.

### Third-party code

The scan leaves out `node_modules/`, `vendor/`, `third_party/`, `third-party/`, `thirdparty/` and `3rdparty/`.
The last four names do not count inside a JVM source root (`src/main/java/.../thirdparty/` is a package of the product).

### Feature groups

Groups come from three sources, in this order of trust: a declared features file (`--features`, picomatch globs per group), directory names that recur across feature roots (for example `src/main/java/.../exam/` and `src/main/webapp/app/exam/`), and import-graph placement of leftovers.
Leftover files are never grouped across feature roots, and the files of a separate package (a feature root no directory group reaches, such as a UI library) join only that package's group, so a library's component is not filed under the app feature that uses it most.

Workspace packages (the package roots of the [bucket rules](#non-feature-buckets): directories with a `package.json`, `pom.xml` or `build.gradle(.kts)`, such as `apps/*` and `libs/*` of a bun, pnpm or turbo monorepo) shape the inference in four ways:

- Generic and structural folder names (`utils`, `components`, `pages`, `layout`, `state`, `modules`, ...; `GENERIC_NAMES` and `STRUCTURAL_NAMES` in `src/groups/util.ts`) match only within one package: `apps/admin/src/components/layout/` and `libs/editor/src/editor/layout/` share a name, not a feature. Feature names (`announcements` under `apps/api/src/modules/` and `apps/web/src/components/`) still join across packages.
- A leftover file of a package joins only groups that already hold files of that package; a Louvain cluster that spans packages is decided per package, so a UI kit's components do not ride along into the app feature that imports them.
- Leftover clusters are merged per package and named after it (`ui`, `api`, `canva-editor`), never after a container folder such as `components/` or `modules/`; when one folder of the package holds at least 90% of the cluster, its last meaningful name is added (`editor/apksig` for the signing library vendored into Godot's Android editor module).
- An inferred group with at least 90% of its files in one package carries the package in its name (`canva-editor/text`, id `canva-editor-text`), so the many small features of a monorepo say where they live; a group spanning packages keeps its plain name.

On dernek-monorepo (a bun monorepo with `apps/*` and `libs/*`, 2026-11-28) this turned 30 groups named after folders (`modules`, `components`, `features`, `pages` and `pages-2`, one `layout` group joining an admin app and an editor library) into 28 groups named after packages and their features (`api`, `api/facebook`, `ui`, `rich-text`, `canva-editor/text`, `announcements` across API, web and admin).
On the challenge repositories (same commits, 2026-11-28) the change is small: Artemis keeps the same 41 groups with the same files and the same top 10 of Fix first; webpack keeps its 86 groups and top 5, with 55 of 52,553 files moving (the HMR runtime in `hot/` and a wasm example package no longer ride along into the `hot-cases` and `examples` test groups, `.changeset/` goes to `config`); on Godot the vendored `apksig` library, split before into `apksig` and `apksig-2`, becomes one group `editor/apksig` (102 instead of 103 groups).
A file matched by several declared groups goes to the first one in the features file; the groups keep the order of the YAML file, also for integer-like keys such as `"2024"` (which a plain JavaScript object would list first).
Each run writes `features.suggested.yml` with the groups it found; copy it to `features/<repo>.yml` and edit it to fix the grouping.
For Artemis there is no declared file yet, so all 41 groups are inferred (41 without the ignore file too).

Group metrics count production files only, so they agree with `architecture.json`: `files`, `loc` and `languages` are the group's non-test files, and its test files are counted in `metrics.tests` (they keep their group membership).
Group edges, cohesion, `dependsOn` / `dependedOnBy` and group cycles use edges between production code files (not tests, a code language: the population of the architecture layer), so the group pairs with edges both ways in `graph.json` are exactly the mutual group pairs in `architecture.json` (206 on Artemis, 207 without the ignore file).
On Artemis `hyperion` has 516 production and 284 test files, `shared` 5 production and 65 test files (test architecture infrastructure), and `pageobjects` only test files (Playwright page objects).
Group cycles are strongly connected components of the group graph; `largestCycle` gives the size of the largest one against the number of feature groups (on Artemis one cycle of 38 of 41 groups), which says more than the number of cycles.

#### Non-feature buckets

Generated code, templates, CI, configuration, scripts, docs and test files no feature group claimed are not product features.
Every file without a feature group gets a bucket from fixed path and language rules in `src/groups/buckets.ts` (the first matching rule wins; the module's header has the full table):

1. `generated`: the scan found a generated-code marker in the file's leading comment block (the first 15 lines and 2 KB, comments only, never code or strings): `auto-generated`, `@generated`, upper-case `DO NOT EDIT`, `This file was generated`, or a comment line starting with `Generated by`.
2. `templates`: a `${...}` or `{{...}}` placeholder in a directory or file name, or a `template(s)/` directory below `resources/`.
3. `ci`, `scripts`, `docs`, `config`: the top-level directory (`.github/`, `deployment/`, `docker/`, `helm/` / `scripts/`, `supporting_scripts/`, `tools/`, `gradle/`, and the coding-agent folders `.agents/`, `.claude/`, `.cursor/`, ... whose skills ship example code / `docs/`, `documentation/` / `config/`, `.idea/`, `.vscode/`, and any other hidden top-level directory such as `.storybook/`), then the directory directly below a package root (`packages/ui/scripts/`), or a CI file name anywhere (`Dockerfile*`, `docker-compose*.yml`, `.gitlab-ci*.yml`, ...).
   A package root is a directory other than the repository root with a `package.json`, `pom.xml` or `build.gradle(.kts)` among the tracked files, outside test, template and `node_modules/` or `vendor/` directories. Directories deeper down never count, so a Java `config` package (`src/main/java/.../config/`) or a webapp `charts/` folder stays in its feature group.
4. Fallbacks for files no group claimed: a test file (a test directory such as `test/` or `__tests__/`, or a test file name such as `*.spec.ts` or `*Test.java`) goes to `tests`; then a `template(s)/` directory anywhere (`templates`), a `resources/` or `liquibase/` directory (`config`), shell, batch and Gradle scripts and Python, Ruby or Perl outside the feature roots (`scripts`), YAML, XML, TOML, properties, `*.config.*` and top-level dotfiles (`config`), and `other` for the rest.

Rules 1 to 3 also keep files out of the inferred groups: the directory and import-graph steps skip them and the edges that touch them, so they neither start a group nor join one (a declared group may still claim templates and the CI, scripts, docs and config directories, never generated files).
Test files are not kept out: they join feature groups as before, and only the test files no group claimed (helpers, fixtures, test-case configurations) land in `tests`.
Java package resolution skips templates as well (`src/imports/java.ts`), so a template class with a placeholder package is neither an import target nor attached by imports.
Without the ignore file this removes on Artemis the `openapi` group (438 generated client files), `templates`, `supporting-scripts`, `github`, `rules` (`config/eslint/rules/`), `documentation` and `lms-comparison`, and moves 24 exercise template files out of `hyperion`, 24 Jenkins build templates out of `jenkins` and 11 benchmark scripts out of `hyperion`.
Without the ignore file the 1,746 files outside feature groups split into generated 439 files (7,091 LOC), templates 444 (15,376), ci 185 (15,457), config 260 (36,990, mostly Liquibase changelogs and the OpenAPI spec), scripts 214 (31,795), docs 53 (7,565), tests 114 (7,127: client test helpers, test resources and the Playwright setup) and other 37 (3,897, mostly the app shell's CSS and HTML and the build scripts of `packages/tum-aet-ui/`).
With `analysis/ignore/artemis.yml` (the default) most of these files are left out before grouping, and 83 remain outside feature groups: ci 1, config 4, tests 59 (client test helpers) and other 19 (`src/main/webapp/content/`, the app shell). The buckets matter most for repositories without an ignore file: on webpack 3,673 files land in tests 3,345 (test fixtures and test-case configurations), other 122 and config 79 (mostly `examples/`), scripts 37, ci 28, templates 14 and generated 48.
The package-root rule moves no Artemis or webpack file; on Godot it moves one Gradle wrapper file below `platform/android/java/` from `config` to `scripts`, and no repository loses a file from a feature group to it.

### Analysis coverage

`findings.json` has no list of analysed files per backend, so coverage is derived and recorded per run (backend + ruleset):

- The discovered files are the `file_metrics` paths when they account for every discovered file (`sum(source_files)`, true whenever lizard ran); otherwise the lint aggregator's discovery rules (language by extension, excluded directories and globs) are applied.
- A run with status `ok` analysed a discovered file when the file's language is one of the backend's languages: ESLint TypeScript and JavaScript, PMD and Checkstyle Java, ruff Python, dart (the Dart analyzer) Dart, lizard 15 languages including Python and Dart (complexity and size only).
- A run that analysed fewer files than were discovered in its languages is marked partial (for example a repository ruleset with its own scope); the viewer cannot tell which files it skipped.

A file no selected run analysed is shown as "not analysed", never as clean, and is left out of densities and rankings.

### Clustering cross-check

Are the feature groups what the dependency graph itself would group together?
`src/clustering/` groups the files with community detection, which never sees directory names or groups, and compares the result with the feature groups.
It answers the question behind issue #8; the architecture research found such groupings unstable between seeds, so they are a cross-check that shows which groups do not stand alone, never a score.

- **Graph**: production files (tests and generated files are left out; a file is generated when the scan finds a generated-code marker in its leading comment), all edge kinds, undirected. A file pair's weight is the number of directions in which one depends on the other (1 or 2), however many import lines are behind it. Files without any dependency are left out and counted as unconnected (generated files are not counted there).
- **Algorithms**: Louvain (`graphology-communities-louvain`, seeded mulberry32 rng) and Leiden (`ngraph.leiden`, `randomSeed`, refinement off: see [Known limits](#known-limits)), both maximising modularity at resolution 1, each run with seeds 1 to `--seeds`.
- **Comparison**: per seed, NMI and ARI against the feature groups over the files that have a group, and modularity on the same graph; for the feature groups, modularity with each unassigned file as a group of its own; stability as pairwise ARI and NMI between seeds. NMI and ARI are 1 for the same grouping and about 0 for unrelated ones.
- **Reference grouping**: the run with the highest modularity (lowest seed on ties). Its clusters are numbered 1, 2, ... by size and described both ways: which groups each cluster mixes, and how each group is split over clusters. `membership` gives each file's cluster (0 = not clustered), aligned with `graph.files`.

The result is deterministic: the same graph gives the same `graph.clustering`.
With a modules file (`modules/<repo>.yml`, [format](modules/README.md)) the developers' declared modules are a third grouping of the same files, and every pair of groupings is compared (NMI and ARI over the files in both, stored as `clustering.groupings` and `clustering.pairs`).

In the viewer, **Compare groupings** (in the More menu, key `C`) opens the comparison on one regrouped graph and regroups the graph until it is closed again (Close, `C` or Escape), which restores the lens view (`src/viewer/assets/boxes.js` draws the regrouped panes). While it is open, `body` has the class `compare`, so the top bar can show that no main view is active. The regrouped panes cover the whole stage, the breadcrumbs included, so no node of the main graph shows through:

- **Group the graph by** Louvain clusters, Leiden clusters, developer modules or feature groups (the picker in the pane's toolbar; the default view starts with Louvain): the chosen grouping's groups become the boxes and every file sits in its group, so switching grouping visibly regroups the files. Files without a group share one box ("Not clustered": tests and files without dependencies; "No module"), and files without a feature group get one box per non-feature bucket ("not a feature: config and resources", "...: CI and deployment", "...: generated code", "...: tests", and so on; one "Not a feature" box when the data has no buckets); the dependencies of these boxes are drawn faintly. Calculated clusters under 5 files are folded into one "small clusters (n)" box (double border), which opens into their files like any other box. Boxes are sized by files; the arrows between them add up the file dependencies, and the threshold slider hides light ones as in the feature-group overview. The layout is seeded, so the same data gives the same picture.
- **Box names**: a calculated cluster is named by what its files are in the feature groups (files without a feature group count as their bucket, for example "generated"), with shares of all its files: "mixed (a, b, …)" with its two largest groups when the largest holds less than 30%, else the largest and up to two more that each hold at least 10%, joined with "+". When at least 80% of its files sit under one side of the repository, the side prefixes the name: the side is the first folder below the trunk of all clustered files (the deepest folder holding 80% of them, `src/main` on Artemis), named `client` for `webapp`, `web`, `frontend`, `client` or `ui`, `server` for `java`, `kotlin`, `backend` or `server`, else by the folder itself. Then come its number and file count, for example "client: mixed (exercise, programming, …), #1 · 2,698 files" or "server: atlas + lecture + iris, #5 · 398 files". `groupings.js` (`clusterName`, `sideOf`, `dominantPrefix`) holds the rule as pure functions.
- **Colours**: every box and file is a pie of a second grouping, so mixing is visible: of the feature groups when the boxes are calculated clusters, of the first calculated clustering (Louvain) when they are developer modules or feature groups. The 12 largest groups get their own colour (a legend lists them), smaller ones share grey; files that are not compared (no dependencies) are dashed and grey. Generated files (a generated-code marker) never get a colour: they count as not compared, are drawn dashed and neutral, and their tooltips and panels carry a "generated" tag.
- **Opening a box** (double-click): its files, coloured by that second grouping, with the edges between them and the 16 most connected other boxes around it at their overview bearing. A box with more than 150 files first shows one bundle per colour group (at most 24), and double-clicking a bundle opens its largest 200 files. Escape or the pane's breadcrumb goes back.
- **Side by side** (under "Method and agreement", View: 2, 3 or 4 panes): two to four panes, each with its own grouping picker (two panes start as developer modules and Louvain clusters). Hovering a box or file lights up the same files in the other panes, and clicking one keeps them lit in every pane and lists where they sit in each grouping; clicking an arrow lists its file-level dependencies with their lines. Each pane starts with its own threshold; moving the slider sets one for all.
- **Pies on feature groups instead** (under "Method and agreement") keeps the earlier view: the feature-group boxes of the main graph, each drawn as a pie of the groups its files belong to in the chosen grouping (**Colour the graph by**), on the same layout as the lenses; inside an opened group, files take their group's colour and folders are pies.
- The panel's first screen holds Close and a one-line note, the only place that says what the boxes and their pies are (the grouping picker is the pane toolbar's; the panel shows one only for the pies view, which has no toolbar); below it come the calculated clusters, largest first. A collapsed **Method and agreement** section holds the explanation and the cluster naming rule, the view modes (one graph, 2 to 4 panes, pies), how much each pair of groupings agrees (NMI and ARI; a pair that agrees by construction, such as developer modules and feature groups cut at the same folder level, gets no row, only one line with the reason), the groupings with their group counts and modularity, the matrix of where the files of one grouping go in another (rows and columns can be any grouping; picking a pair in the agreement table maps that pair) and the seeds. Clicking a cell or a row name lights up those files on the graph: each node shows its share of them and the rest fade, and the line under the breadcrumb ("Compare groupings", followed by "/ n groupings side by side" with more than one pane) names what is highlighted. The legend only names the colours. The highlight panel has a "← Compare groupings" link back to the comparison and Close.
- A cluster, module or group chip anywhere in the panels opens the same highlight, with where those files sit in every grouping.
- **Seeds**: per algorithm, the reference run's cluster count with the range over the seeds, and the seed-to-seed ARI as the mean over every pair of seeds with the lowest pair; the repository summary repeats both, for example "Louvain: 42–65 clusters over 10 seeds, seed-to-seed ARI 0.79 (min 0.58)".

While the comparison is open, group and file panels list the groups of each grouping they fall into (while it is closed, a group panel keeps this in a collapsed "Groupings compared" section); the repository summary says in one plain sentence how well the calculated clusters agree with the modules. Louvain, Leiden, NMI and ARI appear only inside Compare groupings and the report's advanced Clusters tab.
The test and edge-kind filters do not change these numbers.

Artemis `d8fc451` with `analysis/ignore/artemis.yml` (10 seeds; groups and modularity of the reference run, the other columns as mean with the range or minimum over seeds or seed pairs):

| Graph | Grouping | Groups (range over seeds) | Modularity | NMI vs groups | ARI vs groups | Seed-to-seed ARI |
| --- | --- | --- | ---: | --- | --- | --- |
| All languages, 8,057 files | Feature groups | 40 | 0.43 | - | - | - |
| | Louvain | 47 (42 to 65) | 0.63 | 0.37 (0.36 to 0.40) | 0.07 | 0.79 (min 0.58, max 0.97) |
| | Leiden | 74 (32 to 78) | 0.62 | 0.42 (0.40 to 0.44) | 0.10 | 0.55 (min 0.38, max 0.74) |
| Java only, 4,289 files | Feature groups | 32 | 0.47 | - | - | - |
| | Louvain | 21 (21 to 24) | 0.58 | 0.55 (0.53 to 0.57) | 0.29 | 0.52 (min 0.39, max 0.77) |
| | Leiden | 27 (24 to 30) | 0.57 | 0.56 (0.54 to 0.58) | 0.30 | 0.50 (min 0.41, max 0.60) |

The groupings of the same 8,057 files (all languages):

| Pair | NMI | ARI |
| --- | ---: | ---: |
| Louvain clusters and developer modules | 0.36 | 0.07 |
| Louvain clusters and feature groups | 0.37 | 0.07 |
| Leiden clusters and developer modules | 0.42 | 0.10 |
| Leiden clusters and feature groups | 0.43 | 0.10 |
| Developer modules and feature groups: same by construction | (1.00) | (1.00) |
| Louvain and Leiden clusters | 0.69 | 0.64 |

On Artemis the developer modules and the inferred feature groups are the same grouping by construction, not two groupings that happen to agree: both cut at the folder directly below `artemis/` (server) and `app/` (client), and the module name equals the feature group for 99.9% of the 7,835 files in both. Their NMI and ARI of 1.00 are therefore no evidence for either grouping. depgraph detects this deterministically and marks the pair with `byConstruction` (a plain-language reason) in `clustering.pairs`; the CLI prints "same by construction" for it instead of the numbers. The rule: the feature groups are inferred (not from a features file) and, over the files labelled in both, at least 95% have a module name equal to their feature group id. Declared feature groups that match the modules are never marked, because someone chose them. Code outside the declared modules either forms extra feature groups (for example `logos`, `pageobjects`) or, when it is not a feature (CI, scripts, docs, config, templates, generated code), goes to a [non-feature bucket](#feature-groups).

Every run of both algorithms reaches about the same modularity (0.62 to 0.63), yet the runs disagree on the clusters: Louvain's cluster count ranges from 42 to 65 over the 10 seeds and the least similar pair of seeds has ARI 0.58. These are near-equal optima of a flat modularity landscape, which is why the CLI and this table give the minimum and the range, not only the mean. Five seeds overstated the stability (before the ignore file and generated files were left out: Louvain ARI 0.86 with a minimum of 0.83 over 5 seeds, against 0.80 with a minimum of 0.64 over 10 on the same graph), so the default is 10 (clustering takes about 1.1 s on Artemis against 0.7 s with 5 seeds). Leiden had refinement on before (47 clusters, modularity 0.47 to 0.52, seed-to-seed ARI 0.25 over 5 seeds); see [Known limits](#known-limits).

On the Java server the numbers match the research (about 20 Louvain communities, NMI about 0.5, seed-to-seed ARI well below 1); groups such as `exercise` and `assessment`, or `atlas` and `lecture`, land in one cluster.
On the whole repository the clusters separate server and client code of a feature, which the feature groups join on purpose, so NMI is lower there.
The Java-only rows come from the same functions on the Java subgraph; the CLI always clusters all languages.

## Formulas and thresholds

Implementation plan D5; the same scoring as the lint aggregator so numbers agree between the two tools.

| Measure | Definition |
| --- | --- |
| Score | 5 x errors + 2 x warnings + 0.5 x notes, over the selected findings (default: baseline ruleset only; the repo ruleset is never scored together with it) |
| Density | Score per 1,000 lines of code of analysed files (depgraph `loc.code`); a group or directory counts only its analysed code |
| Colour steps | Zero findings is its own step; non-zero densities are cut into 5 quantile steps (nearest rank); not analysed is a separate neutral state |
| Transitive dependents | Distinct files that reach the file through dependencies under the current edge-kind and test filters; all files in one import cycle share the same count |
| Reach | Mean of the percentile of direct dependents and the percentile of transitive dependents |
| Risk | 100 x sqrt(percentile of score x reach) over production files with a score, generated code left out (generated files still count as dependents of what they import); percentile = share of those files with a value less than or equal |
| Rule label | local when the top group holds at least 50% of the findings or at most 3 groups are affected; systemic when at least half of the groups the rule could hit are affected and the top group holds under 25%; spread otherwise |
| Flagged dependency | Group A depends on group B, B's density is in the top quarter of groups with analysed code, and B's density is at least twice A's |
| Cycle ranking | Group cycles (and reciprocal group pairs) ranked by the score of the groups in them |
| Size floors | Density rankings leave out small units, whose densities are noisy: groups under 10,000 analysed lines (hottest groups by density) and files under 50 lines (hottest files by density). Both are on by default and shown as a chip with the number hidden; clicking the chip removes the floor. Total-score rankings have no floor |

"Groups the rule could hit" are the groups with code analysed by the rule's backend; for a category, groups with any analysed code.
Files outside feature groups (the non-feature buckets) are not a group for labels, flags and cycles.

## Architecture layer: formulas

Population: production code files (not tests; code languages such as Java, TypeScript, JavaScript, Python). Counts are distinct files over every edge kind between production code files. Groups are depgraph's feature groups; repo rules use their own modules.

| Measure | Definition |
| --- | --- |
| Repo rule violation | One import line that breaks a rule of `rules/<repo>.yml` ([rules/README.md](rules/README.md)), counted per importing / target module pair as file pairs and import lines; with `enforcedFor`, also whether the repository's own check covers the target module |
| Fan-in, fan-out | Distinct production code files that depend on the file / that it depends on |
| Hub score | min(fan-in, fan-out), per file; per group min(Ca, Ce) |
| Ca, Ce, instability | Ca = distinct files outside the group that depend on it, Ce = distinct files outside the group it depends on, I = Ce / (Ca + Ce) |
| Abstractness, distance | A = files that declare only interfaces or abstract classes / files with a type declaration (top-level declaration scan); D = abs(A + I − 1) |
| Import cycle | Strongly connected component of the file graph; size per file, largest cycle, files in cycles |
| Propagation cost | Mean share of production code files a file reaches through dependencies, itself included (density of the visibility matrix); overall and per language over same-language edges |
| Mutual pair, cheapest cut | Two groups that depend on each other; the cut is every import of the weaker direction (fewer imports). Ranked by cut size, smallest first |
| Revisions, churn | Commits in the window that changed the file (merges left out, paths as at HEAD); churn = added + deleted lines, where a renamed or moved file (git `-M`) counts only the lines edited in the move, not its whole length (both kept as `added`, `deleted`). `created` is the lines a file was created with in the window (`create mode` in `git log --summary`; 0 for an older file) and `churnScore` = churn − (1 − `history.newFileWeight`) × created, with a weight of 0.25 (`NEW_FILE_WEIGHT` in `src/arch/history.ts`): a new file is written once, not reworked, and counted in full it would outrank the files that keep changing. `churnSeries` splits a file's churn into one bucket per month of the window (`history.buckets`: start dates, the first at `since`, anchored at the HEAD commit's date) by committer date, the date the window is selected by; `null` for files without changed lines |
| Ownership | Distinct authors (by e-mail) in the window; main-author share = the top author's revisions / revisions |
| Complexity | lizard's sum of cyclomatic complexity per file (`avg_ccn × functions` from `findings.json`); without findings the file's lines of code |
| Hotspot | percentile of revisions × percentile of complexity, over production code files (0 for files not changed in the window) |
| Change coupling | File pairs from commits with at most 50 files that changed together in at least 5 commits with degree shared / mean(revisions) of at least 30%, in different groups and with no import either way; tests, translations and generated folders left out |
| God class, duplication | PMD GodClass findings (WMC, ATFD, TCC from the message); duplication from CPD-style findings when a backend reports them (the lint aggregator has none yet) |
| Fix first | priority = activity × badness, each a repo-relative percentile (share at or below; changes and finding scores use 0 for 0). The impact (how widely the code is used: fan-in of a file, Ca of a module, size of a cluster) is shown with every item and is not part of the priority, because being widely used does not locate a problem ([metrics study](../../hackathon/research/2026-11-28-metrics-study.md)). Hotspot: changes; fan-out percentile × percentile of the rule-breaking imports the file makes or receives (in a repository without rule violations: mean of the complexity and finding-score percentiles); impact fan-in. Rule (one item per rule and module pair): mean changes of the importing files; imports of the pair among all pairs; impact mean fan-in of the reached files. Cycle (one item per mutual pair): changes of the cut's importing files; 1 / (1 + log2 imports to cut); impact mean Ca percentile of the two groups. Coupling (one item per set of pairs that share a file, so five files that change together are one item, not ten pairs): shared commits and coupling degree of its strongest pair; impact mean fan-in of its files. Drift (one item per [drift finding](#grouping-drift)): activity 0.5 + 0.5 × mean changes percentile (a static problem, so activity only lifts it); badness × stability of the finding; impact fan-in (misplaced file), Ca among the modules (split module) or size among the clusters (fused cluster); misplaced, split and fused items take turns inside the kind. Agent (one item per arch-agent finding): 0.5 + 0.5 × the changes percentile of its most active cited file (the most active, not the mean, so a finding that spans 255 files is not diluted by the quiet ones); arch-agent's deterministic score; impact fan-in of the primary or target file. Items whose first location is the same line of the same file are merged into the best-scored one, which lists the others as `also` (a cycle, the rule check and arch-agent's rule checks on one import are one problem). The list is ranked on the priority at two decimals, ties going to the item more analyses agree on, with at most 2 items of one kind in any 5 consecutive places so one kind cannot crowd out the others; top 100. On the Artemis golden set (19 problems in quiz, lecture and plagiarism, 2026-11-29) this ranking puts 1, 3, 4 and 9 of them in the first 5, 10, 20 and 50 items of those modules at the cited lines, and 9, 10, 11 and 16 by file, against 0, 0, 3, 7 and 6, 8, 11, 14 when the kinds took turns; caps of 3 in 10 or 2 in 10 score within one or two items of it. Taking the most active cited file for arch-agent items left those numbers within one or two items and moved its widest findings into the top 10 (on Artemis, 255 files importing account's internal `UserRepository.java` from place 54 to 2) |

**What to do and where.** Every Fix-first item carries an `action`: one sentence that says what to change and names the code (the function and line of a hotspot, the first import to cut in a cycle, the module whose API the rule-breaking imports should use); an arch-agent item's is its suggested fix. After the ranking, `src/arch/evidence.ts` adds the lines behind the listed items from git at HEAD: a hotspot gets, next to its most complex function (with lizard's line range) or class declaration, the block of lines that keeps changing (the run of at most 30 lines whose last changes, by `git blame --since`, come from the most distinct commits of the history window, then the most such lines, then the earliest); a hotspot with neither opens at that block instead of line 1. A change-coupling item gets, per file, the block of lines last changed by the commits that file shares with the others (blame credits a line to its last change, so a later edit hides a shared one; without such a block, the block that keeps changing). Each location has a `note` saying what it shows, and the first two locations of every item carry their code (`snippet`: a range from its first line, at most 15 lines, or a single line with one line around it), so the viewer shows the code without a checkout. A shallow clone's boundary commits count as before the window.

## Combined signals (`signals.json`)

Every build writes `signals.json` next to `architecture.json`: the metrics combined into the four signals that located real architecture problems in the [metrics study](../../hackathon/research/2026-11-28-metrics-study.md). It is the input of arch-agent's reviewer dossiers. `src/arch/signals.ts` computes it from the graph and the architecture layer; it is pure and deterministic.

| Signal | Per | Score (0..1) |
| --- | --- | --- |
| `hotspot` (architectural hotspot) | file | P+(changes) × P(fan-out) × P+(rule-breaking imports the file makes or receives) |
| `godClass` | file | P(complexity) × P(fan-out) × P+(other modules imported) |
| `fatController` | file of an entry layer (`web`, `rest`, `controller`, `resource`, `handler`, `endpoint`, `routes`, `views`) | P(complexity) × P(fan-out), both among the entry-layer files of the part |
| `boundary` (boundary erosion) | pair of modules with an import between them | mean of P+(rule-breaking imports between the two), P+(the smaller of the import counts each way), P+(file pairs that change together without an import), P+(files the drift analysis places in the other module), percentiles among the pairs |

P is the share of the population with a value at or below, P+ the same with 0 for 0; the population is the production code of the file's part (the entry of the modules file, such as server or client; the whole production code without a modules file). No factor has a tuned weight.
A "module" is a declared module, or a feature group when the repository has no modules file (`grouping` says which). The layer of a file is the folder directly below its module root; without declared modules no file has a layer, so `fatController` is 0 everywhere.

Each file entry carries its role (`entry`, `data` or `other`), the three scores, the raw numbers behind them (`profile`: lines, changes, complexity, fan-out, other modules imported, data-access files imported, rule-breaking imports made and received), its `impact` (fan-in and importing modules, never part of a score) and the evidence lines (its rule-breaking imports, the god class declaration). Each pair entry carries the four counts, how many of them are non-zero (`kinds`) and the evidence (import lines, co-changing file pairs, misplaced files). Files are listed when they have a score or a rule violation, best score first; pairs by score.

What the study did not validate: the signals were designed after reading the 19-item golden set of Artemis they are scored on, and no other repository has been checked.

## Windowed change coupling and ripple

`src/arch/cochange.ts` extends the per-commit change coupling of `history.ts` (which stays the baseline in the Architecture layer) for research; `npm run cochange` runs it over a fixed parameter sweep:

```sh
npm run depgraph -- ../../references/artemis --no-clustering --history-months 0 --out out/artemis
npm run cochange -- ../../references/artemis --graph out/artemis/graph.json [--out <dir>] [--jev <pairs>]
```

It reads the graph of a build (so the ignore file, the test flag and the declared modules apply) and the checkout's whole history once, and writes `cochange.json` (and with `--jev` a Jev verdict per sampled pair, its state files in `jev-states/`). A shallow clone's boundary commit, which shows every file as added, is left out.

| Part | What it computes |
| --- | --- |
| Scope | `prod`: production code only (commit sizes counted over production files); `all`: production and test code, so pairs fall into prod-prod, test-prod and test-test. Translations and generated folders are left out as in `history.ts` |
| Windows | `commit`; `pr` (commits naming the same "(#123)"; on a squash-merged repository the same as `commit`); `consecutive` (tumbling windows of N commits, with an offset); `session` (per author, commits at most G hours apart) |
| Pair statistics | per window: support (windows with both), confidence both ways, lift = support × windows / (count A × count B), Jaccard = support / (A + B − support), degree as in `history.ts`; ranked by Jaccard, then support. Each pair is marked with its static link (an import either way, or within two steps undirected) and whether both files sit in one declared module. Module pairs use the same statistics over module sets; with tests, module × kind sets give "tests of module X change with code of module Y" |
| Large commits | `drop` (the hard cutoff of `history.ts`), `filter` (`classifyCommitDiff` on `git show -U0 -M`: after cancelling removed against added lines that differ only in whitespace, a file whose remaining lines are all imports or package lines, comments, annotations or lines the same commit changes in at least 5 files is incidental, as is a rename with only such changes; new files are substantive; the commit is analysed with its core when that is small enough), `keep` up to 1,000 files for weighting; weights per window: `inverse` 1 / (n − 1), `capped` min(1, (max − 1) / (n − 1)) |
| Ripple | directed: for a change of file A, which files B change in the next H commits (of the same author, or of the repository) but not in A's commit. conf = P(B follows \| A changed), base = P(B in the horizon of a random commit), lift = conf / base, excess = conf − base; an edge needs at least 5 follows and lift 2. Per file: followers, direct ripple = Σ excess (expected extra files changed), later commits and distinct followers changed per change |
| Convergence | Katz-style cascade c = d + α P c (P: excess matrix, d = P 1) iterated until it moves less than 10⁻⁶; it converges exactly when α × ρ(P) < 1, the error shrinking by α × ρ per iteration (ρ by power iteration). A bounded cascade (r[B] = 1 − Π(1 − r[U] × excess(U, B)), values only growing and capped at 1) always converges and gives the expected number of files reached from one seed |
| Stability | top-20 / top-50 Jaccard and rank-biased overlap (p = 0.9) of the pair and ripple rankings between every two settings |
| Jev | `src/arch/cochange-jev.ts`: for a sample of top, hidden, test-prod and newly recovered pairs, plus a negative control (two files of one 10-commit window changed by different authors in different commits), Jev gets both paths, the commits of up to 4 windows and diff excerpts, but not the static dependency, and answers "really related?" (probability) and the kind of relation (same work, contract, sweep, independent) |

All of it is deterministic given the checkout; only `--jev` calls a service (TypeSafe Jev through `npx jev-axi`, which caches answers).

## Grouping drift

Where the intended structure (the developers' declared modules, and the feature groups) and the actual structure (the dependency graph and its Louvain and Leiden clusters) disagree. `src/drift/` computes it over every seed run of both algorithms (10 runs with the default 5 seeds) on the clustered graph of the [clustering cross-check](#clustering-cross-check), so a drift counts only when it holds in most runs. It is computed for both intended groupings; the findings come from the developer modules when a modules file exists, otherwise from the feature groups.

| Measure | Definition |
| --- | --- |
| Shared kernel | Modules everybody may use (`shared` in the [modules file](modules/README.md); Artemis: core, shared, shared-ui, foundation). A file's dependencies on a kernel it does not belong to are left out of its shares, and kernels do not dominate clusters |
| Affinity, own share, best | Per file: dependency weight to each group (a file pair weighs 1, or 2 when both depend on each other, both directions counted); own share = weight to its own group / counted weight; best = the other group with the most weight, best share its share |
| Cluster elsewhere, toward | Per file: share of the runs in which its cluster's dominant group (the non-kernel group with the most files in it) is another group / is `best` |
| Misplaced file | Counted weight at least 4, best share at least 0.5 and above the own share, toward at least 0.6: it depends mostly on another group, and the clusters put it there too. Finding: "file X in A belongs more to B", evidence = its imports into B and B's imports of it, with lines |
| Cohesion, most coupled to | Per group: weight inside / weight touching it; the other group with the most shared weight and its share of the external weight |
| Main share, effective clusters, 80% in | Per group and run: share of its files in its largest cluster; 2^entropy (bits) of its files over the clusters; clusters needed for 80% of its files. Averaged over the runs |
| Per part | The main share within each part (the modules file entry that assigned the file: Artemis server and client), weighted by size, so the expected split between server and client is not drift |
| Agreement | Per group: best F1 = 2·|X∩C| / (|X| + |C|) against any cluster of a run, averaged over the runs (1 = the group is exactly one cluster); per grouping, size-weighted over the groups. Localises the pairwise NMI and ARI |
| Split module | At least 20 clustered files and the per-part main share under 0.6 in at least 60% of the runs. Badness 1 − per-part main share; evidence = imports that tie its second fragment (in the reference run) to other groups |
| Cluster purity, effective groups, mixed, reappears | Per cluster of an algorithm's reference run: the largest non-kernel group's share of its non-kernel files; 2^entropy over the groups; groups holding at least 15%; share of the algorithm's other seed runs with a cluster of Jaccard similarity above 0.5 to it |
| Fused cluster | At least 20 files, at least two mixed groups, reappears in at least 60% of the runs, from the reference run of the algorithm whose runs match each other best (mean best-Jaccard match). Badness 1 − purity; evidence = imports between its two largest groups inside it |
| Drift over time | With `--drift-baseline`, the earlier build's `drift.json` (group spread and the misplaced files of the primary grouping) is compared by name and path: files misplaced now that existed then and were fine, misplaced new files, still misplaced, resolved, and per group the per-part main share and effective clusters then and now |

Artemis `d8fc451` (developer modules, ignore file, 10 runs) has 97 misplaced files, 5 split modules (core, hyperion, exercise, assessment, notification) and 2 fused clusters (programming + exercise, atlas + lecture); agreement 0.31, and 49% of the dependency weight crosses modules.
Against `93eba08` (2025-02-28, before the client was regrouped into module folders): 24 misplacements were resolved, 7 still stand, 7 existing files became misplaced and 83 new files are misplaced.
The thresholds are constants (`DRIFT_DEFAULTS` in `src/drift/index.ts`) and are stored with the result.

## Full report

**Full report** (in the More menu, key `M`) opens a page over the graph with the Fix-first list and every number of the architecture layer and the drift in tables; Escape, `M` or "Back to graph" closes it. The graph controls (Hide tests, edge kinds, findings filters) are hidden while it is open, because they do not apply to it. Tabs:

- **Fix first**: the ranked list across all kinds, in the landing card's format: rank, kind, title, the priority as a plain number (hovering it shows the formula, activity × badness; the impact is shown with the item), the full "why", "What to do" (the item's action), and one line with the evidence as `User.java:55 → ExamUser.java` (the first name opens the code at that line; a change-coupling pair reads `A.java ↔ B.java`); titles and drift findings name a file by its file name, or by the shortest unique path suffix when the name repeats (`announcements/repository.ts`, `src/arch/names.ts`) and "Show on graph", which switches to the Fix first view and opens that item. Those are the card's only two links. Kind chips filter the list (alt-click for one kind).
- **Repository**: size and what the ignore file left out, propagation cost, cycles, module pairs that depend on each other, rule violations, history, god classes, the drift summary and the drift since the baseline.
- **Modules**: one row per module of the Map, counted the same way: Files are production files (tests are a More column), Uses and Used by are the other modules connected through production code, so a row shows the figures of that module's Map panel. Modules with test files only (Playwright page objects) are not listed, as on the Map. When the drift has a developer-module grouping that is not the same as the feature groups by construction, a Grouping switch offers it (on Artemis the two are the same, so there is no switch). By default the columns are Module, Files, LOC, Uses, Used by, In cycles, Changes, Rule breaks, Hotspots and Priority, so the table fits the page; **More columns** adds coupling and design (Ca, Ce, I, A, D, hub, mutual pairs and cut, churn, broken into, god classes), the drift metrics and, with a baseline, effective clusters then and the change of the per-part main share.
- **Files**: the production code files of the header (the population of the per-file metrics) and the other production files of the dependency graph (templates, styles, configuration), which have only module and drift figures; the intro gives both counts. Searchable by path and module, sortable by every column (the top files by any metric), "Only misplaced" as a switch; 100 rows at first. By default File, Module, LOC, Used by, Changes, Complexity, Hotspot, Rule breaks, Priority and Misplaced; **More columns** adds the other file metrics and the drift metrics.
- **Clusters (advanced)**: how the groupings agree (groups, modularity, seed-to-seed stability, pairwise NMI and ARI without the pairs that agree by construction), then the reference run of Louvain or Leiden with size, the largest modules, purity, effective groups, mixed groups, kernel share, cross dependencies, reappearance and the fused flag.

Every column header has a plain-language explanation (hover, or "What the columns mean" under the table). A file name selects the file on the graph, a module name closes the report and selects the module in the Map view, a cluster lights up its files in Compare groupings. Code links open the hosted source on GitHub pinned to the analysed commit; without a hosted source they open the local checkout in VS Code. The page state is in the URL hash (`page=metrics&mt=files`, `mc=1` for More columns), so a view can be linked.

## Reference page

**Reference architecture** (in the More menu, key `R`) needs a build with `--reference <run>`, a run directory of [arch-reference-agent](../arch-reference-agent/README.md) (or its `reference.json`; a `ranked.json` beside it is read too). It opens a page over the graph that compares the current architecture with the generated reference architecture; Escape, `R` or "Back to graph" closes it, and `page=reference&rt=<tab>` in the hash reopens it. The data is the viewer data's `reference` block (`src/reference.ts` checks the shape and caps each ranked finding at 12 locations); `src/viewer/assets/reference.js` computes the current module graph from the graph data the way arch-reference-agent did (declared modules with a modules file, else feature groups; production code; only the modules the reference names, the others counted as outside the analysed part) and `archdiagram.js` draws both sides.

- **Diagrams**: the current and the reference architecture side by side as layered component diagrams with one grammar. Bands top to bottom are peripheral tools, application and composition, feature modules, integration adapters, platform services, shared kernel and external systems. Right: the target modules in the band of their kind (coloured by kind, dashed when new), a lollipop for a public interface, each module's two allowed dependencies with the most current imports between their source modules plus one new one (dashed blue). Left, in the same units: each current module is a container (border coloured by what the reference does with it: keep, rename, split, move parts, dissolve) cut into the parts that become each target module, a part in the band of its target and coloured like it, so a part lines up with its target. The parts come from the run's projection (`current_files`/`current_symbols` of arch-reference-agent's assign phase: a file goes to one part, a file split by symbol to several, counted as shared); without it only modules that become one target module are cut, the rest is "not assigned". Arrows are imports between parts: the 20 with the most imports that the reference forbids (the target of the one part may not use the target of the other) in red, each part's two strongest others, and loops whose both directions are drawn in dashed orange; none into the platform and shared-kernel bands. External systems are one group packed into rows; the box says how many modules use it. **All dependencies** draws every one. The layout is ELK layered ([elkjs](https://github.com/kieler/elkjs): direction down, one partition per band, containers as compound nodes, bounded layer width, orthogonal edges; the external group by ELK's box algorithm), so the same data always gives the same picture. Each diagram zooms (−, +, Fit, Option/Ctrl/Cmd + scroll or a pinch), pans by dragging, goes **Full screen**, and downloads as SVG (dark or light) or PNG. A summary above them gives the module counts before and after, the forbidden dependencies to remove (between parts when the run has a projection), the new dependencies to add and the gaps by severity; the gaps table below them lists every gap with its fix and its best place in the ranked list.
- **Mapping**: bands from each current module to the target modules it becomes, coloured by the action (amber where several current modules merge into one), and the mapping table with what moves.
- **Gaps**: every gap, and every current dependency the reference forbids with its import count.
- **Target design**: the paradigm, principles, package layers inside a module, target modules with their responsibility, public interface and sources, rules and external systems.

Clicking a box, an arrow, a band or a gap highlights the modules it involves on both diagrams, zooms each diagram to them and opens its details on the right (a part lights up its target, and shows its files, the symbols of split files and its imports in and out): a gap shows its current state, target and fix, its evidence and its ranked findings (rank, source, impact, effort, fix and locations); a current dependency shows its import lines. Every location opens the code (hosted source at the analysed commit, else VS Code) and has a "graph" link that closes the page and selects the file.

```sh
npm run depgraph -- <repo> --reference <arch-reference-agent run> --agent-findings <run>/ranked.json
npm run diagrams -- <viewer dir> [--out <dir>] [--all]   # both diagrams as SVG (dark and -light) from a built viewer
```

`src/diagram.ts` runs the same two browser scripts in node with elkjs, so an exported SVG is the picture the page shows.

## Lenses

The top bar has three views: **Fix first** (the Architecture lens, the landing view when the data has an architecture layer), **Map** (the Structure lens) and **Lint findings** (the Heat lens, with the Rule spread list as its Rules tab).
The **More** menu holds the other lenses (Rule spread, Blast radius, Boundaries), Compare groupings (`C`), the Full report (`M`), the Reference page (`R`, with `--reference`) and the graph options (Hide tests, edge kinds). The number keys `1` to `6` still switch lenses, and the findings filters show only in the lint lenses.
Without `--findings` there is no Lint findings view.
`src/viewer/assets/lenses.js` draws the lenses; every number comes from `quality.js`.

| Lens | Question | Graph | Panel with nothing selected |
| --- | --- | --- | --- |
| Structure | | Group and file styling as without findings | Repository summary |
| Heat | Where do findings sit? | Nodes coloured by density step | Headline numbers, share not analysed by language, hottest feature groups (sort by density or total score, with lines of code; the files without a feature group are one "Not a feature" line below the ranking, not ranked) and hottest files (generated code left out), bars split by severity; the density sorts apply the size floors |
| Blast radius | Which problem files does the most code depend on? | Selecting a file, folder or group fills every node by the share of its files that depend on it (pie and percentage) and rings it in blue; the selection is white with an outline ring; unaffected nodes fade and lose their labels | Risk ranking (generated code left out) with score and reach percentile bars, direct and transitive dependents and a cycle marker |
| Rule spread | Is a rule a local problem or a systemic one? | Picking a rule or category recolours by that rule's density; code its backend does not check is hatched | Searchable rule and category list with a spread glyph and the local / spread / systemic label, filterable by label and category |
| Boundaries | Where does clean code depend on problem code? | Flagged group dependencies in orange, the others dimmed | Flagged dependencies with their imports and both densities, the threshold, the largest module cycle ("largest: 37 of 47 modules") and mutual dependencies with the import to cut ("cut a → b (2 imports) · 30 the other way") |
| Architecture (the **Fix first** view, the landing view) | What to fix first, and why? | Nodes coloured by the legend's "Colour by" picker (Fix first priority, Hotspot, Churn, Rule breaks) on one ramp labelled low to high; the edges behind Fix-first items in pink (rule breaks) and orange (cycle cuts), the others dimmed; a traced item lights only its target (file halo, edge, or the modules a drift item spans) | Three headline facts, kind chips and the top five Fix-first cards (title, reason, what to do, one evidence link, priority) with Show more and a link to the Full report; clicking a card opens its trace banner ("← Fix first · n of N", previous and next, what to do, the evidence with each location's line or range, what it shows and its code, "Why this ranks") above the target's panel, and `fix=<n>` in the hash reopens it; with Churn picked, "Where does the code change most?" replaces the list |

In every lens, file, folder and group panels also get an architecture section: fan-in and fan-out, changes, authors, hotspot, complexity, rule-breaking imports with their lines, god class, import cycle, change-coupled files and the file's drift (own share, where it leans, misplaced); for a group Ca, Ce, I, A, D, rule-breaking imports by target group and mutual dependencies with their cut.
With git history the section also has a churn block, collapsed under a "Churn: n changed lines in 12 months" line and leading the section while the graph is coloured by Churn: changed lines (with the rank), added and deleted lines, changes (commits) or changed files, and a sparkline of the changed lines per month of the window, which tells a file that changes every month from one big rewrite.

The **Churn** colouring answers "where does the code change most?": files are coloured by their churn score in the history window, folders by the sum over their production code files, and groups by the score per 100 lines of production code (the plain sum ranks the groups almost exactly by size, which the node size already shows; a group under 2,000 lines is measured as 2,000, so a tiny group does not lead by a handful of edits). The churn score is the changed lines (added + deleted) with the lines a new file is created with counted at 25%, and a moved file counts only its edited lines; the panels always show the raw line counts next to it and mark new files. Tests and non-code files stay grey as in the other colourings, and generated code is left out as well, so regenerated files do not top the ranking. Inside a group the files and folders are stepped against each other on one scale per group, fixed when the group is first drawn, because a folder's sum would otherwise put nearly every folder on the top step. With nothing selected, "Where does the code change most?" takes the place of the Fix-first list: the repository's churn block, the most-changed files and the most-changed modules, five each with Show more, and a link back to Fix first (a file row selects its node and shows its churn block first, with a link to the commits touching it; a module row opens the module, whose panel then starts with its churn block and its most-changed files), and the tooltips give the score, changed lines, added and deleted lines and changes. Hovering a sparkline bar shows its month and lines in the caption. Without git history (not a git checkout, `--history-months 0`) the Churn and Hotspot options of Colour by are disabled and say why; with a shallow clone the panel and legend warn that churn is undercounted. Viewer data from an older build without the score, the added / deleted split and the monthly series still gets the colouring, the lists and the totals from the raw churn.

Selecting a node in Blast radius shows "N files in M modules depend on this" with a depth control (Depth: Direct, 2 steps, All) and the affected groups; selecting a flagged dependency in Boundaries lists the hot target files with their importers.
In every lens the file, folder and group panels have a findings section: counts by severity, density with its colour step, which runs checked the file ("not analysed" stated plainly), and for a file its findings grouped by rule (worst severity first, then most findings; the first 8 rules, then "Show all"), with identical messages shown once with their count and their lines as links to the hosted source, and the rule documentation.
Every ranked list has a column header naming its numbers.

Encoding:

- One sequential ramp in 5 quantile steps for density (violet to pale gold, lightness rising monotonically, validated as an ordinal ramp against the dark stage); analysed code without findings is a quiet neutral step; not analysed code is hatched with a dashed outline and is never shown as clean.
- The overview colours groups on the group scale; inside an opened group, files and folders share the file scale and the surrounding groups stay neutral, so one view never mixes two scales. The legend ramp has ticks at the real step boundaries (lowest value, the four break values, highest value; a step covers values above its left tick up to its right tick) and a "How this is calculated" note with the formulas.
- Labels keep a readable size on screen (about 11 to 13 px). Inside an opened group a label is shown only when it has room: the selection, hovered and blast-radius nodes first, then the highest colour steps and the largest nodes; the rest appear as you zoom in, and labels of dimmed nodes are hidden. Groups around an opened group carry their label on the side away from it. Fitting (initially and with Fit or `F`) keeps the graph clear of the breadcrumbs, the legend and the threshold slider.
- Orange is reserved for flagged dependencies and cycles; light blue marks blast-radius shares; node size stays lines of code. Severity is shown by lightness (error light, note dark) so it does not compete with the density ramp.

Tests are hidden by default (the "Hide tests" switch is on), so group sizes, group edges, group cycles, densities and rankings count production code, as `graph.json` and `architecture.json` do; switching it off shows them, and `tests=show` in the URL hash keeps that.
The repository summary reports the largest group cycle ("37 of 47 modules sit in the largest dependency cycle") and lists the files without a feature group as "Not a feature" by bucket (config and resources, templates, CI and deployment, scripts, docs, tests, generated code, other); with "Hide tests" on, the panel says how many unassigned test files it hides; a bucket row opens that bucket on the graph, and opening "Not a feature" shows one node per bucket, each opening into its folders. Generated files have a dashed neutral style and a "generated" tag in tooltips and panels, and are left out of the Heat and Blast radius rankings.

Filters: severity chips (alt-click for only one), backend and category menus with counts, a "Repo rules" switch that shows the repository ruleset instead of the baseline (never both, as in the aggregator), and Reset when anything differs from the default.
Every filter change recomputes colours, counts and rankings and keeps the selection, zoom and opened group; lens changes only recolour, nodes never move.
Lens, filters, opened group, selection, picked rule and depth are kept in the URL hash, so a view can be linked and reloaded, for example `index.html#lens=blast&open=exam&sel=f:src/main/java/.../ExamService.java&depth=2`.
When `findings.target.commit` differs from the checkout, a warning stays in the toolbar.

## Pipeline trace

With `PIPELINE_TRACE_FILE` set, a build appends its steps to that JSONL event log (the [pipeline trace](../pipeline-replay/README.md#event-log), written by every component of a run; `src/trace.ts`): the build, the scan with one event per scanned file, each import resolver step with the edges it added, the feature groups, every clustering seed and run, the findings join, history, the architecture layer (declarations, metrics, each rule with one event per violating import, history metrics, class level, drift, the agent-findings join with one event per finding, Fix first with its top 25), the signals with the strongest files and pairs, the viewer and every output file.
[`analyze.py --trace`](../pipeline/README.md) sets it for each stage; `PIPELINE_TRACE=0` turns it off. Tracing only appends to the log, so the outputs stay byte-identical with tracing on (`tests/trace.test.ts` builds a fixture repository both ways and compares every file).

## Known limits

- Java is covered by three backends and TypeScript by two, and several backends report complexity, so densities are not comparable across languages; use the backend filter. The lint aggregator README states the same limit.
- Coverage is derived, not reported by the tools (see above); partial runs mark all files of their languages as covered.
- Large import cycles flatten transitive dependents: on Artemis 1,051 Java files form one cycle, so every file in it has the same transitive count (about 6,400). Reach therefore also counts direct dependents, which still separate heavily used files inside the cycle, and the viewer marks files in a cycle ("in a cycle of N files").
- Files the lint aggregator excludes (directories named `generated`, `gen`, `vendor` or `node_modules`, [third-party code](#third-party-code), and minified, declaration and `*.generated.*` files) are not analysed even when they are first-party code. Tracked files in build-output directories such as `build` are analysed (on Artemis the Java package `programming/domain/build`).
- Ignoring a file drops its dependencies too: on Artemis the 621 imports of the generated OpenAPI client (and 9 HTTP calls it makes to Spring controllers) leave the graph with it, so client code that reaches the server only through the generated services shows no dependency on the server.
- Dependencies come from static imports, Angular templates and matched HTTP calls only; reflection, dependency injection by type and dynamic imports are not seen.
- Python resolution needs no interpreter and reads no `sys.path`: when two source roots hold the same dotted name, the root containing the importer and then the nearest file win, which can differ from the interpreter's choice; `importlib`, `__import__` and names re-exported through `__init__.py` are attributed to the package's `__init__.py`. Dart dependency injection (`get_it`, `injectable`), GetX `Get.find()` lookups and route tables are not dependencies, so a Flutter app's controllers often look less connected than they are; generated parts (`*.g.dart`, `*.freezed.dart`) belong in the ignore file.
- Architecture metrics are file-level on the import graph; the research measured classes with jdeps on bytecode. On Artemis the module rule matches the research (2,107 file pairs in 248 module pairs against 2,106 in 247), but propagation cost is higher on the file graph (Java 0.23 against 0.109 on the class graph).
- Repo rules do not apply a repository's own exemptions (for Artemis the per-module `getIgnoredClasses()`), so modules with a check can still show violations their check tolerates.
- Abstractness comes from a line-based scan of top-level declarations, not a parser; change coupling and ownership follow paths as they are at HEAD (a rename is credited to the new path, the old path's earlier history is not followed); duplication needs a CPD-style backend the lint aggregator does not run yet.
- `ngraph.leiden` 0.3.0 is the only maintained JavaScript Leiden library found, and its refinement step is mis-scaled: it picks merges with probability exp(gain / theta) with theta 0.01, but its gains are normalised modularity (about 1 / total edge weight), so every allowed merge is about equally likely whatever its gain. With refinement on it reached modularity 0.47 to 0.57 on Artemis (10 seeds) against Louvain's 0.63, and seed-to-seed ARI 0.29; with refinement off 0.62 to 0.63 and ARI 0.52, so depgraph runs it with refinement off (`src/clustering/index.ts` explains this). Without refinement the "Leiden" row is a second, independently implemented modularity optimiser (Louvain with Leiden's fast local moving), not full Leiden: it does not guarantee well-connected clusters. The reference Leiden implementation (Python igraph 1.0.0) reaches 0.64 on the same graph. The library also ignores the resolution parameter for modularity.
- The grouping drift sees only the static dependencies above, and its clusters are a cross-check rather than a truth: a misplaced file or split module is a candidate to look at (move the file, or add the missing API), not a verdict. On Artemis the feature groups equal the developer modules wherever both apply, so both drift views mostly agree.
- Generated files are recognised only by a marker in their leading comment block; generated code without one (or with the marker after a long licence header) counts as hand-written. On Artemis the Liquibase baseline changelog says "Generated by" only after its root element and stays in `config`.
- The bucket rules look at the top-level directory and the directory directly below a package root. Package roots come only from npm, Maven and Gradle manifests, whose packages keep their code below `src/`: Python (`pyproject.toml`, often a flat layout with code folders next to the manifest), Go and C# packages are not package roots, so their `scripts/` or `docs/` folders can still join inferred groups, and an npm package that keeps code directly in a `config/` or `tools/` folder loses it to a bucket. Python, Ruby or Perl files fall into `scripts` whenever the repository has no feature roots. A Python file inside a package (a directory with `__init__.py`) is never a loose script.
- Inferred feature groups partly come from Louvain clusters of leftover files (`src/groups/attach.ts`), so for those files the comparison is not fully independent.

## Tests

```sh
npm run typecheck
npm test
```

`tests/findings.test.ts` covers the join, coverage, commit check and validation; `tests/quality.test.ts` covers the analytics and `tests/arch.test.ts` the architecture layer (rules, graph metrics, history, class level, Fix first, determinism) on small hand-built fixtures in `tests/fixtures/`; `tests/evidence.test.ts` the Fix-first evidence (blame parsing, the busiest block, snippets, a run on a temporary git repository); `tests/clustering.test.ts` covers NMI, ARI, modularity, stability and composition on synthetic partitions and graphs, and both algorithms on two joined cliques; `tests/ignore.test.ts` covers the ignore file (the shared glob cases, validation, the summary, findings on ignored files); `tests/groups.test.ts` the leftover grouping across feature roots; `tests/groupings.test.ts` covers the declared-module mapping, the pairwise comparison of groupings, the viewer's cross table and the regrouping transforms (`groupings.js`: boxes per grouping, cluster names, edges between boxes, non-feature bucket rows under the test filter); `tests/drift.test.ts` covers the drift on small graphs with hand-made seed runs: misplaced files with their evidence, shared kernels, stability across runs, split modules with and without parts, fused and unstable clusters, the snapshot comparison, the intended groupings from a modules file, the kept seed runs and the drift items in Fix first; `tests/signals.test.ts` covers the combined signals (scores, roles, both-sided violations, module pairs, determinism).
`tests/reference.test.ts` covers the Reference page: reading a run (`src/reference.ts`), the viewer's `reference` block, the comparison model of `reference.js` (modules in and outside the reference, forbidden and new dependencies, the mapping, gap order) and that `archdiagram.js` with elkjs lays both diagrams out identically on every run.
`tests/buckets.test.ts` covers generated-file detection, the non-feature bucket rules, template paths in Java resolution, production-only group metrics and the largest group cycle; `tests/clustering-pairs.test.ts` covers the "same by construction" rule for pairs of groupings.
`tests/cochange.test.ts` covers the windowed co-change: the detailed log format, file kinds and commit preparation, every windowing, the association statistics with weights, static links, ripple per author and over the repository, the convergence of both cascades (a known spectral radius, divergence above it), the ranking overlaps, the incidental-change classification and filter, and the Jev state and answer parsing.
`tests/languages.test.ts` covers the Python and Dart import extraction and resolution (logical lines, source roots, relative imports, `package:` URIs, configurations, parts), the Python and Dart test-path and generated-code rules, their abstractness scan and the Python package rule of the buckets.
`tests/config.test.ts` covers the `.tnil` configuration (`src/config.ts`) on the fixtures in `tests/fixtures/tnil/`: the directory and per-file precedence, the defaults, the deep merge, the overrides list, every error class with its `<file>: <key path>: <message>` format, the `lint` keys and the files `init` writes.
`tests/groups-inference.test.ts` covers the feature-group stage (`src/groups/`) on a small repository with mirrored server and client trees (`tests/fixtures/groups.ts`): declared globs and first-match ownership, feature roots and directory-name matching, import-graph placement of leftovers, the `features.suggested.yml` round trip and determinism under shuffled input.
