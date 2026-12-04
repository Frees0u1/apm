// Repository operations behind the CLI: label sync/check, audit, native Status, pool, PR state.
import path from "node:path";
import { checkIssues, describeStep, labelDrift, planSync } from "./labels.mjs";
import { branchFor, PR_STATES, STATES, tickChecklist } from "./protocol.mjs";
import { numbersIn, stateDir } from "./state.mjs";
import { providerNames } from "./providers.mjs";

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

// Ready issues nobody took yet, plus agent-opened Backlog follow-ups for the maintainer to decide on.
export function pool(config, gh) {
  const dir = stateDir(config.root);
  const skip = new Set([...numbersIn(path.join(dir, "handled.txt")), ...numbersIn(path.join(dir, "deferred.txt"))]);
  const agentTitle = (t = "") => providerNames(config).some((p) => t.toLowerCase().startsWith(`[${p}]`));
  return gh
    .openIssues()
    .filter((i) => !skip.has(i.number))
    .flatMap((i) => {
      if (names(i).includes("PendingPick")) return [`#${i.number} ${i.title}`];
      if (names(i).includes("Backlog") && (i.user?.type === "Bot" || agentTitle(i.title))) return [`#${i.number} (Backlog, ask the maintainer first) ${i.title}`];
      return [];
    });
}

export function prLabel(gh, pr, want) {
  if (want !== "none" && !PR_STATES.includes(want)) throw new Error(`Use one of ${PR_STATES.join(", ")} or none`);
  gh.setState(pr, STATES, want === "none" ? null : want);
  return names(gh.json("api", `repos/{owner}/{repo}/issues/${pr}`)).join(", ");
}
