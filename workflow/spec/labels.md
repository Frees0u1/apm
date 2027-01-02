# Labels

Define all repository labels in `.github/apm.example.yml` under `labels:`. Agents and scripts must not create labels outside that list. Run `apm-flow labels sync` to align GitHub labels with the catalog. Run `apm-flow labels check` to verify the catalog and every issue.

## Naming

| Kind | Format | Examples | Kept after close |
|---|---|---|---|
| Dimension | `Key:Value`, PascalCase key | `Priority:P1`, `Size:M`, `Area:Billing`, `Area:影视`, `Source:Ops` | yes |
| Mode | One PascalCase word | `Explore`, `Design`, `Manual` | yes |
| State | One PascalCase word; waiting states start with `Pending` | `Ready`, `Working`, `Blocked` | no (open issues only) |

Do not add spaces around the colon. These conventions apply to kit labels. Repository-defined `area` and `custom` labels can use any name.

### Display on the board

When text names a GitHub label, show its full name in every language.
Keep the case, spaces and punctuation of literal names and names from runtime values.
For example, show `Epic:Parked` and `Area:影视` in full.
Keep the actual suffix and each custom name.
Use `Ready` for the current state. Keep `PendingPick` when you quote the old label.
Translate ordinary descriptions of readiness or design work.
Translate a schedule mode that is a plain word, such as the manual mode of a follow-up. It is not the `Manual` label.
In `brief.*` and `requests.*`, apply these rules to each label.
For example, keep the runtime state name in `requests.preview.startState` and `requests.toast.filed`.
The board key `agents.lane.blocked` names the `Blocked` state label. It shows `Blocked` in every language.
`test/i18n-zh-CN.test.ts` checks it in `labelNames`.
The `needsYou.*` messages of the For you view name no label, so they have no `labelNames` entry.
The shared `kit.cards.*`, `kit.waiting.*`, `kit.forYou.reason.*`, `kit.notify.*`, `kit.server.*` and `kit.sample.*` messages name no label either, except `kit.cards.action.ready`, which keeps `Ready` and has a `labelNames` entry.
`kit.forYou.reason.blocked` and `kit.notify.issue.blocked.title` use 已阻塞 in zh-CN, as `tasks.blocked.title` does.
In zh-CN, these `kit.decision.*` keys keep the exact label name and have a `labelNames` entry: `option.block.effect` (Blocked), `option.giveUpWorker.effect`, `stalled.dropIssuePr.effect`, `stalled.dropIssue.effect` and `blocked.drop.effect` (Triage), `blocked.question`, `blocked.unblock.effect` and `merge.reply.effect` (Blocked), `handback.manual.effect` (Manual), `stageAccept.question` (PendingReview) and `stageAccept.accept.effect` (Ready).
The other `kit.decision.*` keys name no label.
The shared `kit.panel.*` messages (status words, holds, runs) name no label either. `kit.panel.status.until.labelled` shows a label name from a runtime value, and the board shows it as GitHub does.

In zh-CN, `tasks.column.ready`, `tasks.column.working` and `tasks.column.pendingreview` show the exact state names.
Use `Manual` in `tasks.tags.manualA11y`.
Use 已阻塞 in `tasks.blocked.title` and `tasks.blockedPreview.a11y`. Each repository can set its own blocked label.
Translate the action in `tasks.block.*`. Use 无状态 for `tasks.state.none`.
Keep the prior name in `tasks.move.failedBack` and the destination in `tasks.reply.unblockA11y` and `tasks.reply.doneMoved`.

The audit of the zh-CN `settings.live.*` keys (the Live updates row and flow) found no value that names a workflow label. `labelNames` in `test/i18n-zh-CN.test.ts` has no entry for these keys. A value that later names a label needs an entry in the same change. The same test fixes two terms for these keys: a GitHub webhook delivery is 投递, and the Advanced switch is 高级选项.

The final audit of epic #2283 (#2303) covered every client key group and every shared `kit.*` group, listed in "Coverage record" of `docs/development.md`. It found no new label reference. The `labelNames` entries above are the complete list. `test/i18n-zh-CN.test.ts` fails when a key group has no batch record.

## Groups

Every label belongs to a `group`. The kit reads labels by group, not by name, except for the seven state names, the two verdict names, `Manual`, and `Epic`. The group determines how the kit uses the label and which rule `apm-flow labels check` enforces. Code: `KIT_GROUPS` in [`workflow/lib/config.mjs`](../lib/config.mjs); `planSync`, `checkIssues`, and `labelDrift` in [`workflow/lib/labels.mjs`](../lib/labels.mjs).

