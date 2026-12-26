# Design mode and UI screenshots

Read this file before your first edit in `Design` mode, in a design-draft revise turn, and for a UI change that needs screenshots.

## Design mode

- `apm-flow config` can list `designSkills`. Load the primary skill before your first edit. Use each secondary skill for a second opinion or for its aspect. Use only an installed skill. Design on your own without a skill that is not installed, and name the missing skills in the draft.
- Open a **draft** PR with the design: `gh pr create --draft … --reviewer <first maintainer>`. The description must let the maintainer review without a checkout. See `workflow/spec/design-review.md`.
- Name the design skill you used in the hand-back, or the reason there was none.
- The engine adds the `<!-- apm:design-review -->` marker and moves the issue and the PR to `PendingDesign`. Hand back `design-review`. Do not move the labels yourself.
- The maintainer accepts the draft by converting it to Ready for review. Never convert the draft yourself.
- Run the full suite before the hand-back.

## Screenshots

- Label the screenshots **Before** and **After**. Use the same views, the same states and comparable viewport sizes for both sets.
- Name the files `.apm/tmp/<short sha>-before-<view>.png` and `.apm/tmp/<short sha>-after-<view>.png`.
- Push them with `apm-flow pr-assets push <PR> <file...>`. The push goes to the `pr-assets` branch, path `pr-<PR>/` (`workflow/spec/design-review.md`, section 2). Embed each screenshot by URL, and give its commit.
- Never commit a screenshot to the branch of the PR. `gh --attach` refuses GitHub App tokens: do not use it.
- The push to `pr-assets` can fail. Block after such a failure and say the failure in the block.
- The verifier fails a UI PR without the images.
- Read `verification` from `apm-flow config`. When no entry has `paths` that match your change, run your capture command one time. Use the plain command that the plan or the repository names. The broker then asks the maintainer. Never hand back "no allowed command" without that request. If the maintainer refuses, block and name the refused command.
- For a UI change, when the `oil-motion-effect` skill is installed, design the motion with it, run its check script and review frame screenshots (the `verification` command with `--frames`, and `--motion reduce`). Name the skill in the hand-back, or give the reason you did not use it. This is a recommendation and not a gate: the verifier and the supervisor do not check it.

## Figma link

- If the setup has the Figma MCP server, build a Figma link with the free HTML path of `workflow/spec/design-review.md`, section 3.
- If the tool list names `generate_figma_design`, capture the running UI with it. Otherwise keep the built page of the screenshot renderer: run its command with `APM_KEEP_BUILD=1` and import the page with `send_code_to_figma`. A static HTML prototype in the diff, for example `docs/design/*.html`, is an import source too: archive the file and its local assets under `.apm/tmp/` and import the archive. Remove the kept build at the end of the run.
- Use only `whoami`, `generate_figma_design`, `send_code_to_figma` and file creation. Never use a generative tool (`generate_image`, `send_prompt`). Never use a read-metered tool (`get_design_context`, `get_screenshot`, `get_metadata`).
- A missing `generate_figma_design` is no reason for `Capture: none`. Write `Capture: none` only after a failed HTML path try, or with no Figma setup. Name the path and the reason in that line.
- Write the PR body to `.apm/tmp/<file>.md`. Run `apm-flow artifacts --design --body-file .apm/tmp/<file>.md` before you hand back. It must print `ok`.

## Revise a design draft

- The PR stays a draft. Update the description first: the **Before** and **After** screenshots and the Figma link must show the current proposal. Rebuild the link with the free HTML path, or use `Capture: none` with the path tried and the reason it failed.
- Hand back `design-review`. Only the `apm:design-review` marker makes the accept count.
- After the maintainer accepts the design, the PR is no longer a draft. Never hand back `design-review` on a PR that is not a draft: the engine refuses that report. With no code left to write, hand back `awaiting-approval` on the same PR.
