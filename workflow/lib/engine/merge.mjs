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
import fs from "node:fs";
import { ignore } from "../../../shared/ignore.mjs";
import path from "node:path";
import { isTracked, memoryFile } from "../config.mjs";
import { collectProposals } from "../memory.mjs";
import { isMaintainer, isSignalItem, issueFromBranch, marker, STATES } from "../protocol.mjs";
import { latestReport } from "../report.mjs";
import { signalOpts } from "../status.mjs";
import { verifiedFor } from "../verdict.mjs";
import { runtimeGates } from "./admit.mjs";
import { postEvent, readBinding, unbind } from "./implementers.mjs";
import { closesOpenIssue, duplicateOf, prLink } from "./link.mjs";
import { closeFinishedTracker } from "./trackers.mjs";
export { closeFinishedTracker, finishTracker, trackerSweep, TRACKER_DEPTH } from "./trackers.mjs";
import { ACTIVE_STATES, listRuns, ownsTarget, updateRun } from "./runs.mjs";
import { enqueue } from "./signals.mjs";
import { cleanMerged } from "./cleanup.mjs";
import { CHECKS_GRACE_MS, ciState, isRateLimitError, readSnapshot } from "./snapshot.mjs";
import { reviewGate } from "./reviews.mjs";
import { clearStall, recordStall } from "./stalls.mjs";
import { openDecisions, requestDecision } from "./decisions.mjs";
import { appendEvent, locked, readEvents, readJson, verifierRefusalText, writeJson } from "./store.mjs";

export const MERGES = "merges.json";
// Transient failures in a row before the merge is recorded as a stall (it keeps backing off).
export const MERGE_ATTEMPTS = 5;
// Ticks a merge whose outcome GitHub does not show yet is looked at again before it counts as not merged.
export const MERGE_CHECKS = 3;
// How long an update-branch request is waited for before it is asked again.
export const SYNC_WAIT_MS = 10 * 60_000;
// Update-branch requests in a row that GitHub never acted on before the merge is recorded as a stall.
export const SYNC_ATTEMPTS = 3;
const BACKOFF_MAX_MS = 15 * 60_000;
const MUTEX = "merges.lock";
const names = (x) => (x?.labels || []).map((l) => (typeof l === "string" ? l : l.name));
const short = (sha) => String(sha ?? "").slice(0, 12);
const firstLine = (e) => String(e?.message || e).split("\n")[0];

const file = (dir) => path.join(dir, MERGES);
export const readMerges = (dir) => readJson(file(dir), { v: 1, prs: {} }).prs || {};
export const readMerge = (dir, pr) => readMerges(dir)[String(pr)] ?? null;
export const mergeStallKey = (pr) => `merge:${pr}`;
// A `retry` answer to a merge stall (stalled.mjs): the back-off starts over and the next tick may merge again.
export function retryMerge(dir, pr, by, now = Date.now()) {
  editMerge(dir, pr, (r) => (r ? { ...r, attempts: 0, until: null, requests: 0 } : null));
  return clearStall(dir, mergeStallKey(pr), now, `retry by ${by}`);
}
// Edits one PR's record under the mutex: fn(record | null) returns the next record, or null to remove it.
export function editMerge(dir, pr, fn) {
  return locked(dir, MUTEX, () => {
    const prs = readMerges(dir);
    const next = fn(prs[String(pr)] ? structuredClone(prs[String(pr)]) : null);
    if (next) prs[String(pr)] = next;
    else delete prs[String(pr)];
    writeJson(file(dir), { v: 1, prs });
    return next;
  });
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
const issueNumberOf = (pr, config) => (config?.branchPrefix ? issueFromBranch(config.branchPrefix, pr.headRefName) : null);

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
export function mergeGate(pr, { config, snap = null, items = pr?.comments || [], now = Date.now(), sync = null }) {
  // `code` is the stable hold code (HOLDS); it is not enumerable so the result's shape for existing callers is unchanged.
  const no = (code, why, wait = false) => Object.defineProperty({ ok: false, ...(wait ? { wait: true } : {}), why }, "code", { value: code });
  if (!pr?.headRefOid) return no("no-head", "no head");
  if (pr.isDraft) return no("draft", "draft");
  if (pr.isCrossRepository) return no("fork", "a fork's PR");
  if (snap?.defaultBranch && pr.baseRefName && pr.baseRefName !== snap.defaultBranch) return no("base", `targets ${pr.baseRefName}, not ${snap.defaultBranch}`);
  const n = issueNumberOf(pr, config);
  const issue = n ? (snap?.issues || []).find((i) => i.number === n) ?? null : null;
  if (names(pr).includes("Blocked") || names(issue).includes("Blocked")) return no("blocked", "Blocked");
  if (names(pr).includes("Working") || names(issue).includes("Working")) return no("working", "still Working");
  const approval = approvalOf(pr, config) ?? sync?.approval ?? null;
  if (!approval) return no("no-approval", `no maintainer approval of head ${short(pr.headRefOid)}`);
  const said = laterWords(approval, [...items, ...(pr.reviewItems || []), ...(issue?.items || [])], config);
  if (said.length) return no("later-words", `${said[0].login} wrote after approving head ${short(pr.headRefOid)}: the implementer answers first`);
  const verdict = verifiedFor(items, pr.headRefOid, config) ?? sync?.verdict ?? null;
  if (verdict === "fail") return no("verifier-fail", `the verifier failed head ${short(pr.headRefOid)}`);
  if (verdict === "needs-user") return no("verifier-needs-user", "the verifier asked the maintainer");
  // A PR linked only by a closing reference (link.mjs) never merges on an approval alone: it needs a verdict on its head.
  if (!verdict && snap && closesOpenIssue(pr, snap, config)) return no("no-verdict", `no verifier verdict on head ${short(pr.headRefOid)} yet (outside APM, closes an open issue)`, true);
  const ci = ciState(pr);
  if (ci === "red") return no("checks-red", `checks failed on head ${short(pr.headRefOid)}`);
  if (ci === "pending") return no("checks-pending", "checks pending", true);
  // No checks yet: CI may not have registered its runs on a head just pushed. Only a head the engine has seen without
  // any for CHECKS_GRACE_MS merges without checks (a repository without CI).
  if (ci === "none" && !(now - Date.parse(pr.headSeenAt ?? "") >= CHECKS_GRACE_MS)) return no("no-checks", `no checks yet on head ${short(pr.headRefOid)}`, true);
  return { ok: true, approval, verdict: verdict ?? "approved without a verdict" };
}

// The record of the engine's confirmed sync of this PR's current head, or null.
// The pin outlives the record's state (a back-off or a refusal on the synced head keeps its carried approval).
export const syncOf = (rec, pr) => (rec?.approval && rec.syncedHead && rec.syncedHead === pr?.headRefOid ? rec : null);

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
export async function archiveAgents(engine, { issue = null, pr = null, found = null }) {
  const out = [];
  const spaces = new Map();
  const live = new Set();
  const runs = listRuns(engine.dir);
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
  if (found) Object.assign(found, { cwds: new Set(), runs: new Set(), failed: [], listFailed: false });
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
      updateRun(engine.dir, r.run, { archived: new Date(engine.now()).toISOString(), ...(note ? { archiveNote: note } : {}) }, engine.now());
      out.push(r.run);
      if (r.backend.workspaceId) spaces.set(r.backend.workspaceId, backend);
    };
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
  const b = readBinding(engine.dir, issue);
  const backend = engine.backends?.[b?.agent?.kind];
  if (b?.agent?.agentId && !backend) return { archived: [], retired: false };
  const archived = await archiveAgents(engine, { issue, pr: pr ?? b?.pr ?? null });
  if (backend && b?.agent?.agentId && !archived.length) {
    try {
      await backend.archive(b.agent);
    } catch (e) {
      ignore("the bound agent cannot be archived: the binding is retired anyway", e);
    }
  }
  if (b) unbind(engine.dir, issue, engine.now(), why);
  return { archived, retired: Boolean(b) };
}

