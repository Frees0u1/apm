// `apm-flow work handback`: every check the CLI runs before it records anything (the engine's work step runs the agent
// check again and carries the request out: engine/work.mjs). The result is one plain object, which `--check --json` prints
// for the board: { ok, agent, refused, missing, state, actions, suggestions }.
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { missingArtifacts } from "../artifacts.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { readPrInputs } from "../prbody.mjs";
import { verdictFor } from "../verdict.mjs";
import { withBackend } from "./backends/factory.mjs";
import { checkExternal, suggestAgents } from "./handback.mjs";
import { defaultGit, findIssueWorktree, sameFolder } from "./worktrees.mjs";
import { requestWork } from "./work.mjs";


// Who may hand work back, and to whom: `caller` is { login, role, agentId } (the gh login, APM_ROLE, PASEO_AGENT_ID).
// Returns { agent } (the agent ID to bind, or null for none) or { reason }.
export function checkCaller(config, { login = null, role = null, agentId = null }, { agent = null, noAgent = false } = {}) {
  if (agent && noAgent) return { reason: "name --agent <id> or --no-agent, not both" };
  if (role) return { reason: `a session with role ${role} cannot hand work back; only a maintainer or their own session can` };
  const maintainer = Boolean(login) && (config.maintainers || []).includes(login);
  if (agentId) {
    if (noAgent) return { reason: "an agent session hands work back to itself: leave out --no-agent" };
    if (agent && agent !== agentId) return { reason: `an agent session can name only itself (${agentId}), not ${agent}` };
  } else if (!maintainer) {
    return { reason: `${login ?? "the signed-in user"} is not a maintainer (${(config.maintainers || []).join(", ") || "none listed"})` };
  }
  const named = agent ?? (agentId || null);
  if (!named && !noAgent) return { reason: "name the agent that continues with --agent <id>, or --no-agent" };
  // `maintainer: false` with an agent session: its gh login is not a maintainer's (the bot's), so handbackCheck also
  // requires the session to work in the issue's own worktree.
  return { agent: named, maintainer };
}

// The issue and PR a number names: { issue, pr } (pr is the open PR facts or null). A PR number resolves to its issue by
// the branch, else the one issue it closes.
const PR_FIELDS = "number state isDraft headRefName headRefOid labels(first:50){nodes{name}} closingIssuesReferences(first:10){totalCount nodes{number state repository{nameWithOwner} labels(first:50){nodes{name}}}}";
const TARGET_QUERY = `query($owner:String!,$name:String!,$n:Int!,$head:String!){repository(owner:$owner,name:$name){
  nameWithOwner
  issueOrPullRequest(number:$n){__typename ... on Issue{number state labels(first:50){nodes{name}}} ... on PullRequest{${PR_FIELDS}}}
  pullRequests(headRefName:$head,states:OPEN,first:1){nodes{${PR_FIELDS}}}}}`;
const names = (c) => (c?.nodes || []).map((l) => ({ name: l.name }));
const gqlPr = (p) => ({ number: p.number, state: p.state, isDraft: p.isDraft, headRefName: p.headRefName, headRefOid: p.headRefOid, labels: names(p.labels), closingIssuesReferences: (p.closingIssuesReferences?.nodes || []).map((c) => ({ number: c.number })) });

// The same answer as the REST reads below, from one GraphQL query: the number's issue or PR, and the open PR on the
// issue branch. null when GraphQL cannot answer (an error, a number that exists nowhere, a long closing list), so the
// REST path decides. Issue states are lowercase like REST's, PR states uppercase like `gh pr view`'s.
function queryTarget(gh, config, n) {
  if (typeof gh.graphql !== "function") return null;
  try {
    return gh.graphql(TARGET_QUERY, { n: Number(n), head: `${config.branchPrefix}${n}` }).repository;
  } catch (e) {
    ignore("the batched target read failed: REST reads the target", e);
    return null;
  }
}

// The issue number of a PR: its branch's, else the one issue it closes. Throws when it has neither.
function issueOfPr(config, n, pr) {
  const fromBranch = issueFromBranch(config.branchPrefix, pr?.headRefName ?? "");
  if (fromBranch) return fromBranch;
  const closes = pr?.closingIssuesReferences ?? [];
  if (closes.length === 1) return closes[0].number;
  throw new Error(`PR #${n} is not linked to an issue (its branch is not ${config.branchPrefix}<n> and it closes no single issue)`);
}

