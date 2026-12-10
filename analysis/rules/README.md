# Rule registries

One file per analysed repository, `analysis/rules/<repo>.yml`: the repository's architecture styles and every rule that should hold, each precise enough to check mechanically or marked for manual review.
[arch-agent](../../apps/arch-agent/README.md) derives a registry once (`npm run arch-agent -- rules --write`), a person reviews it, and every `analyze` run checks exactly these rules, so the same commit gives the same rule violations.
The format is in the arch-agent README ("Rule registry").

| File | Repository | Styles | Rules | Reviewed |
| --- | --- | --- | --- | --- |
| [artemis.yml](artemis.yml) | [ls1intum/Artemis](https://github.com/ls1intum/Artemis) server at `d8fc4519` | Modular monolith, layered inside each module | 31: 12 dependency, 2 cycle, 17 manual | no |

## How artemis.yml was made (2026-11-28)

1. `arch-agent rules` (GPT-6 Luna, 2026-11-28) read Artemis's 21 shared and per-module ArchUnit test files and the rubric, and tested each rule against the code. Two derivations: the first ($0.11) kept the rubric's layer-direction rules; the second ($0.06, after a checker fix) expressed Artemis's own rules more precisely: its declared dependency rules show 0 to 3 violations, as expected for rules Artemis enforces in CI, and rules the mechanical check cannot express (naming, DTO shape, transaction boundaries, ...) became manual rules for the reviewers.
2. Merged by hand: the second derivation as the base, plus the three layer-direction rules from the first (`server-service-no-web`, `server-domain-no-outer-layers`, `server-repository-no-web`), and `server-module-public-surface-not-yet-enforced`, Artemis's module-access rule applied to the modules it does not check yet (found missing when the golden set's serious items were scored). `server-service-no-web` exempts the `*WebsocketTopics` classes, which Artemis's `WebsocketTopicArchitectureTest` requires to live in web packages.

Still to do before `reviewed: true`: a person checks each rule's statement, source line and exemptions against the test it cites.
