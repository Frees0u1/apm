---
name: apm-request
description: Turn a request from the user into one GitHub intake issue. Read the repository rules, check for duplicates, write the draft, validate it with `apm-flow request check`, and show it. File it with `apm-flow request file` only when the user authorizes it. Then read it back and report every difference. Use this skill when a user asks to "file an issue", "write up a request", "draft an issue" or "propose a ticket". Do not use it inside an APM engine run. Engine roles cannot file.
license: MIT
compatibility: Requires git, GitHub CLI 2.48+ and the apm-flow CLI. Filing needs the maintainer's own `gh` sign-in.
---

# Request an issue

You write one intake issue. You do not plan it, size it, assign it or start work on it. [references/examples.md](references/examples.md) gives worked cases. Read it before your first draft.

1. Run `apm-flow config`. Read `issueTypes`, `labels`, `intake` (`state`, `language`, `guidance`), `dependsPattern` and `docSkills`. Read `AGENTS.md` and the issue forms in `.github/ISSUE_TEMPLATE/`. Follow `intake.guidance`.
2. Write the text with the skill that `docSkills` names for `intake.language`, if that skill is installed. An exact language tag wins over the base language. With `agentPrefix: true`, start the title and the body with `[<agent>]`.
3. Search for duplicates. Run `gh issue list --state all --search "<keywords>"`. Read each close match. If an open issue covers the request, stop. Give the user its URL. File nothing.
4. Pick the form and the native type (`Bug`, `Feature` or `Task`) from `issueTypes`. If the repository has no `issueTypes`, set no type.
5. Write the title and body: the problem, the expected outcome, the acceptance criteria, the scope, and dependencies, one line each, in the form that `dependsPattern` matches (the default is `Depends on #<n>`). For a bug, add the reproduction steps and the evidence. Write "unknown" for each unknown fact. Never invent a size, an owner, a dependency, or permission to start work. Use only a priority or area label that exists in `labels`. Never add a state, size or mode label.
6. Save the draft as JSON (`title`, `body`, `type`, `state`, `labels`) under `.apm/tmp/`. Run `apm-flow request check --file <draft>`. Fix each error. Run the command again. When the user asks for one epic with its items, add `items` to the draft: `[{"key","title","body","type"?,"size"?,"dependsOn"?}]`. Give each item a unique `key` of letters, digits and hyphens. `dependsOn` names the keys of earlier items or issue numbers. Set an item `size` only when the user states it. An item cannot be an epic. Do not write the `Epic` label, a `Part of` line, a `Depends on` line, a checklist or a marker: `request file` writes them. See `references/examples.md`, case `epic`.
7. If the user asked only for a proposal, show the draft and stop. Do not file.
8. If the user authorized filing, run `apm-flow request file --file <draft>`. Only the maintainer's sign-in can run it. Engine roles are denied. If the output has a `retry:` line, run that command as printed, then report its result. After an uncertain create it is `request file` with the printed `--request-id`. A run without that id makes a new id and can create a second issue. After a failed readback it is `request verify`.
9. Report the issue URL (for an epic, the URL of the epic and of each item). Then report every difference from the readback, word for word. Run the printed `recover:` command only if the user authorized it. If GitHub refused the create, the command gives no retry advice. Do not retry. If the output says `publication refused`, nothing reached GitHub. Remove the private text from the draft, run `request check` again, then run `request file` again. If metadata is missing, say so. Never claim success.
