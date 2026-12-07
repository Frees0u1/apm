// After a landing (05 section 5.4, spec: workflow/spec/landing.md). When a lander reports `done`, the engine checks the
// PR really merged, appends one `merged` event { repo, pr, issue, base, sha, files } to events.jsonl and queues a
// `merged` signal, then archives the issue's ended agents. The `merged` event is the only hook v2 leaves for a
// deploy flow; nothing in the kit consumes it. Each lander run is handled once (run.merged), and a failed attempt
// (GitHub unreachable) is retried on the next tick. A `done` while GitHub does not show the merge yet (merge queue,
// auto-merge, API lag) is checked again on the next MERGE_CHECKS - 1 ticks before it becomes a not-merged signal.
import { appendEvent, readEvents } from "./store.mjs";
import { ownsTarget, listRuns, updateRun } from "./runs.mjs";
import { enqueue } from "./signals.mjs";

export const MERGE_CHECKS = 3;

// The facts of a merged PR from gh: { merged, sha, base, files } (merged false while it is open or closed unmerged).
// `gh pr view --json files` stops at 100 files; a larger PR's files come from the paginated REST list.
export function ghMergedFacts(gh) {
  return (pr) => {
    const p = gh.json("pr", "view", String(pr), "--json", "state,mergeCommit,baseRefName,files,changedFiles");
    let files = (p.files || []).map((f) => f.path);
    if (p.state === "MERGED" && p.changedFiles > files.length) {
      const pages = gh.json("api", `repos/{owner}/{repo}/pulls/${pr}/files?per_page=100`, "--paginate", "--slurp") || [];
      files = pages.flat().map((f) => f.filename);
    }
    return { merged: p.state === "MERGED", sha: p.mergeCommit?.oid ?? null, base: p.baseRefName ?? null, files };
  };
}

// Lander runs whose `done` report has not been turned into a merged event yet.
export const pendingLandings = (runs) => runs.filter((r) => r.role === "lander" && r.result?.status === "done" && !r.merged && ["reported", "published", "recorded"].includes(r.state));

// engine: { dir, repo, backends, mergedFacts(pr) -> facts | Promise, now() }. Returns one entry per landing handled.
export async function recordLandings(engine, runs = listRuns(engine.dir)) {
  const out = [];
  for (const r of pendingLandings(runs)) {
    const now = engine.now();
    const pr = r.ref?.pr ?? r.result.pr ?? null;
    const issue = r.ref?.issue ?? r.result.issue ?? null;
    if (!pr) {
      updateRun(engine.dir, r.run, { merged: { at: new Date(now).toISOString(), skipped: "no PR in the report" } }, now);
      continue;
    }
    if (!engine.mergedFacts) break; // no source for the merged commit: try again when there is one
    const facts = await engine.mergedFacts(pr);
    if (!facts?.merged) {
      // GitHub may not show the merge yet: look again on the next ticks.
      const checks = (r.mergeChecks || 0) + 1;
      if (checks < MERGE_CHECKS) {
        updateRun(engine.dir, r.run, { mergeChecks: checks }, now);
        out.push({ run: r.run, pr, merged: false, retry: true });
        continue;
      }
      // The report says done but GitHub still does not show a merge: a signal for the overseer, and no event.
      enqueue(engine.dir, { key: `run:${r.run}:not-merged`, kind: "run", text: `lander for PR #${pr} reported done, but the PR is not merged (run ${r.run})`, ref: r.ref }, now);
      updateRun(engine.dir, r.run, { merged: { at: new Date(now).toISOString(), skipped: "PR not merged" } }, now);
      out.push({ run: r.run, pr, merged: false });
      continue;
    }
    const event = { repo: engine.repo ?? null, pr, issue, base: facts.base, sha: facts.sha, files: facts.files || [] };
    // One event per PR, also when a second lander run reports the same merge.
    if (!readEvents(engine.dir, { kind: "merged" }).some((e) => e.pr === pr && e.sha === facts.sha)) {
      appendEvent(engine.dir, { kind: "merged", ...event }, now);
      enqueue(engine.dir, { key: `merged:pr-${pr}`, kind: "merged", text: `PR #${pr}${issue ? ` (#${issue})` : ""} merged into ${facts.base} at ${String(facts.sha).slice(0, 12)}`, ref: { issue, pr } }, now);
    }
    const archived = await archiveAgents(engine, { issue, pr });
    updateRun(engine.dir, r.run, { merged: { at: new Date(now).toISOString(), sha: facts.sha } }, now);
    out.push({ run: r.run, pr, merged: true, sha: facts.sha, archived });
  }
  return out;
}

// Archives the agents of an issue and its PR whose runs are no longer live (a live run is left alone: the engine
// reconciles it as usual), then the issue's workspace once none of its runs is live. Returns the archived run ids; one
// failing archive does not stop the others.
export async function archiveAgents(engine, { issue = null, pr = null }) {
  const out = [];
  const spaces = new Map();
  const live = new Set();
  const runs = listRuns(engine.dir);
  const ownedAgents = new Set(runs.filter(ownsTarget).map((run) => run.backend?.agentId).filter(Boolean));
  const archivedAgents = new Set();
  for (const r of runs) {
    const mine = (issue && r.ref?.issue === issue) || (pr && r.ref?.pr === pr);
    if (!mine) continue;
    if (ownsTarget(r)) {
      if (r.backend?.workspaceId) live.add(r.backend.workspaceId);
      continue;
    }
    if (r.archived || !r.backend?.agentId || ownedAgents.has(r.backend.agentId)) continue;
    const backend = engine.backends?.[r.backend.kind];
    if (!backend) continue;
    try {
      if (!archivedAgents.has(r.backend.agentId)) await backend.archive(r.backend);
      archivedAgents.add(r.backend.agentId);
      updateRun(engine.dir, r.run, { archived: new Date(engine.now()).toISOString() }, engine.now());
      out.push(r.run);
      if (r.backend.workspaceId) spaces.set(r.backend.workspaceId, backend);
    } catch {
      // left for the next landing or the maintainer; never stops the event
    }
  }
  // The issue's own workspace goes with its agents; a failure only leaves it listed.
  for (const [id, backend] of spaces) {
    if (live.has(id) || typeof backend.archiveWorkspace !== "function") continue;
    try {
      await backend.archiveWorkspace(id);
    } catch {
      // only leaves the workspace listed
    }
  }
  return out;
}
