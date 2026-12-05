// Repository operations behind the CLI: label sync/check, audit, native Status, pool, PR state.
import path from "node:path";
import { checkIssues, describeStep, labelDrift, planSync } from "./labels.mjs";
import { branchFor, issueFromBranch, marker, pickIssue, PR_STATES, STATES, tickChecklist } from "./protocol.mjs";
import { numbersIn, stateDir } from "./state.mjs";
import { backlogOf } from "./status.mjs";

const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

export function labelsSync(config, gh, { prune = false, dryRun = false } = {}) {
  const live = gh.list("repos/{owner}/{repo}/labels?per_page=100");
  const usage = new Map();
  if (prune) {
    for (const i of gh.list("repos/{owner}/{repo}/issues?state=all&per_page=100")) for (const n of names(i)) usage.set(n.toLowerCase(), (usage.get(n.toLowerCase()) || 0) + 1);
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
  const items = all
    .filter((i) => !i.pull_request || i.state === "open")
    .map((i) => {
      const labels = names(i);
      const blocked = !i.pull_request && i.state === "open" && labels.includes("Blocked");
      return { number: i.number, state: i.state, pr: Boolean(i.pull_request), labels, type: i.type?.name ?? null, comments: blocked ? gh.issueItems(i.number) : [] };
    });
  return { problems: [...labelDrift(live, config.labels), ...checkIssues(items, config)], warnings };
}

// Native Status from the state label and the issue's agent PRs (by branch name).
export function nativeStatusFor(labels, prStates) {
  if (labels.includes("Backlog") || labels.includes("Triage")) return "Backlog";
  if (labels.includes("PendingPick")) return "Todo";
  if (labels.includes("Blocked")) return "In progress";
  if (["Working", "PendingDesign", "PendingReview"].some((s) => labels.includes(s))) {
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
    const want = nativeStatusFor(names(i), prStates);
    if (!want || !idOf.has(want)) continue;
    gh.gh("api", "graphql", "-f", "query=mutation($i:ID!,$s:ID!){setIssueStatus(input:{issueId:$i,statusId:$s}){issue{number}}}", "-f", `i=${i.node_id}`, "-f", `s=${idOf.get(want)}`);
    out.push(`issue #${i.number} -> ${want}`);
  }
  return out;
}

// Tick tracking checklists, report trackers whose children are all closed, report label problems, sync Status.
export function audit(config, gh, { dryRun = false } = {}) {
  const out = [];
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
      if (!dryRun) gh.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${i.number}`, "-f", `body=${body}`);
      out.push(`issue #${i.number}: checklist ticked from child issues`);
    }
    if (children.every(isClosed)) out.push(`issue #${i.number}: every child (${children.map((n) => `#${n}`).join(" ")}) is closed; the tracker can close: ${i.title}`);
  }
  out.push(...labelsCheck(config, gh).problems.map((p) => `labels: ${p}`));
  if (config.nativeStatus && !dryRun) {
    try {
      syncNativeStatus(config, gh, open);
    } catch (e) {
      out.push(`native Status sync failed: ${e.message.split("\n")[0]}`);
    }
  }
  return out;
}

