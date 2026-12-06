// The GitHub snapshot (03 section 3.5 step 1): one GraphQL query (paged) for every open issue and PR with its labels,
// head, reviews and recent comments, written to snapshot.json. `status` (and later pool, audit and the board) read the
// snapshot while it is fresh instead of rescanning GitHub item by item (one `status` took 48 s, 01 section 1.1).
//
// snapshotGh(gh, snap) wraps the gh helper of github.mjs so status.mjs's scan() runs unchanged on the snapshot: the list
// calls and per-item reads come from the snapshot, and anything the snapshot does not hold completely (an item with
// more comments than one page) falls through to the live gh.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { repoSlug } from "../state.mjs";
import { readJson, SNAPSHOT, writeJson } from "./store.mjs";

const execFileAsync = promisify(execFile);

export const SNAPSHOT_VERSION = 1;
// A snapshot older than this is not used by `status` (the engine refreshes it every tick, 30 s by default).
export const SNAPSHOT_MAX_AGE_MS = 120_000;
const PAGE = 50;
const COMMENTS = 50;
const REVIEWS = 50;
const REVIEW_COMMENTS = 20;

const AUTHOR = "author{__typename login}";
const COMMENT = `totalCount nodes{body createdAt ${AUTHOR}}`;
// Newest first, the order the REST lists return, so scan() sees the same order either way.
// withType: issueType is newer GraphQL; a server without it gets the query without it.
export function snapshotQuery({ withType = true } = {}) {
  return `query($owner:String!,$name:String!,$issuesAfter:String,$prsAfter:String,$issues:Boolean!,$prs:Boolean!){
  repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    issues(states:OPEN,first:${PAGE},after:$issuesAfter,orderBy:{field:CREATED_AT,direction:DESC}) @include(if:$issues){
      pageInfo{hasNextPage endCursor}
      nodes{number title body createdAt updatedAt ${AUTHOR}${withType ? " issueType{name}" : ""} labels(first:50){nodes{name}} comments(last:${COMMENTS}){${COMMENT}}}
    }
    pullRequests(states:OPEN,first:${PAGE},after:$prsAfter,orderBy:{field:CREATED_AT,direction:DESC}) @include(if:$prs){
      pageInfo{hasNextPage endCursor}
      nodes{number title isDraft headRefName headRefOid baseRefName isCrossRepository reviewDecision updatedAt ${AUTHOR}
        labels(first:50){nodes{name}}
        comments(last:${COMMENTS}){${COMMENT}}
        reviews(last:${REVIEWS}){totalCount nodes{state submittedAt body ${AUTHOR} commit{oid} comments(last:${REVIEW_COMMENTS}){${COMMENT}}}}
        commits(last:1){nodes{commit{committedDate}}}}
    }
  }
}`;
}

// GraphQL drops the [bot] suffix REST logins carry; the protocol compares REST logins.
const login = (a) => (a ? (a.__typename === "Bot" && !/\[bot\]$/.test(a.login) ? `${a.login}[bot]` : a.login) : "");
const isBot = (a) => a?.__typename === "Bot";
const item = (c, at = c.createdAt) => ({ body: c.body || "", at, login: login(c.author), bot: isBot(c.author) });
const byAt = (a, b) => String(a.at).localeCompare(String(b.at));

export function normalizeIssue(n) {
  return {
    number: n.number, title: n.title, body: n.body || "", labels: (n.labels?.nodes || []).map((l) => ({ name: l.name })),
    user: n.author ? { login: login(n.author), type: isBot(n.author) ? "Bot" : "User" } : null,
    type: n.issueType ? { name: n.issueType.name } : null, created_at: n.createdAt, updated_at: n.updatedAt,
    items: (n.comments?.nodes || []).map((c) => item(c)).sort(byAt),
    complete: (n.comments?.totalCount ?? 0) <= (n.comments?.nodes?.length ?? 0),
  };
}

export function normalizePr(n) {
  const reviews = (n.reviews?.nodes || []).filter((r) => r.submittedAt && r.state !== "PENDING");
  const inline = reviews.flatMap((r) => r.comments?.nodes || []).map((c) => item(c));
  return {
    number: n.number, title: n.title, isDraft: n.isDraft, headRefName: n.headRefName, headRefOid: n.headRefOid, baseRefName: n.baseRefName,
    isCrossRepository: n.isCrossRepository, reviewDecision: n.reviewDecision || "", author: { login: login(n.author) },
    labels: (n.labels?.nodes || []).map((l) => ({ name: l.name })), updated_at: n.updatedAt,
    comments: (n.comments?.nodes || []).map((c) => item(c)).sort(byAt),
    reviewItems: [
      ...reviews.map((r) => ({ ...item(r, r.submittedAt), approved: r.state === "APPROVED", changes: r.state === "CHANGES_REQUESTED", commit: r.commit?.oid ?? null })),
      ...inline,
    ].sort(byAt),
    headAt: n.commits?.nodes?.[0]?.commit?.committedDate ?? null,
    complete:
      (n.comments?.totalCount ?? 0) <= (n.comments?.nodes?.length ?? 0) &&
      (n.reviews?.totalCount ?? 0) <= (n.reviews?.nodes?.length ?? 0) &&
      (n.reviews?.nodes || []).every((r) => (r.comments?.totalCount ?? 0) <= (r.comments?.nodes?.length ?? 0)),
  };
}

