// The GitHub snapshot: one GraphQL query (paged) for every open issue and PR with its labels,
// head, reviews and recent comments, written to snapshot.json. `status` (and later pool, audit and the board) read the
// snapshot while it is fresh instead of rescanning GitHub item by item (one `status` took 48 s).
//
// snapshotGh(gh, snap) wraps the gh helper of github.mjs so status.mjs's scan() runs unchanged on the snapshot: the list
// calls and per-item reads come from the snapshot, and anything the snapshot does not hold completely (an item with
// more comments than one page) falls through to the live gh.
import { repoSlug } from "../state.mjs";
import { canonicalLabels } from "../../../shared/state-alias.mjs";
import { stateOf } from "./state/index.mjs";

export const SNAPSHOT_VERSION = 1;
// A snapshot older than this is not used by `status` (the engine refreshes it every tick, 30 s by default).
export const SNAPSHOT_MAX_AGE_MS = 120_000;
// Continuation pages ask for PAGE items per list. The first page asks for FIRST_PAGE: GitHub prices a query by the limits
// it asks for, not by the items that come back, so a small first page keeps a small repository cheap.
const PAGE = 50;
export const FIRST_PAGE = 10;
export const COMMENTS = 50;
const REVIEWS = 50;
const REVIEW_COMMENTS = 20;

const AUTHOR = "author{__typename login}";
const COMMENT = `totalCount nodes{body createdAt url ${AUTHOR}}`;
// Newest first, the order the REST lists return, so scan() sees the same order either way.
// withType: issueType is newer GraphQL; a server without it gets the query without it.
export function snapshotQuery({ withType = true } = {}) {
  return `query($owner:String!,$name:String!,$issuesFirst:Int!,$prsFirst:Int!,$issuesAfter:String,$prsAfter:String,$issues:Boolean!,$prs:Boolean!){
  rateLimit{limit remaining resetAt cost}
  repository(owner:$owner,name:$name){
    defaultBranchRef{name target{oid ... on Commit{statusCheckRollup{state contexts(last:50){nodes{__typename ... on CheckRun{name status conclusion databaseId completedAt} ... on StatusContext{context state createdAt}}}}}}}
    issues(states:OPEN,first:$issuesFirst,after:$issuesAfter,orderBy:{field:CREATED_AT,direction:DESC}) @include(if:$issues){
      pageInfo{hasNextPage endCursor}
      nodes{number title body createdAt updatedAt lastEditedAt editor{__typename login} ${AUTHOR}${withType ? " issueType{name}" : ""} labels(first:50){nodes{name}} blockedBy(first:20){nodes{number}} parent{number} comments(last:${COMMENTS}){${COMMENT}}}
    }
    pullRequests(states:OPEN,first:$prsFirst,after:$prsAfter,orderBy:{field:CREATED_AT,direction:DESC}) @include(if:$prs){
      pageInfo{hasNextPage endCursor}
      nodes{number title body isDraft headRefName headRefOid baseRefName isCrossRepository mergeable reviewDecision updatedAt ${AUTHOR}
        closingIssuesReferences(first:10){nodes{number}}
        labels(first:50){nodes{name}}
        comments(last:${COMMENTS}){${COMMENT}}
        reviews(last:${REVIEWS}){totalCount nodes{id databaseId state submittedAt body ${AUTHOR} commit{oid} comments(last:${REVIEW_COMMENTS}){${COMMENT}}}}
        commits(last:1){nodes{commit{committedDate statusCheckRollup{state contexts(last:50){nodes{__typename ... on CheckRun{name status conclusion databaseId completedAt} ... on StatusContext{context state createdAt}}}}}}}}
    }
  }
}`;
}

// GraphQL drops the [bot] suffix REST logins carry; the protocol compares REST logins.
const login = (a) => (a ? (a.__typename === "Bot" && !/\[bot\]$/.test(a.login) ? `${a.login}[bot]` : a.login) : "");
const isBot = (a) => a?.__typename === "Bot";
const item = (c, at = c.createdAt) => ({ body: c.body || "", at, login: login(c.author), bot: isBot(c.author), ...(c.url ? { url: c.url } : {}) });
const byAt = (a, b) => String(a.at).localeCompare(String(b.at));