// One `merged` event { repo, pr, issue, base, sha, files } and its signal, once per PR and merged commit: the only hook
// for anything that follows a merge (a deploy); nothing in the kit consumes it.
export function recordMerged(engine, { pr, issue, facts }) {
  const now = engine.now();
  if (readEvents(engine.dir, { kind: "merged" }).some((e) => e.pr === pr && e.sha === facts.sha)) return false;
  appendEvent(engine.dir, { kind: "merged", repo: engine.repo ?? null, pr, issue, base: facts.base, sha: facts.sha, files: facts.files || [] }, now);
  enqueue(engine.dir, { key: `merged:pr-${pr}`, kind: "merged", text: `PR #${pr}${issue ? ` (#${issue})` : ""} merged into ${facts.base} at ${short(facts.sha)}`, ref: { issue, pr } }, now);
  return true;
}

// The verifier's lessons from its latest report on the PR, into a local (untracked) verifier memory that exists. A
// tracked memory changes only through a PR, so the engine leaves it alone.
export function collectMemory(engine, items) {
  const rel = engine.config?.verifierMemory;
  const root = engine.config?.root;
  if (!rel || !root) return { added: 0, skipped: "no verifier memory configured" };
  const target = memoryFile(root, rel);
  if (!fs.existsSync(target)) return { added: 0, skipped: "no verifier memory file" };
  if (target === path.join(root, rel) && isTracked(root, rel)) return { added: 0, skipped: "the memory is tracked: it changes through a PR" };
  const { text, added } = collectProposals(fs.readFileSync(target, "utf8"), latestReport(items, engine.config));
  if (added.length) fs.writeFileSync(target, text);
  return { added: added.length };
}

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
  if (rec.issue) {
    await step(`close issue #${rec.issue}`, () => {
      const i = gh.json("api", `repos/{owner}/{repo}/issues/${rec.issue}`);
      if (i?.state === "open") {
        gh.comment(rec.issue, `${marker("done")}\nMerged in PR #${rec.pr} at ${facts.sha ?? "(unknown)"} by the APM engine.`);
        gh.gh("issue", "close", String(rec.issue));
      }
      gh.setState(rec.issue, STATES, null); // lifecycle: merge-close
    });
    await step(`close the tracker of #${rec.issue}`, () => closeFinishedTracker(gh, rec.issue));
  }
  await step(`clear the state of PR #${rec.pr}`, () => gh.setState(rec.pr, STATES, null)); // lifecycle: merge-close-pr
  let memory = null;
  await step("collect verifier memory", () => {
    memory = collectMemory(engine, gh.issueItems(rec.pr));
  });
  let archived = [];
  let retired = false;
  await step("archive agents", async () => {
    if (!rec.issue) return void (archived = await archiveAgents(engine, { pr: rec.pr }));
    const r = await retireBinding(engine, rec.issue, rec.pr, `PR #${rec.pr} merged`);
    archived = r.archived;
    retired = r.retired;
    if (!r.retired && readBinding(engine.dir, rec.issue)) leftovers.push(`the implementer of #${rec.issue} is left for the engine host to archive (no agent backend here)`);
  });
  // The rest of the issue's cleanup, in the same pass: its worktree and local branches (cleanup.mjs). What it cannot
  // remove is a leftover here and a board signal there; the issue is not clean until it is resolved.
  let cleaned = null;
  await step("clean up the issue", async () => {
    const r = await cleanMerged(engine, rec.issue, { head: rec.head, binding: retired });
    cleaned = r.done;
    for (const l of r.left) leftovers.push(`${l.what}: ${l.why}`);
  });
  return { leftovers, memory, archived, cleaned };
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
        editMerge(engine.dir, rec.pr, (r) => (r ? { ...r, checks } : null));
        return { pr: rec.pr, state: "checking" };
      }
      editMerge(engine.dir, rec.pr, () => null);
      appendEvent(engine.dir, { kind: "merge.unknown", pr: rec.pr, head: rec.head }, now);
      return { pr: rec.pr, state: "not-merged" };
    }
    editMerge(engine.dir, rec.pr, (r) => ({ ...(r ?? rec), state: "merged", facts }));
  }
  const { leftovers, memory, archived, cleaned } = await cleanUp(engine, gh, rec, facts);
  recordMerged(engine, { pr: rec.pr, issue: rec.issue ?? null, facts });
  appendEvent(engine.dir, { kind: "merge.done", pr: rec.pr, issue: rec.issue ?? null, sha: facts.sha, leftovers, memory, archived, cleaned: Boolean(cleaned) }, now);
  if (leftovers.length) enqueue(engine.dir, { key: `merge:pr-${rec.pr}:leftovers`, kind: "engine", text: `PR #${rec.pr} merged; cleanup left: ${leftovers.join("; ")}`, ref: { issue: rec.issue ?? null, pr: rec.pr } }, now);
  editMerge(engine.dir, rec.pr, () => null);
  return { pr: rec.pr, issue: rec.issue ?? null, state: "merged", sha: facts.sha, leftovers, archived };
}

