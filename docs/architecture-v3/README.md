<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

# APM architecture v3: single writer, deterministic engine

Status: **accepted and implemented** (drafted 2026-12-09). This is the current architecture. The normative text is in [workflow/spec/](../../workflow/spec/), for example [engine.md](../../workflow/spec/engine.md), [merge.md](../../workflow/spec/merge.md) and [states.md](../../workflow/spec/states.md). Sources: [#271](https://github.com/Frees0u1/apm/issues/271) (single-writer architecture), [#272](https://github.com/Frees0u1/apm/issues/272) (suspended-run decisions), and this machine's run records from 2026-12-06 to 12-09. The Chinese page ([README.zh-CN.md](README.zh-CN.md)) is the full design record. This English page is a summary.

## Why

| Observation | Data |
|---|---|
| A new agent for almost every change | 157 implementer runs over 42 issues used 151 distinct agents (#152 alone: 12 agents on 3 models) |
| Missing reports | 59 implementer `no_report` runs (agy:gemini 50 of 89); verifier on agy:claude-gpt 14 of 15 |
| Landers rarely land | 43 lander runs, 19 `done` |
| Decisions land on the maintainer | 108 decisions, about 85% answered by the maintainer; 41 only asked "create a new agent?" |
| Unstable supervisor | 61 supervisor handoff events in 3 days |
| Independent review often missing | 18 of the last 40 PRs mention round two; 7 of them have a slice not done |

## Decisions

1. **Single writer.** Only the implementer changes code. Each issue binds one implementer session that stands by until merge or close; reviewer findings, verifier failures, CI failures, merge conflicts and maintainer comments all go back to that session through a per-issue inbox (one turn at a time, stale-head events dropped). A lost session is replaced by a fork-context handoff on the same model, else a fresh session on the same model that rebuilds its context from GitHub. The model is pinned per issue; profile changes apply to new issues only.
2. **Planner** writes the plan, acceptance criteria and `Size` label for every issue before implementation, and decides the optional reviewers (count and focus; at least one when `review.criticalPaths` are touched).
3. **Reviewers** are started by the engine, once per PR, on the first push only. They give findings, not fix/no-fix verdicts; the implementer must address every finding. The implementer cannot hand over to the verifier until every planned reviewer has reported, unless the maintainer approves the current head.
4. **Self-review** (ponytail) runs before every handover to the verifier and covers only the changes since the previous handover.
5. **Local tests**: the implementer runs typecheck and the related tests before each push, and the full suite before each handover. Tests are made runnable inside provider sandboxes. Other roles never run tests; CI is the final gate.
6. **Verifier** checks process compliance only (maintainer comments, acceptance criteria against the diff, self-review and reviewer trail, repository rules), never CI or code quality.
7. **Engine merges.** No lander. Merge only when the maintainer's approval names the current head, the verdict passes and required checks are green; any merge failure goes back to the implementer, and a new head needs a new approval. Only the engine may merge (Tier 0 changes accordingly).
8. **Supervisor** stands by per repository on a pinned model, reads deterministic stall facts the engine computes, explains the state in plain language, and recommends answers to maintainer-only decisions.
9. **Robustness.** External failures are waits, failures retry then become visible stalls, results apply per head, loops are bounded.
10. **No dependency on GitHub repository settings.** Rulesets are a recommendation in the docs, not a requirement of the flow.

Removed: lander (and escalated or light-tier landers), `escalate`, the merge-lock CLI, profile-mismatch and quota-choice decisions, "create a new agent" approvals.

Delivery slices, open questions and the upgrade-on-restart migration are in the Chinese draft, sections 17 to 19.
