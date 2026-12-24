# Frequently asked questions

Short answers about APM. Each answer links to the page with the details.

## What is APM?

APM (Agent Program Manager, said as "A-P-M") is an open-source orchestrator for AI coding agents. It takes issues from GitHub and moves each issue through a delivery line: plan, code, test, review, verify and merge. One maintainer sets priorities, answers questions and approves merges. The agents do the rest of the work.

## How is APM different from one agent session?

In one agent session, you give each prompt and you check each result. APM runs many agents at the same time, each in its own Git worktree. It starts the next step by itself: a planner, an implementer, reviewers, a verifier and the merge. It asks you only when it needs a decision. See [Workflow](workflow.md).

## Which AI coding agents does APM support?

Claude Code, Codex, CodeBuddy Code, Antigravity CLI, OpenCode, Muse and custom CLIs. Each role can use a different provider and model. When one account reaches its quota, the work moves to another account. See the [provider reference](configuration.md#provider-reference).

## How does APM keep the quality of AI-written code high?

Every repository gets these quality gates:

- A plan with acceptance criteria comes before the code.
- Independent reviewers review the PR. The agent that wrote the code does not review it.
- A verifier checks each acceptance criterion and each maintainer comment.
- The PR records the local test results, and GitHub CI must pass.
- A correction from the maintainer becomes a rule that the agents check next time.
- The engine merges only the commit that you approved.

You can add your own gates in `.github/apm.yml`: check commands (`checks`), required proof such as screenshots or benchmarks (`verification`), paths that always need a review (`review.criticalPaths`), reviewers from other models (`review.providers`), self-review before handover (`selfReview`) and your team's skills (`docSkills`, `designSkills`). See [Configuration](configuration.md).

## Can an agent push to `main` or merge a PR?

No. The permission rules block a push to `main` and a merge by an agent, whatever the prompt says. Only the engine merges, and only after you approve. See [Headless permissions](headless-permissions.md).

## What do I need to run APM?

[Paseo](https://paseo.sh), Node.js 22.6 or later, Git, the GitHub CLI (`gh`) with a signed-in account, and at least one AI coding agent CLI. See [Setup](setup.md).

## Does APM run without Paseo?

Not yet. The engine and the board run as a Paseo plugin. The `apm-flow` CLI works without Paseo for setup, status and configuration. We plan a standalone version.

## What does APM cost?

APM is free and open source under the MIT License. The agents use your own subscriptions or API keys. The board shows the cost of each PR. See [Board](board.md).

## Does my repository need a linter or tests?

No. The built-in gates work in any GitHub repository. If your repository has lint, type checks or tests, add them as checks so that every PR runs them.

## Where does the record of the work stay?

In GitHub. Issue states are labels. Plans, reviews, verdicts and approvals are comments and PR reviews. Your team needs no new tool.

## Is APM ready for production use?

APM is in early development. This repository is built with APM every day, but the interfaces still change. Try it, open issues and send PRs. If you have a project that needs only a developer, start a [discussion](https://github.com/Frees0u1/apm/discussions) about collaboration.