// A failed `gh pr merge`, by mergeFailure(): backs off, drops the intent, or routes GitHub's refusal (raw text) to the
// issue's implementer as a sync-main event about this head; a stand-alone PR goes to Blocked for the maintainer.
async function failed(engine, gh, rec, error) {
  const now = engine.now();
  const raw = String(error?.stderr || error?.message || error).trim();
  const kind = mergeFailure(error);
  appendEvent(engine.dir, { kind: "merge.failed", pr: rec.pr, head: rec.head, failure: kind, error: firstLine(raw) }, now);
  if (kind === "moved") {
    editMerge(engine.dir, rec.pr, () => null);
    return { pr: rec.pr, state: "moved", error: firstLine(raw) };
  }
  if (kind === "transient") {
    const attempts = (rec.attempts ?? 0) + 1;
    const until = new Date(now + Math.min(BACKOFF_MAX_MS, 60_000 * 2 ** (attempts - 1))).toISOString();
    editMerge(engine.dir, rec.pr, (r) => ({ ...r, ...rec, state: "waiting", attempts, until, error: firstLine(raw) }));
    if (attempts === MERGE_ATTEMPTS) recordStall(engine.dir, { key: mergeStallKey(rec.pr), kind: "merge", issue: rec.issue ?? null, pr: rec.pr, reason: `the merge of PR #${rec.pr} failed ${attempts} times in a row: ${firstLine(raw)}` }, now);
    return { pr: rec.pr, state: "waiting", attempts, until, error: firstLine(raw) };
  }
  editMerge(engine.dir, rec.pr, (r) => ({ ...r, ...rec, state: "refused", error: raw, at: new Date(now).toISOString() }));
  if (rec.issue) {
    postEvent(engine.dir, rec.issue, {
      key: `sync-main:${rec.head}`, kind: "sync-main", head: rec.head, source: "engine", pr: rec.pr,
      text: `The engine could not merge PR #${rec.pr} at head ${short(rec.head)}. GitHub said:\n\n${raw}\n\nBring the branch up to date with ${rec.base ?? "the default branch"} (merge it in and resolve any conflict; never rebase or force-push), run the tests, push, and hand back awaiting-approval: the new head is verified and approved anew.`,
    }, now);
    return { pr: rec.pr, issue: rec.issue, state: "refused", routed: "sync-main", error: firstLine(raw) };
  }
  try {
    gh.setState(rec.pr, STATES, "Blocked"); // lifecycle: merge-refused-pr
    gh.comment(rec.pr, `${marker("blocked")}\n<!-- apm:engine-blocked -->\n**Reason**\n\nThe APM engine could not merge this PR at ${short(rec.head)}. GitHub said:\n\n${raw}\n\nThis PR is outside APM (its branch maps to no issue): it has no implementer, so nobody updates it for you.\n\n**Needed**\n\nUpdate the branch yourself (merge the default branch in) or close the PR, then approve the new head (or run \`apm-flow merge ${rec.pr}\`).\n`);
  } catch (e) {
    ignore("the Blocked label or comment failed: the signal below still tells the maintainer", e);
  }
  try {
    requestDecision(engine.dir, {
      kind: "ask", key: `ask:merge:pr-${rec.pr}@${short(rec.head)}`, target: `pr-${rec.pr}`, ref: { issue: null, pr: rec.pr }, maintainerOnly: true,
      question: `GitHub refused the merge of PR #${rec.pr} (outside APM, so nobody updates it): ${firstLine(raw)}`,
      options: [
        { id: "retry", label: "Retry", effect: "the refusal is forgotten and the engine tries the merge again (after you updated the branch)" },
        { id: "reply", label: "Reply", needsNote: true, effect: "your note is posted on the PR, the Blocked label is lifted and the engine tries the merge again" },
        { id: "drop", label: "Close the PR", effect: "the PR is closed and its branch kept" },
      ],
      context: { role: "merge", pr: rec.pr, issue: null, head: rec.head, engineBlocked: true },
    }, now);
  } catch (e) {
    ignore("the decision card failed: the signal below still tells the maintainer", e);
  }
  enqueue(engine.dir, { key: `merge:pr-${rec.pr}:refused@${short(rec.head)}`, kind: "engine", text: `PR #${rec.pr} could not be merged and is Blocked: ${firstLine(raw)}`, ref: { issue: null, pr: rec.pr } }, now);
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
    return failed(engine, gh, rec, error);
  }
  const requests = (old?.from === pr.headRefOid ? old.requests ?? 0 : 0) + 1;
  const syncedHead = syncOf(old, pr) ? pr.headRefOid : null;
  editMerge(engine.dir, pr.number, () => ({ ...rec, state: "syncing", awaiting: true, from: pr.headRefOid, syncedHead, approval: gate.approval, verdict: gate.verdict, behind, requests, at: new Date(now).toISOString() }));
  appendEvent(engine.dir, { kind: "merge.synced", pr: pr.number, issue: rec.issue, from: pr.headRefOid, behind, requests }, now);
  if (requests === SYNC_ATTEMPTS) recordStall(engine.dir, { key: mergeStallKey(pr.number), kind: "merge", issue: rec.issue, pr: pr.number, reason: `GitHub did not act on ${requests} update-branch requests for PR #${pr.number} in a row` }, now);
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
    return { pr: pr.number, state: "waiting", why: `cannot tell whether head ${short(pr.headRefOid)} is behind ${pr.baseRefName}: ${firstLine(e)}` };
  }
  return behind ? syncBranch(engine, gh, pr, gate, behind, rec) : null;
}

