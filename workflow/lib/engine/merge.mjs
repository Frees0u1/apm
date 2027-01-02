// The engine merge (docs/architecture-v3 section 8, spec: workflow/spec/merge.md). The engine process is the only
// merger: no agent runs `gh pr merge` or the merge API (Tier 0, rules.mjs). A PR merges when all of these hold on its
// current head, checked by the engine itself and never by a GitHub setting:
//   - a maintainer approved exactly that commit (an Approve review whose commit is the head and no later change request
//     on it, or the approve command posted after the engine first saw the head on a PR a maintainer opened): strict
//     approval, a new head needs a new approval; and the maintainer wrote nothing after that approval (feedback goes
//     to the implementer first);
//   - the verifier passed that head, or no verifier verdict exists for it (the maintainer approved anyway); a Fail or a
//     needs-user verdict on the head holds it;
//   - every check on the head is green (snapshot ciState); pending checks wait (so does a head without checks for a
//     grace period after the engine first saw it), red ones are the implementer's ci-fix;
//   - the head contains the default branch's current commit (freshness): a PR that is behind is not merged on CI that ran
//     before the default branch moved. The engine brings it up to date itself (GitHub's update-branch, a merge commit, never
//     a rebase) and waits for CI on the new head. The approval and the verdict carry over to that head only when it is
//     GitHub's own verified merge of the approved head with the default branch (confirmSyncs); any other head is approved anew;
//   - the issue's implementer has no turn running and no event waiting in its inbox.
// Then `gh pr merge <pr> --squash --match-head-commit <head>` with the App identity, and the cleanup: remote branch,
// issue closed and its state labels cleared, verifier memory collected, the implementer's agents and workspace archived,
// the binding removed, one `merged` event. A refused merge (a conflict, a branch GitHub wants up to date) goes to the
// issue's implementer as a sync-main event with GitHub's own words; a stand-alone PR goes to Blocked. A head that moved
// is not merged: it is verified and approved anew. A rate limit or a network error backs off.
//
//   merges.json  { v: 1, prs: { "<pr>": { pr, issue, head, branch, base, state, attempts, until, error, facts, at } } }
//   state: merging (intent written before `gh pr merge`), merged (cleanup under way), waiting (backing off after a
//   transient error), refused (GitHub refused this head; not tried again on it), syncing (the engine asked GitHub to merge
//   the default branch into `from`, the head it was approved at; carries that approval and verdict, and `syncedHead` once the
//   new head is confirmed as GitHub's clean merge)
import { firstLine, shortSha } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { labelNames, rawLabelNames } from "../../../shared/queue-order.mjs";
import { collectMemoryFile } from "../memory.mjs";
import { hasManualLabel, isMaintainer, isRejectText, isSignalItem, issueFromBranch, marker, STATES } from "../protocol.mjs";
import { signalOpts } from "../status.mjs";
import { verdictInfoFor } from "../verdict.mjs";
import { verifierOverrideOf } from "./verifier-loop.mjs";
import { runtimeGates } from "./admit.mjs";
import { deliveryFacts, priorityOf } from "./delivery-facts.mjs";
import { inboxFactsOf, postEvent, readBinding, refusalText, syncMainText, unbind } from "./implementers.mjs";
import { closesOpenIssue, refersTo } from "./link.mjs";

// What the gate reports when no verdict was needed or given. Never carried over a sync as a real verdict.
export const WAIVED_VERDICT = "approved without a verdict";
// What the gate reports for a head the verifier failed and the maintainer overrode (Approve anyway). A sync carries it over.
export const OVERRIDDEN_VERDICT = "failed, overridden by the maintainer";
import { closeFinishedTracker, epicOf } from "./trackers.mjs";
export { closeFinishedTracker, finishTracker, trackerSweep, TRACKER_DEPTH } from "./trackers.mjs";
import { ACTIVE_STATES, listRuns, ownsTarget, updateRun } from "./runs.mjs";
import { externalLive } from "./stop.mjs";
import { engineState } from "./state/index.mjs";
import { enqueue } from "./signals.mjs";
import { cleanMerged } from "./cleanup.mjs";
import { CHECKS_GRACE_MS, ciState, isRateLimitError, LOCAL_DAY_MS, readSnapshot } from "./snapshot.mjs";
import { addRecentMerged } from "./merge-queue.mjs";
import { clearStall, recordStall } from "./stalls.mjs";
import { askOpenOf, askSettledOf, openDecisions, requestDecision } from "./decisions.mjs";

// Transient failures in a row before the merge is recorded as a stall (it keeps backing off).
export const MERGE_ATTEMPTS = 5;
// Ticks a merge whose outcome GitHub does not show yet is looked at again before it counts as not merged.
export const MERGE_CHECKS = 3;
// How long an update-branch request is waited for before it is asked again.
export const SYNC_WAIT_MS = 10 * 60_000;
// Update-branch requests in a row that GitHub never acted on before the merge is recorded as a stall.
export const SYNC_ATTEMPTS = 3;
const BACKOFF_MAX_MS = 15 * 60_000;
const short = (sha) => shortSha(sha, 12);

export const readMerges = (state) => state.merges.get({ v: 1, prs: {} }).prs || {};
export const readMerge = (state, pr) => readMerges(state)[String(pr)] ?? null;
export const mergeStallKey = (pr) => `merge:${pr}`;
// A `retry` answer to a merge stall (stalled.mjs): the back-off starts over and the next tick may merge again.
export function retryMerge(state, pr, by, now = Date.now()) {
  editMerge(state, pr, (r) => (r ? { ...r, attempts: 0, until: null, requests: 0, freshFails: 0 } : null));
  return clearStall(state, mergeStallKey(pr), now, `retry by ${by}`);
}
// Edits one PR's record under the merges lock: fn(record | null) returns the next record, or null to remove it.
export function editMerge(state, pr, fn) {
  let next = null;
  state.merges.update((doc) => {
    const prs = { ...(doc?.prs || {}) };
    next = fn(prs[String(pr)] ? structuredClone(prs[String(pr)]) : null);
    if (next) prs[String(pr)] = next;
    else delete prs[String(pr)];
    return { v: 1, prs };
  });
  return next;
}

// The maintainer's approval of the PR's current head: { by, sha, at } or null. An Approve review counts on the commit it
// was given on; a later change request by a maintainer on the same commit takes it back. On a PR a maintainer opened
// (GitHub does not let them approve it), the approve command counts when posted after the engine first saw the head
// (headSeenAt, snapshot.mjs markHeadsSeen): a commit's date is when it was made, not when it was pushed, so a command
// posted while the maintainer still looked at the previous head never approves a head pushed after it.
export function approvalOf(pr, config) {
  const head = pr?.headRefOid;
  const maintainers = config?.maintainers ?? [];
  if (!head) return null;
  const byAt = (a, b) => String(a.at).localeCompare(String(b.at));
  const last = (pr.reviewItems || []).filter((r) => (r.approved || r.changes) && r.commit === head && isMaintainer(r.login, maintainers)).sort(byAt).at(-1);
  if (last) return last.approved ? { by: last.login, sha: head, at: last.at } : null;
  if (!isMaintainer(pr.author?.login, maintainers) || !pr.headSeenAt) return null;
  const command = (config.approveCommand || "/approve").toLowerCase();
  const said = (pr.comments || []).filter((c) => !c.bot && isMaintainer(c.login, maintainers) && String(c.body || "").trim().toLowerCase() === command && Date.parse(c.at) > Date.parse(pr.headSeenAt)).sort(byAt).at(-1);
  return said ? { by: said.login, sha: head, at: said.at } : null;
}

// The PR's issue (from its branch) in the snapshot, or null; and its number even when the issue is not open.
export const issueNumberOf = (pr, config) => (config?.branchPrefix ? issueFromBranch(config.branchPrefix, pr.headRefName) : null);