| Group | Default values | Kit behavior | Rule |
|---|---|---|---|
| `state` | `Backlog`, `Triage`, `Ready`, `Working`, `DesignReview`, `PendingReview`, `Blocked` | Controls the issue and PR lifecycle ([states.md](states.md)). `Backlog` marks work acceptable to schedule (trusted issues can be auto-promoted). `Triage` requires a maintainer decision first. | Exactly one on each open issue; none on closed issues; at most one on an open PR. |
| `priority` | `Priority:P0` (broken or losing data), `Priority:P1` (clear pain), `Priority:P2` (nice to have), `Priority:P3` (low) | Orders the queue and Backlog selection by catalog order (first is highest; unlabeled issues sort last). | At most one. |
| `size` | `Size:S` (about 1 hour), `Size:M` (1–3 hours), `Size:L` (split first) | Selects the model in `providers.<name>.models` by full label name or the suffix after `Key:` (`S`). List sizes smallest first: the last (largest) size is split by a planner instead of auto-implemented. Size does not rank the queue ([states.md](states.md#11-picking-from-backlog)). | At most one. |
| `mode` | `Explore` (delivers a report), `Design` (requires a design draft on a draft PR; [design-review.md](design-review.md)), `Manual` (`#5319E7`, maintainer-managed lifecycle), `Epic` (`#3E4B9E`, a tracker above split items; [states.md](states.md#12-plans)) | `Explore` and `Design` select the model alone (their entry in `models`, else `default`, ignoring size). `Manual` does not affect model selection, stops automatic dispatch, promotion, verification, and merge on the issue and its linked PR (unless `--force` is passed), and cancels active non-forced runs. `Epic` starts no planner and no implementer, and the engine never promotes the issue from `Backlog`; the tracker sweep still closes it. | At most one of `Explore`, `Design` or `Epic`. `Manual` can accompany another mode label. |
| `verdict` | `Verdict:Pass`, `Verdict:Fail` (exact names only) | Records the verifier verdict on a PR's current head. Synced and cleared by the workflow ([report.md](report.md#verdict-labels)). Remove both labels from the catalog to disable verdicts. | PRs only; at most one. |
| `source` | None by default (for example, `Source:Ops`) | Used by automations to deduplicate their own issues. | Any number. Do not add to issues opened by people. |
| `area` | None (repository-defined) | Ignored by the kit, except `dispatch.backlog.exclude`. | Any number. |
| `custom` | None (repository-defined). The example catalogs add `Epic:Parked`. | Ignored by the kit, except `dispatch.backlog.exclude` and `Epic:Parked`. `Epic:Parked` on an open `Epic` stops new work on its items ([states.md](states.md#12-plans)). | Any number. |

## Kit-reserved vs. repository-owned

The kit reserves:

- the seven state names, the two verdict names, `Manual`, and `Epic`;
- the six interpreted groups: `state`, `priority`, `size`, `mode`, `source`, and `verdict`;
- `<!-- apm:… -->` comment markers.

All other labels belong to the repository. Add project-specific dimensions to `area` or `custom` in any language. Use `Key:Value` for dimensions (for example, `Area:Billing` or `Platform:iOS`).

Configuration validation (`apm-flow doctor` and `apm-flow labels check`) rejects `.github/apm.example.yml` or a local profile if it contains:

- two labels with the same name (case-insensitive);
- an `area` or `custom` label whose `Key:` prefix matches a key used by a kit group (for example, a custom `Priority:High` when `priority` uses `Priority:P0`). Move the label into that kit group or change its key.

You can trim or rename non-reserved groups. For example, a repository can use `Urgent` and `Soon` for `priority`, or omit `size` labels.

### Example

```yaml
labels:
  # ... state, priority, size, and mode labels from the template ...
  - {name: "Area:影视", group: area, color: "1D76DB", description: "Movies and series"}
  - {name: "Area:书库", group: area, color: "1D76DB", description: "Library"}
  - {name: "Area:音乐", group: area, color: "1D76DB"}
  - {name: "Source:Ops", group: source, color: "5319E7", description: "Opened by the daily inspection"}
  - {name: "Platform:iOS", group: custom, color: "C5DEF5"}
```

### Adopting in an existing repository

Choose one option for existing GitHub labels:

- **Leave unlisted.** Unlisted labels remain on GitHub. `apm-flow labels check` warns about them, issues can keep them, and `apm-flow labels sync` deletes them only with `--prune`.
- **Rename into the catalog.** Add `aliases: [old-name]` to the target label (for example, `{name: "Priority:P1", group: priority, color: "D93F0B", aliases: [high-priority]}`). `apm-flow labels sync` renames the old label in place so existing issues keep it.
- **List as-is.** Add them to `area` or `custom` under their current names so `labels sync` manages their color and description.

Run `apm-flow labels sync --dry-run` first to preview all creates, renames, and updates.

## New request labels

The board checks labels from a New request before it writes to GitHub. The check is `checkLabels` in `shared/request.ts`. The check reads each group from the catalog entry. It does not read a group from the label name.

The board refuses an answer with two labels from a single-value group. The `priority` group is single-value. A first draft fails with a reason that names the conflict. A revision keeps the previous draft. A follow-up edit makes no PATCH request and adds a "Not applied" note.

At confirm, the board checks the stored labels against the current catalog again. It removes labels that left the catalog. It keeps valid labels. If the check removed a label or found a conflict, the board files nothing. It stores the revised labels and returns the draft to preview with a note. A second confirm files the revised labels.

The CLI exposes the same intake rules through `apm-flow request check` and `apm-flow request verify <n>` (`shared/intake.mjs`). `request check` rejects two priority labels (by catalog group, including custom priority names), a missing or unknown native type when `issueTypes` is non-empty, a state outside `Triage` and `Backlog` or absent from the catalog, and any unconfigured or non-suggested label. It never invents size, owner, or dependencies. `request verify <n>` reads issue `#<n>` back from GitHub, reports every difference in native type, state, priority, and requested links, and exits 1 on any difference. It never reports a requested value as observed.

`apm-flow request file` files an intake issue with the same rules. The issue gets the intake state label, or `Triage` or `Backlog` when the caller asks for one explicitly. It gets the native type, any priority or area label, and the marker `<!-- apm:request <id> -->` on the last body line. The command looks for the marker before it creates. After an uncertain create, a retry with the same `--request-id` finds the issue and creates no second one. The command then reads the issue back. A difference, such as a missing native type, gives `ok: false`, a recovery command and exit 1. If the create gets HTTP 422 and the payload has a native type, the command creates once more without the type. No other failure is retried. Limits: the command sets no size, owner or dependency, and the marker lookup covers the issues of the signed-in login (or the `--since` window).

Both `request check` and `request file` compare the draft title and each epic item title against open non-PR issues in the target repository. Title normalization strips request markers, trims outer spaces, removes leading recognized agent prefixes such as `[agy]` or `[agy:gemini]` (with or without a trailing space), collapses repeated spaces, and converts text to lowercase. Other bracketed text such as `[iOS]` stays intact. The repository key `intake.duplicateTitle` sets the mode (`warn` by default, `error`, or `off`). Under `warn`, matching open issues print as `warning:` lines (and appear in `warnings` with `--json`) while the command exits 0. Under `error`, a match fails validation before any GitHub write and exits 1. Under `off`, the command skips the lookup. Retries with `--request-id` exclude the issue already filed with that request or item marker. `request check` skips the live lookup when offline, when no repository slug is available, or when no callable `gh` runner is available.

The label rule is the same for every caller of `request check` and `request file`, with or without `--upstream`: the state is `Triage` or `Backlog`, and the only other labels in `labels` are priority and area. A size, mode, verdict or extra state label in `labels` is refused before any GitHub write. A draft can name one mode in its own optional field, `mode`, when the maintainer asks. The value is a label of the `mode` group, without `Epic` and `Manual`: `Design` or `Explore`. An unknown value is an error that lists the allowed values. `request file` sends the mode label in the create request, and the readback reports a missing mode label as a difference with a `recover:` command. The board drafting agent suggests no mode (`SUGGESTED_GROUPS` stays priority and area).

`request check` and `request file` take `--upstream` to file on the kit's repository (`APM_FEEDBACK_REPO`, or the `repository` of the kit's `package.json`). The check then uses the labels and issue types of that repository's `.github/apm.example.yml`, read through `gh`. The command stops before any write when it cannot read or parse the file. Unless `--no-env` is given, the body gets an `### Environment` section with versions only. A filer without push access cannot repair labels or the type on that repository, so each readback difference prints as a `note:` line with no `recover:` line, and the command exits 0 once the issue exists.

A draft with `items` is an epic draft. `request file` files the epic with the `Epic` label, then files each item under it in the same intake state: the size label, the optional mode label of the item (`mode`; the epic itself takes none, because `Epic` excludes `Explore` and `Design`), the priority and area labels of the epic, `Part of #<epic>.`, one `Depends on #<n>` line for each dependency, the native sub-issue and blocked-by relations, and a checklist line `- [ ] #<n> <title> <!-- apm:child <key> -->` in the `## Children` section of the epic. The request marker stays on the last line of the epic body. Each item ends with the marker `<!-- apm:request <id>-<key> -->`. A rerun with the same `--request-id` files nothing twice, also after a stop in the middle. The readback covers the epic and each item, and exits 1 on any difference. An item cannot be an epic. Only the maintainer files epics. An engine role files single issues only. The planner and the bound autopilot supervisor file ordinary inline issues on this repository without a card. All other roles, modes and forms wait on a maintainer card.

The kit skill `apm-request` drives these commands for a user (invocation and examples: `docs/workflow.md`). Its contract: it validates with `request check` before it files; it files with `request file` only on the explicit authorization of the user; it shows the draft and writes nothing when the user asks only for a proposal; it files nothing when an open issue already covers the request; after an uncertain create it retries only with the printed `--request-id`; it reports the issue URL and every readback difference, and never reports success while metadata is missing. It adds no permission. The planner and the bound autopilot supervisor file ordinary inline issues on this repository without a card, while other engine roles, modes and forms wait on a maintainer card ([permissions.md](permissions.md) section 4, `intake-file`). Limits: it never invents a size, mode, owner, dependency or permission to start work, it sets `mode` only when the user asks, and it uses only the priority and area labels of the catalog in `labels`.

## Issue types

When the repository uses GitHub native issue types, every issue (open and closed) must have one. List valid types under `issueTypes` in `.github/apm.example.yml`. `apm-flow labels check` enforces this rule (in this repository, CI runs it on `main`, daily, and on demand — not on pull requests, because issue state is not PR code).

Default set:

| Type | Use |
|---|---|
| `Bug` | Current behavior is wrong. |
| `Feature` | New capability or improvement. |
| `Task` | All other work: research (with `Explore`), refactors, docs, tooling, and tracking issues. |

`gh issue create` does not set a native type. Agents must set the type immediately after creating an issue:

```sh
gh api -X PATCH repos/{owner}/{repo}/issues/<n> -f type=Task
```

The issue forms installed by `apm-flow init` preset the type for human-filed issues.

`apm-flow labels check` shares one helper with the Backlog diagnostics (`typeProblem` in [`workflow/lib/protocol.mjs`](../lib/protocol.mjs)). A missing type reads `issue type missing`. A type outside `issueTypes` names that type. A read without type data reads `issue type unavailable`, not `missing`. `Backlog` uses the same three reasons with the same words, plus the remedy `set one of <types>`.

## Renames

Add `aliases: [old-name]` to a label to rename an existing GitHub label in place during `apm-flow labels sync`, preserving it on all issues. `apm-flow labels check` reports unlisted GitHub labels as warnings, with a separate warning if an unlisted label uses a kit group's `Key:` prefix. `apm-flow labels sync --prune` deletes unlisted labels only when no issue uses them.

### Renamed state labels

The state `DesignReview` was named `PendingDesign` before. The kit keeps the old name working, so no user must change anything at once:

- The engine, the board and the CLI read a `PendingDesign` label on GitHub as `DesignReview`. They write only `DesignReview`. A state move also removes a `PendingDesign` label, so an item never has two states.
- A config that names `PendingDesign` as a state label or as `board.unblockTo` is valid. The kit reads it as `DesignReview` with `aliases: [PendingDesign]` and shows a warning that names `apm-flow migrate`.
- `apm-flow pr-label` and `apm-flow issue-state` accept `PendingDesign`. They write `DesignReview` and print a warning.
- `apm-flow migrate` (a dry run, then `--apply`) rewrites the config files and the local profiles, and renames the label on GitHub in place. In a config file, it changes only the text of the migrated entries. The format of other lines and comments stays. If it cannot edit the text of an entry, it writes the full file again with the same data. If both labels exist, it renames nothing and moves the open items. A second run changes nothing. The dry run names an open PR only when its branch config still has `PendingDesign` in a state label entry or in `board.unblockTo`. An alias alone does not count. `apm-flow labels sync` also renames the label in place, because the kit config lists the alias.
- `apm-flow labels check` reports a repository that still has the label `PendingDesign`, with the migration command.
- The engine health (`apm-flow engine status` and the board panel) shows one warning while an open issue or PR still has the old label, even when the config uses the new name.
- A saved deferral with `--until-label PendingDesign` stays valid: the condition matches an item that has the old or the new label.