// Per tick, before the gate, for every record of a sync (it has `from`): the PR is gone, or (no request awaited) its head
// is not the one the record is about: dropped. A request awaited and the head still the one asked at: after SYNC_WAIT_MS
// it stops awaiting (a confirmed pin stays, the request count stays) so the freshness check asks again. A head that
// appeared after the request is read once and pinned (syncedHead, the record's head) when GitHub made it (isSyncCommit),
// else the record is dropped and the head needs its own approval.
async function confirmSyncs(engine, snap, merger) {
  const now = engine.now();
  for (const rec of Object.values(readMerges(engine.dir))) {
    if (!rec.from) continue;
    const pr = snap.prs.find((p) => p.number === rec.pr);
    const drop = () => editMerge(engine.dir, rec.pr, () => null);
    if (!pr || (!rec.awaiting && pr.headRefOid !== rec.head)) drop();
    else if (!rec.awaiting) continue;
    else if (pr.headRefOid === rec.from) {
      if (now - Date.parse(rec.at) >= SYNC_WAIT_MS) editMerge(engine.dir, rec.pr, (r) => (r ? { ...r, awaiting: false } : null));
    } else {
      let ok;
      try {
        ok = isSyncCommit(await merger(), rec, pr.headRefOid);
      } catch (e) {
        ignore("the new head cannot be read: it is read again next tick, and holds without an approval meanwhile", e);
        continue;
      }
      appendEvent(engine.dir, { kind: "merge.sync-confirmed", pr: rec.pr, from: rec.from, head: pr.headRefOid, confirmed: ok }, now);
      if (!ok) drop();
      else {
        editMerge(engine.dir, rec.pr, (r) => (r ? { ...r, awaiting: false, head: pr.headRefOid, syncedHead: pr.headRefOid, requests: 0 } : null));
        clearStall(engine.dir, mergeStallKey(rec.pr), now, "GitHub acted on the update-branch request");
      }
    }
  }
}

// Merges one PR whose gate passed (or that a maintainer asked for by hand): the intent first, then `gh pr merge`, then
// finish() or failed(). pr: the snapshot's (or a live read's) PR.
export async function mergePr(engine, pr, { gh = null } = {}) {
  gh ??= await mergerOf(engine);
  const now = engine.now();
  const rec = editMerge(engine.dir, pr.number, (r) => ({
    pr: pr.number, issue: issueNumberOf(pr, engine.config), head: pr.headRefOid, branch: pr.headRefName ?? null, base: pr.baseRefName ?? null,
    crossRepository: Boolean(pr.isCrossRepository), state: "merging", ...(syncOf(r, pr) ? { from: r.from, syncedHead: r.syncedHead, approval: r.approval, verdict: r.verdict } : {}), attempts: r?.head === pr.headRefOid ? r.attempts ?? 0 : 0, at: new Date(now).toISOString(),
  }));
  appendEvent(engine.dir, { kind: "merge.start", pr: rec.pr, issue: rec.issue, head: rec.head }, now);
  try {
    gh.gh("pr", "merge", String(rec.pr), "--squash", "--match-head-commit", rec.head);
  } catch (error) {
    // gh may fail after GitHub merged (a local step, a lost reply): the PR's state decides.
    let merged = null;
    try {
      merged = await factsOf(engine, gh, rec.pr);
    } catch (e) {
      ignore("the PR's facts cannot be read: treat the merge as not done", e);
    }
    if (merged?.merged) {
      editMerge(engine.dir, rec.pr, (r) => ({ ...(r ?? rec), state: "merged", facts: merged }));
      return finish(engine, gh, { ...rec, facts: merged });
    }
    return failed(engine, gh, rec, error);
  }
  return finish(engine, gh, rec);
}

// Why the issue's bound implementer holds the merge, or null.
function implementerHoldOf(engine, pr) {
  const b = readBinding(engine.dir, issueNumberOf(pr, engine.config));
  if (b?.turn) return { code: "implementer-turn", why: `the implementer is in a ${b.turn.kind} turn` };
  if (b?.inbox?.length) return { code: "implementer-inbox", why: `the implementer has ${b.inbox.length} event(s) waiting (${[...new Set(b.inbox.map((e) => e.kind))].join(", ")})` };
  return null;
}
const implementerHold = (engine, pr) => implementerHoldOf(engine, pr)?.why ?? null;

// The verifier run still checking this head, or undefined.
const runningVerifier = (engine, pr) => listRuns(engine.dir).find((r) => r.role === "verifier" && ACTIVE_STATES.includes(r.state) && (r.ref?.pr === pr.number) && (!r.targetHead || r.targetHead === pr.headRefOid));

