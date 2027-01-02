// Repository operations behind the CLI: label sync/check, audit, native Status, pool, PR state.
import { checkIssues, describeStep, labelDrift, planSync } from "./labels.mjs";
import { backlogTypeExclusions, branchFor, isEpic, issueFromBranch, marker, queueOrder, typeProblem, typeReasonText, typeRemedy, PR_STATES, STATES, tickChecklist } from "./protocol.mjs";
import { backlogOf } from "./status.mjs";
import { parkedReason, parkedWork } from "./parked.mjs";
import { syncVerdict } from "./verdict.mjs";
import { deferredIssues } from "./config/runtime.mjs";
import { capacityFor } from "./engine/admit.mjs";
import { quotaRejection,strictQuotaRejection } from "./engine/recovery.mjs";
import { listRuns } from "./engine/runs.mjs";
import { appendEvent } from "./engine/store.mjs";
import { firstLine, sameName } from "../../shared/helpers.mjs";
import { labelNames, rawLabelNames } from "../../shared/queue-order.mjs";
import { canonicalState, isLegacyState, MIGRATE_HINT } from "../../shared/state-alias.mjs";

export function labelsSync(config, gh, { prune = false, dryRun = false } = {}) {
  const live = gh.list("repos/{owner}/{repo}/labels?per_page=100");
  const usage = new Map();
  if (prune) {
    for (const i of gh.list("repos/{owner}/{repo}/issues?state=all&per_page=100")) for (const n of rawLabelNames(i)) usage.set(n.toLowerCase(), (usage.get(n.toLowerCase()) || 0) + 1);
  }
  const { steps, warnings } = planSync(live, config.labels, { prune, usage });
  for (const s of steps) {
    if (dryRun) continue;
    const fields = ["-f", `color=${s.color}`, "-f", `description=${s.description}`];
    if (s.op === "create") gh.gh("api", "-X", "POST", "repos/{owner}/{repo}/labels", "-f", `name=${s.name}`, ...fields);
    if (s.op === "update" || s.op === "rename") gh.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/labels/${encodeURIComponent(s.from)}`, "-f", `new_name=${s.name}`, ...fields);
    if (s.op === "delete") gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/labels/${encodeURIComponent(s.name)}`);
  }
  return { steps: steps.map(describeStep), warnings };
}

// Label drift plus per-issue rules over every issue and open PR. Returns { problems, warnings }.
export function labelsCheck(config, gh) {
  const live = gh.list("repos/{owner}/{repo}/labels?per_page=100");
  const { warnings } = planSync(live, config.labels);
  const all = gh.list("repos/{owner}/{repo}/issues?state=all&per_page=100");
  const hasBlockedPr = all.some((i) => i.pull_request && i.state === "open" && labelNames(i).includes("Blocked"));
  const issueOfPr = new Map(
    hasBlockedPr
      ? (gh.openPrs() || [])
          .filter((p) => !p.isCrossRepository)
          .map((p) => [p.number, issueFromBranch(config.branchPrefix, p.headRefName)])
          .filter(([, n]) => n != null)
      : [],
  );
  const items = all
    .filter((i) => !i.pull_request || i.state === "open")
    .map((i) => {
      const labels = labelNames(i);
      const blocked = !i.pull_request && i.state === "open" && labels.includes("Blocked");
      return {
        number: i.number,
        state: i.state,
        pr: Boolean(i.pull_request),
        issue: i.pull_request ? (issueOfPr.get(i.number) ?? null) : null,
        labels,
        type: i.type === undefined ? undefined : (i.type?.name ?? i.type ?? null),
        comments: blocked ? gh.issueItems(i.number) : [],
      };
    });
  return { problems: [...labelDrift(live, config.labels), ...checkIssues(items, config)], warnings };
}