export function normalizeIssue(n, { withType = true } = {}) {
  const type = !withType || !Object.hasOwn(n, "issueType") ? undefined : n.issueType ? { name: n.issueType.name } : null;
  return {
    number: n.number, title: n.title, body: n.body || "", labels: canonicalLabels((n.labels?.nodes || []).map((l) => ({ name: l.name }))),
    user: n.author ? { login: login(n.author), type: isBot(n.author) ? "Bot" : "User" } : null,
    type, created_at: n.createdAt, updated_at: n.updatedAt,
    // The body's last edit (the plan goes stale when a maintainer or trusted bot edits it after the plan: plan.mjs).
    lastEditedAt: n.lastEditedAt ?? null, editor: n.editor ? login(n.editor) : null, editorBot: isBot(n.editor),
    // GitHub's native relations: the issues blocking this one (its dependencies, read before the body's lines) and its parent.
    blockedBy: (n.blockedBy?.nodes || []).map((b) => b.number), parent: n.parent?.number ?? null,
    items: (n.comments?.nodes || []).map((c) => item(c)).sort(byAt),
    complete: (n.comments?.totalCount ?? 0) <= (n.comments?.nodes?.length ?? 0),
  };
}

export function normalizePr(n) {
  const reviews = (n.reviews?.nodes || []).filter((r) => r.submittedAt && r.state !== "PENDING");
  const inline = reviews.flatMap((r) => r.comments?.nodes || []).map((c) => item(c));
  const headCommit = n.commits?.nodes?.[0]?.commit;
  return {
    number: n.number, title: n.title, body: n.body || "", isDraft: n.isDraft, headRefName: n.headRefName, headRefOid: n.headRefOid, baseRefName: n.baseRefName,
    isCrossRepository: n.isCrossRepository, mergeable: n.mergeable ?? "UNKNOWN", reviewDecision: n.reviewDecision || "", author: { login: login(n.author) },
    labels: canonicalLabels((n.labels?.nodes || []).map((l) => ({ name: l.name }))), updated_at: n.updatedAt,
    // The issues GitHub says this PR closes: the engine's fallback link for a PR whose branch maps to no issue (link.mjs).
    closes: (n.closingIssuesReferences?.nodes || []).map((c) => c.number),
    comments: (n.comments?.nodes || []).map((c) => item(c)).sort(byAt),
    reviewItems: [
      ...reviews.map((r) => ({ ...item(r, r.submittedAt), approved: r.state === "APPROVED", changes: r.state === "CHANGES_REQUESTED", commit: r.commit?.oid ?? null, ...(r.databaseId != null ? { reviewId: String(r.databaseId) } : r.id != null ? { reviewId: String(r.id) } : {}) })),
      ...inline,
    ].sort(byAt),
    // Whether `reviewItems` holds every review (a long comment thread does not make it incomplete).
    reviewsComplete: (n.reviews?.totalCount ?? 0) <= (n.reviews?.nodes?.length ?? 0),
    headAt: headCommit?.committedDate ?? null,
    statusCheckRollup: headCommit?.statusCheckRollup?.contexts?.nodes || [],
    checkState: headCommit?.statusCheckRollup?.state ?? null,
    complete:
      (n.comments?.totalCount ?? 0) <= (n.comments?.nodes?.length ?? 0) &&
      (n.reviews?.totalCount ?? 0) <= (n.reviews?.nodes?.length ?? 0) &&
      (n.reviews?.nodes || []).every((r) => (r.comments?.totalCount ?? 0) <= (r.comments?.nodes?.length ?? 0)),
  };
}

// The checks on a PR's head as the engine gates on them (docs/architecture-v3 section 3): "red" when a check finished
// without passing (failed, timed out, cancelled, stale, waiting for an action) or GitHub's rollup says FAILURE/ERROR,
// "pending" while one has not finished (or the rollup still says so), "green" when all passed, "none" when the head has
// no checks at all (the merge gate waits CHECKS_GRACE_MS after the engine first saw such a head, since CI may not have
// registered its runs yet: merge.mjs). The engine judges every check, not only the ones a ruleset marks required: it depends on no GitHub
// setting, and GitHub still enforces its own required checks when the engine merges.
export const CHECKS_GRACE_MS = 5 * 60_000;
const PASSED = ["SUCCESS", "NEUTRAL", "SKIPPED"];
const RED_STATES = ["FAILURE", "ERROR"];
// One check: "pass", "red" or "pending". A CheckRun's conclusion decides once it has one (anything but a pass is red);
// a commit status (StatusContext) by its state.
function checkOutcome(c) {
  const conclusion = String(c.conclusion ?? "").toUpperCase();
  if (conclusion) return PASSED.includes(conclusion) ? "pass" : "red";
  if (c.__typename === "CheckRun" || c.status) return "pending";
  const state = String(c.state ?? "").toUpperCase();
  return state === "SUCCESS" ? "pass" : RED_STATES.includes(state) ? "red" : "pending";
}
export const redChecks = (pr) => (pr?.statusCheckRollup || []).filter((c) => checkOutcome(c) === "red");
export const failedChecks = (pr) => redChecks(pr).map((c) => c.name ?? c.context ?? "check");
export function ciState(pr) {
  const checks = pr?.statusCheckRollup || [];
  const rollup = String(pr?.checkState ?? "").toUpperCase();
  if (redChecks(pr).length || RED_STATES.includes(rollup)) return "red";
  if (!checks.length) return rollup ? (rollup === "SUCCESS" ? "green" : "pending") : "none";
  if (checks.some((c) => checkOutcome(c) !== "pass") || ["PENDING", "EXPECTED"].includes(rollup)) return "pending";
  return "green";
}