// Why a PR is not merged, by a stable code: what clears the hold, and whether only the maintainer can clear it. The
// codes come from mergeGate (its `code`) and from the merge step (the rest). Documented in workflow/spec/merge.md.
const CONFLICT_KEEPS = ["no-head", "draft", "fork", "base", "blocked", "working", "verifier-needs-user"];
export const HOLDS = {
  "no-head": { clears: "a head commit on the PR", needsYou: false },
  draft: { clears: "the maintainer marks the PR ready for review", needsYou: false },
  fork: { clears: "nothing: a fork's PR is merged by hand", needsYou: false },
  base: { clears: "the PR targets the default branch", needsYou: false },
  blocked: { clears: "the maintainer answers the blocker", needsYou: true },
  working: { clears: "the implementer hands over", needsYou: false },
  conflicting: { clears: "the implementer merges the default branch in and pushes", needsYou: false },
  "no-approval": { clears: "a maintainer approves this head", needsYou: false },
  reviewers: { clears: "the reviewers report and the implementer addresses their findings", needsYou: false },
  "no-verdict": { clears: "the verifier is started and reports on this head", needsYou: false },
  "later-words": { clears: "the implementer answers the maintainer's words", needsYou: false },
  "verifier-fail": { clears: "the implementer pushes a fix", needsYou: false },
  "verifier-needs-user": { clears: "the maintainer answers the verifier", needsYou: true },
  "checks-red": { clears: "the implementer fixes the checks", needsYou: false },
  "checks-pending": { clears: "the checks finish", needsYou: false },
  "no-checks": { clears: "the checks register (or the grace period ends)", needsYou: false },
  "runtime-hold": { clears: "the maintainer lifts the hold", needsYou: false },
  paused: { clears: "dispatch resumes", needsYou: false },
  "implementer-turn": { clears: "the implementer's turn ends", needsYou: false },
  "implementer-inbox": { clears: "the implementer handles its waiting events", needsYou: false },
  "verifier-running": { clears: "the verifier reports", needsYou: false },
  backoff: { clears: "the back-off ends and the merge is tried again", needsYou: false },
  refused: { clears: "the branch is updated and the new head approved", needsYou: false },
  syncing: { clears: "GitHub merges the default branch into the branch and the checks pass on the new head", needsYou: false },
};
export const MERGE_QUEUE = "merge-queue.json";
// The PRs merged in the last 15 minutes (the `merged` events), for the queue's tail.
export const RECENT_MERGES_MS = 15 * 60_000;

// The newest maintainer approval on the head, else on an older commit that no later maintainer change request on that
// commit takes back: { by, sha, at } or null. The record shows the stale one beside the head.
export function latestApproval(pr, config) {
  const current = approvalOf(pr, config);
  if (current) return current;
  const maintainers = config?.maintainers ?? [];
  const mine = (pr?.reviewItems || []).filter((r) => (r.approved || r.changes) && isMaintainer(r.login, maintainers));
  const byAt = (a, b) => String(a.at).localeCompare(String(b.at));
  const open = [];
  for (const commit of new Set(mine.map((r) => r.commit))) {
    const last = mine.filter((r) => r.commit === commit).sort(byAt).at(-1);
    if (last.approved) open.push(last);
  }
  const a = open.sort(byAt).at(-1);
  return a ? { by: a.login, sha: a.commit, at: a.at } : null;
}

// The tick's merge step. First the merges a tick left unfinished (an intent whose outcome is unknown, a cleanup cut
// short), then at most one PR whose gate passes: GitHub settles one merge before the next PR is judged against the new
// default branch. Nothing merges while a dispatch-wide pause holds, or for a held PR or issue. Returns the outcomes,
// with the PRs that wait (checks pending, backing off).
export async function mergeStep(engine, snap, { items: seen = null } = {}) {
  if (!snap || !engine.mergeGh || engine.dryRun) return [];
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all) return [];
  const now = engine.now();
  const out = [];
  let gh = null;
  const merger = async () => (gh ??= await mergerOf(engine));
  for (const rec of Object.values(readMerges(engine.dir))) {
    if (rec.state === "merging" || rec.state === "merged") out.push(await finish(engine, await merger(), rec));
  }
  const open = new Set(snap.prs.map((p) => p.number));
  // A refused or waiting record of a PR that is gone, or whose head moved, has nothing left to say.
  for (const rec of Object.values(readMerges(engine.dir))) {
    const pr = snap.prs.find((p) => p.number === rec.pr);
    if (["refused", "waiting"].includes(rec.state) && (!open.has(rec.pr) || pr?.headRefOid !== rec.head)) editMerge(engine.dir, rec.pr, () => null);
  }
  if (out.some((o) => o.state === "merged")) return out;
  await confirmSyncs(engine, snap, merger);
  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  for (const pr of snap.prs) {
    if (held.has(pr.number) || held.has(issueNumberOf(pr, engine.config))) continue;
    const items = pr.complete === false && engine.gh?.issueItems ? engine.gh.issueItems(pr.number) : pr.comments || [];
    seen?.set(pr.number, items);
    const rec = readMerge(engine.dir, pr.number);
    const gate = mergeGate(pr, { config: engine.config, snap, items, now, sync: syncOf(rec, pr) });
    if (!gate.ok) {
      if (gate.wait) out.push({ pr: pr.number, state: "waiting", why: gate.why });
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
    if (!gate.verdict || gate.verdict === "approved without a verdict") {
      const v = runningVerifier(engine, pr);
      if (v) {
        out.push({ pr: pr.number, state: "waiting", why: `the verifier is still checking head ${short(pr.headRefOid)} (run ${v.run})` });
        continue;
      }
    }
    if (rec?.state === "waiting" && rec.head === pr.headRefOid && Date.parse(rec.until) > now) {
      out.push({ pr: pr.number, state: "waiting", why: `backing off until ${rec.until}` });
      continue;
    }
    const fresh = await freshness(engine, await merger(), await merger(), pr, gate, rec);
    if (fresh) {
      // A sync does not move the default branch: the PRs after this one are still judged this tick.
      out.push(fresh);
      continue;
    }
    out.push({ ...(await mergePr(engine, pr, { gh: await merger() })), approvedBy: gate.approval.by, verdict: gate.verdict });
    break;
  }
  return out;
}