// Native Status from the state label and the issue's agent PRs (by branch name).
export function nativeStatusFor(labels, prStates) {
  if (labels.includes("Backlog") || labels.includes("Triage")) return "Backlog";
  if (labels.includes("Ready")) return "Todo";
  if (labels.includes("Blocked")) return "In progress";
  if (["Working", "DesignReview", "PendingReview"].some((s) => labels.includes(s))) {
    return !prStates.includes("OPEN") && prStates.includes("MERGED") ? "In review" : "In progress";
  }
  return null;
}

export function syncNativeStatus(config, gh, issues) {
  const [owner, name] = gh.json("repo", "view", "--json", "owner,name", "--jq", "[.owner.login,.name]");
  const options = gh.json("api", "graphql", "-f", `query={repository(owner:"${owner}",name:"${name}"){planningStatuses(first:20){nodes{id name}}}}`).data.repository.planningStatuses.nodes;
  const idOf = new Map(options.map((o) => [o.name, o.id]));
  const out = [];
  for (const i of issues) {
    const prStates = (gh.json("pr", "list", "--state", "all", "--head", branchFor(config.branchPrefix, i.number), "--json", "state") || []).map((p) => p.state);
    const want = nativeStatusFor(labelNames(i), prStates);
    if (!want || !idOf.has(want)) continue;
    gh.gh("api", "graphql", "-f", "query=mutation($i:ID!,$s:ID!){setIssueStatus(input:{issueId:$i,statusId:$s}){issue{number}}}", "-f", `i=${i.node_id}`, "-f", `s=${idOf.get(want)}`);
    out.push(`issue #${i.number} -> ${want}`);
  }
  return out;
}

// The engine wrote Blocked only for a published failed/needs-user report of these roles; a label a person added has no
// such run, and is left alone.
const BLOCKING_ROLES = new Set(["implementer", "planner"]);
const blockingTime = (r) => Date.parse(r.times?.published ?? r.times?.ended ?? r.times?.updated ?? "") || 0;

// The runs that blocked an issue, judged from the start of the current Blocked period: the latest run that
// published Blocked. A later non-quota failure is the reason the issue is still blocked, so the whole window
// from that point on must be quota-caused for a restore — a real failure first and a quota failure later still
// leaves a real reason behind. Returns the latest blocking run in the window, or null.
function blockCause(issueRuns, now) {
  const blocking = issueRuns
    .filter((r) => BLOCKING_ROLES.has(r.role) && ["failed", "needs-user"].includes(r.result?.status))
    .sort((a, b) => blockingTime(a) - blockingTime(b));
  const blockedAt = blocking.filter((r) => r.delivery?.published?.state === "Blocked").map(blockingTime);
  if (!blockedAt.length) return null;
  const since = Math.max(...blockedAt);
  const window = blocking.filter((r) => blockingTime(r) >= since);
  if (!window.length || window.some((r) => !quotaCaused(r, now))) return null;
  return window.at(-1);
}

// Whether a run was stopped by a quota wall: reconciled, suspended, a structured backend failure, or an anchored
// provider banner in its report. Never the broad phrases a report might quote from prose or a test.
function quotaCaused(run, now) {
  if (!run) return false;
  if (run.quotaReconciledAt) return true;
  if (run.state === "suspended" && run.suspension?.pool) return true;
  const at = run.times?.ended ?? run.times?.updated ?? now;
  return Boolean(
    quotaRejection(run.provider, run.delivery?.backendFailure, at, now, run.quotaRecoveries) ||
    quotaRejection(run.provider, run.delivery?.backendError, at, now, run.quotaRecoveries) ||
    strictQuotaRejection(run.provider, run.result?.summary, at, now, run.quotaRecoveries),
  );
}

// Whether the issue's Blocked came solely from a confirmed quota-wall run (the audit restores it; no card is due).
export const quotaBlocked = (issueRuns, now = Date.now()) => {
  const cause = blockCause(issueRuns, now);
  return Boolean(cause) && quotaCaused(cause, now);
};