// The maintainer's words after their approval (a comment, a change request, `/reject`; on the PR or its issue), the
// newest first: they go to the implementer before anything merges.
function laterWords(approval, items, config) {
  const opts = signalOpts(config);
  const command = (config.approveCommand || "/approve").toLowerCase();
  const text = (i) => String(i.body || "").trim();
  return items
    .filter((i) => Date.parse(i.at) > Date.parse(approval.at) && isSignalItem(i, opts) && !i.approved && (i.changes || (text(i) && text(i).toLowerCase() !== command)))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

// Whether the engine merges this PR now: { ok: true, approval, verdict } | { ok: false, wait?: true, why }.
// items: the PR's comment items (the verifier reports); snap: for the issue and the default branch.
// sync: the merges.json record of a confirmed engine sync of this head (syncOf): it carries the approval and the verdict.
// override: the maintainer's Approve anyway on this head (verifierOverrideOf): { head, by, at } or null.
// askOpen: (pr, head) => boolean, whether an open verifier question on the PR names no head or this head (askOpenOf).
// askSettled: (run) => boolean, whether the ask card of a verifier report's run is no longer open (askSettledOf).
export function mergeGate(pr, { config, snap = null, items = pr?.comments || [], now = Date.now(), sync = null, override = null, askSettled = null, askOpen = null }) {
  // `code` is the stable hold code (HOLDS); it is not enumerable so the result's shape for existing callers is unchanged.
  const no = (code, why, wait = false) => Object.defineProperty({ ok: false, ...(wait ? { wait: true } : {}), why }, "code", { value: code });
  if (!pr?.headRefOid) return no("no-head", "no head");
  if (pr.isDraft) return no("draft", "draft");
  if (pr.isCrossRepository) return no("fork", "a fork's PR");
  if (snap?.defaultBranch && pr.baseRefName && pr.baseRefName !== snap.defaultBranch) return no("base", `targets ${pr.baseRefName}, not ${snap.defaultBranch}`);
  const n = issueNumberOf(pr, config);
  const issue = n ? (snap?.issues || []).find((i) => i.number === n) ?? null : null;
  if (labelNames(pr).includes("Blocked") || labelNames(issue).includes("Blocked")) return no("blocked", "Blocked");
  if (labelNames(pr).includes("Working") || labelNames(issue).includes("Working")) return no("working", "still Working");
  // The override counts for the exact head it was given on, and it is also the maintainer's approval of that head.
  const overridden = override && override.head === pr.headRefOid ? override : null;
  const approval = approvalOf(pr, config) ?? sync?.approval ?? (overridden ? { by: overridden.by, sha: pr.headRefOid, at: overridden.at } : null);
  if (!approval) return no("no-approval", `no maintainer approval of head ${short(pr.headRefOid)}`);
  // A stand-alone PR (its branch maps to no issue) has no implementer to answer a plain comment: only a change request
  // or `/reject` after the approval holds it.
  const said = laterWords(approval, [...items, ...(pr.reviewItems || []), ...(issue?.items || [])], config)
    .filter((i) => n || i.changes || isRejectText(i.body));
  if (said.length) return no("later-words", `${said[0].login} wrote after approving head ${short(pr.headRefOid)}: the implementer answers first`);
  // A sync carries a real verdict over, never a waiver: if Manual is removed meanwhile, the verdict is required again.
  const info = verdictInfoFor(items, pr.headRefOid, config);
  const verdict = info?.status ?? (sync?.verdict !== WAIVED_VERDICT ? sync?.verdict : null) ?? null;
  if (verdict === "fail" && !overridden) return no("verifier-fail", `the verifier failed head ${short(pr.headRefOid)}`);
  // The maintainer's answer queues a verifier run: until it reports, the PR waits for it and asks nobody.
  if (info?.status === "needs-user" && askSettled?.(info.run)) return no("verifier-running", "the verifier asked the maintainer and runs again on the answer", true);
  if (verdict === "needs-user") return no("verifier-needs-user", "the verifier asked the maintainer");
  // A legacy question without a head names no head, but its card is still open: the maintainer has not answered yet.
  if (!info && askOpen?.(pr.number, pr.headRefOid)) return no("verifier-needs-user", "the verifier asked the maintainer");
  // A PR linked only by a closing reference (link.mjs) never merges on an approval alone: it needs a verdict on its head,
  // unless it is Manual or closes only Manual issues (no verifier runs for those; a fail above still holds).
  if (!verdict && snap && closesOpenIssue(pr, snap, config)) return no("no-verdict", `no verifier verdict on head ${short(pr.headRefOid)} yet (outside APM, closes an open issue)`, true);
  const ci = ciState(pr);
  if (ci === "red") return no("checks-red", `checks failed on head ${short(pr.headRefOid)}`);
  if (ci === "pending") return no("checks-pending", "checks pending", true);
  // No checks yet: CI may not have registered its runs on a head just pushed. Only a head the engine has seen without
  // any for CHECKS_GRACE_MS merges without checks (a repository without CI).
  if (ci === "none" && !(now - Date.parse(pr.headSeenAt ?? "") >= CHECKS_GRACE_MS)) return no("no-checks", `no checks yet on head ${short(pr.headRefOid)}`, true);
  return { ok: true, approval, verdict: verdict === "fail" ? OVERRIDDEN_VERDICT : verdict ?? WAIVED_VERDICT };
}

// The record of the engine's confirmed sync of this PR's current head, or null.
// The pin outlives the record's state (a back-off or a refusal on the synced head keeps its carried approval).
export const syncOf = (rec, pr) => (rec?.approval && rec.syncedHead && rec.syncedHead === pr?.headRefOid ? rec : null);

// A test "did the engine merge this PR in the last MERGED_LOOKBACK_MS?" (a `merged` or `merge.done` event). A merged PR
// never reopens, so one event is final. The tick's snapshot can predate the merge and still list the PR open, and finish()
// has deleted the merge record by then. The event log is read at most once per checker, on its first call that needs it:
// make one checker per pendingReviewJobs or fill call. Without engine state (the panel passes only records) it is false.
const MERGED_LOOKBACK_MS = 60 * 60_000;
export function mergedChecker(state, now = Date.now()) {
  let merged = null;
  return (pr) => {
    if (!state?.events || !pr) return false;
    merged ??= new Set(state.events.since(now - MERGED_LOOKBACK_MS, ["merged", "merge.done"]).map((e) => e.pr));
    return merged.has(pr);
  };
}

// How many commits the default branch has that the head lacks (GitHub's compare). An answer without a number throws:
// nothing merges on a head whose freshness is unknown.
export function behindBy(gh, base, head) {
  const n = gh.json("api", `repos/{owner}/{repo}/compare/${base}...${head}`)?.behind_by;
  if (!Number.isFinite(n)) throw new Error("GitHub's compare answered no behind_by");
  return n;
}

// Whether `sha` is GitHub's own verified merge of the approved head (`rec.from`) with a commit of the default branch: two
// parents, the first the approved head, the second on the default branch, committed by GitHub (web-flow) and verified.
// Anything an agent or a person pushed fails this and needs a new approval.
export function isSyncCommit(gh, rec, sha) {
  const c = gh.json("api", `repos/{owner}/{repo}/commits/${sha}`);
  const parents = (c?.parents || []).map((p) => p.sha);
  if (parents.length !== 2 || parents[0] !== rec.from) return false;
  if (c.committer?.login !== "web-flow" || c.commit?.verification?.verified !== true) return false;
  const rel = gh.json("api", `repos/{owner}/{repo}/compare/${rec.base}...${parents[1]}`);
  return ["behind", "identical"].includes(rel?.status);
}

// The gh layer that merges (the App identity), resolved once per call.
export async function mergerOf(engine) {
  const g = typeof engine.mergeGh === "function" ? await engine.mergeGh() : engine.mergeGh;
  if (!g) throw new Error("no GitHub identity to merge with");
  return g;
}

// The diff facts of a `gh pr view` read: `commits` (gh lists them), `additions` and `deletions`. A value gh does not
// carry stays out, so a legacy record keeps its shape.
const COMMITS_LISTED_MAX = 100;
const count = (n) => (Number.isInteger(n) && n >= 0 ? n : null);
function diffFactsOf(p) {
  const out = { commits: count(Array.isArray(p.commits) ? p.commits.length : p.commits), additions: count(p.additions), deletions: count(p.deletions) };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null));
}

// The optional facts of the Recently merged row for the `merged` event and the record. The rework count never blocks the merge.
function rowFactsOf(engine, { pr, issue, facts, shown }) {
  const row = { ...diffFactsOf(facts), ...(shown?.priority ? { priority: shown.priority } : {}), ...(shown?.epic ? { epic: true } : {}) };
  let rework = 0;
  try {
    rework = reworkOf(engine.state, { pr, issue });
  } catch (e) {
    ignore("the rework count never blocks the merge event: without it the row shows no rework mark", e);
  }
  return rework > 0 ? { ...row, rework } : row;
}