// The CI of the default branch's newest commit: { oid, ci, failed }, built like a PR head's (waits.mjs reads it).
export function mainChecks(target) {
  const pr = { statusCheckRollup: target.statusCheckRollup?.contexts?.nodes || [], checkState: target.statusCheckRollup?.state ?? null };
  return { oid: target.oid, ci: ciState(pr), failed: failedChecks(pr) };
}

// When the engine first saw each open PR's current head: carried over from the previous snapshot while the head is the
// same, else this snapshot's time. Both the merge gate's no-checks grace and the approve command (merge.mjs approvalOf) count
// from it, since a commit's own date says nothing about when it was pushed.
export function markHeadsSeen(snap, prev) {
  const before = new Map(prev && prev.repo === snap.repo ? (prev.prs || []).map((p) => [p.number, p]) : []);
  for (const p of snap.prs) {
    const old = before.get(p.number);
    p.headSeenAt = old?.headSeenAt && old.headRefOid === p.headRefOid ? old.headSeenAt : snap.at;
  }
  return snap;
}

// When each recent issue was opened: { <number>: epoch ms } of the last LOCAL_DAY_MS. The query reads open issues only, so the
// times are carried over from the previous snapshot: an issue opened and closed the same day still counts.
export const LOCAL_DAY_MS = 26 * 3600_000; // covers any local day: one is 25 h long when daylight saving ends
export function markOpened(snap, prev) {
  const now = Date.parse(snap.at);
  const seen = { ...(prev?.repo === snap.repo ? prev.opened : null), ...Object.fromEntries(snap.issues.map((i) => [i.number, Date.parse(i.created_at)])) };
  snap.opened = Object.fromEntries(Object.entries(seen).filter(([, t]) => t >= now - LOCAL_DAY_MS));
  return snap;
}

// True when an error from gh / GitHub API indicates a GraphQL or REST rate limit.
export function isRateLimitError(err) {
  const text = String(err?.stderr || err?.message || err || "");
  return /API rate limit.*exceeded|rate limit exceeded|secondary rate limit|HTTP 429|\b403\b.*rate limit/i.test(text);
}

// graphql(query, variables) -> parsed response { data } (ghGraphql below runs it through gh). Pages until both lists end.
export function fetchSnapshot({ graphql, repo, now = () => Date.now(), identity = null }) {
  const [owner, name] = repo.split("/");
  const started = now();
  const issues = [];
  const prs = [];
  let defaultBranch = null;
  let defaultBranchOid = null;
  let main = null;
  let rateLimit = null;
  let withType = true;
  let vars = { owner, name, issuesFirst: FIRST_PAGE, prsFirst: FIRST_PAGE, issuesAfter: null, prsAfter: null, issues: true, prs: true };
  let pages = 0;
  while (vars.issues || vars.prs) {
    let res;
    try {
      res = graphql(snapshotQuery({ withType }), vars);
    } catch (e) {
      if (withType && /issueType/.test(String(e.stderr || e.message))) {
        withType = false;
        continue;
      }
      throw e;
    }
    if (res?.errors?.length) {
      if (withType && res.errors.some((x) => /issueType/.test(x.message))) {
        withType = false;
        continue;
      }
      throw new Error(`GitHub GraphQL: ${res.errors.map((x) => x.message).join("; ")}`);
    }
    if (res?.data?.rateLimit) {
      const rl = res.data.rateLimit;
      rateLimit = { limit: rl.limit, remaining: rl.remaining, resetAt: rl.resetAt ?? null, cost: rl.cost ?? null, ...(identity ? { identity } : {}) };
    }
    const r = res?.data?.repository;
    if (!r) throw new Error(`GitHub GraphQL: no repository ${repo}`);
    pages++;
    defaultBranch ??= r.defaultBranchRef?.name ?? null;
    defaultBranchOid ??= r.defaultBranchRef?.target?.oid ?? null;
    if (!main && r.defaultBranchRef?.target?.oid) main = mainChecks(r.defaultBranchRef.target);
    if (vars.issues) issues.push(...(r.issues?.nodes || []).map((n) => normalizeIssue(n, { withType })));
    if (vars.prs) prs.push(...(r.pullRequests?.nodes || []).map(normalizePr));
    vars = {
      ...vars,
      issuesFirst: PAGE, prsFirst: PAGE,
      issues: Boolean(vars.issues && r.issues?.pageInfo?.hasNextPage), issuesAfter: r.issues?.pageInfo?.endCursor ?? null,
      prs: Boolean(vars.prs && r.pullRequests?.pageInfo?.hasNextPage), prsAfter: r.pullRequests?.pageInfo?.endCursor ?? null,
    };
  }
  const done = now();
  return { v: SNAPSHOT_VERSION, repo, at: new Date(done).toISOString(), tookMs: done - started, pages, defaultBranch, defaultBranchOid, withType, ...(main ? { main } : {}), ...(rateLimit ? { rateLimit } : {}), issues, prs };
}

