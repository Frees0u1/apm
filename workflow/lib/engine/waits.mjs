// A planner, reviewer or verifier run may carry the same wait on the run record (runWaitStep): when it holds, that role
// starts once more (a reviewer's slot goes back to pending) instead of the binding getting an event.
// Waits (docs/workflow.md): an implementer binding that records a subscription `wait: { signal, target, since, by, why }`
// gets no turn until it holds. Each tick checks every subscription against the snapshot; one that holds is cleared and the
// bound session gets one resume event naming the signal and its target. A maintainer's event clears a subscription too
// (implementers.mjs postEvent). A wait stored in the old { on, issue?, pr? } shape is read by subscriptionOf.
//
//   main-green      the default branch's newest commit has green checks (snap.main)
//   issue-closed    issue `target` is closed
//   pr-merged       PR `target` is merged (a PR closed without merging keeps waiting)
//   pr-closed       PR `target` is closed, merged or not
//   pr-ci-finished  the CI of PR `target`'s head is green or red; pending and "no checks yet" do not hold
//
// An issue or PR missing from the snapshot is confirmed with one REST read; a failed read leaves the wait for the next tick.
import { engineState } from "./state/index.mjs";
import { readIssue } from "./cleanup.mjs";
import { listBindings, resumeWait } from "./implementers.mjs";
import { stateOf } from "./state/index.mjs";
import { ciState } from "./snapshot.mjs";
import { SUBSCRIBE_ROLES } from "../report.mjs";
import { resumeSlot, waitingSlot } from "./reviews.mjs";
import { listRuns, readRun, updateRun } from "./runs.mjs";
import { retryStall } from "./stalled.mjs";
import { readStalls } from "./stalls.mjs";

import { enqueueJobs } from "./tick.mjs";
import { subscriptionOf, subscriptionText } from "./subscription.mjs";
import { formatWaitFor, resumePausedWork } from "./work.mjs";

const short = (sha) => (sha ? String(sha).slice(0, 7) : "?");

// PR `n`'s state from GitHub: { open, merged, head } or null (no client, a failed read, or another PR).
async function readPr(engine, n) {
  if (!n || typeof engine.gh?.json !== "function") return null;
  try {
    const got = await engine.gh.json("api", `repos/{owner}/{repo}/pulls/${n}`);
    if (got?.number !== n) return null;
    return { open: got.state === "open", merged: Boolean(got.merged_at), head: got.head?.sha ?? null };
  } catch {
    return null;
  }
}

// The CI of commit `sha` from the REST check runs and combined status, mapped through ciState; null when a read fails.
async function readHeadCi(engine, sha) {
  if (!sha) return null;
  try {
    const runs = await engine.gh.json("api", `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`);
    const status = await engine.gh.json("api", `repos/{owner}/{repo}/commits/${sha}/status?per_page=100`);
    const checks = [
      ...(runs?.check_runs || []).map((r) => ({ __typename: "CheckRun", name: r.name, status: String(r.status ?? "").toUpperCase(), conclusion: r.conclusion ? String(r.conclusion).toUpperCase() : null })),
      ...(status?.statuses || []).map((s) => ({ __typename: "StatusContext", context: s.context, state: String(s.state ?? "").toUpperCase() })),
    ];
    return ciState({ statusCheckRollup: checks, checkState: null });
  } catch {
    return null;
  }
}

// The cause text when binding `b`'s subscription holds, else null.
async function holds(engine, snap, sub) {
  const main = snap.main?.ci === "green" ? `main is green at ${short(snap.main.oid)}.` : "";
  const n = sub.target;
  switch (sub.signal) {
    case "main-green":
      return main || null;
    case "issue-closed": {
      if (snap.issues.some((i) => i.number === n)) return null;
      // The issues endpoint answers for PR numbers too: a PR closed unmerged is not a closed issue.
      const got = await readIssue(engine, n);
      return got?.state === "closed" && !got.isPr ? `#${n} is closed. ${main}`.trim() : null;
    }
    case "pr-merged": {
      if (snap.prs.some((p) => p.number === n)) return null;
      return (await readPr(engine, n))?.merged ? `#${n} merged. ${main}`.trim() : null;
    }
    case "pr-closed": {
      if (snap.prs.some((p) => p.number === n)) return null;
      const pr = await readPr(engine, n);
      return pr && !pr.open ? `#${n} is closed${pr.merged ? " (merged)" : " (not merged)"}. ${main}`.trim() : null;
    }
    case "pr-ci-finished": {
      const open = snap.prs.find((p) => p.number === n);
      let ci = null;
      let head = null;
      if (open) {
        ci = ciState(open);
        head = open.headRefOid;
      } else {
        const pr = await readPr(engine, n);
        if (!pr) return null;
        head = pr.head;
        ci = await readHeadCi(engine, head);
      }
      return ci === "green" || ci === "red" ? `The checks on #${n} (${short(head)}) finished: ${ci}.` : null;
    }
    default:
      return null;
  }
}

