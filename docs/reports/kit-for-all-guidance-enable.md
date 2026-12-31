# Kit for All guidance: enable report

Issue: #2679. The delivery mechanism came with issues #2682 (key), #2683 (engine) and #2684 (board intake and stand-alone skills). Their PRs are #2687, #2695 and #2698.

## 1. What changed

`.github/apm/config.yml` of this repository sets the top-level key `guidance`. The value is about 600 characters. It names the Kit for All rule in `AGENTS.md` and states its meaning:

- Shipped behavior serves the general needs of users of any repository.
- Paths, stack assumptions and commands that only this repository uses stay local.
- Old workflows keep working.
- Experimental storage, computation and publication stay off by default.
- A concern about a breach names concrete evidence.
- The rule adds no approval step.

The file is local. It is not in the npm `files` list. No shipped file changes. The value contains no permission, review-scope or priority text. The fixed frame in `shared/guidance-rule.mjs` already states that the guidance grants no tool, permission or authority.

## 2. Role by role

Each proof is a test in `test/repo-guidance-enable.test.mjs` (named "this file" below) unless the row says otherwise.

| Role or entry point | What it receives | Proof |
|---|---|---|
| Board intake | `draftPrompt` adds the framed value, then `intake.guidance` | this file: "board intake carries this repository's guidance once" |
| `apm-request` skill | The skill sentence tells the run to read `apm-flow config get guidance` | `test/guidance-rule.test.mjs`; command output in section 5 |
| Planning | `rolePrompt` adds the framed value once | this file: "every role prompt carries the repository guidance once" |
| Implementation, fresh | `rolePrompt` adds the framed value once, in both prompt layouts | same test |
| Implementation, continued turn | A session with an equal hash gets no guidance line | this file: "a reused session with an equal hash gets no guidance lines" |
| Review | `rolePrompt` adds the framed value once | same test as planning |
| Verification | `rolePrompt` adds the framed value once | same test as planning |
| Follow-up | `rolePrompt` adds the framed value once | same test as planning |
| Supervision, first prompt | `supervisorPrompt` adds the framed value once | same test as planning |
| Supervision, later brief | `supervisorBrief` adds a line only when the hash changed | this file: "a reused session with an equal hash gets no guidance lines" (equal hash) and "a later supervisor brief carries a line only for a changed or removed value" (changed, removed); `test/workflow-guidance-delivery.test.mjs` (session record) |
| Setup | No delivery, by design. `taskLines` in `workflow/lib/engine/launcher.mjs` has no setup case, so the engine builds no prompt for setup. | this file: "setup gets no guidance"; `workflow/spec/config.md`, delivery table |
| Stand-alone skills | The skill sentence tells the run to read `apm-flow config get guidance` | `test/guidance-rule.test.mjs` |

Session rules, from `workflow/lib/engine/guidance-rule.mjs`:

- A fresh session gets the full framed value and records its hash.
- A reused session with an equal hash gets nothing.
- A reused session with a changed hash gets one "changed" line and the new value.
- A reused session whose value was removed gets one "removed" line.

## 3. Other repositories

- A repository with no `guidance`, an empty value or a blank value gets prompts that are byte-identical to prompts with no key. They hold no text from this repository. Proof: this file, "a repository with no guidance gets prompts byte-identical to no key".
- A repository with its own `guidance` gets only its own text. Proof: this file, "a repository with its own guidance gets only its own text".
- Two launchers on one host carry only their own repository's value. Proof: `test/workflow-guidance-delivery.test.mjs`.

## 4. Permissions

`npm run policy-diff -- --ref origin/main --out .apm/tmp/policy` prints `the compiled policy is the same as the base`. No role or provider permission changes.

## 5. Compatibility with the installed engine

The engine reads the default-branch config. The installed `apm-flow` is `0.7.5-54.0726e72`. That build holds the key (#2687) and the engine delivery (#2695). It does not hold the board intake and stand-alone delivery (#2698, commit `d8a91a737`), which is the next commit on `main`. On the installed build, `apm-flow config get guidance` prints the value, and `apm-flow config` loads the file with no error. The `guidanceErrors` check passes. The installed `apm-request` skill has no guidance sentence yet.

After the merge:

- The engine roles and the supervisor get the value with no further step.
- The board intake and the stand-alone skills need a hot update to a build that holds `d8a91a737` or later. Until then they ignore the key. This is safe: an older component never reads the key, and the config still loads.

## 6. Rollback

Delete the `guidance` key by PR. With the key missing or empty, prompts and `promptHashes` are byte-identical to the state before this change (`test/workflow-guidance-delivery.test.mjs`). The next turn of a reused session gets one "removed" line, then nothing.