// The conflict hold of a PR whose gate code is `gateCode`, or null. GitHub runs no CI on a conflicting PR, so the gate's
// no-checks would mislead: the engine sends the implementer a sync-main (snapshot-events.mjs conflictEvents). A hold the
// maintainer must clear, and a stalled implementer, keep their own entry.
function conflictHold(engine, pr, gateCode) {
  const n = issueNumberOf(pr, engine.config);
  if (pr.mergeable !== "CONFLICTING" || CONFLICT_KEEPS.includes(gateCode)) return null;
  const b = n ? readBinding(engine.dir, n) : null;
  if (b?.stall) return null;
  const sent = [...(b?.inbox || []), ...(b?.turn?.events || [])].some((e) => e.kind === "sync-main" && e.head === pr.headRefOid)
    || (b?.seen || []).some((k) => k.startsWith(`sync-main:conflict:${pr.headRefOid}:`) || k === `sync-main:${pr.headRefOid}`);
  return { code: "conflicting", why: sent ? "conflicting: sync-main sent" : "conflicting" };
}

// Why a PR has no verdict on its head: a verifier job that waits in the queue says why admit refused it.
const noVerdictWhy = (engine, pr) => verifierRefusalText(engine.dir, pr.number) ?? `no verifier verdict on head ${short(pr.headRefOid)} yet`;

// For a PR with no maintainer approval of its head: the first other hold, { code, why }, in the order a merge would meet
// them, or null when the approval is the only thing missing. Reads only the engine's own files and the snapshot.
function unapprovedHold(engine, pr, { gate, items, now }) {
  const n = issueNumberOf(pr, engine.config);
  // The verifier's question to the maintainer comes first: nothing else clears it, and it must stay in "Your review".
  const verdict = verifiedFor(items, pr.headRefOid, engine.config);
  if (verdict === "needs-user") return { code: "verifier-needs-user", why: "the verifier asked the maintainer" };
  const implementer = implementerHoldOf(engine, pr);
  if (implementer) return implementer;
  const reviewers = reviewGate(engine.dir, pr.number, n);
  if (reviewers) return { code: "reviewers", why: reviewers };
  if (verdict === "fail") return { code: "verifier-fail", why: `the verifier failed head ${short(pr.headRefOid)}` };
  const verifier = verdict ? null : runningVerifier(engine, pr);
  if (verifier) return { code: "verifier-running", why: `the verifier is still checking head ${short(pr.headRefOid)}` };
  const conflict = conflictHold(engine, pr, gate.code);
  if (conflict) return conflict;
  const ci = ciState(pr);
  if (ci === "red") return { code: "checks-red", why: `checks failed on head ${short(pr.headRefOid)}` };
  if (ci === "pending") return { code: "checks-pending", why: "checks pending" };
  if (ci === "none" && !(now - Date.parse(pr.headSeenAt ?? "") >= CHECKS_GRACE_MS)) return { code: "no-checks", why: `no checks yet on head ${short(pr.headRefOid)}` };
  if (!verdict) return { code: "no-verdict", why: noVerdictWhy(engine, pr) };
  return null;
}