// The run patch for the wait a failed planner, reviewer or verifier report subscribes to: { wait: { signal, target, since,
// by, why, head } }, or {} when it subscribes to nothing. route() stores it on the run instead of a stall. `head` is the PR
// head the run was working on: a verifier's wait holds back other verifiers only while the PR is still at it.
export function waitPatch(run, res, now) {
  if (res.status !== "failed" || !SUBSCRIBE_ROLES.includes(run.role) || !res.subscribe) return {};
  return { wait: { signal: res.subscribe.signal, target: res.subscribe.target ?? null, since: new Date(now).toISOString(), by: run.role, why: res.summary ?? "", head: run.targetHead ?? null } };
}

// Everything that waits on a subscription now, for `apm-flow status`: [{ role, issue, pr, wait }] of the implementer
// bindings and of the planner, reviewer and verifier runs.
export function listWaits(dir, state = stateOf(dir)) {
  return [
    ...listBindings(state).filter((b) => b.wait).map((b) => ({ role: "implementer", issue: b.issue, pr: b.pr ?? null, wait: b.wait })),
    ...listRuns(dir).filter((r) => r.wait && SUBSCRIBE_ROLES.includes(r.role)).map((r) => ({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, wait: r.wait })),
  ];
}

// Why a planner, reviewer or verifier run's wait is over without its signal: its issue (planner) or PR (reviewer,
// verifier) is no longer open, a newer run of the role on the same target exists, or its reviewer slot was settled
// otherwise (a maintainer's approval skipped it). Null while it still waits.
function dropReason(engine, snap, r, runs) {
  const { issue, pr } = r.ref ?? {};
  if (r.role === "planner" ? !snap.issues.some((i) => i.number === issue) : !snap.prs.some((p) => p.number === pr)) return `its ${r.role === "planner" ? "issue" : "PR"} is closed`;
  if (r.role === "reviewer") {
    const slot = waitingSlot(engine.state, pr, r.run);
    if (!slot || slot.state === "parking") return null;
    return slot.state === "gone" ? "its reviewer slot was settled" : null;
  }
  const newer = runs.some((x) => x.role === r.role && x.run !== r.run && (r.role === "planner" ? x.ref?.issue === issue : x.ref?.pr === pr) && String(x.times?.admitted) > String(r.times?.admitted));
  return newer ? `a newer ${r.role} run exists` : null;
}

// Runs of a planner, reviewer or verifier that carry a wait (a failed report's `subscribe`, or a decision option's): one
// whose signal holds is cleared and the role starts again once, with a note naming the signal. Pushes onto `out`.
async function runWaitStep(engine, snap, out) {
  const runs = listRuns(engineState(engine));
  for (const r of runs.filter((x) => x.wait && SUBSCRIBE_ROLES.includes(x.role))) {
    const sub = subscriptionOf(r.wait);
    if (!sub) continue;
    const { issue = null, pr = null } = r.ref ?? {};
    const dropped = dropReason(engine, snap, r, runs);
    if (dropped) {
      if (engine.dryRun) continue;
      let mine = false;
      updateRun(engineState(engine), r.run, (cur) => (cur.wait?.since === r.wait.since ? ((mine = true), { wait: null }) : null), engine.now());
      if (mine) engineState(engine).events.append({ kind: "run.wait.dropped", run: r.run, role: r.role, signal: sub.signal, target: sub.target, reason: dropped }, engine.now());
      continue;
    }
    if (r.role === "reviewer" && waitingSlot(engine.state, pr, r.run)?.state !== "waiting") continue;
    if (snap.at && sub.since && Date.parse(sub.since) > Date.parse(snap.at)) continue;
    const text = await holds(engine, snap, sub);
    if (!text) continue;
    out.push({ role: r.role, issue, pr, signal: sub.signal, target: sub.target, text });
    if (engine.dryRun) continue;
    // Only for the wait this check read (a maintainer may have changed it during the REST read). The resume comes first and is
    // safe to repeat (the queue keys the job by the run's next attempt; a slot resumes only from `waiting`); the wait is
    // cleared after it, so a failure in between leaves the wait for the next tick, never a lost resume.
    if (readRun(engineState(engine), r.run)?.wait?.since !== r.wait.since) continue;
    const note = `${text} Your wait on ${subscriptionText(sub)}${sub.why ? ` (${sub.why})` : ""} is over: continue from the current GitHub state.`;
    if (r.role === "reviewer") resumeSlot(engine.state, pr, r.run, { head: snap.prs.find((p) => p.number === pr)?.headRefOid ?? null, note });
    else enqueueJobs(engine.dir, [{ role: r.role, issue, pr, phase: r.phase, attempt: (r.attempt ?? 1) + 1, cause: `wait:${r.run}:${sub.since}`, note }], engine.now());
    let mine = false;
    updateRun(engineState(engine), r.run, (cur) => (cur.wait?.since === r.wait.since ? ((mine = true), { wait: null }) : null), engine.now());
    if (mine) engineState(engine).events.append({ kind: "run.wait.fired", run: r.run, role: r.role, signal: sub.signal, target: sub.target }, engine.now());
  }
}

