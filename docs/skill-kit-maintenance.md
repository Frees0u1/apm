# Maintaining a skill kit

This guide summarizes how open-source Agent Skills collections are structured, installed, validated, and upgraded, and which practices this kit follows.

## Ecosystem practices

### Format

The Agent Skills format uses one folder per skill containing a `SKILL.md` file with YAML frontmatter followed by Markdown instructions ([specification](https://agentskills.io/specification)). Portable frontmatter keys are:

- `name`: 1–64 characters (lowercase letters, digits, and single hyphens), matching the folder name.
- `description`: up to 1024 characters stating what the skill does and when to use it.
- `license`
- `compatibility`: up to 500 characters of environment requirements.
- `metadata`: string-to-string map.
- `allowed-tools`: experimental.

Keep `SKILL.md` under 500 lines and move detail into linked files that load on demand. Text that only some cases need goes in `references/*.md`, and `SKILL.md` names the file with a relative link and a trigger line. `apm-flow lint` and the `rules.gaps` check of `apm-flow doctor` read those files too, but `TOTAL_LINES_LIMIT` does not count them. Claude Code and Codex both support this format ([Claude Code skills](https://code.claude.com/docs/en/skills), [Codex skills](https://learn.chatgpt.com/docs/build-skills)).

### Discovery paths

Installing a skill places its folder where the provider looks:

| Scope | Claude Code | Codex |
|---|---|---|
| User skills | `~/.claude/skills/` | `~/.agents/skills/` (`~/.codex/skills/` is legacy) |
| Project skills | `.claude/skills/` | `.agents/skills/` |
| Custom agents | `~/.claude/agents/*.md`, `.claude/agents/` (Markdown + frontmatter) | `~/.codex/agents/*.toml`, `.codex/agents/` (TOML with `name`, `description`, `developer_instructions`) |

Sources: [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) and [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents).

### Distribution, validation, and versioning

- **Distribution**: Collections ship as Git repositories such as [anthropics/skills](https://github.com/anthropics/skills) and [openai/skills](https://github.com/openai/skills) (deprecated in favor of `openai/plugins`). They install by copying folders, through provider plugins ([Claude Code plugins](https://code.claude.com/docs/en/plugins-reference)), or with cross-provider installers like `npx skills` ([vercel-labs/skills](https://raw.githubusercontent.com/vercel-labs/skills/HEAD/README.md)), which writes to per-provider paths and tracks a content-hash lock file.
- **Validation**: The reference validator `skills-ref` checks frontmatter and naming ([agentskills/skills-ref](https://github.com/agentskills/agentskills/tree/main/skills-ref)), but it is a Python demo rather than a maintained CI tool, so collections usually lint in CI.
- **Versions**: The format has no built-in version field; collections version the repository or store a version in `metadata`.

## What this kit does

| Practice | Implementation |
|---|---|
| One source, many providers | `skills/` and `agents/` hold provider-neutral text with `[<agent>]`. `apm-flow skills install --provider <name>` binds the placeholder and writes each provider's format (Markdown agents for Claude Code, TOML for Codex, and skills for providers without an agent format). When providers share a directory (such as `.agents/skills`), the unit records all co-owners in `metadata.providers` (sorted comma-separated string, or `# metadata.providers = "..."` in TOML) and renders a neutral shared binding; the engine launcher passes `[<provider>]` in its prompt. |
| Portable frontmatter only | The linter allows only portable keys in skills, plus `tools` and `model` in agents. |
| Version stamp and drift detection | Install writes `metadata.version` and `metadata.providers` (TOML comments for Codex agents). `apm-flow doctor` fails if an installed unit was stamped by a different build (comparing build commits when both have one, from a local build stamp `X.Y.Z-NN.HASH` or an old CI stamp `X.Y.Z-ci.NNN.gHASH`—the engine uses git `HEAD`—or `X.Y.Z` bases for releases), or if a required provider's unit is bound only to another provider, and prints `apm-flow skills update --provider <name> --scope <scope>`. Source files never carry a version (checked by the linter). |
| Safe install and uninstall | Install refuses to overwrite unstamped folders unless `--force` is passed. `uninstall` removes only stamped units owned by the target provider; if co-owners remain in a shared directory, it removes only the target provider from `metadata.providers` and re-renders. Updates replace each unit whole so removed upstream files disappear. |
| Lint in CI | `apm-flow lint` (`npm run lint:skills`) checks names, descriptions, compatibility length, metadata types, the 500-line limit, `TOTAL_LINES_LIMIT`, relative links (each link must resolve inside the installed skill folder, and an agent file has no relative link to a file), kit citations (`workflow/spec/` and `workflow/lib/` paths need the `<kit>/` prefix, and the file must say that `apm-flow version --root` prints `<kit>`), `CLI_COMMANDS` existence, absence of APM-repo-specific paths or commands (`client/`, `npm run screenshots`), and executable scripts. CI runs it on every PR. |
| Setup as a skill, preflight as a command | `apm-setup` is idempotent and finishes when `apm-flow doctor` passes. Operational skills and engine preflight run doctor first and stop with "run apm-setup" on failure. |
| Small skills, details in specs | Skills cite `workflow/spec/*.md` instead of restating the protocol. |
| Skills in the kit | `apm-plan-issue`, `apm-work-issue`, `apm-polish-pr`, `apm-setup`, `apm-supervisor` and `apm-request` (the user's intake helper, with worked cases in `references/examples.md` that `test/request-skill-examples.test.mjs` runs). A new skill folder adds a `Skill(<name>)` line to every role's allow list, so refresh `test/fixtures/permissions-snapshot.json` and `test/fixtures/engine-trace.jsonl`, and raise `TOTAL_LINES_LIMIT` by the new `SKILL.md` line count only. |
| Changelog | Summarize notable skill, agent, and protocol changes when preparing an explicitly requested formal release ([CONTRIBUTING.md](../CONTRIBUTING.md#release)). |

### Practices not adopted

- **Content-hash lock file**: Version stamps plus whole-unit replacement already detect drift without extra state.
- **Provider plugin publishing**: One npm package serves all providers; a provider plugin would add a second release channel.

## Portability checks

Shipped text runs in every repository. It must not name a command or path that only this repository uses. Two checks enforce this rule.

- `apm-flow lint` reads `REPO_ONLY` in `workflow/lib/lint.mjs`. It covers skills and agents.

Shipped text cites a kit file (a spec or `core-contracts.mjs`) as `<kit>/workflow/spec/<file>.md`. `<kit>` is the package root of the installed kit, and `apm-flow version --root` prints it. The repository of the user has no `workflow/` folder, so a bare `workflow/spec/...` path breaks there. A relative link to a kit file, such as `../../workflow/spec/x.md`, breaks too: it leaves the installed skill folder. Each file that uses `<kit>/` also says where `<kit>` is, as the output-language rule does. `apm-flow lint` fails a bare citation (also one with a `../` or `$VAR/` prefix), a link that leaves the skill folder (inline or `[name]: target` form; an agent file has none) and a `<kit>/` citation in a file with no sentence that names `<kit>` and `apm-flow version --root` together. Steps that only the APM repository uses (for example the feature map or `CHANGELOG.md`) carry an APM-only mark or name the repository rule that sets them.
- The dev-only test `test/scans/portability.test.mjs` goes further. It does not ship, because no path in `package.json` `files` holds it. Its helpers are in `test/scans/portability-scan.mjs`, which does not ship either. `test/scans/portability-scenarios.test.mjs` uses the same helpers (see "Scenarios").

### Coverage

- **Shipped files.** The test reads `package.json` `files`. It scans `skills/` (including `references/`), `agents/`, `workflow/templates/` and every Markdown file under `workflow/spec/`. The test fails if one of these three entries leaves `files`. A spec file names kit source paths on purpose. The test therefore scans it for the commands and the `APM_KEEP_BUILD` variable only, not for paths. Each match in a spec file needs an `ALLOW` entry for that file and token, with a reason. The design spec has no entry.
- **Rendered prompts.** The test renders the prompt of each role in `ROLES` (`workflow/lib/report.mjs`) and of each role that `taskLines` in `workflow/lib/engine/launcher.mjs` renders a brief for (this adds `follow-up`). It also renders `supervisorPrompt` in each mode and the intake `draftPrompt`. Each role has several cases, so the lines in optional branches render too: skill hints, a review-fix turn, a browser plan, the preflight, a loopback port, a Bug plan, the verifier facts. A role with no case in the test fails the test. A `null` case is an explicit exclusion with a comment. The setup role has one, because the engine builds no prompt for it. Its skill is scanned as a shipped file.
- **Deny tokens.** They are `REPO_ONLY`, every command in `checks`, every `verification` command, the literal prefix of every `verification` path, the `APM_KEEP_BUILD` variable that keeps this repository's renderer build, and this repository's slug from `package.json`. The test reads them from `.github/apm/config.yml` with `parseConfig`. A new check or verification entry is denied with no test change.

### Exemptions

- A YAML comment line in a template.
- The text from `for example`, `for instance` or `e.g.` to the end of that sentence, and every line in a code fence whose info string starts with `example`. A sentence ends at `.`, `;`, `:`, `!` or `?` followed by white space, at the `)` that closes a `(` opened before the marker, or at the end of the line. The text before the marker and the later sentences stay scanned.
- In a rendered prompt, the values that come from the config (`guidance`, `checks` and `verification`). The test replaces them with placeholders before it renders. It removes nothing from the rendered text.
- An entry in `ALLOW` in the test file. Each entry names a file or prompt, a token and a reason. An entry that matches nothing fails the test.

### The allow-list rule

An entry is for text that is not a leak. Examples are the kit's install source and a kit file that shares its path with a verification path. A real leak is fixed. If the fix must wait, the entry names a filed issue in its reason.

### Limits

- The match is literal. The test cannot see a stack assumption written in prose, such as "the project uses npm".
- Tokens come from this repository's config only. Another repository's commands are not known.
- A leak inside a sentence that holds an example marker is not found. Keep the marker for real examples only.
- A prompt line that only appears with a job or config shape that no case builds is not scanned. Add a case when a new optional branch appears.

### Scenarios

`test/scans/portability-scenarios.test.mjs` shows that the kit works for repositories that are not this one. It uses three stacks. Each stack has a fixture in `test/fixtures/` (`stack-go`, `stack-java` and `stack-python`). A fixture holds files only. No test runs a Go, Java or Python toolchain.

Each stack runs three scenarios in a temporary repository, with a temporary config home and state home:

1. **Clean init.** `apm-flow init` runs in a new repository. The test then sets the commands and checks of the stack.
2. **Upgrade.** The v0.7.3 template (`test/fixtures/apm.example.v0.7.3.yml`) gets the commands and checks of the stack. `apm-flow migrate --apply` converts it to the current layout.
3. **Existing custom config.** The repository file already holds its own checks, one `verification` entry and `guidance`. `apm-flow init` and `migrate` leave the file byte-identical. The resolved config keeps the three values.

In each scenario, the test checks these points:

- The resolved config loads with no error.
- The compiled policy of every role on every compiled provider has no `npm` token and no `client/` path. The same holds for the groups that the agy kit gives to a role, and for the example profile. The agy kit also has groups that no role uses (a global `npm` install is one). The test does not read them.
- Every prompt case of the portability scan renders with the resolved config and passes the scan. A planted leak in the same prompts is reported, so the scan reads real text.

Experiments stay off by default. The test starts from the resolved default config of one stack. Each key below, written in its off form, gives the same rendered prompts and the same compiled policies as the key left out:

- `promptLayoutExperiment: false`
- `handoverRulesExperiment: false`
- `guidance: ""`
- no `testContainer` (the key is off when it is absent)
- `schedule.jobs: []`
- `followUps.schedule: true`
- `dispatch.backlog` at its default
- `dispatch.nonBlocking.enabled: false`

A control shows that the comparison can fail: a non-empty `guidance` changes the prompts. The test also loads each off value and checks that the resolved config holds it. Most off values equal the default, so a second control loads a non-default value from `settings.yml` and from the machine profile. It shows that each file reaches the resolved config.

With the default config, `schedule.jobs` is empty. `scheduleStep` and `nonBlockingStep` queue and suspend nothing, and the state folder holds the same files before and after. A stub `gh` records every call.

The scenarios open no real port, socket or network connection. They import no network module (the lint rule bans it in tests), and `fetch` throws in the test process. The spawned `apm-flow init` gets a stub `gh` first in `PATH`. The test fails if the stub logs a call. Each scenario removes its temporary folder in `finally`.

Limits:

- The state-folder check covers the two engine steps. It does not run a full engine tick. The stub `gh` is passed to the steps, but these two steps do not use it. The filing of an issue is a CLI command, and no scenario runs it.
- `testContainer` is checked only in its off form (absent). The test does not run a container.
- No prompt or compiled policy reads `schedule.jobs`, `followUps`, `dispatch.backlog`, `dispatch.nonBlocking`, `promptLayoutExperiment` or `testContainer`. For these keys, the byte-identical comparison only records that they still have no effect.
- A policy or prompt difference that only appears with a key that is on is outside the scope. Other tests cover each experiment.
