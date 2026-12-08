// One piece of work (an issue and its PR) as a whole: pause, resume and close.
// The maintainer's three clear controls from issue #196, on the board and in the CLI.
//
//   pause:  stop what runs now and start nothing new, but keep branch/worktree/PR/history.
//   resume: continue where it stopped, same workspace and branch, as a continuation.
//   close:  end it for good: no agent, branch, worktree, PR or open issue behind.
//
// The engine's auto-pause (a maintainer setting Blocked by hand on live work) uses the
// same primitives without GitHub writes; tick.mjs implements it inline to avoid a cycle.
import { blockedReply, resumeSignal, STATES } from "../protocol.mjs";
import { marker } from "../protocol.mjs";
import { providerNames } from "../providers.mjs";
import { ACTIVE_STATES, listRuns, ownsTarget } from "./runs.mjs";
import { appendEvent } from "./store.mjs";
import { cancelRun } from "./control.mjs";
import { editQueue, enqueueJobs, readQueue } from "./tick.mjs";

const num = (v) => {
  const n = Number(String(v ?? "").replace(/^#/, ""));
  if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error(`expected an issue number, not ${v}`), { code: "USAGE" });
  return n;
};

// The open PR working on an issue (head `<branchPrefix><n>`), or null. gh: { openPrs() }.
export function prForIssue(gh, config, issue) {
  const want = `${config.branchPrefix}${issue}`;
  const prs = gh.openPrs() || [];
  return prs.find((p) => p.headRefName === want) ?? null;
}

// Live runs (including quota-suspended) owning an issue or its PR.
export function liveRunsFor(dir, issue, pr = null) {
  return listRuns(dir).filter((r) => ownsTarget(r) && (r.ref?.issue === issue || (pr && r.ref?.pr === pr)));
}

// Queued jobs for an issue or its PR.
export function queuedJobsFor(dir, issue, pr = null) {
  return readQueue(dir).filter((e) => e.job?.issue === issue || (pr && e.job?.pr === pr));
}

// The Blocked comment pause posts (states.md section 4): a blocker note with Reason and Needed,
// so labels check passes and the board shows what is needed. No agent prefix: pausing is the
// maintainer's action, even when the CLI runs it.
export function pauseComment(by, reason, issue) {
  const why = reason?.trim() || "paused";
  return [
    marker("blocked"),
    `Paused by ${by}: ${why}`,
    "",
    "**Reason**",
    "",
    `Paused: ${why}`,
    "",
    "**Needed**",
    "",
    `Reply to resume, or run \`apm-flow work resume ${issue}\`.`,
  ].join("\n");
}

export function resumeComment(by) {
  return [marker("note"), `Resumed by ${by}, continuing in the same workspace and branch.`].join("\n");
}

// Pause one piece of work. Adds a paused hold, drops its queued jobs, cancels its live runs
// (archiving agents, keeping workspaces), and sets Blocked with the pause marker.
// gh: { openPrs, comment, setState }. backendFor(run): backend with archive(), or null.
// A live Paseo run without a backend (CLI without a daemon connection) is deferred, not
// cancelled: the next engine tick finishes the pause now that the work is held and Blocked.
// Returns { issue, pr, hold, cancelled, deferred, dropped }.
export async function pauseWork({ config, dir, store, gh, issue, reason = "", by, backendFor = () => null, now = Date.now() }) {
  const n = num(issue);
  const why = reason?.trim() || "paused";
  const prRow = prForIssue(gh, config, n);
  const pr = prRow?.number ?? null;

  const hold = store.addRuntime(
    { kind: "hold", issue: n, reason: why, by, paused: true },
    { replace: (x) => x.kind === "hold" && (x.issue === n || x.pr === n || (pr && (x.issue === pr || x.pr === pr))) },
  );

  const queued = queuedJobsFor(dir, n, pr);
  if (queued.length) {
    const keys = new Set(queued.map((e) => e.key));
    editQueue(dir, (q) => q.filter((x) => !keys.has(x.key)));
  }

  const live = liveRunsFor(dir, n, pr);
  const cancelled = [];
  const deferred = [];
  for (const r of live) {
    const backend = backendFor(r) ?? null;
    if (!backend && r.backend?.kind === "paseo" && r.backend.agentId) {
      deferred.push(r.run);
      continue;
    }
    try {
      await cancelRun({ dir, now: () => now }, r.run, { by, backend, note: `paused by ${by}: ${why}` });
      cancelled.push(r.run);
    } catch (e) {
      if (e?.code !== "ENDED") throw e;
    }
  }

  gh.comment(n, pauseComment(by, why, n));
  gh.setState(n, STATES, "Blocked");
  if (pr) {
    try {
      gh.setState(pr, STATES, "Blocked");
    } catch {
      // The PR label is a display hint; the issue label is the state.
    }
  }

  appendEvent(dir, { kind: "work.pause", issue: n, pr, by, reason: why, cancelled, deferred, dropped: queued.length }, now);
  return { issue: n, pr, hold, cancelled, deferred, dropped: queued.map((e) => e.job) };
}

// Resume paused work. Releases the hold, queues the next phase as a continuation
// (implement without a PR, else revise), and moves the issue to PendingPick (the PR to
// Working when there is one) so the engine starts it without tripping auto-pause.
export function resumeWork({ config, dir, store, gh, issue, by, now = Date.now() }) {
  const n = num(issue);
  const prRow = prForIssue(gh, config, n);
  const pr = prRow?.number ?? null;

  const released = store.removeRuntime((e) => e.kind === "hold" && (e.issue === n || e.pr === n || (pr && (e.issue === pr || e.pr === pr))), { by, reason: "resumed" });

  const latest = listRuns(dir)
    .filter((r) => r.role === "implementer" && r.ref?.issue === n)
    .sort((a, b) => (a.attempt ?? 1) - (b.attempt ?? 1)).at(-1) ?? null;
  const job = {
    role: "implementer",
    issue: n,
    pr,
    phase: pr ? "revise" : "implement",
    attempt: (latest?.attempt ?? 0) + 1 || 1,
    cause: `resume:${by}`,
    continuation: true,
  };
  enqueueJobs(dir, [job], now);

  gh.comment(n, resumeComment(by));
  gh.setState(n, STATES, "PendingPick");
  if (pr) {
    try {
      gh.setState(pr, STATES, "Working");
    } catch {}
  }

  appendEvent(dir, { kind: "work.resume", issue: n, pr, by, job }, now);
  return { issue: n, pr, released, job };
}

// Close one piece of work for good. Pauses first (stopping agents, holding, dropping the
// queue), then closes the PR with a comment, deletes the branch, removes the worktree and
// workspace, and closes the issue as not planned with a reason.
// gh also needs { gh, json } for close/delete calls. git: (args, opts) => string for git.
// archiveWorkspace(workspaceId): archives a Paseo workspace, or null when unavailable.
export async function closeWork({ config, dir, store, gh, issue, reason, by, backendFor = () => null, git = null, archiveWorkspace = null, now = Date.now() }) {
  const why = reason?.trim();
  if (!why) throw Object.assign(new Error("work close: --reason is required"), { code: "USAGE" });
  const n = num(issue);

  const paused = await pauseWork({ config, dir, store, gh, issue: n, reason: `closing: ${why}`, by, backendFor, now });
  const pr = paused.pr;
  const branch = `${config.branchPrefix}${n}`;
  const cleaned = { branch: false, worktree: false, workspaces: [], issue: false, pr: false };

  if (pr) {
    gh.gh("pr", "close", String(pr), "--comment", `Closing: ${why} (closed by ${by} via apm-flow work close)`);
    cleaned.pr = true;
    try {
      gh.setState(pr, STATES, null);
    } catch {}
  }

  if (git) {
    try {
      const heads = git(["ls-remote", "--heads", "origin", branch], { cwd: config.root });
      if (String(heads || "").trim()) {
        git(["push", "origin", "--delete", branch], { cwd: config.root });
        cleaned.branch = true;
      }
    } catch {}
    const wt = `${config.worktreeDir || ".worktrees"}/issue-${n}`;
    try {
      git(["worktree", "remove", "--force", wt], { cwd: config.root });
      cleaned.worktree = true;
    } catch {}
    try {
      git(["branch", "-D", branch], { cwd: config.root });
    } catch {}
    try {
      git(["worktree", "prune"], { cwd: config.root });
    } catch {}
  }

  if (archiveWorkspace) {
    const ws = [...new Set(listRuns(dir).filter((r) => r.ref?.issue === n || (pr && r.ref?.pr === pr)).map((r) => r.backend?.workspaceId).filter(Boolean))];
    for (const id of ws) {
      try {
        await archiveWorkspace(id);
        cleaned.workspaces.push(id);
      } catch {}
    }
  }

  gh.gh("issue", "close", String(n), "--reason", "not planned", "--comment", `Closing: ${why} (closed by ${by} via apm-flow work close)`);
  cleaned.issue = true;
  try {
    const have = (gh.json("api", `repos/{owner}/{repo}/issues/${n}`).labels || []).map((l) => l.name);
    for (const l of have.filter((x) => STATES.includes(x))) {
      try {
        gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${n}/labels/${encodeURIComponent(l)}`);
      } catch {}
    }
  } catch {}

  store.removeRuntime((e) => e.kind === "hold" && (e.issue === n || e.pr === n || (pr && (e.issue === pr || e.pr === pr))), { by, reason: "closed" });

  appendEvent(dir, { kind: "work.close", issue: n, pr, by, reason: why, cleaned }, now);
  return { issue: n, pr, reason: why, cleaned };
}

// Holds marking paused work (pauseWork sets paused:true). For status/panel display.
export function pausedHolds(store) {
  try {
    return store.runtime({ kind: "hold" }).filter((e) => e.paused);
  } catch {
    return [];
  }
}

// Issue/PR numbers with a paused hold, for the engine to skip queuing new work.
export function pausedNumbers(store) {
  const out = new Set();
  for (const e of pausedHolds(store)) {
    if (e.issue) out.add(e.issue);
    if (e.pr) out.add(e.pr);
  }
  return out;
}

// Preflight before an implementer claims an issue: refuse when held/paused, or Blocked by
// the maintainer without a resume signal (a reply after the blocker). A Blocked issue with
// a reply is a resume and passes. Returns { ok, reasons[] }; touches nothing.
export function checkWork({ config, store, gh, issue }) {
  const n = num(issue);
  const reasons = [];
  const prRow = (() => {
    try {
      return prForIssue(gh, config, n);
    } catch {
      return null;
    }
  })();
  const pr = prRow?.number ?? null;
  let holds = [];
  try {
    holds = store.runtime({ kind: "hold" }).filter((e) => e.issue === n || e.pr === n || (pr && (e.issue === pr || e.pr === pr)));
  } catch (e) {
    return { ok: false, issue: n, pr, reasons: [`runtime entries unreadable: ${e.message}`] };
  }
  for (const h of holds) {
    reasons.push(`${h.paused ? "paused" : "held"}: #${n} (${h.reason || "no reason"}, by ${h.by})`);
  }
  let labels = [];
  try {
    labels = (gh.json("api", `repos/{owner}/{repo}/issues/${n}`).labels || []).map((l) => l.name);
  } catch {
    labels = [];
  }
  if (labels.includes("Blocked") && !reasons.length) {
    let items = [];
    try {
      items = gh.issueItems(n) || [];
    } catch {
      items = [];
    }
    const opts = { maintainers: config?.maintainers || [], agents: providerNames(config) };
    if (!resumeSignal(items, opts) && !blockedReply(items, opts)) {
      reasons.push(`blocked: #${n} is Blocked by the maintainer (no resume signal)`);
    }
  }
  return { ok: reasons.length === 0, issue: n, pr, reasons };
}