// The batched answer as { issue, pr }, or { issueNo, pr } when the PR's branch issue is not among the issues it closes
// (one REST read finishes it), or null when REST must decide.
function fromTarget(repo, config, n) {
  const node = repo?.issueOrPullRequest;
  const issueOf = (i) => ({ number: i.number, state: String(i.state).toLowerCase(), labels: names(i.labels) });
  if (node?.__typename === "Issue") {
    const open = repo.pullRequests?.nodes?.[0];
    return { issue: issueOf(node), pr: open ? gqlPr(open) : null };
  }
  const closing = node?.closingIssuesReferences;
  if (node?.__typename !== "PullRequest" || (closing?.totalCount ?? 0) > (closing?.nodes?.length ?? 0)) return null;
  const pr = gqlPr(node);
  const issueNo = issueOfPr(config, n, pr);
  // An issue of another repository with the same number is not this one: REST reads the local issue.
  const closed = (closing?.nodes || []).find((c) => c.number === issueNo && c.repository?.nameWithOwner === repo.nameWithOwner);
  return closed ? { issue: issueOf(closed), pr } : { issueNo, pr };
}

const target = (issue, pr) => ({ issue: { number: issue.number, state: issue.state, labels: labelNames(issue) }, pr: pr ? { ...pr, labels: labelNames(pr) } : null });

export function resolveTarget(gh, config, n) {
  const batched = fromTarget(queryTarget(gh, config, n), config, n);
  if (batched?.issue) return target(batched.issue, batched.pr);
  if (batched) {
    const issue = gh.json("api", `repos/{owner}/{repo}/issues/${batched.issueNo}`);
    if (!issue) throw new Error(`#${batched.issueNo} was not found`);
    return target({ ...issue, number: batched.issueNo }, batched.pr);
  }
  const item = gh.json("api", `repos/{owner}/{repo}/issues/${n}`);
  if (!item) throw new Error(`#${n} was not found`);
  const fields = "number,state,isDraft,headRefName,headRefOid,labels,closingIssuesReferences";
  let pr = null;
  let issueNo = n;
  if (item.pull_request) {
    pr = gh.json("pr", "view", String(n), "--json", fields);
    issueNo = issueOfPr(config, n, pr);
  } else {
    const [open] = gh.json("pr", "list", "--head", `${config.branchPrefix}${n}`, "--state", "open", "--json", fields, "--limit", "1") ?? [];
    pr = open ?? null;
  }
  const issue = issueNo === n && !item.pull_request ? item : gh.json("api", `repos/{owner}/{repo}/issues/${issueNo}`);
  if (!issue) throw new Error(`#${issueNo} was not found`);
  return target({ ...issue, number: issueNo }, pr);
}

// What the engine will do, from the facts (the same decisions as work.mjs `handback`).
function plan({ issue, pr }, verdict, agent) {
  const actions = [];
  if (agent) actions.push(`bind agent ${agent} as the implementer of #${issue.number} (a session APM did not create)`);
  if (pr && verdict === "fail") actions.push(`drop the verifier fail on PR #${pr.number}'s head and queue one verifier job for the same head`);
  if (pr && !pr.isDraft && !(issue.labels.includes("PendingReview") && pr.labels.includes("PendingReview"))) actions.push(`set PendingReview on #${issue.number} and PR #${pr.number}`);
  if (pr?.isDraft) actions.push(`PR #${pr.number} is a draft: no state change`);
  if ((!pr || pr.isDraft) && issue.labels.includes("Working")) actions.push(agent ? `send agent ${agent} a ${pr ? "revise" : "implement"} turn for #${issue.number}` : `a decision card asks the maintainer who takes #${issue.number} (no agent starts by itself)`);
  if (hasManualLabel({ labels: issue.labels }) || hasManualLabel(pr)) actions.push("remove Manual from the issue and its PR");
  return actions;
}