// Resumes every binding and every planner, reviewer and verifier run whose subscription holds. Returns [{ issue, signal,
// target, text }] (a run's entry also names its role and pr). A dry run writes nothing.
export async function waitStep(engine, snap) {
  if (!snap) return [];
  const out = [];
  await runWaitStep(engine, snap, out);
  for (const b of listBindings(engine.state)) {
    const sub = subscriptionOf(b.wait);
    if (!sub) continue;
    // A snapshot taken before the subscription was set may show a state from before it (a head's earlier CI, a main
    // commit that was already green): wait for one taken after.
    if (snap.at && sub.since && Date.parse(sub.since) > Date.parse(snap.at)) continue;
    const text = await holds(engine, snap, sub);
    if (!text) continue;
    out.push({ issue: b.issue, signal: sub.signal, target: sub.target, text });
    if (engine.dryRun) continue;
    // One edit ends the wait and queues the resume, and only for the wait this check read (a maintainer may have
    // cleared it, or it was set again, during the REST read).
    resumeWait(engine.state, b.issue, sub.since, {
      key: `wait:${b.issue}:${sub.since}`, kind: b.pr ? "revise" : "implement", pr: b.pr ?? null,
      text: `${text} Your wait on ${subscriptionText(sub)}${sub.why ? ` (${sub.why})` : ""} is over: continue the work from its current GitHub state.${sub.signal === "main-green" && sub.by === "engine" ? ` Merge ${snap.defaultBranch || "the default branch"} into the branch (never rebase or force-push), run the tests, push, and hand back awaiting-approval.` : ""}`,
    }, engine.now());
  }
  return out;
}

// A stall hold set with `decide <id> hold --on <signal>` (stalled.mjs) carries `release: { signal, target, since }`, the
// decision and the stall it came from. When its signal holds, the hold is removed and the stall retried once; a stall that
// is gone by then (lifted, or its work closed) only loses the hold. Returns { released: [{ id, signal, target, text }], jobs }.
// A dry run writes nothing; a failed read leaves the hold for the next tick.
// `enqueue(jobs)` queues each hold's retry jobs right after its retry, so a later hold's failure cannot drop them. A hold
// whose release fails after it was removed is put back and tried again next tick; one hold's failure never stops the others.
export async function holdReleaseStep(engine, snap, enqueue = null) {
  const out = { released: [], jobs: [] };
  if (!snap || typeof engine.store?.runtime !== "function") return out;
  for (const hold of engine.store.runtime({ kind: "hold" })) {
    if (hold.paused && !hold.closing && Array.isArray(hold.waitFor) && hold.waitFor.length > 0) {
      let allCompleted = true;
      for (const dep of hold.waitFor) {
        if (snap.issues.some((i) => i.number === dep)) {
          allCompleted = false;
          break;
        }
        const got = await readIssue(engine, dep);
        if (!got || got.isPr || got.state !== "closed" || got.stateReason !== "completed") {
          allCompleted = false;
          break;
        }
      }
      if (!allCompleted) continue;
      const depsText = formatWaitFor(hold.waitFor);
      out.released.push({ id: hold.id, issue: hold.issue, waitFor: hold.waitFor, signal: "dependency-completed", target: hold.waitFor[0], text: `${depsText} completed.` });
      if (engine.dryRun) continue;
      try {
        await resumePausedWork(engine, snap, { issue: hold.issue, by: "engine", source: "engine", waitFor: hold.waitFor, entryId: hold.id }, { rateLimited: false });
      } catch (e) {
        engineState(engine).events.append({ kind: "hold.release.failed", id: hold.id, error: String(e?.message ?? e).slice(0, 300) }, engine.now());
      }
      continue;
    }
    const sub = hold.release ? subscriptionOf(hold.release) : null;
    if (!sub) continue;
    if (snap.at && sub.since && Date.parse(sub.since) > Date.parse(snap.at)) continue;
    const text = await holds(engine, snap, sub);
    if (!text) continue;
    out.released.push({ id: hold.id, signal: sub.signal, target: sub.target, text });
    if (engine.dryRun) continue;
    // Only the one that removes the entry retries: a maintainer may have released it during the REST read.
    let removed = [];
    try {
      removed = engine.store.removeRuntime((e) => e.id === hold.id, { by: "engine", reason: `${subscriptionText(sub)} holds` });
      if (!removed.length) continue;
      const stall = readStalls(engine.state).find((s) => s.key === hold.stall?.key && s.at === hold.stall?.at);
      if (!stall) continue;
      const jobs = retryStall(engine, stall, {
        by: "engine", key: `hold-release:${hold.id}`, cause: hold.decision, now: engine.now(),
        why: `released because ${subscriptionText(sub)} holds (${text})`,
      });
      out.jobs.push(...jobs);
      if (enqueue && jobs.length) enqueue(jobs);
    } catch (e) {
      if (removed.length) engine.store.addRuntime(hold);
      engineState(engine).events.append({ kind: "hold.release.failed", id: hold.id, error: String(e?.message ?? e).slice(0, 300) }, engine.now());
    }
  }
  return out;
}