// graphql(query, variables) -> parsed response { data }, or a promise of it (ghGraphql below runs it through gh,
// ghGraphqlAsync without blocking the plugin's event loop). Pages until both lists end.
export async function fetchSnapshot({ graphql, repo, now = () => Date.now() }) {
  const [owner, name] = repo.split("/");
  const started = now();
  const issues = [];
  const prs = [];
  let defaultBranch = null;
  let withType = true;
  let vars = { owner, name, issuesAfter: null, prsAfter: null, issues: true, prs: true };
  let pages = 0;
  while (vars.issues || vars.prs) {
    let res;
    try {
      res = await graphql(snapshotQuery({ withType }), vars);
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
    const r = res?.data?.repository;
    if (!r) throw new Error(`GitHub GraphQL: no repository ${repo}`);
    pages++;
    defaultBranch ??= r.defaultBranchRef?.name ?? null;
    if (vars.issues) issues.push(...(r.issues?.nodes || []).map(normalizeIssue));
    if (vars.prs) prs.push(...(r.pullRequests?.nodes || []).map(normalizePr));
    vars = {
      ...vars,
      issues: Boolean(vars.issues && r.issues?.pageInfo?.hasNextPage), issuesAfter: r.issues?.pageInfo?.endCursor ?? null,
      prs: Boolean(vars.prs && r.pullRequests?.pageInfo?.hasNextPage), prsAfter: r.pullRequests?.pageInfo?.endCursor ?? null,
    };
  }
  const done = now();
  return { v: SNAPSHOT_VERSION, repo, at: new Date(done).toISOString(), tookMs: done - started, pages, defaultBranch, issues, prs };
}

// Runs a query through the gh CLI (makeGh(root).gh). Variables: strings with -f, booleans with -F; nulls are left out.
const graphqlArgs = (query, vars) => {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    if (v == null) continue;
    args.push(typeof v === "string" ? "-f" : "-F", `${k}=${v}`);
  }
  return args;
};
export const ghGraphql = (gh) => (query, vars) => JSON.parse(gh.gh(...graphqlArgs(query, vars)) || "null");
// The same through an asynchronous gh in root (the engine host: a tick never blocks the board's requests).
export const ghGraphqlAsync = (root) => async (query, vars) => {
  const { stdout } = await execFileAsync("gh", graphqlArgs(query, vars), { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  return JSON.parse(stdout.trim() || "null");
};

export const snapshotPath = (dir) => path.join(dir, SNAPSHOT);
export const readSnapshot = (dir) => {
  const s = readJson(snapshotPath(dir), null);
  return s && s.v === SNAPSHOT_VERSION && Array.isArray(s.issues) && Array.isArray(s.prs) ? s : null;
};
export const writeSnapshot = (dir, snap) => writeJson(snapshotPath(dir), snap);
export const snapshotAge = (snap, now = Date.now()) => (snap ? now - Date.parse(snap.at) : Infinity);
// The snapshot when it is for this repository and no older than maxAgeMs, else null.
export function freshSnapshot(dir, { repo = null, maxAgeMs = SNAPSHOT_MAX_AGE_MS, now = Date.now() } = {}) {
  const s = readSnapshot(dir);
  if (!s || (repo && s.repo !== repo)) return null;
  const age = snapshotAge(s, now);
  return age >= 0 && age <= maxAgeMs ? s : null;
}

// Refreshes snapshot.json from GitHub for the repository at root. Returns the snapshot.
export async function refreshSnapshot(dir, gh, root, opts = {}) {
  const snap = await fetchSnapshot({ graphql: opts.graphql || ghGraphql(gh), repo: opts.repo || repoSlug(root), now: opts.now });
  writeSnapshot(dir, snap);
  return snap;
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
    openPrs: () => snap.prs.map(({ comments, reviewItems, headAt, complete, ...rest }) => rest),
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
    headAt: (n) => prs.get(n)?.headAt ?? gh.headAt(n),
  };
}
