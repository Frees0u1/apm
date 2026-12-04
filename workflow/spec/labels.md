# Labels

A repository's labels are listed once, in `.github/apm.yml` under `labels:`. Agents and scripts never invent a label outside that list. `apm-flow labels sync` makes GitHub match it, and `apm-flow labels check` verifies both the labels and every issue.

## Naming

| Kind | Form | Examples | Kept after close |
|---|---|---|---|
| Dimension | `Key:Value`, PascalCase key | `Priority:P1`, `Size:M`, `Area:Billing`, `Source:Ops` | yes |
| Mode | one PascalCase word | `Explore`, `Design` | yes |
| State | one PascalCase word, waiting states start with `Pending` | `PendingPick`, `Working`, `Blocked` | no, open issues only |

No spaces around the colon, no lowercase or hyphenated names.

## Groups

Every label has a `group`. The group decides the rule `labels check` applies.

| Group | Values in the default set | Rule |
|---|---|---|
| `state` | `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked` | exactly one on every open issue, none on closed issues, at most one on an open PR |
| `priority` | `Priority:P0` broken or losing data, `P1` clear pain, `P2` nice to have, `P3` low | at most one; the dispatcher treats missing as lowest |
| `size` | `Size:S` about an hour, `Size:M` 1–3 hours, `Size:L` should be split | at most one; selects the model (see `config.md`) |
| `mode` | `Explore` delivers a report, `Design` puts a design draft first on a draft PR | at most one |
| `area` | none by default; each repository lists its own | any number |
| `source` | none by default, e.g. `Source:Ops` for an automation's own issues | any number; an automation deduplicates on it, so never add it to issues people opened |

The state names are part of the protocol ([states.md](states.md)) and must all exist. Other groups may be trimmed or extended.

## Issue types

When the repository has GitHub's native issue types, every issue (open and closed) has one. List them under `issueTypes` in `.github/apm.yml` and `labels check` enforces it. The usual set:

| Type | For |
|---|---|
| `Bug` | current behavior is wrong |
| `Feature` | a new capability or an improvement |
| `Task` | everything else: research (with `Explore`), refactors, docs, tooling, tracking issues |

`gh issue create` cannot set a type, so agents set it right after creating the issue: `gh api -X PATCH repos/{owner}/{repo}/issues/<n> -f type=Task`. The issue forms installed by `apm-flow init` preset it for people.

## Renames

Give a label `aliases: [old-name]`. `labels sync` then renames the old label instead of creating a new one, which keeps it on every issue. Labels on GitHub that are not in the list are reported. `labels sync --prune` deletes them only when no issue uses them.