// The rounds of rework a PR had: the settled implementer runs of the PR in a rework phase. A run with no PR yet (it
// has only the issue) counts for the issue. A stage PR leaves its issue open, so a run that names another PR of that
// issue is no round of this one. A crashed, lost or cancelled run, and a run with no report, is no round.
const REWORK_PHASES = ["revise", "review-fix", "ci-fix", "sync-main"];
const SETTLED = ["reported", "published", "recorded"];
const ofThisPr = (r, pr, issue) => (r.ref?.pr != null ? r.ref.pr === pr : issue != null && r.ref?.issue === issue);
function reworkOf(state, { pr, issue }) {
  // `indexed()` would miss a settled and routed run (that is the usual one), so the read is by time, over every retained run.
  return state.runs.list({ since: null, role: "implementer" }).filter((r) => REWORK_PHASES.includes(r.phase) && SETTLED.includes(r.state) && ofThisPr(r, pr, issue)).length;
}

// The facts of a merged PR from gh: { merged, sha, base, files, mergedAt } (merged false while it is open or closed
// unmerged; mergedAt is GitHub's merge time, null when the read does not carry it).
// `gh pr view --json files` stops at 100 files; a larger PR's files come from the paginated REST list.
export function ghMergedFacts(gh) {
  return (pr) => {
    const p = gh.json("pr", "view", String(pr), "--json", "state,title,body,mergeCommit,baseRefName,files,changedFiles,mergedAt,closingIssuesReferences,labels,commits,additions,deletions");
    let files = (p.files || []).map((f) => f.path);
    if (p.state === "MERGED" && p.changedFiles > files.length) {
      const pages = gh.json("api", `repos/{owner}/{repo}/pulls/${pr}/files?per_page=100`, "--paginate", "--slurp") || [];
      files = pages.flat().map((f) => f.filename);
    }
    // `gh pr view --json commits` lists at most 100 commits: with 100 listed, GitHub's own count is the fact.
    if (Array.isArray(p.commits) && p.commits.length >= COMMITS_LISTED_MAX) {
      try {
        p.commits = count(gh.json("api", `repos/{owner}/{repo}/pulls/${pr}`)?.commits) ?? p.commits;
      } catch (e) {
        ignore("a failed count read keeps the 100 listed commits", e);
      }
    }
    return { merged: p.state === "MERGED", sha: p.mergeCommit?.oid ?? null, title: p.title ?? null, body: p.body ?? null, closes: (p.closingIssuesReferences || []).map((c) => c.number), base: p.baseRefName ?? null, files, mergedAt: p.mergedAt ?? null, ...(Array.isArray(p.labels) ? { labels: rawLabelNames(p) } : {}), ...diffFactsOf(p) };
  };
}
const factsOf = async (engine, gh, pr) => (engine.mergedFacts ? engine.mergedFacts(pr) : ghMergedFacts(gh)(pr));