// The merge queue record (merge-queue.json, spec: workflow/spec/merge.md): for every open, non-draft, non-Manual PR that
// is in PendingReview or has a maintainer approval, where it stands and why it has not merged. Built from the snapshot
// and the engine's own files; it calls nothing on GitHub (items: the comment lists mergeStep already read for partial PRs).
// outcomes: this tick's merge outcomes; paused: why nothing merges now (a reason string) or null.
export function mergeQueue(engine, snap, { outcomes = [], items = new Map(), paused = null, now = engine.now() } = {}) {
  const config = engine.config;
  const gates = runtimeGates(engine.store ?? null);
  const pause = paused ?? gates.paused.all ?? null;
  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  const records = readMerges(engine.dir);
  const dups = duplicateOf(snap, config);
  const entries = [];
  const holds = [];
  for (const pr of snap?.prs || []) {
    if (pr.isDraft) continue;
    const n = issueNumberOf(pr, config);
    const issue = n ? (snap.issues || []).find((i) => i.number === n) ?? null : null;
    const outside = !n;
    const link = outside ? prLink(pr, snap, config) : null;
    const linkedBy = link?.via === "closes" ? "closes" : null;
    const rec = records[String(pr.number)];
    const sync = syncOf(rec, pr);
    const approval = sync && !approvalOf(pr, config) ? { ...sync.approval, sha: pr.headRefOid } : latestApproval(pr, config);
    if (!approval && !names(pr).includes("PendingReview") && !names(issue).includes("PendingReview")) continue;
    const gate = mergeGate(pr, { config, snap, items: items.get(pr.number) ?? pr.comments ?? [], now, sync });
    const partial = pr.complete === false && !items.has(pr.number);
    const onHead = rec?.head === pr.headRefOid ? rec : null;
    const approvedHead = approval ? approval.sha : null;
    const done = outcomes.find((o) => o.pr === pr.number && ["merged", "checking"].includes(o.state));
    let code = null;
    let why = null;
    let stage;
    let conflict;
    let attempts = null;
    let until = null;
    if (done || ["merging", "merged"].includes(onHead?.state)) {
      stage = "merging";
      why = "the merge is under way";
    } else if (onHead?.state === "refused") {
      stage = "refused";
      code = "refused";
      why = firstLine(onHead.error ?? "GitHub refused the merge");
      if (outside) {
        // Nobody is bound to this branch: say what happened and who acts instead of a bare "needs you".
        const conflicts = pr.mergeable === "CONFLICTING" || /conflict/i.test(String(onHead.error ?? ""));
        why = conflicts
          ? "conflicts with main: outside APM, so nobody syncs it; update the branch yourself or close it"
          : `GitHub refused the merge: ${why}; outside APM, so nobody updates it`;
      }
    } else if (onHead?.awaiting) {
      [stage, code, why] = ["waiting", "syncing", `the engine asked GitHub to merge ${pr.baseRefName ?? "the default branch"} into the branch (${onHead.behind ?? "?"} commit(s) behind)`];
    } else if (onHead?.state === "waiting" && Date.parse(onHead.until) > now) {
      stage = "backing-off";
      code = "backoff";
      why = `the merge failed: ${onHead.error ?? "transient error"}`;
      attempts = onHead.attempts ?? null;
      until = onHead.until;
    } else if (partial && (gate.ok || ["later-words", "no-approval", "verifier-fail", "verifier-needs-user"].includes(gate.code))) {
      // The snapshot cut this PR's comments and the merge step did not read the rest this tick: the verdict (and the
      // maintainer's later words) cannot be judged, so the record does not claim a stage that depends on them.
      stage = "unknown";
      why = "the snapshot's comments on this PR are partial; the verifier's verdict could not be read this tick";
    } else if (gate.code === "no-approval") {
      // Unapproved: the approval is the only thing missing only when nothing else holds the PR. Otherwise the first
      // hold someone else clears, in the order a merge would meet them, is the entry's reason.
      const other = unapprovedHold(engine, pr, { gate, items: items.get(pr.number) ?? pr.comments ?? [], now });
      if (other) [stage, code, why] = ["waiting", other.code, other.why];
      else {
        [code, why] = [gate.code, gate.why];
        stage = approvedHead && approvedHead !== pr.headRefOid ? "stale-approval" : "awaiting-approval";
      }
    } else if ((conflict = conflictHold(engine, pr, gate.code))) {
      [stage, code, why] = ["waiting", conflict.code, conflict.why];
    } else if (!gate.ok) {
      code = gate.code;
      why = gate.why;
      stage = gate.wait ? "waiting" : "held";
    } else {
      const hold = implementerHoldOf(engine, pr);
      const verifier = !gate.verdict || gate.verdict === "approved without a verdict" ? runningVerifier(engine, pr) : null;
      // What the implementer or a running verifier still owes comes first: such a PR cannot merge when a pause or hold lifts.
      if (hold) [stage, code, why] = ["waiting", hold.code, hold.why];
      else if (verifier) [stage, code, why] = ["waiting", "verifier-running", `the verifier is still checking head ${short(pr.headRefOid)}`];
      else if (held.has(pr.number) || held.has(n)) [stage, code, why] = ["held", "runtime-hold", "a runtime hold on the PR or its issue"];
      else if (pause) [stage, code, why] = ["held", "paused", pause];
      else [stage, why] = ["next", "ready: merges when its turn comes"];
    }
    const info = code ? HOLDS[code] : null;
    const entry = {
      pr: pr.number, issue: n, title: pr.title ?? null, head: pr.headRefOid ?? null, approvedHead, approvedBy: approval?.by ?? null,
      outside, linkedBy, linkedIssue: linkedBy ? link.issue : null, duplicateOf: dups.get(pr.number) ?? [],
      decision: (["verifier-needs-user", "refused"].includes(code) ? openDecisions(engine.dir).find((d) => d.kind === "ask" && d.target === `pr-${pr.number}`)?.id : null) ?? null,
      stage, why, clears: info?.clears ?? null, needsYou: Boolean(info?.needsYou || (code === "refused" && !n)), attempts, until, ...(stage === "unknown" ? { partial: true } : {}),
    };
    // A held entry is queued only when its hold is one the maintainer answers and nothing else stands in the way.
    const queued = stage === "merging"
      || (pr.mergeable !== "CONFLICTING" && (["next", "backing-off"].includes(stage) || (stage === "held" && approvedHead === pr.headRefOid && (gate.ok || (code === "blocked" && blockedOnlyByLabel(pr, gate, { config, snap, items: items.get(pr.number) ?? pr.comments ?? [], now }))))));
    if (queued) entries.push(entry);
    else holds.push({ ...entry, code });
  }
  return { v: 2, at: new Date(now).toISOString(), snapshotAt: snap?.at ?? null, paused: pause, prs: entries, holds };
}

// Whether a Blocked PR would be queued if the label did not stand in the way: approved head, green checks, no verdict against it.
function blockedOnlyByLabel(pr, gate, { config, snap, items, now }) {
  if (gate.code !== "blocked") return false;
  const strip = (x) => (x?.labels ? { ...x, labels: x.labels.filter((l) => (l.name ?? l) !== "Blocked") } : x);
  const n = issueNumberOf(pr, config);
  const open = { ...snap, issues: (snap?.issues || []).map((i) => (i.number === n ? strip(i) : i)) };
  return mergeGate(strip(pr), { config, snap: open, items, now }).ok;
}

export const readMergeQueue = (dir) => readJson(path.join(dir, MERGE_QUEUE), null);
// Why a PR that was queued is not any more: conflict, new-head, checks-red, verifier-fail, approval-withdrawn, refused,
// closed or other. `hold` is its entry in holds (undefined: none), `pr` the open PR in the snapshot (undefined: closed).
function removalReason(was, hold, pr) {
  if (!pr) return "closed";
  if (pr.mergeable === "CONFLICTING" || hold?.code === "conflicting") return "conflict";
  if (was.head && pr.headRefOid && was.head !== pr.headRefOid) return "new-head";
  if (hold?.code === "checks-red") return "checks-red";
  if (hold?.code === "verifier-fail") return "verifier-fail";
  if (hold?.code === "refused") return "refused";
  if (hold?.code === "syncing") return "new-head";
  if (["no-approval", "later-words"].includes(hold?.code)) return "approval-withdrawn";
  return "other";
}
const QUEUE_STAGES = ["merging", "next", "backing-off", "held"];