// What the overseer may dispatch: PendingPick issues not yet dispatched or deferred, then, with capacity left over
// and budget ({ ok, note } from backlogBudget), ranked Backlog candidates. Returns { items, notes }.
export function pool(config, gh, budget) {
  const dir = stateDir(config.root);
  const skip = new Set([...numbersIn(path.join(dir, "handled.txt")), ...numbersIn(path.join(dir, "deferred.txt"))]);
  const issues = gh.openIssues();
  const pending = issues.filter((i) => names(i).includes("PendingPick") && !skip.has(i.number));
  const picks = pending.map((i) => `#${i.number} ${i.title}`);
  // Only dispatchable PendingPick issues hold capacity; one waiting on an open issue does not keep Backlog out.
  const open = new Set(issues.map((i) => i.number));
  const ready = pending.filter((i) => pickIssue([i], open, config.dependsPattern, config.labels)).length;
  const cap = config.dispatch.maxImplementers;
  const working = issues.filter((i) => names(i).includes("Working")).length;
  const free = Math.max(0, cap - working);
  const notes = [`capacity: ${free} of ${cap} free (${working} Working)`];
  const room = Math.min(config.dispatch.backlog.maxPerRun ?? cap, free - ready);
  if (!budget.ok) notes.push(`Backlog: not used, ${budget.note}`);
  else if (room <= 0) notes.push(`Backlog: not used, no capacity left after PendingPick (${budget.note})`);
  else {
    const linked = new Set(gh.openPrs().map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
    const found = backlogOf(config, gh, issues, linked).slice(0, room);
    notes.push(`Backlog: up to ${room}, ${budget.note}${found.length ? "" : "; no eligible issue"}`);
    for (const c of found) picks.push(`#${c.issue.number} (from Backlog${c.plan ? ", plan and split first" : ""}: ${c.why}) ${c.issue.title}`);
  }
  return { items: picks, notes };
}

// Backlog to PendingPick, for an issue that is a Backlog candidate now, with a one-line apm:promoted comment.
export function promote(config, gh, n, prefix = "") {
  const linked = new Set(gh.openPrs().map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const c = backlogOf(config, gh, gh.openIssues(), linked).find((x) => x.issue.number === n);
  if (!c) throw new Error(`#${n} is not a Backlog candidate (apm-flow pool lists them; it must be open in Backlog, not deferred, handled, excluded, waiting on an open issue or linked to a PR, typed when issueTypes is set, and opened or put in Backlog by a maintainer or the trusted bot)`);
  if (c.plan) throw new Error(`#${n} is the largest size: have a planner split it instead of promoting it`);
  gh.setState(n, STATES, "PendingPick");
  gh.comment(n, `${marker("promoted")}\n${prefix}Picked from Backlog with capacity free; rank inputs: ${c.why}.`);
  return c;
}

export function prLabel(gh, pr, want) {
  if (want !== "none" && !PR_STATES.includes(want)) throw new Error(`Use one of ${PR_STATES.join(", ")} or none`);
  gh.setState(pr, STATES, want === "none" ? null : want);
  return names(gh.json("api", `repos/{owner}/{repo}/issues/${pr}`)).join(", ");
}

// First configured maintainer if eligible to review this PR (GitHub forbids requesting review from the PR author).
export function intendedReviewer(maintainers, prAuthor) {
  const reviewer = Array.isArray(maintainers) ? maintainers.find((m) => typeof m === "string" && m.trim())?.trim() || null : null;
  if (!reviewer) return { reviewer: null, eligible: false, reason: "no maintainer configured" };
  if (prAuthor && prAuthor.toLowerCase() === reviewer.toLowerCase()) {
    return { reviewer, eligible: false, reason: `PR author ${prAuthor} is the first configured maintainer; GitHub forbids requesting review from the PR author` };
  }
  return { reviewer, eligible: true, reason: null };
}

// Whether `login` appears in a PR's reviewRequests (gh pr view GraphQL) or requested_reviewers (GitHub REST).
export function hasRequestedReviewer(reviewRequests, login) {
  if (!login || !Array.isArray(reviewRequests)) return false;
  const want = login.toLowerCase();
  return reviewRequests.some((r) => {
    const who = typeof r === "string" ? r : r?.login;
    return typeof who === "string" && who.toLowerCase() === want;
  });
}

// Checks whether the eligible first configured maintainer is requested on an open PR, and restores the request via
// GitHub's REST API if missing (avoiding `gh pr edit`'s Projects classic GraphQL error). Never throws on GitHub
// refusal; returns { status: "present" | "requested" | "ineligible" | "skipped" | "unrecorded" | "failed", reviewer, reason }.
export function ensureReviewer(config, gh, pr, { view } = {}) {
  let prView = view;
  if (!prView) {
    try {
      prView = gh.json("pr", "view", String(pr), "--json", "state,isDraft,author,reviewRequests");
    } catch (e) {
      return { status: "failed", reviewer: config.maintainers?.[0] ?? null, reason: String(e.stderr || "").trim().split("\n")[0] || "gh failed" };
    }
  }
  if (!prView) return { status: "failed", reviewer: config.maintainers?.[0] ?? null, reason: `PR #${pr} not found` };
  if (prView.state && prView.state !== "OPEN") {
    return { status: "skipped", reviewer: null, reason: `PR #${pr} is ${prView.state}` };
  }
  const check = intendedReviewer(config.maintainers, prView.author?.login);
  if (!check.eligible) return { status: "ineligible", reviewer: check.reviewer, reason: check.reason };
  if (hasRequestedReviewer(prView.reviewRequests ?? prView.requested_reviewers, check.reviewer)) {
    return { status: "present", reviewer: check.reviewer, reason: null };
  }
  try {
    const raw = gh.gh("api", "-X", "POST", `repos/{owner}/{repo}/pulls/${pr}/requested_reviewers`, "-f", `reviewers[]=${check.reviewer}`);
    let recorded = null;
    if (raw) {
      try {
        const res = JSON.parse(raw);
        if (Array.isArray(res?.requested_reviewers)) recorded = hasRequestedReviewer(res.requested_reviewers, check.reviewer);
      } catch {}
    }
    if (recorded === null) {
      try {
        const after = gh.json("pr", "view", String(pr), "--json", "reviewRequests");
        recorded = hasRequestedReviewer(after?.reviewRequests, check.reviewer);
      } catch {
        recorded = false;
      }
    }
    if (!recorded) {
      const reason = prView.isDraft
        ? "GitHub did not record the review request on this draft PR; request review again once it is marked Ready for review"
        : "GitHub did not record the review request";
      return { status: "unrecorded", reviewer: check.reviewer, reason };
    }
    return { status: "requested", reviewer: check.reviewer, reason: null };
  } catch (e) {
    return { status: "failed", reviewer: check.reviewer, reason: String(e.stderr || "").trim().split("\n")[0] || "gh failed" };
  }
}