// How a failed `gh pr merge` is handled: "transient" (rate limit, network, an HTTP 5xx status: back off; a bare number
// such as a PR's is never read as a status), "moved" (the head is no longer
// the approved one: nothing to do, the new head is verified and approved anew) or "refused" (GitHub refused this head).
export function mergeFailure(error) {
  const text = String(error?.stderr || error?.message || error || "");
  if (isRateLimitError(error) || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|timed? ?out|connection (?:reset|refused)|could not resolve|HTTP 5\d\d|status(?: code)?:? 5\d\d|Bad Gateway|Service Unavailable|Gateway Time-?out/i.test(text)) return "transient";
  if (/head branch was modified|match-head-commit|expected head|head (?:sha|commit) (?:does not|didn't) match/i.test(text)) return "moved";
  return "refused";
}

// A v1 short agent id is trusted only from this length (v1 recorded 8 hex characters); anything shorter matches too much.
const V1_ID_MIN = 8;

// The archives of a merged or closed issue: the agents of its (or its PR's) runs that are no longer live (a live run is
// left alone: the engine reconciles it as usual), then the issue's workspace once none of its runs is live. Returns the
// archived run ids; one failing archive does not stop the others.
// For an issue, the agents are found twice: by the Paseo labels apm.repo and apm.issue (any role, any status, whatever the
// run records say), and by the run records. A running or initializing agent found by label is cancelled before it is
// archived. The label search runs only when `found` is given (the cleanup of a finished issue), never for a caller that
// retires a binding while the issue may stay open, and it skips a run that owns work even before it recorded its agent.
// `found` is filled for the caller: { cwds, runs: apm.run labels, failed: agent ids that could not
// be archived, listFailed }.
export async function archiveAgents(engine, { issue = null, pr = null, found = null, externals = [] }) {
  const out = [];
  const spaces = new Map();
  const live = new Set();
  const runs = listRuns(engineState(engine));
  // The backend's agents (archived ones included) for the gone-agent check, listed once per call and backend: the
  // repository's own (labelled apm.repo) for a full id, every agent only for a v1 short id, which has no labels. Returns the
  // agents named by `id` (a prefix for v1), or null when the list is unavailable (unknown, never "gone").
  const lists = new Map();
  const listed = async (backend, all, id) => {
    if (typeof backend.list !== "function") return null;
    const key = `${all}`;
    if (!lists.has(key) || lists.get(key).backend !== backend) {
      lists.set(key, { backend, views: Promise.resolve().then(() => backend.list(all || !engine.repo ? {} : { labels: { "apm.repo": engine.repo } })).catch((e) => {
        ignore("a list that failed leaves the agent a leftover", e);
        return null;
      }) });
    }
    const views = await lists.get(key).views;
    return views && views.filter((v) => (all ? String(v.handle?.agentId ?? "").startsWith(id) : v.handle?.agentId === id));
  };
  const ownedAgents = new Set(runs.filter(ownsTarget).map((run) => run.backend?.agentId).filter(Boolean));
  const archivedAgents = new Set();
  if (found) Object.assign(found, { cwds: new Set(), runs: new Set(), failed: [], listFailed: false, kept: [] });
  // A session APM did not create (handle.external) is never archived. While it is live its workspace and worktree stay
  // (found.kept names it); once the backend says it is archived or gone they are cleaned. A status that cannot answer
  // counts as live.
  const externalIds = new Set(runs.filter((r) => r.backend?.external === true && r.backend.agentId).map((r) => r.backend.agentId));
  const bound = issue ? readBinding(engine.state, issue)?.agent : null;
  if (bound?.external === true && bound.agentId) externalIds.add(bound.agentId);
  for (const h of externals) externalIds.add(h.agentId);
  // The label search belongs to the cleanup of a finished issue (it passes `found`): the other callers retire a binding
  // while the issue may stay open.
  const ownedRuns = new Set(runs.filter(ownsTarget).map((run) => run.run));
  if (issue && engine.repo && found) {
    for (const backend of Object.values(engine.backends ?? {})) {
      if (typeof backend?.list !== "function") continue;
      let views;
      try {
        views = await backend.list({ labels: { "apm.repo": engine.repo, "apm.issue": String(issue) } });
      } catch (e) {
        ignore("a label search that failed is tried again by the next cleanup", e);
        found.listFailed = true;
        continue;
      }
      for (const v of views) {
        const id = v.handle?.agentId;
        if (!id) continue;
        // A run that owns work may not have recorded its agent's handle yet: its label names it. Its paths are not the
        // issue's to clean.
        if (ownedAgents.has(id) || ownedRuns.has(v.labels?.["apm.run"])) {
          if (v.handle.workspaceId) live.add(v.handle.workspaceId);
          continue;
        }
        if (externalIds.has(id)) continue; // the run records decide, in the loop below
        if (v.handle.cwd) found.cwds.add(v.handle.cwd);
        if (v.labels?.["apm.run"]) found.runs.add(v.labels["apm.run"]);
        if (v.archived) {
          if (v.handle.workspaceId) spaces.set(v.handle.workspaceId, backend);
          continue;
        }
        try {
          if ((v.status === "running" || v.status === "initializing") && typeof backend.cancel === "function") await backend.cancel(v.handle);
          await backend.archive(v.handle);
          archivedAgents.add(id);
          if (v.handle.workspaceId) spaces.set(v.handle.workspaceId, backend);
          if (!runs.some((r) => r.run === v.labels?.["apm.run"])) out.push(v.labels?.["apm.run"] ?? id);
        } catch (e) {
          ignore("an agent that cannot be archived is left for the maintainer; never stops the cleanup", e);
          found.failed.push(id);
        }
      }
    }
  }
  for (const r of runs) {
    const mine = (issue && r.ref?.issue === issue) || (pr && r.ref?.pr === pr);
    if (!mine) continue;
    if (ownsTarget(r)) {
      if (r.backend?.workspaceId) live.add(r.backend.workspaceId);
      continue;
    }
    // A run imported from v1 (`apm-flow migrate`) was a Paseo agent, recorded by its short id.
    const v1 = r.backend?.kind === "v1";
    const backend = engine.backends?.[v1 ? "paseo" : r.backend?.kind];
    if (!backend) continue;
    // A run archived earlier (planner, verifier and reviewer runs are archived when they report) still names a workspace.
    if (r.archived && r.backend?.workspaceId && !ownedAgents.has(r.backend.agentId)) spaces.set(r.backend.workspaceId, backend);
    if (r.archived || !r.backend?.agentId || ownedAgents.has(r.backend.agentId)) continue;
    const mark = (note) => {
      archivedAgents.add(r.backend.agentId);
      updateRun(engineState(engine), r.run, { archived: new Date(engine.now()).toISOString(), ...(note ? { archiveNote: note } : {}) }, engine.now());
      out.push(r.run);
      if (r.backend.workspaceId) spaces.set(r.backend.workspaceId, backend);
    };
    if (r.backend.external === true) {
      if (await externalLive(backend, r.backend)) {
        if (r.backend.workspaceId) live.add(r.backend.workspaceId);
        if (found && !found.kept.some((k) => k.agentId === r.backend.agentId)) found.kept.push({ kind: r.backend.kind, agentId: r.backend.agentId, workspaceId: r.backend.workspaceId ?? null, cwd: r.backend.cwd ?? null });
      } else if (!archivedAgents.has(r.backend.agentId)) {
        mark("the external session is archived or gone");
      }
      continue;
    }
    try {
      if (v1) {
        // A short id cannot be archived directly. Only a full-list scan decides: no agent has the id as a prefix (gone), or
        // every match is archived, or exactly one match is long-id, not owned by a run and not running: that one is archived.
        // Anything else (several matches, a live or owned one, a too-short id) stays a leftover.
        const hits = await listed(backend, true, r.backend.agentId);
        if (!hits) continue;
        const [one] = hits;
        const safe = hits.length === 1 && r.backend.agentId.length >= V1_ID_MIN && !one.archived &&
          one.status !== "running" && one.status !== "initializing" && ![...ownedAgents].some((id) => id.startsWith(r.backend.agentId));
        if (hits.every((v) => v.archived) || safe) {
          if (safe) await backend.archive(one.handle);
          mark(safe ? null : "the backend has no such agent");
        }
        continue;
      }
      if (!archivedAgents.has(r.backend.agentId)) await backend.archive(r.backend);
      mark();
    } catch (e) {
      // Only a definite "no such agent" counts as archived; a failing list or an agent that still exists stays a leftover.
      const hits = v1 ? null : await listed(backend, false, r.backend.agentId);
      if (hits?.every((x) => x.archived)) mark("the backend has no such agent");
      else ignore("an agent that cannot be archived is left for the maintainer; never stops the cleanup", e);
    }
  }
  // External sessions the cleanup remembered (their runs may be pruned by now): live ones stay kept, the rest are cleaned.
  for (const h of externals) {
    if (!h.agentId || archivedAgents.has(h.agentId) || found?.kept.some((k) => k.agentId === h.agentId)) continue;
    const backend = engine.backends?.[h.kind];
    if (!backend || await externalLive(backend, h)) {
      if (h.workspaceId) live.add(h.workspaceId);
      found?.kept.push(h);
    } else if (h.workspaceId) spaces.set(h.workspaceId, backend);
  }
  for (const [id, backend] of spaces) {
    if (live.has(id) || typeof backend.archiveWorkspace !== "function") continue;
    try {
      await backend.archiveWorkspace(id);
    } catch (e) {
      ignore("a workspace that cannot be archived only stays listed", e);
    }
  }
  return out;
}

// Retires an issue's implementer binding: its agents and workspace archived (the bound session too, when no run
// archived it), the binding removed. Without the backend of the bound session (`apm-flow merge` without --paseo) the
// binding stays: the engine host's closed-work sweep retires it once the issue is closed, so nothing is left running
// with no record of it. Returns { archived: run ids, retired }.
export async function retireBinding(engine, issue, pr, why) {
  const b = readBinding(engine.state, issue);
  const backend = engine.backends?.[b?.agent?.kind];
  if (b?.agent?.agentId && !backend) return { archived: [], retired: false };
  const archived = await archiveAgents(engine, { issue, pr: pr ?? b?.pr ?? null });
  if (backend && b?.agent?.agentId && !archived.length && b.agent.external !== true) {
    try {
      await backend.archive(b.agent);
    } catch (e) {
      ignore("the bound agent cannot be archived: the binding is retired anyway", e);
    }
  }
  if (b) unbind(engine.state, issue, engine.now(), why);
  return { archived, retired: Boolean(b) };
}

// One `merged` event { repo, pr, issue, base, sha, files, mergedAt } and its signal, once per PR and merged commit:
// the only hook for anything that follows a merge (a deploy); nothing in the kit consumes it. `mergedAt` is GitHub's
// merge time when the facts carry it, else null; the line fold uses it for the Ship item and keeps the event time for
// legacy readers.
// `delivery` ({ origin, size, domain } from deliveryFacts) adds those fields; a value that is "unknown" is left out.
// `shown` ({ priority, epic }) and the diff facts of `facts` (commits, additions, deletions), with `rework`, are the
// optional facts of the Recently merged row: a fact that is absent stays out of the event and the record.
export function recordMerged(engine, { pr, issue, facts, delivery = null, shown = null }) {
  const now = engine.now();
  if (engine.state.events.read({ kind: "merged" }).some((e) => e.pr === pr && e.sha === facts.sha)) return false;
  const known = Object.fromEntries(Object.entries(delivery ?? {}).filter(([k, v]) => ["origin", "size", "domain"].includes(k) && typeof v === "string" && v !== "unknown"));
  const row = rowFactsOf(engine, { pr, issue, facts, shown });
  engine.state.events.append({ kind: "merged", repo: engine.repo ?? null, pr, issue, title: facts.title ?? null, base: facts.base, sha: facts.sha, files: facts.files || [], mergedAt: facts.mergedAt ?? null, ...known, ...row }, now);
  const mqDoc = engine.state.doc("merge-queue");
  const mq = mqDoc.get(null);
  if (mq) {
    const cutoff = now - LOCAL_DAY_MS;
    const dayMerged = (Array.isArray(mq.dayMerged) ? mq.dayMerged : []).filter((t) => Number.isFinite(t) && t >= cutoff);
    dayMerged.push(now);
    const entry = { pr, issue: issue ?? null, title: facts.title ?? null, sha: facts.sha ?? null, at: new Date(now).toISOString(), ...row };
    mqDoc.set({ ...mq, dayMerged, recentMerged: addRecentMerged(mq.recentMerged, entry, now) });
  }
  enqueue(engine.state, { key: `merged:pr-${pr}`, kind: "merged", text: `PR #${pr}${issue ? ` (#${issue})` : ""} merged into ${facts.base} at ${short(facts.sha)}`, ref: { issue, pr } }, now);
  return true;
}

export const collectMemory = (engine, items) => collectMemoryFile(engine.config, items);

// The cleanup after GitHub merged the PR; every step is tried once, a failure is a leftover named in the event and the
// signal, never a reason to undo or retry the merge.
async function cleanUp(engine, gh, rec, facts) {
  const leftovers = [];
  const step = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      leftovers.push(`${what}: ${firstLine(e)}`);
    }
  };
  if (rec.branch && !rec.crossRepository) {
    await step(`delete branch ${rec.branch}`, () => {
      try {
        gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${rec.branch}`);
      } catch (e) {
        if (!/Reference does not exist|Not Found|HTTP 404|HTTP 422/i.test(firstLine(e))) throw e;
      }
    });
  }
  let issue = null;
  // The PR's labels from the facts just read: only on the first pass, since a retry's saved facts predate our own
  // label writes (a label already removed would fail its DELETE).
  const prLabels = !rec.facts && Array.isArray(facts.labels) ? { have: facts.labels } : {};
  // A merge of a stage: the PR refers to the issue (`Refs #n`) and does not close it, so the issue stays open and a
  // planner plans what is left (the same `apm:stage-accepted` record a stage card writes).
  // A closing keyword in the body counts too, so a lagging GitHub read of the closing references never keeps a finished issue open.
  // Facts saved before `closes` existed (a merged record resumed after an upgrade) have no list: they close, as before.
  const closing = rec.issue && ((facts.closes || []).includes(rec.issue) || new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#${rec.issue}\\b`, "i").test(facts.body ?? ""));
  const stage = Boolean(rec.issue) && Array.isArray(facts.closes) && !closing && refersTo(facts.body, rec.issue, { title: facts.title ?? "" });
  let staged = false;
  if (rec.issue) {
    await step(`close issue #${rec.issue}`, () => {
      const i = gh.json("api", `repos/{owner}/{repo}/issues/${rec.issue}`);
      issue = i ?? null;
      // Only an open issue waits for the next stage; a closed one takes the close path below (label cleared, tracker checked).
      if (stage && i?.state === "open") {
        const posted = gh.issueItems(rec.issue).some((c) => (c.body || "").includes(`Merged stage PR #${rec.pr} `) && /<!--\s*apm:stage-accepted\s*-->/.test(c.body || ""));
        if (!posted) gh.comment(rec.issue, `${marker("stage-accepted")}\nMerged stage PR #${rec.pr} at ${facts.sha ?? "(unknown)"} by the APM engine. It refers to #${rec.issue} without closing it: a planner plans the work that is left.`);
        gh.setState(rec.issue, STATES, "Ready", { have: rawLabelNames(i) }); // lifecycle: merge-stage
        staged = true;
        return;
      }
      if (i?.state === "open") {
        gh.comment(rec.issue, `${marker("done")}\nMerged in PR #${rec.pr} at ${facts.sha ?? "(unknown)"} by the APM engine.`);
        gh.gh("issue", "close", String(rec.issue));
      }
      // `i` was read in this step: closing the issue changes no label, so its labels are what setState needs. A missing
      // issue has none to pass, and setState reads for itself.
      gh.setState(rec.issue, STATES, null, i ? { have: rawLabelNames(i) } : {}); // lifecycle: merge-close
    });
    if (!staged) await step(`close the tracker of #${rec.issue}`, () => closeFinishedTracker(gh, rec.issue));
  }
  await step(`clear the state of PR #${rec.pr}`, () => gh.setState(rec.pr, STATES, null, prLabels)); // lifecycle: merge-close-pr
  let memory = null;
  await step("collect verifier memory", () => {
    memory = collectMemory(engine, gh.issueItems(rec.pr));
    if (memory.warning) leftovers.push(memory.warning);
  });
  let archived = [];
  let retired = false;
  await step("archive agents", async () => {
    if (!rec.issue) return void (archived = await archiveAgents(engine, { pr: rec.pr }));
    const r = await retireBinding(engine, rec.issue, rec.pr, `PR #${rec.pr} merged`);
    archived = r.archived;
    retired = r.retired;
    if (!r.retired && readBinding(engine.state, rec.issue)) leftovers.push(`the implementer of #${rec.issue} is left for the engine host to archive (no agent backend here)`);
  });
  // The rest of the issue's cleanup, in the same pass: its worktree and local branches (cleanup.mjs). What it cannot
  // remove is a leftover here and a board signal there; the issue is not clean until it is resolved.
  let cleaned = null;
  await step("clean up the issue", async () => {
    const r = await cleanMerged(engine, rec.issue, { head: rec.head, binding: retired, manual: hasManualLabel(issue) });
    cleaned = r.done;
    for (const l of r.left) leftovers.push(`${l.what}: ${l.why}`);
  });
  return { leftovers, memory, archived, cleaned, issue };
}

// Finishes a merge GitHub reports done (or may: the outcome of `merging` is checked): the cleanup, the event, the
// record removed. Returns the outcome.
async function finish(engine, gh, rec) {
  const now = engine.now();
  let facts = rec.facts ?? null;
  if (!facts) {
    facts = await factsOf(engine, gh, rec.pr);
    if (!facts?.merged) {
      // GitHub may not show the merge yet (API lag); after MERGE_CHECKS looks, the intent is dropped and the gate
      // decides again.
      const checks = (rec.checks ?? 0) + 1;
      if (checks < MERGE_CHECKS) {
        editMerge(engine.state, rec.pr, (r) => (r ? { ...r, checks } : null));
        return { pr: rec.pr, state: "checking" };
      }
      editMerge(engine.state, rec.pr, () => null);
      engine.state.events.append({ kind: "merge.unknown", pr: rec.pr, issue: rec.issue ?? null, head: rec.head }, now);
      return { pr: rec.pr, state: "not-merged" };
    }
    editMerge(engine.state, rec.pr, (r) => ({ ...(r ?? rec), state: "merged", facts }));
  }
  const { leftovers, memory, archived, cleaned, issue } = await cleanUp(engine, gh, rec, facts);
  let delivery = null;
  try {
    delivery = deliveryFacts(issue, engine.config);
  } catch (e) {
    ignore("the delivery facts never block the merge event: without them the fields stay out and Eva reads unknown", e);
  }
  // The row tags never block the merge event. A failed parent read loses the Epic tag only, not the priority.
  const shown = { priority: priorityOf(issue, engine.config), epic: false };
  try {
    shown.epic = issue ? epicOf(gh, issue) : false;
  } catch (e) {
    ignore("a failed tracker read leaves the Epic tag out", e);
  }
  recordMerged(engine, { pr: rec.pr, issue: rec.issue ?? null, facts, delivery, shown });
  engine.state.events.append({ kind: "merge.done", pr: rec.pr, issue: rec.issue ?? null, head: rec.head ?? null, sha: facts.sha, leftovers, memory, archived, cleaned: Boolean(cleaned) }, now);
  if (leftovers.length) enqueue(engine.dir, { key: `merge:pr-${rec.pr}:leftovers`, kind: "engine", text: `PR #${rec.pr} merged; cleanup left: ${leftovers.join("; ")}`, ref: { issue: rec.issue ?? null, pr: rec.pr } }, now);
  editMerge(engine.state, rec.pr, () => null);
  return { pr: rec.pr, issue: rec.issue ?? null, state: "merged", sha: facts.sha, leftovers, archived };
}

// A failed `gh pr merge`, by mergeFailure(): backs off, drops the intent, or routes GitHub's refusal (raw text) to the
// issue's implementer as a sync-main event about this head; a stand-alone PR goes to Blocked for the maintainer.
async function failed(engine, gh, rec, error) {
  const now = engine.now();
  const raw = String(error?.stderr || error?.message || error).trim();
  const kind = mergeFailure(error);
  engine.state.events.append({ kind: "merge.failed", pr: rec.pr, issue: rec.issue ?? null, head: rec.head, failure: kind, error: firstLine(raw) }, now);
  if (kind === "moved") {
    editMerge(engine.state, rec.pr, () => null);
    return { pr: rec.pr, state: "moved", error: firstLine(raw) };
  }
  if (kind === "transient") {
    const attempts = (rec.attempts ?? 0) + 1;
    const until = new Date(now + Math.min(BACKOFF_MAX_MS, 60_000 * 2 ** (attempts - 1))).toISOString();
    editMerge(engine.state, rec.pr, (r) => ({ ...r, ...rec, state: "waiting", attempts, until, error: firstLine(raw) }));
    if (attempts === MERGE_ATTEMPTS) recordStall(engine.state, { key: mergeStallKey(rec.pr), kind: "merge", issue: rec.issue ?? null, pr: rec.pr, reason: `the merge of PR #${rec.pr} failed ${attempts} times in a row: ${firstLine(raw)}` }, now);
    return { pr: rec.pr, state: "waiting", attempts, until, error: firstLine(raw) };
  }
  if (rec.issue) {
    const b = readBinding(engine.state, rec.issue);
    const ask = openImplementerAsk(engine, rec.issue);
    if (ask || b?.wait || b?.paused) {
      editMerge(engine.state, rec.pr, () => null);
      return { pr: rec.pr, issue: rec.issue, state: "refused", routed: null, held: ask ? `ask:${ask.id}` : b?.wait ? "wait" : "paused", error: firstLine(raw) };
    }
    editMerge(engine.state, rec.pr, (r) => ({ ...r, ...rec, state: "refused", error: raw, at: new Date(now).toISOString() }));
    postEvent(engine.state, rec.issue, {
      key: `sync-main:${rec.head}`, kind: "sync-main", head: rec.head, source: "engine", pr: rec.pr, reason: "merge-refused",
      text: syncMainText(`The engine could not merge PR #${rec.pr} at head ${short(rec.head)}. GitHub said:\n\n${raw}`, rec.base),
    }, now);
    return { pr: rec.pr, issue: rec.issue, state: "refused", routed: "sync-main", error: firstLine(raw) };
  }
  editMerge(engine.state, rec.pr, (r) => ({ ...r, ...rec, state: "refused", error: raw, at: new Date(now).toISOString() }));
  try {
    gh.setState(rec.pr, STATES, "Blocked"); // lifecycle: merge-refused-pr
    gh.comment(rec.pr, `${marker("blocked")}\n<!-- apm:engine-blocked -->\n**Reason**\n\nThe APM engine could not merge this PR at ${short(rec.head)}. GitHub said:\n\n${raw}\n\nThis PR is outside APM (its branch maps to no issue): it has no implementer, so nobody updates it for you.\n\n**Needed**\n\nUpdate the branch yourself (merge the default branch in) or close the PR, then approve the new head (or run \`apm-flow merge ${rec.pr}\`).\n`);
  } catch (e) {
    ignore("the Blocked label or comment failed: the signal below still tells the maintainer", e);
  }
  try {
    const errLine = firstLine(raw);
    requestDecision(engineState(engine), {
      kind: "ask", key: `ask:merge:pr-${rec.pr}@${short(rec.head)}`, target: `pr-${rec.pr}`, ref: { issue: null, pr: rec.pr }, maintainerOnly: true,
      question: `GitHub refused the merge of PR #${rec.pr} (outside APM, so nobody updates it): ${errLine}`,
      questionMsg: { key: "kit.decision.merge.question", vars: { pr: rec.pr, error: errLine } },
      options: [
        { id: "retry", label: "Retry", labelMsg: { key: "kit.decision.option.retry.label" }, effect: "the refusal is forgotten and the engine tries the merge again (after you updated the branch)", effectMsg: { key: "kit.decision.merge.retry.effect" } },
        { id: "reply", label: "Reply", labelMsg: { key: "kit.decision.option.reply.label" }, needsNote: true, effect: "your note is posted on the PR, the Blocked label is lifted and the engine tries the merge again", effectMsg: { key: "kit.decision.merge.reply.effect" } },
        { id: "drop", label: "Close the PR", labelMsg: { key: "kit.decision.outside.drop.label" }, effect: "the PR is closed and its branch kept", effectMsg: { key: "kit.decision.merge.drop.effect" } },
      ],
      context: { role: "merge", pr: rec.pr, issue: null, head: rec.head, engineBlocked: true },
    }, now);
  } catch (e) {
    ignore("the decision card failed: the signal below still tells the maintainer", e);
  }
  enqueue(engineState(engine), { key: `merge:pr-${rec.pr}:refused@${short(rec.head)}`, kind: "engine", text: `PR #${rec.pr} could not be merged and is Blocked: ${firstLine(raw)}`, ref: { issue: null, pr: rec.pr } }, now);
  return { pr: rec.pr, state: "refused", routed: "blocked", error: firstLine(raw) };
}

// Asks GitHub to merge the default branch into the PR's branch (update-branch pinned to the approved head) and records
// the intent with the approval and verdict the new head inherits if it proves to be GitHub's clean merge. A refusal (a
// conflict) takes the merge's own route (failed): sync-main for the implementer, Blocked for a stand-alone PR.
// `old` is the PR's record: a head that is itself a confirmed sync keeps its pin while the next sync is awaited, and the
// requests GitHub never acted on are counted (SYNC_ATTEMPTS of them in a row is a stall).
async function syncBranch(engine, gh, pr, gate, behind, old) {
  const now = engine.now();
  const rec = { pr: pr.number, issue: issueNumberOf(pr, engine.config), head: pr.headRefOid, branch: pr.headRefName ?? null, base: pr.baseRefName ?? null, crossRepository: false, awaiting: false };
  try {
    gh.gh("api", "-X", "PUT", `repos/{owner}/{repo}/pulls/${pr.number}/update-branch`, "-f", `expected_head_sha=${pr.headRefOid}`);
  } catch (error) {
    // The snapshot can predate a merge: the branch is gone and update-branch fails on it.
    return (await mergedAfterFailure(engine, gh, rec)) ?? failed(engine, gh, rec, error);
  }
  const requests = (old?.from === pr.headRefOid ? old.requests ?? 0 : 0) + 1;
  const syncedHead = syncOf(old, pr) ? pr.headRefOid : null;
  editMerge(engine.state, pr.number, () => ({ ...rec, state: "syncing", awaiting: true, from: pr.headRefOid, syncedHead, approval: gate.approval, verdict: gate.verdict, behind, requests, at: new Date(now).toISOString() }));
  engine.state.events.append({ kind: "merge.synced", pr: pr.number, issue: rec.issue, from: pr.headRefOid, behind, requests }, now);
  if (requests === SYNC_ATTEMPTS) recordStall(engine.state, { key: mergeStallKey(pr.number), kind: "merge", issue: rec.issue, pr: pr.number, reason: `GitHub did not act on ${requests} update-branch requests for PR #${pr.number} in a row` }, now);
  return { pr: pr.number, issue: rec.issue, state: "syncing", why: `syncing: ${behind} commit(s) behind ${rec.base ?? "the default branch"}; the engine asked GitHub to merge it in` };
}

// The freshness check, after the gate: null when the head contains the default branch, else the outcome (a sync asked, or
// still under way, or an unreadable answer: nothing merges on a head whose freshness is unknown).
async function freshness(engine, gh, read, pr, gate, rec) {
  if (rec?.awaiting && rec.from === pr.headRefOid && engine.now() - Date.parse(rec.at) < SYNC_WAIT_MS) {
    return { pr: pr.number, state: "syncing", why: `syncing: waiting for GitHub to merge ${pr.baseRefName ?? "the default branch"} into head ${short(pr.headRefOid)}` };
  }
  let behind;
  try {
    behind = behindBy(read, pr.baseRefName, pr.headRefOid);
  } catch (e) {
    // The head holds the queue while its freshness is unknown, so the failures are counted on its record (the same head);
    // SYNC_ATTEMPTS in a row is a stall, as for a sync GitHub never acts on, and the queue shows the reason.
    const now = engine.now();
    const issue = issueNumberOf(pr, engine.config);
    const error = firstLine(e);
    const kept = rec?.head === pr.headRefOid ? rec : null;
    const freshFails = (kept?.freshFails ?? 0) + 1;
    editMerge(engine.state, pr.number, (r) => ({ ...(r?.head === pr.headRefOid ? r : { pr: pr.number, issue, head: pr.headRefOid, branch: pr.headRefName ?? null, base: pr.baseRefName ?? null, crossRepository: false, state: "fresh-unknown" }), freshFails, error }));
    if (freshFails === SYNC_ATTEMPTS) recordStall(engine.state, { key: mergeStallKey(pr.number), kind: "merge", issue, pr: pr.number, reason: `the compare of PR #${pr.number} failed ${freshFails} times in a row: ${error}` }, now);
    return { pr: pr.number, state: "waiting", why: `cannot tell whether head ${short(pr.headRefOid)} is behind ${pr.baseRefName}: ${error}` };
  }
  if (rec?.head === pr.headRefOid && rec.freshFails >= SYNC_ATTEMPTS) clearStall(engine.state, mergeStallKey(pr.number), engine.now(), "the compare answers again");
  if (rec?.head === pr.headRefOid && rec.freshFails) editMerge(engine.state, pr.number, (r) => (r ? { ...r, freshFails: 0 } : null));
  return behind ? syncBranch(engine, gh, pr, gate, behind, rec) : null;
}

// Per tick, before the gate, for every record of a sync (it has `from`): the PR is gone, or (no request awaited) its head
// is not the one the record is about: dropped. A request awaited and the head still the one asked at: after SYNC_WAIT_MS
// it stops awaiting (a confirmed pin stays, the request count stays) so the freshness check asks again. A head that
// appeared after the request is read once and pinned (syncedHead, the record's head) when GitHub made it (isSyncCommit),
// else the record is dropped and the head needs its own approval.
async function confirmSyncs(engine, snap, merger) {
  const now = engine.now();
  for (const rec of Object.values(readMerges(engine.state))) {
    if (!rec.from) continue;
    const pr = snap.prs.find((p) => p.number === rec.pr);
    const drop = () => editMerge(engine.state, rec.pr, () => null);
    if (!pr || (!rec.awaiting && pr.headRefOid !== rec.head)) drop();
    else if (!rec.awaiting) continue;
    else if (pr.headRefOid === rec.from) {
      if (now - Date.parse(rec.at) >= SYNC_WAIT_MS) editMerge(engine.state, rec.pr, (r) => (r ? { ...r, awaiting: false } : null));
    } else {
      let ok;
      try {
        ok = isSyncCommit(await merger(), rec, pr.headRefOid);
      } catch (e) {
        ignore("the new head cannot be read: it is read again next tick, and holds without an approval meanwhile", e);
        continue;
      }
      engine.state.events.append({ kind: "merge.sync-confirmed", pr: rec.pr, from: rec.from, head: pr.headRefOid, confirmed: ok }, now);
      if (!ok) drop();
      else {
        editMerge(engine.state, rec.pr, (r) => (r ? { ...r, awaiting: false, head: pr.headRefOid, syncedHead: pr.headRefOid, requests: 0 } : null));
        clearStall(engine.state, mergeStallKey(rec.pr), now, "GitHub acted on the update-branch request");
      }
    }
  }
}

// Merges one PR whose gate passed (or that a maintainer asked for by hand): the intent first, then `gh pr merge`, then
// finish() or failed(). pr: the snapshot's (or a live read's) PR.
export async function mergePr(engine, pr, { gh = null } = {}) {
  gh ??= await mergerOf(engine);
  const now = engine.now();
  const rec = editMerge(engine.state, pr.number, (r) => ({
    pr: pr.number, issue: issueNumberOf(pr, engine.config), head: pr.headRefOid, branch: pr.headRefName ?? null, base: pr.baseRefName ?? null,
    crossRepository: Boolean(pr.isCrossRepository), state: "merging", ...(syncOf(r, pr) ? { from: r.from, syncedHead: r.syncedHead, approval: r.approval, verdict: r.verdict } : {}), attempts: r?.head === pr.headRefOid ? r.attempts ?? 0 : 0, at: new Date(now).toISOString(),
  }));
  engine.state.events.append({ kind: "merge.start", pr: rec.pr, issue: rec.issue, head: rec.head }, now);
  try {
    gh.gh("pr", "merge", String(rec.pr), "--squash", "--match-head-commit", rec.head);
  } catch (error) {
    // gh may fail after GitHub merged (a local step, a lost reply): the PR's state decides.
    return (await mergedAfterFailure(engine, gh, rec, "merging")) ?? failed(engine, gh, rec, error);
  }
  return finish(engine, gh, rec);
}

// After a failed merge or update-branch call, the PR's state on GitHub decides: a merged PR is a success, not a
// refusal. A merged PR whose cleanup runs elsewhere, or ran, gets no second one: a `merging` or `merged` record that this
// call did not write (`own`: the state of the one it wrote) is another finish() under way or pending (the engine's, while
// `apm-flow merge` syncs), and is left to it; a PR with a `merged` event only loses its record. Any other merged PR is
// finished as a merge. Returns the outcome, or null when the PR is not merged or its facts cannot be read (the failure
// takes its usual route).
async function mergedAfterFailure(engine, gh, rec, own = null) {
  let facts = null;
  try {
    facts = await factsOf(engine, gh, rec.pr);
  } catch (e) {
    ignore("the PR's facts cannot be read: treat the merge as not done", e);
  }
  if (!facts?.merged) return null;
  const done = { pr: rec.pr, issue: rec.issue ?? null, state: "merged", sha: facts.sha, leftovers: [], archived: [] };
  const cur = readMerge(engine.state, rec.pr)?.state;
  if (cur !== own && (cur === "merging" || cur === "merged")) return done;
  if (engine.state.events.read({ kind: "merged" }).some((e) => e.pr === rec.pr)) {
    editMerge(engine.state, rec.pr, () => null);
    return done;
  }
  editMerge(engine.state, rec.pr, () => ({ ...rec, state: "merged", facts }));
  return finish(engine, gh, { ...rec, facts });
}

const openImplementerAsk = (engine, issue) =>
  issue ? openDecisions(engineState(engine)).find((d) => d.kind === "ask" && d.target === `issue-${issue}`) ?? null : null;

// Why the issue's bound implementer holds the merge, or null.
// The inbox hold also carries structured inbox facts { count, kinds, refusal }.
export function implementerHoldOf(engine, pr) {
  const issue = issueNumberOf(pr, engine.config);
  const b = readBinding(engine.state, issue);
  if (b?.turn) return { code: "implementer-turn", why: `the implementer is in a ${b.turn.kind} turn` };
  const ask = openImplementerAsk(engine, issue);
  if (ask) return { code: "implementer-needs-user", why: `waiting on maintainer decision ${ask.id} for issue #${issue}`, decision: ask.id };
  if (b?.paused) return { code: "implementer-paused", why: b.paused.why || "the implementer is paused" };
  if (b?.wait) return { code: "implementer-waiting", why: b.wait.why || `the implementer is parked (${b.wait.on || "waiting"})` };
  if (b?.inbox?.length) return { code: "implementer-inbox", why: `the implementer has ${b.inbox.length} event(s) waiting (${[...new Set(b.inbox.map((e) => e.kind))].join(", ")})${refusalText(b) ? `; ${refusalText(b)}` : ""}`, inbox: inboxFactsOf(b) };
  return null;
}
const implementerHold = (engine, pr) => implementerHoldOf(engine, pr)?.why ?? null;

// The verifier run still checking this head, or undefined.
export const runningVerifier = (engine, pr) => listRuns(engineState(engine)).find((r) => r.role === "verifier" && ACTIVE_STATES.includes(r.state) && (r.ref?.pr === pr.number) && (!r.targetHead || r.targetHead === pr.headRefOid));

// The tick's merge step. First the merges a tick left unfinished (an intent whose outcome is unknown, a cleanup cut
// short), then the queue in FIFO order, one PR at a time: the first PR whose gate passes holds its turn while it syncs, backs off,
// merges or is checked after the merge, and no later PR syncs or merges meanwhile. A PR that fails the gate, a refused
// head, a hold and a running verifier are passed over. Nothing merges while a dispatch-wide pause holds, or for a held PR or issue. Returns the outcomes,
// with the PRs that wait (checks pending, backing off).
export async function mergeStep(engine, snap, { items: seen = null } = {}) {
  if (!snap || !engine.mergeGh || engine.dryRun) return [];
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all) return [];
  const now = engine.now();
  const out = [];
  let gh = null;
  const merger = async () => (gh ??= await mergerOf(engine));
  for (const rec of Object.values(readMerges(engine.state))) {
    if (rec.state === "merging" || rec.state === "merged") out.push(await finish(engine, await merger(), rec));
  }
  const open = new Set(snap.prs.map((p) => p.number));
  // A refused or waiting record of a PR that is gone, or whose head moved, has nothing left to say.
  for (const rec of Object.values(readMerges(engine.state))) {
    const pr = snap.prs.find((p) => p.number === rec.pr);
    if (["refused", "waiting", "fresh-unknown"].includes(rec.state) && (!open.has(rec.pr) || pr?.headRefOid !== rec.head)) editMerge(engine.state, rec.pr, () => null);
  }
  // A merge still being checked holds the queue as a finished merge does: no later PR syncs or merges this tick.
  if (out.some((o) => o.state === "merged" || o.state === "checking")) return out;
  await confirmSyncs(engine, snap, merger);
  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  // FIFO: the PRs of the queue record in its order first (the head first), then the others in snapshot order.
  // The same key as the record's enqueuedAt (merge-queue.mjs enqueuedAtOf), read from the previous record.
  const prev = engine.state.doc("merge-queue").get(null);
  const listed = new Map((prev?.prs || []).map((e) => [e.pr, e.enqueuedAt]));
  const keyOf = (pr) => {
    const at = listed.get(pr.number) ?? (listed.has(pr.number) || !(prev?.v >= 2) ? approvalOf(pr, engine.config)?.at : null);
    const t = Date.parse(at ?? "");
    return Number.isNaN(t) ? Infinity : t;
  };
  const ordered = snap.prs.map((pr) => [pr, keyOf(pr)]).sort(([a, x], [b, y]) => (x === y ? a.number - b.number : x < y ? -1 : 1)).map(([pr]) => pr);
  // The snapshot can predate a merge of this engine and still list the PR open: nothing is left to sync or merge.
  const mergedByEngine = mergedChecker(engine.state, now);
  for (const pr of ordered) {
    if (mergedByEngine(pr.number)) continue;
    if (held.has(pr.number) || held.has(issueNumberOf(pr, engine.config))) continue;
    const items = pr.complete === false && engine.gh?.issueItems ? engine.gh.issueItems(pr.number) : pr.comments || [];
    seen?.set(pr.number, items);
    const rec = readMerge(engine.state, pr.number);
    const gate = mergeGate(pr, { config: engine.config, snap, items, now, sync: syncOf(rec, pr), override: verifierOverrideOf(engine.state, pr.number, pr.headRefOid), askSettled: askSettledOf(engine.state), askOpen: askOpenOf(engine.state) });
    if (!gate.ok) {
      if (gate.wait) out.push({ pr: pr.number, state: "waiting", why: gate.why });
      // The engine's own sync landed and CI runs on the synced head: the PR keeps its turn, so no later PR moves main under it.
      if (gate.wait && syncOf(rec, pr)) break;
      continue;
    }
    if (rec?.state === "refused" && rec.head === pr.headRefOid) continue;
    // The issue's implementer is in a turn, or has events waiting (a ci-fix, the maintainer's feedback, a turn not yet
    // started): it may push a new head, so the merge waits for its handover.
    const hold = implementerHold(engine, pr);
    if (hold) {
      out.push({ pr: pr.number, state: "waiting", why: hold });
      continue;
    }
    // Approved without a verdict while a verifier still checks this head: its verdict comes first (a fail stops it).
    if (!gate.verdict || gate.verdict === WAIVED_VERDICT) {
      const v = runningVerifier(engine, pr);
      if (v) {
        out.push({ pr: pr.number, state: "waiting", why: `the verifier is still checking head ${short(pr.headRefOid)} (run ${v.run})` });
        continue;
      }
    }
    if (rec?.state === "waiting" && rec.head === pr.headRefOid && Date.parse(rec.until) > now) {
      out.push({ pr: pr.number, state: "waiting", why: `backing off until ${rec.until}` });
      break;
    }
    const fresh = await freshness(engine, await merger(), await merger(), pr, gate, rec);
    if (fresh) {
      // The head syncs (or its freshness is unknown): it holds its turn, so no later PR syncs or merges under it. A sync
      // GitHub never acts on still stalls after SYNC_ATTEMPTS requests, and the maintainer can hold the PR.
      out.push(fresh);
      break;
    }
    out.push({ ...(await mergePr(engine, pr, { gh: await merger() })), approvedBy: gate.approval.by, verdict: gate.verdict });
    break;
  }
  return out;
}

// The branch's issue `n` and the open issues the PR closes: the gate sees the same links as the engine's snapshot.
// The batched read (`bundle`) already holds the state and labels of the closing issues; any other issue is read on its
// own. Returns { open: [{ number, labels }], unreadable: [numbers the PR closes that could not be read] }.
function linkedIssues(read, pr, n, bundle) {
  const open = [];
  const unreadable = [];
  for (const k of new Set([n, ...(pr.closes || [])].filter(Boolean))) {
    try {
      const i = bundle?.closing?.find((c) => c.number === k) ?? read.json("api", `repos/{owner}/{repo}/issues/${k}`);
      if (i?.state === "open") open.push({ number: k, labels: i.labels || [] });
    } catch (e) {
      ignore("the linked issue cannot be read: the gate runs without it", e);
      // A closed issue we cannot read may be a normal one: do not let the Manual waiver apply on a partial view.
      if (k !== n) unreadable.push(k);
    }
  }
  return { open, unreadable };
}

// `apm-flow merge <pr>`: the same gate and merge for one PR, read live from GitHub (gh), by a maintainer or the
// polish-pr skill in a maintainer's session. A refused head may be tried again by hand. Returns the outcome, or
// { state: "not-ready", why } when the gate does not pass.
export async function mergeNow(engine, prNumber, { gh, read = gh }) {
  const pr = readPr(read, prNumber, readSnapshot(engine.dir));
  if (!pr) return { pr: prNumber, state: "not-ready", why: "not an open PR" };
  const bundle = pr.bundle ?? null;
  const snap = { defaultBranch: bundle?.defaultBranch ?? read.defaultBranch?.() ?? null, issues: [] };
  const n = issueNumberOf(pr, engine.config);
  const { open, unreadable } = linkedIssues(read, pr, n, bundle);
  snap.issues.push(...open);
  if (unreadable.length && !hasManualLabel(pr) && snap.issues.some((i) => hasManualLabel(i))) {
    return { pr: prNumber, state: "not-ready", why: `cannot read issue #${unreadable[0]} that the PR closes: not merging on a partial view` };
  }
  const rec = readMerge(engine.state, prNumber);
  const gate = mergeGate(pr, { config: engine.config, snap, items: bundle ? bundle.parts.comments : read.issueItems(prNumber), now: engine.now(), sync: syncOf(rec, pr), override: verifierOverrideOf(engine.state, prNumber, pr.headRefOid), askSettled: askSettledOf(engine.state), askOpen: askOpenOf(engine.state) });
  if (!gate.ok) return { pr: prNumber, state: "not-ready", why: gate.why };
  const hold = implementerHold(engine, pr);
  if (hold) return { pr: prNumber, state: "not-ready", why: hold };
  const fresh = await freshness(engine, gh, read, pr, gate, rec);
  if (fresh) return ["syncing", "waiting"].includes(fresh.state) ? { pr: prNumber, state: "not-ready", why: fresh.why } : fresh;
  return { ...(await mergePr(engine, pr, { gh })), approvedBy: gate.approval.by, verdict: gate.verdict };
}

// One open PR from gh in the snapshot's shape (snapshot.mjs normalizePr), or null. headSeenAt comes from the engine's
// snapshot when it shows the same head (null otherwise: the approve command and a head without checks wait for it).
export function readPr(gh, n, snap = null) {
  const p = gh.json("pr", "view", String(n), "--json", "number,state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository,mergeable,author,labels,commits,statusCheckRollup,closingIssuesReferences");
  if (!p || p.state !== "OPEN") return null;
  // One batched read when the gh layer has it (prBundle): its items, default branch and closing issues come together.
  const bundle = typeof gh.prBundle === "function" ? gh.prBundle(n) : null;
  const items = bundle ? Object.values(bundle.parts).flat() : gh.prItems(n);
  const pr = {
    number: p.number, isDraft: p.isDraft, headRefName: p.headRefName, headRefOid: p.headRefOid, baseRefName: p.baseRefName,
    isCrossRepository: p.isCrossRepository, mergeable: p.mergeable ?? "UNKNOWN", author: { login: p.author?.login ?? "" }, labels: p.labels || [],
    closes: (p.closingIssuesReferences || []).map((c) => c.number),
    headAt: (p.commits || []).at(-1)?.committedDate ?? null,
    headSeenAt: snap?.prs?.find((x) => x.number === p.number && x.headRefOid === p.headRefOid)?.headSeenAt ?? null,
    statusCheckRollup: (p.statusCheckRollup || []).map((c) => ({ __typename: c.__typename, name: c.name, context: c.context, status: c.status, conclusion: c.conclusion || null, state: c.state })),
    comments: items.filter((i) => i.approved === undefined),
    reviewItems: items.filter((i) => i.approved !== undefined),
  };
  // The batched read stays with the PR for `mergeNow`, outside its JSON.
  Object.defineProperty(pr, "bundle", { value: bundle, enumerable: false });
  return pr;
}

// One line per outcome, for the CLI.
export const describeMerge = (o) => `PR #${o.pr}: ${o.state}${o.sha ? ` at ${short(o.sha)}` : ""}${o.why ? ` (${o.why})` : ""}${o.error ? `: ${o.error}` : ""}${o.leftovers?.length ? `; leftovers: ${o.leftovers.join("; ")}` : ""}`;