// Writes the record. A PR that was queued in the previous record and is not any more gets one `merge.queue.removed` event
// with its reason, unless it merged. A PR whose comments were cut this tick keeps the place it had: partial data adds
// and removes nobody, so the events do not flap. A dry run writes nothing.
export function recordMergeQueue(engine, snap, opts = {}) {
  const queue = mergeQueue(engine, snap, opts);
  if (engine.dryRun) return queue;
  // A v1 record listed every PR in prs, and gave `held` to every hard gate failure: from a v1 record only the stages that
  // were always queued count as having been in the queue.
  const prev = readMergeQueue(engine.dir);
  const counted = prev?.v >= 2 ? QUEUE_STAGES : QUEUE_STAGES.filter((s) => s !== "held");
  const before = (prev?.prs || []).filter((e) => counted.includes(e.stage));
  const now = opts.now ?? engine.now();
  for (const was of before) {
    if (queue.prs.some((e) => e.pr === was.pr)) continue;
    const hold = queue.holds.find((e) => e.pr === was.pr);
    if (hold?.stage === "unknown") {
      queue.prs.push(was);
      queue.holds = queue.holds.filter((e) => e !== hold);
      continue;
    }
    const merged = (opts.outcomes || []).some((o) => o.pr === was.pr && o.state === "merged") || readEvents(engine.dir, { kind: "merged", since: now - RECENT_MERGES_MS }).some((e) => e.pr === was.pr);
    if (merged) continue;
    const pr = (snap?.prs || []).find((p) => p.number === was.pr);
    appendEvent(engine.dir, { kind: "merge.queue.removed", pr: was.pr, issue: was.issue ?? null, head: was.head ?? null, reason: removalReason(was, hold, pr) }, now);
  }
  writeJson(path.join(engine.dir, MERGE_QUEUE), queue);
  return queue;
}
export const recentMerges = (dir, now = Date.now()) =>
  readEvents(dir, { kind: "merged", since: now - RECENT_MERGES_MS }).map((e) => ({ pr: e.pr, issue: e.issue ?? null, sha: e.sha ?? null, at: e.at }));

// The status text of the record (+ its `merged` tail): the section `apm-flow status` prints.
export function formatMergeQueue(q, now = Date.now()) {
  const age = q.snapshotAt ? `${Math.max(0, Math.round((now - Date.parse(q.snapshotAt)) / 1000))}s old at the last merge pass` : "no snapshot";
  const lines = [`Merge queue (snapshot ${age}${q.paused ? `; ${q.paused}` : ""}):`];
  for (const e of q.prs || []) {
    const approved = e.approvedHead ? ` approved ${short(e.approvedHead)}${e.approvedBy ? ` by ${e.approvedBy}` : ""}` : "";
    const retry = e.attempts ? ` attempt ${e.attempts}/${MERGE_ATTEMPTS}${e.until ? ` until ${e.until}` : ""}` : "";
    const outside = e.outside ? ` [outside APM: ${e.linkedBy === "closes" ? `verifier via #${e.linkedIssue}` : "no implementer, no verifier"}]` : "";
    const dup = e.duplicateOf?.length ? ` [duplicate of ${e.duplicateOf.map((p) => `PR #${p}`).join(", ")}]` : "";
    lines.push(`  PR #${e.pr}  ${e.stage}${e.needsYou ? " (needs you)" : ""}: ${e.why}${e.clears ? `; clears when ${e.clears}` : ""} [head ${short(e.head)}${approved}]${retry}${outside}${dup}`);
  }
  if (!q.prs?.length) lines.push("  (none)");
  if (q.merged?.length) lines.push("Merged (15 min):", ...q.merged.map((m) => `  PR #${m.pr}${m.issue ? ` (#${m.issue})` : ""} at ${short(m.sha)}, ${m.at}`));
  return lines.join("\n");
}

// `apm-flow merge <pr>`: the same gate and merge for one PR, read live from GitHub (gh), by a maintainer or the
// polish-pr skill in a maintainer's session. A refused head may be tried again by hand. Returns the outcome, or
// { state: "not-ready", why } when the gate does not pass.
export async function mergeNow(engine, prNumber, { gh, read = gh }) {
  const pr = readPr(read, prNumber, readSnapshot(engine.dir));
  if (!pr) return { pr: prNumber, state: "not-ready", why: "not an open PR" };
  const snap = { defaultBranch: read.defaultBranch?.() ?? null, issues: [] };
  const n = issueNumberOf(pr, engine.config);
  // The branch's issue, and the open issues the PR closes: the gate sees the same links as the engine's snapshot.
  for (const k of new Set([n, ...(pr.closes || [])].filter(Boolean))) {
    try {
      const i = read.json("api", `repos/{owner}/{repo}/issues/${k}`);
      if (i?.state === "open") snap.issues.push({ number: k, labels: i.labels || [] });
    } catch (e) {
      ignore("the linked issue cannot be read: the gate runs without it", e);
    }
  }
  const rec = readMerge(engine.dir, prNumber);
  const gate = mergeGate(pr, { config: engine.config, snap, items: read.issueItems(prNumber), now: engine.now(), sync: syncOf(rec, pr) });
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
  const items = gh.prItems(n);
  return {
    number: p.number, isDraft: p.isDraft, headRefName: p.headRefName, headRefOid: p.headRefOid, baseRefName: p.baseRefName,
    isCrossRepository: p.isCrossRepository, mergeable: p.mergeable ?? "UNKNOWN", author: { login: p.author?.login ?? "" }, labels: p.labels || [],
    closes: (p.closingIssuesReferences || []).map((c) => c.number),
    headAt: (p.commits || []).at(-1)?.committedDate ?? null,
    headSeenAt: snap?.prs?.find((x) => x.number === p.number && x.headRefOid === p.headRefOid)?.headSeenAt ?? null,
    statusCheckRollup: (p.statusCheckRollup || []).map((c) => ({ __typename: c.__typename, name: c.name, context: c.context, status: c.status, conclusion: c.conclusion || null, state: c.state })),
    comments: items.filter((i) => i.approved === undefined),
    reviewItems: items.filter((i) => i.approved !== undefined),
  };
}

// One line per outcome, for the CLI.
export const describeMerge = (o) => `PR #${o.pr}: ${o.state}${o.sha ? ` at ${short(o.sha)}` : ""}${o.why ? ` (${o.why})` : ""}${o.error ? `: ${o.error}` : ""}${o.leftovers?.length ? `; leftovers: ${o.leftovers.join("; ")}` : ""}`;