// Runs a query through the gh CLI (makeGh(root).gh). Variables: strings with -f, booleans with -F; nulls are left out.
export const ghGraphql = (gh) => (query, vars) => {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    if (v == null) continue;
    args.push(typeof v === "string" ? "-f" : "-F", `${k}=${v}`);
  }
  return JSON.parse(gh.gh(...args) || "null");
};

export const readSnapshot = (where) => {
  const s = stateOf(where).snapshot.get();
  return s && s.v === SNAPSHOT_VERSION && Array.isArray(s.issues) && Array.isArray(s.prs) ? s : null;
};
export const writeSnapshot = (where, snap) => stateOf(where).snapshot.set(snap);
export const snapshotAge = (snap, now = Date.now()) => (snap ? now - Date.parse(snap.at) : Infinity);
// The snapshot when it is for this repository and no older than maxAgeMs, else null.
export function freshSnapshot(dir, { repo = null, maxAgeMs = SNAPSHOT_MAX_AGE_MS, now = Date.now() } = {}) {
  const s = readSnapshot(dir);
  if (!s || (repo && s.repo !== repo)) return null;
  const age = snapshotAge(s, now);
  return age >= 0 && age <= maxAgeMs ? s : null;
}

// Refreshes snapshot.json from GitHub for the repository at root. Returns the snapshot.
export function refreshSnapshot(dir, gh, root, opts = {}) {
  const prev = readSnapshot(dir);
  const snap = markOpened(markHeadsSeen(fetchSnapshot({ graphql: opts.graphql || ghGraphql(gh), repo: opts.repo || repoSlug(root), now: opts.now, identity: opts.identity ?? null }), prev), prev);
  writeSnapshot(dir, snap);
  recordClosed(dir, prev, snap);
  return snap;
}

// The issues that were open in `prev` and are not open in `snap`: they closed, with or without an engine merge. Empty
// without a previous snapshot or when it is for another repository (a diff would call every issue closed).
export function closedSince(prev, snap) {
  if (!prev || !snap || prev.repo !== snap.repo) return [];
  const open = new Set(snap.issues.map((i) => i.number));
  return prev.issues.filter((i) => !open.has(i.number));
}

// One `issue.closed` event per issue that left the open set (the line history ships its crate from that time).
// `pr` is the merged PR that names the issue, when the log has one.
export function recordClosed(where, prev, snap) {
  const closed = closedSince(prev, snap);
  if (!closed.length) return [];
  const { events } = stateOf(where);
  const log = events.read({});
  const out = [];
  for (const i of closed) {
    const merged = log.findLast((e) => e.kind === "merged" && e.issue === i.number);
    const event = { kind: "issue.closed", repo: snap.repo ?? null, issue: i.number, title: i.title ?? null, pr: merged?.pr ?? null };
    events.append(event, Date.parse(snap.at));
    out.push(event);
  }
  return out;
}

// gh with the list and per-item reads answered from the snapshot (github.mjs's shapes).
export function snapshotGh(gh, snap) {
  const issues = new Map(snap.issues.map((i) => [i.number, i]));
  const prs = new Map(snap.prs.map((p) => [p.number, p]));
  const strip = ({ items, complete, ...rest }) => rest;
  return {
    ...gh,
    snapshot: snap,
    openIssues: () => snap.issues.map(strip),
    openPrs: () => snap.prs.map(({ comments, reviewItems, headAt, headSeenAt, complete, ...rest }) => rest),
    defaultBranch: () => snap.defaultBranch ?? gh.defaultBranch(),
    issueItems: (n) => {
      const i = issues.get(n);
      if (i?.complete) return i.items;
      const p = prs.get(n);
      if (p?.complete) return p.comments;
      return gh.issueItems(n);
    },
    prItems: (n) => {
      const p = prs.get(n);
      return p?.complete ? [...p.comments, ...p.reviewItems] : gh.prItems(n);
    },
    // The approve command counts after the engine first saw the head (markHeadsSeen), not after its commit date.
    headAt: (n) => prs.get(n)?.headSeenAt ?? prs.get(n)?.headAt ?? gh.headAt(n),
  };
}
