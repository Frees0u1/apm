# Labels

A repository's labels are listed once, in the shared `.github/apm.example.yml` under `labels:`. Agents and scripts never invent a label outside that list. `apm-flow labels sync` makes GitHub match it, and `apm-flow labels check` verifies both the labels and every issue.

## Naming

| Kind | Form | Examples | Kept after close |
|---|---|---|---|
| Dimension | `Key:Value`, PascalCase key | `Priority:P1`, `Size:M`, `Area:Billing`, `Area:影视`, `Source:Ops` | yes |
| Mode | one PascalCase word | `Explore`, `Design`, `Manual` | yes |
| State | one PascalCase word, waiting states start with `Pending` | `PendingPick`, `Working`, `Blocked` | no, open issues only |

No spaces around the colon. These are conventions for the kit's labels; a repository's own `area`/`custom` labels may use any name.

## Groups

Every label has a `group`. The kit finds labels by group, never by name: only the seven state names, the two verdict names, and `Manual` are fixed. The group decides what the kit does with a label and which rule `labels check` applies.

| Group | Values in the default set | The kit | Rule |
|---|---|---|---|
| `state` | `Backlog`, `Triage`, `PendingPick`, `Working`, `PendingDesign`, `PendingReview`, `Blocked` | drives the workflow ([states.md](states.md)); `Backlog` means acceptable to schedule, so agents may pick it on their own when a maintainer or the trusted bot opened the issue or added the label, and `Triage` means a maintainer must decide first | exactly one on every open issue, none on closed issues, at most one on an open PR |
| `priority` | `Priority:P0` broken or losing data, `P1` clear pain, `P2` nice to have, `P3` low | orders the queue and the Backlog pick by list order, first is highest; no priority sorts last | at most one |
| `size` | `Size:S` about an hour, `Size:M` 1–3 hours, `Size:L` should be split | selects the model: `providers.<name>.models` by full label name, or by the part after `Key:` (`S`); list them smallest first: the Backlog pick prefers smaller, and the last (largest) is split by a planner, never auto-implemented | at most one |
| `mode` | `Explore` delivers a report, `Design` puts a design draft first on a draft PR ([design-review.md](design-review.md)), `Manual` (`#5319E7`) marks a maintainer-managed lifecycle where the APM engine starts no automatic workers | `Explore`/`Design` decide the model alone (its entry in `models`, else `default`, ignoring size); `Manual` is ignored for model selection, stops automatic dispatch/promotion/verification/merge on the issue and its linked PR (unless `--force` is passed), and cancels active non-forced runs | at most one of `Explore`/`Design`; `Manual` may accompany another mode label |
| `verdict` | `Verdict:Pass`, `Verdict:Fail` (only these names) | the verifier's verdict on a PR's current head. The workflow sets it from the verifier's trusted report (the engine's publisher) for the head the report names, and clears it once the head moves (`apm-flow pr-label`, `apm-flow verdict [<pr>]`, the publisher on each verifier report); the board's Reviews tab places PRs by it ([board guide](../../docs/board.md)). The kit sets only the names listed: remove both to turn it off | PRs only, at most one |
| `source` | none by default, e.g. `Source:Ops` for an automation's own issues | an automation deduplicates on it | any number; never add it to issues people opened |
| `area` | none; the repository's own | never read, except to keep issues out of the Backlog pick (`dispatch.backlog.exclude`) | any number |
| `custom` | none; the repository's own | never read, except `dispatch.backlog.exclude` | any number |

## What is the kit's and what is the repository's

The kit reserves:

- the seven state names, the two verdict names, and `Manual`;
- the groups it interprets: `state`, `priority`, `size`, `mode`, `source`, `verdict`;
- `<!-- apm:… -->` comment markers.

Everything else is the repository's. Add any dimension your project needs to `area` or `custom`, in any language, as many as you like. Use the `Key:Value` form for a dimension, for example `Area:Billing` or `Platform:iOS`. The kit never reads these groups.

Two things are errors in the config, `.github/apm.example.yml` and the local profile (and so in `apm-flow doctor` and `labels check`):

- two labels with the same name, ignoring case;
- an `area` or `custom` label whose `Key:` is a key a kit group uses, for example a custom `Priority:High` while group `priority` has `Priority:P0`. Put such a label in that group (it then takes part in ordering), or give it another key.

The other groups may be trimmed or renamed: a repository may use `Urgent`/`Soon` as its priorities, or drop sizes altogether.

### Example

A repository with Chinese area names and one custom dimension:

```yaml
labels:
  # … the state, priority, size and mode labels from the template …
  - {name: "Area:影视", group: area, color: "1D76DB", description: "Movies and series"}
  - {name: "Area:书库", group: area, color: "1D76DB", description: "Library"}
  - {name: "Area:音乐", group: area, color: "1D76DB"}
  - {name: "Source:Ops", group: source, color: "5319E7", description: "Opened by the daily inspection"}
  - {name: "Platform:iOS", group: custom, color: "C5DEF5"}
```

### Adopting in a repository that already has labels

Leave existing labels alone, or bring them in:

- **Leave them unlisted.** Labels on GitHub that are not in the list stay. `labels check` only warns about them, issues may carry them, and `labels sync` never deletes them without `--prune`.
- **Rename them into the scheme.** List the new label with `aliases: [old-name]`. `labels sync` renames the old label in place, so every issue keeps it, for example `{name: "Priority:P1", group: priority, color: "D93F0B", aliases: [high-priority]}`.
- **Keep them as they are, listed.** Put them in `area` or `custom` under their current names, so they get a color and description from the list.

Run `apm-flow labels sync --dry-run` first: it shows every create, rename and update before anything changes.

## Issue types

When the repository has GitHub's native issue types, every issue (open and closed) has one. List them under `issueTypes` in the shared `.github/apm.example.yml` and `labels check` enforces it (this repository's CI runs it on main, daily and on demand, not on pull requests, since issue state is not the PR's code). The usual set:

| Type | For |
|---|---|
| `Bug` | current behavior is wrong |
| `Feature` | a new capability or an improvement |
| `Task` | everything else: research (with `Explore`), refactors, docs, tooling, tracking issues |

`gh issue create` cannot set a type, so agents set it right after creating the issue: `gh api -X PATCH repos/{owner}/{repo}/issues/<n> -f type=Task`. The issue forms installed by `apm-flow init` preset it for people.

## Renames

Give a label `aliases: [old-name]`. `labels sync` then renames the old label instead of creating a new one, which keeps it on every issue. Labels on GitHub that are not in the list are reported as warnings, and an unlisted label using a kit group's key gets its own warning. `labels sync --prune` deletes unlisted labels only when no issue uses them.
