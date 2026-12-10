# Verifier memory

The verifier judges every pull request from a fresh context. Without memory it relearns a repository's rules on each run and repeats the same misses. Verifier memory is a short file of what must hold in this repository, read first on every verdict.

## Where it lives

`.github/apm/verifier-memory.md` by default; `verifierMemory` in `.github/apm.yml` moves it.

`apm-flow init` adds the file to `.gitignore`, so it is local to the primary checkout: lessons take effect at once, without a pull request per lesson. Agents work in linked worktrees that have no copy, so `apm-flow` (and the verifier, through `apm-flow memory path`) reads and writes the primary checkout's file whenever the worktree has none. A repository that wants the memory shared across machines and reviewed can track it instead; then the file in each checkout is used and changes go through pull requests.

Each provider has its own memory: Claude Code reads `CLAUDE.md` and keeps auto-memory under `~/.claude/projects/` ([docs](https://code.claude.com/docs/en/memory)), Codex reads `AGENTS.md` ([agents.md](https://agents.md)), and GitHub Copilot reads `.github/copilot-instructions.md` ([docs](https://docs.github.com/en/copilot/customizing-copilot/adding-repository-custom-instructions-for-github-copilot)). None of them fits:

- Provider memory under a home directory is per machine and per provider. A Codex verifier would not see what a Claude verifier learned, and an engine on another machine would see neither.
- `AGENTS.md` and `CLAUDE.md` are instructions for every agent and every task. Verdict criteria there would grow them for implementers who do not need them, and an overseer that appends lessons would be editing the repository's main rule file.

So the memory is a plain Markdown file in the repository, next to `.github/apm.yml`. Every provider reads it the same way, and the verifier reads it as one file. It is local by default (above); tracked, it is versioned and reviewed like any other change. It summarizes and points to `AGENTS.md` and other documents; it does not replace them.

## Format

Four sections, in this order. Each entry is one line, `- YYYY-MM-DD: <rule> (<source>)`, where the source is a file, issue or PR.

| Section | Holds |
|---|---|
| `## Invariants` | What must always be true of the code or data (a single source of truth, a forbidden pattern, a contract). |
| `## Always check` | Checks that run on every PR beyond `commands.test` (typecheck, lint, a build, a version bump). GitHub CI runs them; the verifier confirms the diff-visible ones from the diff and runs none. |
| `## Recurring pitfalls` | Mistakes that reached review more than once. |
| `## Intentional (not bugs)` | Things that look wrong but are deliberate, so the verifier does not flag them. |

Limits: at most 120 lines and 8000 bytes. `apm-flow memory check` fails beyond them. `apm-flow doctor` warns but does not fail, so an automatic `memory collect` that crosses the limit never stops agent runs; a missing file or section is a doctor failure. `apm-flow memory add` warns when an entry crosses the limit.

## Writing it

- **Setup** (the apm-setup skill) creates it once by distilling the repository's own rules: `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, a known-issues document, test, build and deploy commands, and release rules. It keeps only what a reviewer can check on a diff, one line each with its source. `apm-flow init` writes the empty skeleton.
- **The verifier never writes it.** It reads the file before anything else and stays read-only.
- **The verifier proposes, the overseer collects.** The verifier lists a lesson under `### Memory` in its report, as `- <section>: <rule> (<source>)`, when:
  - a finding of the same kind already failed an earlier PR (pitfalls);
  - a maintainer states a rule in review that is not written anywhere (invariants or checks);
  - something it would flag is, by a maintainer's word, deliberate (intentional).
  It does not propose one-off bugs, rules already enforced by a test or linter, or anything specific to a single PR. The engine's merge adds the latest verifier report's proposals mechanically (`apm-flow memory collect --pr <n>` does the same by hand); `apm-flow memory add --section <section> "<entry>"` does the same for one entry by hand. Both skip entries equal to an existing one (ignoring date, case, punctuation and the trailing source). A local memory needs nothing more; a tracked one lands through a PR like any other change.
- **Prune** when the file nears its limit or a rule no longer holds: delete entries whose code is gone, whose rule a test or linter now enforces, or that no verdict needed for months. Merge entries that say the same thing. For a tracked memory, pruning is a maintainer-reviewed PR too.