// The whole check. `engine`: { config, state, backends, launcher, git? } with the Paseo backend; `gh`: the read gh layer;
// `inputs`: { login, role, agentId } of the caller. `readInputs(prNumber)` (the PR body checks) can be replaced in tests.
export async function handbackCheck(engine, gh, { target, agent = null, noAgent = false, anyway = false, caller, readInputs = null }) {
  const { config } = engine;
  const out = { ok: false, agent: null, refused: [], missing: [], state: { problems: [] }, actions: [], suggestions: [] };
  const who = checkCaller(config, caller, { agent, noAgent });
  if (who.reason) {
    out.refused.push(who.reason);
    return out;
  }
  let facts;
  try {
    facts = resolveTarget(gh, config, target);
  } catch (e) {
    out.refused.push(firstLine(e));
    return out;
  }
  const { issue, pr } = facts;
  const problems = out.state.problems;
  if (issue.state !== "open") problems.push(`#${issue.number} is ${issue.state}`);
  if (pr?.state && pr.state !== "OPEN") problems.push(`PR #${pr.number} is ${pr.state.toLowerCase()}`);
  if (issue.labels.includes("Blocked")) problems.push(`#${issue.number} is Blocked: resolve or resume it first`);
  const head = pr?.headRefOid ?? null;
  const verdict = pr && head ? verdictFor(gh.issueItems(pr.number), head, config) : null;
  Object.assign(out.state, { issue: issue.number, pr: pr?.number ?? null, draft: Boolean(pr?.isDraft), head, verdict, labels: { issue: issue.labels, pr: pr?.labels ?? [] } });
  if (who.agent) {
    const checked = await checkExternal(engine, who.agent, issue.number);
    if (checked.reason) out.refused.push(checked.reason);
    else if (caller.agentId && !who.maintainer && !sameFolder(checked.view.handle?.cwd, findIssueWorktree(engine.git ?? defaultGit, config.root, config.branchPrefix, issue.number)?.path)) {
      out.refused.push(`agent ${who.agent} does not work in #${issue.number}'s worktree, and ${caller.login ?? "its gh login"} is not a maintainer: only the session of the issue's own worktree can hand it back`);
    } else out.agent = who.agent;
  }
  if (pr) {
    try {
      const { body, files, verification, checks } = (readInputs ?? ((n) => readPrInputs({ root: config.root, gh, sub: String(n), usage: "pr number", withEntries: true })))(pr.number);
      out.missing = missingArtifacts(verification, files, body, { checks });
    } catch (e) {
      out.refused.push(`could not read PR #${pr.number}'s body and files: ${firstLine(e)}`);
    }
  }
  out.suggestions = await suggestAgents(engine, issue.number);
  out.actions = plan(facts, verdict, out.agent);
  out.ok = !out.refused.length && !problems.length && (anyway || !out.missing.length);
  return out;
}

// The text for a person.
export function formatHandback(r, { issue = r.state.issue, check = false } = {}) {
  const lines = [];
  for (const x of r.refused) lines.push(`refused: ${x}`);
  for (const x of r.state.problems) lines.push(`state: ${x}`);
  for (const x of r.missing) lines.push(`missing: ${x}`);
  if (r.missing.length && !r.refused.length && !r.state.problems.length) lines.push("fix the PR body, or run again with --anyway");
  if (r.ok || check) {
    lines.push(`${r.ok ? (check ? "would hand" : "handing") : "would not hand"} #${issue} back${r.agent ? ` to agent ${r.agent}` : ""}; the engine will:`);
    for (const a of r.actions) lines.push(`  - ${a}`);
    if (!r.actions.length) lines.push("  - nothing else to change");
  }
  return lines.join("\n");
}

export const HANDBACK_USAGE = "work handback <issue|pr> [--agent <id> | --no-agent] [--anyway] [--check [--json]]";

// The command line, with bin/apm-flow.mjs helpers passed in: { target, flag, option, fail, ctx, dirOf, login, env,
// withBackend, makeEngine, print, errPrint }. Returns the exit code.
export async function handbackCli({ target: raw, flag, option, fail, ctx, dirOf, login, env, withBackend: openBackend = withBackend, makeEngine, print, errPrint }) {
  const target = String(raw ?? "").replace(/^#/, "");
  if (!/^\d+$/.test(target)) fail(HANDBACK_USAGE);
  const check = flag("--check");
  const asJson = flag("--json");
  const anyway = flag("--anyway");
  const noAgent = flag("--no-agent");
  const agent = option("--agent", null);
  if (asJson && !check) fail(`--json is only valid with --check\n${HANDBACK_USAGE}`);
  const { config, gh } = ctx();
  const dir = dirOf(config);
  const agentId = env.PASEO_AGENT_ID || null;
  const who = login();
  const r = await openBackend({}, async (backend) => {
    const engine = makeEngine(backend, config, gh, dir);
    return handbackCheck(engine, gh, { target: Number(target), agent, noAgent, anyway, caller: { login: who, role: env.APM_ROLE || null, agentId } });
  });
  if (check) {
    print(asJson ? JSON.stringify(r, null, 2) : formatHandback(r, { check: true }));
    return 0;
  }
  if (!r.ok) {
    errPrint(formatHandback(r, { issue: r.state.issue ?? target }));
    return 1;
  }
  requestWork(dir, { action: "handback", issue: r.state.issue, pr: r.state.pr, by: who ?? `agent:${agentId.slice(0, 8)}`, agent: r.agent, ...(anyway && r.missing.length ? { anyway: true } : {}) });
  print(`${formatHandback(r)}\nrecorded; the engine does this at its next tick`);
  return 0;
}
