# Maintaining a skill kit

How open-source skill collections are built, installed, checked and upgraded, and which of those practices this kit follows. Sources are listed at the end.

## What the ecosystem does

**Format.** The Agent Skills format is one folder per skill with a `SKILL.md`: YAML frontmatter, then Markdown instructions ([specification](https://agentskills.io/specification)). The portable keys are:

- `name`: 1-64 characters, lowercase letters, digits and single hyphens, equal to the folder name;
- `description`: up to 1024 characters, saying what the skill does and when to use it;
- `license`;
- `compatibility`: up to 500 characters of environment requirements;
- `metadata`: a string-to-string map;
- `allowed-tools`: experimental.

Keep `SKILL.md` under 500 lines and move detail into files it links, which load only when needed. Claude Code and Codex both read this format ([Claude Code skills](https://code.claude.com/docs/en/skills), [Codex skills](https://learn.chatgpt.com/docs/build-skills)).

**Discovery paths.** Installing a skill means putting its folder where the agent looks:

| | Claude Code | Codex |
|---|---|---|
| user skills | `~/.claude/skills/` | `~/.agents/skills/` (`~/.codex/skills/` is the older location) |
| project skills | `.claude/skills/` | `.agents/skills/` |
| custom agents | `~/.claude/agents/*.md`, `.claude/agents/` (Markdown with frontmatter) | `~/.codex/agents/*.toml`, `.codex/agents/` (TOML with `name`, `description`, `developer_instructions`) |

Sources: [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) and [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents).

**Distribution.** Skill collections ship as Git repositories: [anthropics/skills](https://github.com/anthropics/skills), and [openai/skills](https://github.com/openai/skills), which is deprecated in favor of openai/plugins. They install by copying folders, through a provider's plugin system ([Claude Code plugins](https://code.claude.com/docs/en/plugins-reference)), or with a cross-provider installer such as `npx skills` ([vercel-labs/skills](https://raw.githubusercontent.com/vercel-labs/skills/HEAD/README.md)). That installer writes to the same per-provider paths and keeps a lock file with content hashes so it can detect changes.

**Validation.** The reference validator `skills-ref` checks frontmatter and naming ([agentskills/skills-ref](https://github.com/agentskills/agentskills/tree/main/skills-ref)). It is a Python demonstration, not a maintained CI tool, so collections usually lint in their own CI.

**Versions.** The format has no version field. Collections either version the whole repository or put a version into `metadata`, which is a free string map.

## What this kit does

| Practice | Here |
|---|---|
| One source, many providers | `skills/` and `agents/` hold neutral text with an `[<agent>]` placeholder. `apm-flow skills install --provider <name>` binds the placeholder and writes each provider's format: Markdown agents for Claude Code, TOML for Codex, and the agent as a skill for providers that have no agent format. When multiple providers share a destination directory (such as `.agents/skills`), the unit records every active co-owner in `metadata.providers` (a sorted comma-separated string, or `# metadata.providers = "..."` in TOML) and renders a neutral shared binding; the engine launcher passes the session's `[<provider>]` prefix in its prompt. |
| Portable frontmatter only | The linter allows only the portable keys in skills, plus `tools` and `model` in agents. |
| Version stamp and drift detection | Install writes `metadata.version` and `metadata.providers` (TOML comments for Codex agents). `apm-flow doctor` fails when an installed unit was stamped by another build than the CLI: the commits differ when both name one (`-ci.NNN.gHASH`; the engine's is its git HEAD), else the `X.Y.Z` bases differ (a release names no commit), or when a required provider's unit is bound only to another provider even at a matching version, and prints `apm-flow skills update --provider <name> --scope <scope>` to repair or migrate it. Source files never carry a version, which the linter checks. |
| Safe install and uninstall | Install refuses to overwrite folders without a stamp, which were not installed by apm-flow, unless `--force` is given. `uninstall` removes only stamped units owned by the target provider: when other co-owners remain in a shared directory, it removes only the target provider from `metadata.providers` and re-renders the binding instead of deleting the folder. An update replaces each unit whole, so files removed upstream disappear. |
| Lint in CI | `apm-flow lint` checks names, descriptions, compatibility length, metadata types, the 500-line limit, relative links, that every `apm-flow <command>` mentioned exists, that no shipped skill or agent names an APM-repository path or command (`client/`, `npm run screenshots`; repository rules belong in the config), and that scripts are executable. CI runs it on every pull request. |
| Setup as a skill, preflight as a command | `apm-setup` is idempotent and ends when `apm-flow doctor` passes. Every operational skill and the engine's preflight run doctor first and stop with "run apm-setup" when it fails, instead of working around a broken setup. |
| Small skills, details in specs | Skills cite `workflow/spec/*.md` instead of restating the protocol. |
| Changelog | Summarize notable changes to skills, agents and the protocol when preparing an explicitly requested formal release. See [CONTRIBUTING.md](../CONTRIBUTING.md#release). |

Not adopted: a lock file with content hashes. Here the version stamp plus whole-unit replacement covers drift detection, so a lock file would add state without catching more. Also not adopted: publishing as a provider plugin. The kit serves several providers from one npm package, and a provider plugin would be a second release channel.
