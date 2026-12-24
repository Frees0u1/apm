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
| Lint in CI | `apm-flow lint` (`npm run lint:skills`) checks names, descriptions, compatibility length, metadata types, the 500-line limit, `TOTAL_LINES_LIMIT`, relative links, `CLI_COMMANDS` existence, absence of APM-repo-specific paths or commands (`client/`, `npm run screenshots`), and executable scripts. CI runs it on every PR. |
| Setup as a skill, preflight as a command | `apm-setup` is idempotent and finishes when `apm-flow doctor` passes. Operational skills and engine preflight run doctor first and stop with "run apm-setup" on failure. |
| Small skills, details in specs | Skills cite `workflow/spec/*.md` instead of restating the protocol. |
| Skills in the kit | `apm-plan-issue`, `apm-work-issue`, `apm-polish-pr`, `apm-setup`, `apm-supervisor` and `apm-request` (the user's intake helper, with worked cases in `references/examples.md` that `test/request-skill-examples.test.mjs` runs). A new skill folder adds a `Skill(<name>)` line to every role's allow list, so refresh `test/fixtures/permissions-snapshot.json` and `test/fixtures/engine-trace.jsonl`, and raise `TOTAL_LINES_LIMIT` by the new `SKILL.md` line count only. |
| Changelog | Summarize notable skill, agent, and protocol changes when preparing an explicitly requested formal release ([CONTRIBUTING.md](../CONTRIBUTING.md#release)). |

### Practices not adopted

- **Content-hash lock file**: Version stamps plus whole-unit replacement already detect drift without extra state.
- **Provider plugin publishing**: One npm package serves all providers; a provider plugin would add a second release channel.