// Restores open Blocked issues whose Blocked transition came solely from a confirmed quota-wall run. `issues`/`prs`
// let the engine pass its snapshot after a quota probe resumes a run, instead of listing GitHub again.
export function reconcileQuotaBlockedIssues(config, gh, dir, { dryRun = false, fix = true, now = Date.now(), issues = null, prs = null, runs = null } = {}) {
  if (!dir || !gh) return [];
  const out = [];
  const allRuns = runs ?? listRuns(dir);
  const open = issues ?? gh.openIssues?.() ?? [];
  const openPrs = prs ?? gh.openPrs?.() ?? [];
  for (const i of open) {
    if (!labelNames(i).includes("Blocked")) continue;
    const issueRuns = allRuns.filter((r) => r.ref?.issue === i.number);
    const cause = blockCause(issueRuns, now);
    if (!cause || !quotaCaused(cause, now)) continue;
    const items = typeof gh.issueItems === "function" ? gh.issueItems(i.number) : [];
    // A maintainer's blocked-marker comment keeps Blocked; the engine's own marker comment (posted when it set
    // Blocked, with a second `apm:engine-blocked` line) does not — it is the label this restore is undoing.
    if (items.some((c) => /<!--\s*apm:blocked\s*-->/.test(c.body || "") && !/<!--\s*apm:engine-blocked\s*-->/.test(c.body || ""))) continue;
    const linkedPr = openPrs.find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === i.number);
    const targetState = linkedPr ? (linkedPr.isDraft ? "DesignReview" : "PendingReview") : "Working";
    if (!dryRun && fix) {
      gh.setState(i.number, STATES, targetState); // lifecycle: quota-restore
      appendEvent(dir, { kind: "issue.quota_unblocked", issue: i.number, to: targetState }, now);
    }
    out.push({ issue: i.number, to: targetState, applied: !dryRun && fix });
  }
  return out;
}

