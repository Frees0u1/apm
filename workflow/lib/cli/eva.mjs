// `apm-flow eva --json`: the five Eva count datasets for one window and its previous window, as allowlisted JSON.
// Read only: it reads the engine state directory and writes no report, summary, sample history or checkpoint. The
// collector harness needs a store and a scratch folder, so both live in one operating-system temporary folder that the
// command removes at the end. It runs no tree scan, no proposal and no permissions collector, and reads no evidence file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadChecked } from "../kit-intact.mjs";

const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);
const eva = (name) => need(`../../../scripts/eva/${name}.mjs`);

const USAGE = "usage: apm-flow eva --json --since <ISO> --until <ISO> --previous-since <ISO> [--max-elapsed-ms <n>]";

// The first reason that makes a run incomplete: a collector that did not end ok, or a truncated read.
function incompleteReason(run, snapshot) {
  if (!run.complete) return run.reason ?? run.collectors.find((c) => c.status !== "ok")?.reason ?? "incomplete";
  const cut = ["runs", "events", "decisions"].some((k) => (snapshot.coverage[k]?.truncated ?? 0) > 0);
  return cut ? "budget:truncated" : null;
}

// Reads both windows and returns the public document. `stateDir` is read only. `tmp` is the folder for the harness.
export async function evaCounts({ stateDir, repository, since, until, previousSince, limits = {}, tmp, signal = null }) {
  const [snap, { createBudget, resolveLimits }, run, cmp, ci, fail, iv, ql, ro, pub] = await Promise.all([
    eva("snapshot"), eva("budget"), eva("run"), eva("compare"), eva("ci-recovery"), eva("failures"), eva("intervention"), eva("quality"), eva("review-outcomes"), lib("eva-public"),
  ]);
  const budget = createBudget(resolveLimits(limits));
  const store = path.join(tmp, "store");
  const scratchRoot = path.join(tmp, "scratch");
  const sinceIso = new Date(snap.parseInstant(since)).toISOString();
  const read = (from, to) => snap.readSnapshot(stateDir, { since: from, until: to, limits, repo: repository, budget });
  const current = read(since, until);
  const currentRun = await run.runCollectors({
    snapshot: current,
    collectors: [
      ro.reviewOutcomesCollector({ snapshot: current, repository }),
      ci.ciRecoveryCollector({ snapshot: current }),
      ql.qualityCollector({ snapshot: current }),
      iv.interventionCollector({ snapshot: current }),
      fail.failuresCollector({ snapshot: current, repository }),
    ],
    budget, storeDir: store, scratchRoot, signal, write: false,
  });
  const windows = { current: current.window, previous: null };
  const coverage = { current: pub.coverageOf(current), previous: null };
  const stop = (reason) => pub.publicReport({ complete: false, reason, windows, coverage });
  const reason = incompleteReason(currentRun, current);
  if (reason) return stop(reason);

  const previous = read(previousSince, sinceIso);
  windows.previous = previous.window;
  coverage.previous = pub.coverageOf(previous);
  const previousRun = await run.runCollectors({
    snapshot: previous,
    collectors: [
      ci.ciRecoveryCollector({ snapshot: previous }),
      ql.qualityCollector({ snapshot: previous }),
      iv.interventionCollector({ snapshot: previous }),
      fail.failuresCollector({ snapshot: previous, repository }),
    ],
    budget, storeDir: store, scratchRoot, signal, write: false,
  });
  const previousReason = incompleteReason(previousRun, previous);
  if (previousReason) return stop(previousReason);

  const results = (r) => Object.fromEntries(r.report.collectors.map((c) => [c.id, c.result]));
  const now = results(currentRun);
  return pub.publicReport({ complete: true, current: now, windows, coverage, comparison: cmp.compareWindows(now, results(previousRun)) });
}

export async function evaCommand(cli) {
  const { flag, option, fail, kit, print } = cli;
  if (!flag("--json")) fail(`apm-flow eva: --json is required. ${USAGE}`);
  const [{ loadRepoConfig, primaryRoot, statePath, repoSlug }, snap] = await Promise.all([kit(), eva("snapshot")]);
  const bounds = {};
  for (const [flagName, key] of [["--since", "since"], ["--until", "until"], ["--previous-since", "previousSince"]]) {
    const v = option(flagName);
    if (!v || snap.parseInstant(v) == null) fail(`apm-flow eva: ${flagName} is an ISO instant with a time zone. ${USAGE}`);
    bounds[key] = v;
  }
  const ms = (v) => snap.parseInstant(v);
  if (!(ms(bounds.previousSince) < ms(bounds.since) && ms(bounds.since) < ms(bounds.until))) fail(`apm-flow eva: the bounds must satisfy --previous-since < --since < --until. ${USAGE}`);
  const limits = {};
  const elapsed = option("--max-elapsed-ms");
  if (elapsed != null) {
    if (!/^\d{1,12}$/.test(elapsed) || Number(elapsed) < 1) fail(`apm-flow eva: --max-elapsed-ms is a positive integer. ${USAGE}`);
    limits.maxElapsedMs = Number(elapsed);
  }
  const config = loadRepoConfig();
  const slug = repoSlug(config.root);
  const repository = snap.REPO.test(slug) ? slug : "local/repo";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-eva-"));
  try {
    const doc = await evaCounts({ stateDir: statePath(primaryRoot(config.root)), repository, ...bounds, limits, tmp });
    return print(JSON.stringify(doc, null, 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
