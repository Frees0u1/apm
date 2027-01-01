# Verifier memory

The verifier judges each pull request from a fresh context. Without memory, it learns the repository rules again on each run and repeats the same misses. Verifier memory is a short file of what must be true in this repository. The verifier reads it first on each verdict. The verifier agent and implementer skill give the general rules. Use memory for repository paths, contracts, commands and code pitfalls.

## Where it lives

The default path is `.github/apm/verifier-memory.md`. The `verifierMemory` key in `.github/apm.example.yml` (a repository fact, see [config](config.md)) changes the path. The engine never reads `.github/apm.yml`.

`apm-flow init` adds the file to `.gitignore`, so the file is local to the primary checkout. A lesson takes effect at once, with no pull request for each lesson. Agents work in linked worktrees that have no copy. When the worktree has no file, `apm-flow` (and the verifier, through `apm-flow memory path`) reads and writes the file in the primary checkout. A repository can track the file instead, to share it across machines and review it. Then each checkout uses its own copy and changes go through pull requests.

Each provider has its own memory: Claude Code reads `CLAUDE.md` and keeps auto-memory under `~/.claude/projects/` ([docs](https://code.claude.com/docs/en/memory)), Codex reads `AGENTS.md` ([agents.md](https://agents.md)), and GitHub Copilot reads `.github/copilot-instructions.md` ([docs](https://docs.github.com/en/copilot/customizing-copilot/adding-repository-custom-instructions-for-github-copilot)). None of them is suitable:

- Provider memory under a home directory is for one machine and one provider. A Codex verifier does not see what a Claude verifier learned. An engine on another machine sees neither.
- `AGENTS.md` and `CLAUDE.md` are instructions for every agent and every task. Verdict criteria in them make them longer for implementers that do not need the criteria. Automatic lessons would also edit the main rule file of the repository.

So the memory is a plain Markdown file in the repository, with the other repository files. Each provider reads it in the same way, and the verifier reads it as one file. It is local by default (see above). When tracked, it is versioned and reviewed like any other change. It summarizes and points to `AGENTS.md` and other documents. It does not replace them.

## Format

Four sections, in this order. Each entry is one line: `- YYYY-MM-DD: <rule> (<source>)`. The source is a file, issue or PR.

| Section | Holds |
|---|---|
| `## Invariants` | What must always be true of the code or data (one source of truth, a forbidden pattern, a contract). |
| `## Always check` | Checks that run on each PR in addition to `commands.test` (typecheck, lint, a build, a version bump). GitHub CI runs them. The verifier confirms the checks visible in the diff from the diff and runs none. |
| `## Recurring pitfalls` | Mistakes that reached review more than once. |
| `## Intentional (not bugs)` | Things that look wrong but are deliberate, so the verifier does not flag them. |

Limits: at most 120 lines and 8000 bytes (`MAX_LINES` and `MAX_BYTES` in `workflow/lib/memory.mjs`). `apm-flow memory check` fails above them. `apm-flow doctor` gives a warning, not a failure, so an automatic `memory collect` that crosses a limit does not stop agent runs. A missing file or section is a doctor failure. `apm-flow memory add` writes the entry, reports the problem and exits with status 1 when the file is then over a limit.

## Writing it

- **Setup** (the apm-setup skill) creates the file once. It distills the rules of the repository: `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, a known-issues document, the test, build and deploy commands, and the release rules. It keeps only what a reviewer can check on a diff, one line each with its source. `apm-flow init` writes the empty skeleton.
- **The verifier never writes the file.** It reads the file before anything else and stays read-only.
- **The verifier proposes. The engine's merge collects** ([merge](merge.md#3-after-the-merge)). The verifier lists a lesson under `### Memory` in its report, as `- <section>: <rule> (<source>)`, when:
  - a finding of the same kind failed an earlier PR (pitfalls);
  - a maintainer states a rule in review that is not written anywhere (invariants or checks);
  - something it would flag is deliberate, by a maintainer's word (intentional).

  It does not propose one-off bugs, rules that a test or linter already enforces, or anything specific to one PR. The merge collects proposals only from the latest trusted comment whose report block parses with role `verifier`. Only the last `### Memory` section outside a fenced code block, before that comment's last `apm-report` block, counts. Reports from other roles and comments with invalid blocks add nothing. `apm-flow memory collect --pr <n>` applies the same rule by hand. `apm-flow memory add --section <section> "<entry>"` adds one entry by hand. Both commands first look for equal rule text. They ignore date, case, punctuation and the trailing source. If no text matches, `same rule as PR #3, #4` or `same rule as #3` matches only if one line cites all those numbers and no other line cites any of them. Check the full final citation, including numbers after `same rule as`. With no match, the command adds a line. With a match, it adds only new source numbers or file names to the citation and reports the merge. It skips a repeat with no new source. A local memory needs nothing more. A tracked memory lands through a PR like any other change.
- Run `apm-flow memory prune` for a dry run. It shows each action, its reason and the projected size. It counts UTF-8 bytes and includes the final newline.
- Use `--out proposal.json` to save the actions and the source hash. Review the file. Use `--apply proposal.json` to approve it once. The command rejects stale proposals and checks memory after the write.
- The proposal uses explicit file citations, exact configured commands and matching rules. It flags entries older than three months by date. If a limit still fails, it selects the oldest remaining entries first.

- **Prune** when the file is near a limit or a rule is no longer true. Delete entries whose code is gone, whose rule a test or linter now enforces, or that no verdict needed for months. Merge entries that say the same thing. For a tracked memory, pruning is also a PR that a maintainer reviews.