// Tick tracking checklists, report trackers whose children are all closed, report label problems, sync Status.
// Writes (checklist ticks, Status sync, Blocked restores) need --fix; without it audit only reports what it would do.
export function audit(config, gh, { dryRun = false, fix = false, dir = null } = {}) {
  const out = [];
  if (dir) {
    for (const r of reconcileQuotaBlockedIssues(config, gh, dir, { dryRun, fix })) {
      out.push(`issue #${r.issue}: quota-only Blocked (${r.applied ? `restored to ${r.to}` : dryRun ? `would restore to ${r.to}; dry run` : `would restore to ${r.to}; pass --fix`})`);
    }
  }
  const open = gh.openIssues();
  const cache = new Map();
  const isClosed = (n) => {
    if (!cache.has(n)) cache.set(n, gh.json("api", `repos/{owner}/{repo}/issues/${n}`, "--jq", "{state}").state === "closed");
    return cache.get(n);
  };
  for (const i of open) {
    const { body, children } = tickChecklist(i.body || "", isClosed);
    if (!children.length) continue;
    if (body !== (i.body || "")) {
      const applied = !dryRun && fix;
      if (applied) gh.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${i.number}`, "-f", `body=${body}`);
      out.push(`issue #${i.number}: checklist ${applied ? "ticked" : dryRun ? "would tick; dry run" : "would tick; pass --fix"} from child issues`);
    }
    if (children.every(isClosed)) out.push(`issue #${i.number}: every child (${children.map((n) => `#${n}`).join(" ")}) is closed; the tracker can close: ${i.title}`);
  }
  out.push(...labelsCheck(config, gh).problems.map((p) => `labels: ${p}`));
  if (config.nativeStatus && !dryRun && fix) {
    try {
      syncNativeStatus(config, gh, open);
    } catch (e) {
      out.push(`native Status sync failed: ${firstLine(e)}`);
    }
  } else if (config.nativeStatus && !dryRun) {
    out.push("native Status would sync; pass --fix");
  }
  return out;
}

// " [no Size label]" for an issue without a label of the size group or the mode group (a mode label picks the model
// alone): its model comes from models.default, so the supervisor sizes it before dispatching.
export const sizeMark = (issue, catalog) => {
  const group = (g) => new Set((catalog || []).filter((l) => l.group === g).map((l) => l.name));
  const sizes = group("size");
  const decided = new Set([...sizes, ...group("mode")]);
  return sizes.size && !labelNames(issue).some((n) => decided.has(n)) ? " [no Size label]" : "";
};

// What the supervisor may dispatch: Ready issues not yet dispatched or deferred, then, with capacity left over
// and budget ({ ok, note } from backlogBudget), ranked Backlog candidates. Returns { items, notes }.
export function pool(config, gh, budget) {
  const issues = gh.openIssues();
  // Deferrals are runtime entries (apm-flow defer); a deferral whose label condition is met no longer counts.
  const skip = new Set(deferredIssues(config.root, { issues }));
  const epics = issues.filter((i) => labelNames(i).includes("Ready") && isEpic(i));
  const parked = parkedWork(issues);
  const pending = issues.filter((i) => labelNames(i).includes("Ready") && !isEpic(i) && !parked.has(i.number) && !skip.has(i.number));
  const parkedReady = issues.filter((i) => labelNames(i).includes("Ready") && !isEpic(i) && !skip.has(i.number) && parked.has(i.number));
  // Queue order (priority, then lowest number); issues waiting on an open issue come last, marked.
  // Only dispatchable Ready issues hold capacity; one waiting on an open issue does not keep Backlog out.
  const open = new Set(issues.map((i) => i.number));
  const queue = queueOrder(pending, { open, dependsPattern: config.dependsPattern, catalog: config.labels });
  const line = (i, extra = "") => `#${i.number} ${i.title}${extra}${sizeMark(i, config.labels)}`;
  const picks = [...queue.ready.map((r) => line(r.issue)), ...queue.waiting.map((w) => line(w.issue, ` (waiting on ${w.on.map((n) => `#${n}`).join(", ")})`))];
  const ready = queue.ready.length;
  const cap = capacityFor(config, "implementer");
  const working = issues.filter((i) => labelNames(i).includes("Working")).length;
  const free = Math.max(0, cap - working);
  const notes = [`capacity: ${free} of ${cap} free (${working} Working)`];
  for (const e of epics) notes.push(`Ready skipped: #${e.number}: epic`);
  for (const p of parkedReady) notes.push(`Ready skipped: #${p.number}: ${parkedReason(parked, p.number)}`);
  const linkedForExcluded = new Set(gh.openPrs().map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const excluded = (config.issueTypes?.length ? backlogTypeExclusions(issues, { open, skip, linked: linkedForExcluded, parked, dependsPattern: config.dependsPattern, catalog: config.labels, issueTypes: config.issueTypes, exclude: config.dispatch.backlog.exclude, trust: config, labeler: typeof gh.labeler === "function" ? (n) => gh.labeler(n, "Backlog") : () => null }) : []);
  for (const e of excluded) notes.push(`Backlog excluded: #${e.issue.number} (${e.priority}): ${typeReasonText({ reason: e.reason, type: e.type }, config.issueTypes)}; ${e.remedy}`);
  const room = Math.min(config.dispatch.backlog.maxPerRun ?? cap, free - ready);
  if (!budget.ok) notes.push(`Backlog: not used, ${budget.note}`);
  else if (room <= 0) notes.push(`Backlog: not used, no capacity left after Ready (${budget.note})`);
  else {
    const linked = linkedForExcluded;
    const found = backlogOf(config, gh, issues, linked).slice(0, room);
    notes.push(`Backlog: up to ${room}, ${budget.note}${found.length ? "" : "; no eligible issue"}`);
    for (const c of found) picks.push(`#${c.issue.number} (from Backlog${c.plan ? ", plan and split first" : ""}, rank ${c.rank}: ${c.why}) ${c.issue.title}${sizeMark(c.issue, config.labels)}`);
  }
  return { items: picks, notes };
}

// Backlog to Ready, for an issue that is a Backlog candidate now, with a one-line apm:promoted comment.
export function promote(config, gh, n, prefix = "") {
  const linked = new Set(gh.openPrs().map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const openIssues = gh.openIssues();
  const all = backlogOf(config, gh, openIssues, linked);
  const c = all.find((x) => x.issue.number === n);
  if (!c) {
    const target = openIssues.find((i) => i.number === n);
    const problem = target && config.issueTypes?.length ? typeProblem(target, config.issueTypes) : null;
    const parked = parkedWork(openIssues);
    const parkedNote = target && parked.has(n) ? ` ${parkedReason(parked, n)}: remove Epic:Parked to release it.` : "";
    const typeNote = parkedNote + (problem ? ` ${typeReasonText(problem, config.issueTypes)}; ${typeRemedy(config.issueTypes)}.` : "");
    throw new Error(`#${n} is not a Backlog candidate (apm-flow pool lists them; it must be open in Backlog, not deferred, handled, excluded, waiting on an open issue or linked to a PR, typed when issueTypes is set, and opened or put in Backlog by a maintainer or the trusted bot).${typeNote}`);
  }
  if (c.plan) throw new Error(`#${n} is the largest size: have a planner split it instead of promoting it`);
  gh.setState(n, STATES, "Ready"); // lifecycle: cli-promote
  gh.comment(n, `${marker("promoted")}\n${prefix}Picked from Backlog with capacity free; rank ${c.rank} of ${all.length}: ${c.why}.`);
  return c;
}

// Sets the PR's state, then its verdict label: every implementer and revise ends with this after a push, so a verdict
// for an older head is cleared here. A failed verdict sync is named, never fatal: the state label is set.
export function prLabel(gh, pr, want, config, { worker = false } = {}) {
  if (worker && /^Blocked$/i.test(want)) {
    throw new Error("Workers may not set Blocked on a PR; keep the current phase label and hand back a needs-user report instead. Labels left unchanged.");
  }
  const legacy = isLegacyState(want);
  if (legacy) want = canonicalState(want);
  if (want !== "none" && !PR_STATES.includes(want)) throw new Error(`Use one of ${PR_STATES.join(", ")} or none`);
  gh.setState(pr, STATES, want === "none" ? null : want); // lifecycle: cli-pr-label
  let note = legacy ? ` (warning: that state is named ${want} now; ${MIGRATE_HINT})` : "";
  try {
    syncVerdict(gh, config, pr);
  } catch (e) {
    note += ` (verdict label not synced: ${firstLine(e.stderr || e.message || "gh failed")})`;
  }
  return labelNames(gh.json("api", `repos/{owner}/{repo}/issues/${pr}`)).join(", ") + note;
}

// Moves an issue to one state label and drops its other state labels (setState adds first, so it is never left without).
// Whether an issue's Blocked is the engine's: its newest blocker comment (`apm:blocked`) carries the `apm:engine-blocked`
// marker and no answer (`apm:decision`) or resume came after it. A person's later Blocked, with or without a blocker
// comment of their own, or an unblock since the marker, makes an old marker stale. `items` are the issue's comments.
export function engineBlockedNow(items) {
  const list = items || [];
  let at = -1;
  list.forEach((c, k) => {
    if (/<!--\s*apm:engine-blocked\s*-->/.test(c.body || "")) at = k;
  });
  if (at < 0) return false;
  return !list.slice(at + 1).some((c) => /<!--\s*apm:(blocked|decision|resumed)\s*-->/.test(c.body || ""));
}

// Claiming (`Working`) is refused while the work is held (`held`: the reason from the runtime store, or null) or a person
// set Blocked on it (no `apm:engine-blocked` comment); the labels stay as they are.
export function issueState(gh, issue, to, { held = null, worker = false } = {}) {
  if (worker && /^Blocked$/i.test(to)) {
    throw new Error("Workers may not set Blocked on an issue; keep the current phase label and hand back a needs-user report instead. Labels left unchanged.");
  }
  const legacy = isLegacyState(to);
  if (legacy) to = canonicalState(to);
  if (!STATES.includes(to)) throw new Error(`Use one of ${STATES.join(", ")}`);
  if (to === "Working") {
    // A pause is lifted by `work resume`; a plain hold only by `hold release` (work resume refuses it: "not paused").
    if (held) throw new Error(`#${issue} is ${held.startsWith("paused") ? "paused" : "held"} (${held}); the maintainer releases it (apm-flow ${held.startsWith("paused") ? "work resume" : "hold release"} ${issue}). Labels left unchanged.`);
    const labels = labelNames(gh.json("api", `repos/{owner}/{repo}/issues/${issue}`));
    const items = labels.includes("Blocked") && typeof gh.issueItems === "function" ? gh.issueItems(issue) : [];
    if (labels.includes("Blocked") && !engineBlockedNow(items)) {
      throw new Error(`#${issue} is Blocked by a person; only the maintainer lifts it. Labels left unchanged.`);
    }
  }
  gh.setState(issue, STATES, to); // lifecycle: cli-issue-state, cli-issue-state-handover, cli-issue-state-ready, cli-issue-state-reject, cli-issue-state-block
  return labelNames(gh.json("api", `repos/{owner}/{repo}/issues/${issue}`)).join(", ") + (legacy ? ` (warning: that state is named ${to} now; ${MIGRATE_HINT})` : "");
}

// First configured maintainer if eligible to review this PR (GitHub forbids requesting review from the PR author).
export function intendedReviewer(maintainers, prAuthor) {
  const reviewer = Array.isArray(maintainers) ? maintainers.find((m) => typeof m === "string" && m.trim())?.trim() || null : null;
  if (!reviewer) return { reviewer: null, eligible: false, reason: "no maintainer configured" };
  if (sameName(prAuthor, reviewer)) {
    return { reviewer, eligible: false, reason: `PR author ${prAuthor} is the first configured maintainer; GitHub forbids requesting review from the PR author` };
  }
  return { reviewer, eligible: true, reason: null };
}

// Whether `login` is among a PR's requested reviewers: gh's reviewRequests or REST requested_reviewers (teams have no login).
export function hasRequestedReviewer(requests, login) {
  const want = login?.toLowerCase();
  return Boolean(want) && Array.isArray(requests) && requests.some((r) => r?.login?.toLowerCase() === want);
}

// Restores a missing review request for the eligible first maintainer on an open PR. `view` is
// `gh pr view --json state,isDraft,author,reviewRequests`. Uses the REST endpoint, since `gh pr edit --add-reviewer`
// fails on some gh versions (Projects classic), and checks the response. Never throws; returns
// { status: "present" | "requested" | "ineligible" | "skipped" | "unrecorded" | "failed", reviewer, reason }.
export function ensureReviewer(config, gh, pr, view) {
  if (view?.state !== "OPEN") return { status: "skipped", reviewer: null, reason: `PR #${pr} is ${view?.state ?? "unknown"}` };
  const check = intendedReviewer(config.maintainers, view.author?.login);
  if (!check.eligible) return { status: "ineligible", reviewer: check.reviewer, reason: check.reason };
  if (hasRequestedReviewer(view.reviewRequests, check.reviewer)) return { status: "present", reviewer: check.reviewer, reason: null };
  try {
    const res = gh.json("api", "-X", "POST", `repos/{owner}/{repo}/pulls/${pr}/requested_reviewers`, "-f", `reviewers[]=${check.reviewer}`);
    if (hasRequestedReviewer(res?.requested_reviewers, check.reviewer)) return { status: "requested", reviewer: check.reviewer, reason: null };
    return { status: "unrecorded", reviewer: check.reviewer, reason: `GitHub did not record the review request${view.isDraft ? " on this draft PR" : ""}` };
  } catch (e) {
    return { status: "failed", reviewer: check.reviewer, reason: firstLine(e.stderr) || "gh failed" };
  }
}
