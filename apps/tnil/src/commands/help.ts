/**
 * Usage texts of tnil and its commands. `tnil help [command]`, `tnil --help` and `<command> --help` print them to
 * stdout; usage errors print them to stderr.
 */

export const USAGE = `usage: tnil <command> [options]

  check [directory]   analyse a repository and print what to fix first
  agent-skill         print or install the SKILL.md that teaches a coding agent to use tnil
  help [command]      show usage

  -h, --help          usage of tnil, or of the command it follows
  -V, --version       version of tnil

Run 'tnil help <command>' for the options of a command.
`;

export const CHECK_USAGE = `usage: tnil check [directory] [options]

Analyses the git checkout that holds [directory] (default: the current directory) with the team's one-command
analysis (apps/pipeline: depgraph, arch-agent's rule checks when the repository has a rule registry, and its LLM
reviewers) and prints the head of depgraph's "Fix first" list: the recommendations scoring --min-score or more, in
rank order. A subdirectory analyses the whole checkout and shows only the findings with a location inside it.
The LLM stages run by default; they are skipped with a warning when a prerequisite is missing (a rule registry, a
model key), and --no-llm leaves them out: then the run uses no LLM, no key and no network.

  -n, --top <n>            recommendations to print: a positive integer or 'all' (default 1)
      --min-score <x>      leave out findings scoring below x, 0 to 1 (default 0.5)
      --no-preview         start no server and write no viewer; print and exit
      --preview            start the preview even when stdout is not a terminal or CI is set
      --port <n>           preview port (default 7317, falling back to a free port when taken;
                           0 takes any free port; an explicit port that is taken is an error)
      --host <addr>        address the preview binds to (default 127.0.0.1)
      --json               print the report as JSON; implies --no-preview unless --preview is given
      --lint               run the linters of the detected languages and feed their findings into the ranking
      --lint-findings <f>  use an existing lint findings.json instead of running the aggregator

LLM stages (each also an llm: key of .tnil/config.yml or of \${XDG_CONFIG_HOME:-~/.config}/tnil/config.yml;
a flag wins over the repository's file, which wins over yours. --reference, --ai-provider, --model and
--role-model turn the stages on even with llm.enabled: false):
      --no-llm             leave out the LLM stages (llm.enabled: false)
      --reference          also run the arch-reference-agent swarm, which designs the reference architecture; its
                           ranked fixes (with the reviewers' findings) feed Fix first (llm.reference)
      --no-reference       leave out the swarm even when the config turns it on
      --ai-provider <p>    openrouter (default: GPT-6 Luna through OpenRouter, needs OPENROUTER_API_KEY),
                           claude-code (the Claude Agent SDK with this machine's Claude Code login) or
                           anthropic (pi on Anthropic's API, needs ANTHROPIC_API_KEY); both Claude providers
                           give reviewers, mappers, finder, orchestrator and assigners Haiku 5.5, the reducer
                           Sonnet 5.5 and the synthesizer Opus 5.5 (llm.provider)
      --model <p/id>       model of every LLM role, e.g. openrouter-env/openai/gpt-6-luna,
                           claude-code/claude-sonnet-5-5 or anthropic-env/claude-sonnet-5-5 (llm.model)
      --role-model <r=p/id> model of one role (repeatable): reviewer, orchestrator, mapper, reducer, assigner,
                           finder or synthesizer (llm.models.<role>)
      --budget-usd <n>     cost cap of each LLM stage in US dollars (default 1; claude-code: 10, an API-equivalent
                           estimate, since a Claude plan bills no dollars; anthropic: 10, at Anthropic's API
                           prices) (llm.budgetUsd)
      --max-parallel-subagents <n>
                           at most n LLM sessions of a stage at once (default: each stage's own, e.g. 6 reviewers,
                           15 mappers) (llm.maxParallelSubagents)
      --scope <part>       part of the modules file the LLM stages review (default server)

      --history-months <n> git history window; 0 turns history off (default 12)
      --name <name>        name used to find the configuration files (default: from the origin remote)
      --config <dir>       .tnil configuration directory for every tool (default <checkout>/.tnil when it
                           exists); its files win over the ones chosen by --name
      --no-config          use no .tnil directory, only the files chosen by --name
      --out <dir>          working directory for the analysis files
                           (default \${XDG_CACHE_HOME:-~/.cache}/tnil/<name>-<hash>)
      --resume             continue the run in the working directory that was interrupted or crashed, with the
                           same options: finished stages, reviewed units, mapper notes and the LLM spend so far
                           are kept, and each stage's budget counts what it spent before
  -v, --verbose            forward the output of the tools to stderr
  -q, --quiet              no progress lines on stderr
      --no-color           plain text (also with NO_COLOR set or when stdout is not a terminal)
  -h, --help               this usage

claude-code: the run draws from the usage limits of the Claude plan this machine is signed in with (meant for
your own use on your own machine; for a service or shared CI use the anthropic provider). When the next calls
would bill paid extra usage, tnil pauses every Claude session and asks whether to continue; with no terminal the
answer is no and the report is partial.
anthropic: the run calls Anthropic's API through pi with ANTHROPIC_API_KEY (an API key of a Claude Console
organization; never a Claude login or OAuth token) and bills that organization at API prices, not a plan's usage
limits. Anthropic's support page (2026-10-07) says Max, Ultra and Team plans include monthly API credits for
API-key use (named: the Agent SDK and claude -p) from the plan's linked Console organization; the Console's
billing shows what they covered. ANTHROPIC_BASE_URL sends the requests to an Anthropic-compatible endpoint instead.
A repository's .tnil that selects claude-code, anthropic or a model that is not openrouter-env/... is asked about
once per repository, unless your own config or a flag selects it too.
Your own budget (flag or config) wins over the repository's; without one, a repository budget above the default is
asked about once per repository, and with no yes the default applies.

Score: each finding's score is depgraph's activity x badness, two percentiles within this repository, 0 to 1.
0.5 needs both at about 0.71, roughly the top 30% on both axes. Scores of different kinds are not strictly on
one scale; one threshold over all kinds is a deliberate simplification.

Preview: --preview forces it on; --no-preview and --json turn it off; it is off when CI is set (to anything
but '', '0' or 'false'); otherwise it runs exactly when stdout is a terminal. It serves the graph view until
Ctrl-C; each printed finding links to its place in the graph.

Exit codes: 0 analysis done (also with no finding above the bar, and after Ctrl-C ended the preview),
1 analysis or preview failed, 2 usage error (also: directory not found or not in a git checkout, a bad .tnil
config, a missing prerequisite of LLM stages asked for explicitly, or --resume with no interrupted run or with
other options, another commit or changed configuration files), 130 interrupted during the analysis.
`;

export const AGENT_SKILL_USAGE = `usage: tnil agent-skill [--install [--dir <path>] [--target agents|claude|both] [--force]]

Prints the SKILL.md that teaches a coding agent to use tnil, or installs it into a repository.

      --install            write the skill into a repository instead of printing it
      --dir <path>         repository to install into (default .)
      --target <t>         agents: <dir>/.agents/skills/tnil/SKILL.md (default)
                           claude: <dir>/.claude/skills/tnil/SKILL.md
                           both: both, written once when they are the same directory
      --force              overwrite an existing SKILL.md that differs
  -h, --help               this usage
`;

const COMMANDS: Record<string, string> = {
    check: CHECK_USAGE,
    'agent-skill': AGENT_SKILL_USAGE,
    help: USAGE,
};

/** The usage of a command, of tnil itself without one, or undefined for an unknown command. */
export function usage(command?: string): string | undefined {
    if (command === undefined) return USAGE;
    return Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
}
