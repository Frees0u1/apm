# Measuring Claude implementer context costs

Run this local experiment from the repository root. It uses existing Claude Code transcripts and engine run records. It never starts a job, switches a profile or sends logs elsewhere. Leave transcript retention enabled until the report is generated.

## Prepare once

Choose a completed baseline window and a non-overlapping observation start. Use timestamps with explicit UTC offsets. For example, to compare a profile transition against subsequent normal work, use the transition time, end of the initial workload and the same end as the observation start.

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE
```

The command freezes an exclusive local snapshot at `.apm/context-experiment/baseline.json`. A second initialization refuses to overwrite it. For another study, pass the same unique name to both commands. Each study has its own baseline and latest comparison under `.apm/context-experiment/studies/NAME/`. Omitting the name keeps the original experiment accessible.

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE --name stable-prefix
node scripts/context-experiment.mjs report --name stable-prefix
```

Choose one intervention per study. A later study can reuse the same historical window while the source logs exist. This tool matches the same profile and effort and prices Sonnet 5.5 parent requests only. Cross-model comparisons require separate pricing and matching rules.

## Observe

Keep the same account, profile, model and effort where possible. Use routine work with no duplicate dispatch. The first observation tests whether the high initial writes recur under a stable profile. Do not change prompts or compress sessions during this observation. Record any unavoidable account, version or profile changes separately.

```sh
node scripts/context-experiment.mjs report
```

Run this on demand after normal turns finish. The report is regenerated from existing logs, so no watcher is needed. The latest rows, matched groups and summary are in `.apm/context-experiment/comparison.json`. Keep these files local. Missing and incomplete turns are flagged. A zero matched count means there is no comparison yet.

Compare first-request cache writes alongside reads, cost per turn, verifier outcomes and follow-up counts. Inspect excluded rows and small samples before interpreting changes. The model can do different amounts of work even in the same phase. An hour between messages is a grouping heuristic. It does not reveal individual cache entry lifetimes. A change in this observational comparison cannot establish a cause.

See the [measurement specification](../workflow/spec/context-experiment.md).
