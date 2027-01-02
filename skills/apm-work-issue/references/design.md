# Design mode and UI screenshots

Read this file before your first edit in `Design` mode, in a design-draft revise turn, and for a UI change that needs screenshots.

## Design mode

- `apm-flow config` can list `designSkills`. Load the primary skill before your first edit. Use each secondary skill for a second opinion or for its aspect. Use only an installed skill. Design on your own without a skill that is not installed, and name the missing skills in the draft.
- Open a **draft** PR with the design: `gh pr create --draft … --reviewer <first maintainer>`. The description must let the maintainer review without a checkout. See `<kit>/workflow/spec/design-review.md` (`<kit>` is the package root of the installed kit; `apm-flow version --root` prints it).
- Name the design skill you used in the hand-back, or the reason there was none.
- The engine adds the `<!-- apm:design-review -->` marker and moves the issue and the PR to `DesignReview`. Hand back `design-review`. Do not move the labels yourself.
- The maintainer accepts the draft by converting it to Ready for review. Never convert the draft yourself.
- Run the full suite before the hand-back.

## Screenshots

- Label the screenshots **Before** and **After**. Use the same views, the same states and comparable viewport sizes for both sets.
- Name the files `.apm/tmp/<short sha>-before-<view>.png` and `.apm/tmp/<short sha>-after-<view>.png`.
- Push them with `apm-flow pr-assets push <PR> <file...>`. The push goes to `assetBranch` (default `pr-assets`), path `pr-<PR>/` (`<kit>/workflow/spec/design-review.md`, section 2). Embed each screenshot by URL, and give its commit.
- Never commit a screenshot to the branch of the PR. `gh --attach` refuses GitHub App tokens: do not use it.
- The push to the asset branch can fail. Block after such a failure and say the failure in the block.
- The verifier fails a UI PR without the images.
- Read `verification` from `apm-flow config`. When no entry has `paths` that match your change, run your capture command one time. Use the plain command that the plan or the repository names. The broker then asks the maintainer. Never hand back "no allowed command" without that request. If the maintainer refuses, block and name the refused command.
- For a UI change, produce the artifact of each matching `verification` entry of `apm-flow config`, with its `command`. Run `apm-flow artifacts --design` before the hand-back. It lists each missing part.

## Review link

Use the first step that works and stop there:

1. If the setup has a prototype host (an MCP server that returns a `<slug>/r<N>` reference), push the static prototype and write `Prototype: <server> <slug>/r<N>` in the PR body. After a successful push, make no Figma file and write no `Capture:` line.
2. With no prototype host, or when the tool is missing or the connection, the host or the push fails, build a Figma link as the `Capture:` line (below).
3. If step 2 fails too, write the recorded `Capture: none. <paths tried> failed: <reason>` line.

A repository with no prototype host keeps steps 2 and 3 with no change. Report a prototype failure at handover.

- If the setup has the Figma MCP server and step 1 is not available, build a Figma link with the free HTML path of `<kit>/workflow/spec/design-review.md`, section 3.
- If the tool list names `generate_figma_design`, capture the running UI with it. Otherwise use the `verification` entry whose `paths` match the change. If its `command` can keep the page that it builds, keep the page under `.apm/tmp/` as the guide of the repository says, and import it with `send_code_to_figma`. If no entry matches, or the command keeps no page, or makes only images, use a static HTML prototype in the diff: archive the file and its local assets under `.apm/tmp/` and import the archive. Remove the kept page at the end of the run.
- Use only `whoami`, `generate_figma_design`, `send_code_to_figma` and file creation. Never use a generative tool (`generate_image`, `send_prompt`). Never use a read-metered tool (`get_design_context`, `get_screenshot`, `get_metadata`).
- A missing `generate_figma_design` is no reason for `Capture: none`. Write `Capture: none` only after a failed HTML path try, or with no Figma setup. Name the path and the reason in that line.
- Write the PR body to `.apm/tmp/<file>.md`. Run `apm-flow artifacts --design --body-file .apm/tmp/<file>.md` before you hand back. It must print `ok`.

## Revise a design draft

- The PR stays a draft. Update the description first: the **Before** and **After** screenshots and the review link must show the current proposal. Push a new prototype revision (step 1), or rebuild the Figma link with the free HTML path, or use `Capture: none` with the path tried and the reason it failed.
- Hand back `design-review`. Only the `apm:design-review` marker makes the accept count.
- After the maintainer accepts the design, the PR is no longer a draft. Never hand back `design-review` on a PR that is not a draft: the engine refuses that report. With no code left to write, hand back `awaiting-approval` on the same PR, and end the PR body with `Closes #<n>`. When the accepted design still asks for implementation that this PR does not do, build it on the same PR. This is the default. A turn that only merges the default branch or fixes a conflict is not the build: build the design in that turn too. Hand back design-only only for a stated reason, for example a build too large for one PR that needs a split. Then end the PR body with `Refs #<n>` (no closing keyword), name the design section that lists the work, and add a `Design-only reason: <reason>` line to the PR body. Give the same reason in your report. The verifier fails an accepted design PR with `Refs #<n>` and no such line. The engine then keeps the issue open when it merges the PR, and a planner plans that work. Use `Closes #<n>` only when no implementation is left. The same rule holds for every PR, not only a design PR: see "Proposed work stays tracked" in [SKILL.md](../SKILL.md).
