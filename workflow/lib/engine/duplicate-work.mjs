// Completed/merged duplicate detection for new-work admission (workflow/spec/engine.md).
// Checks local merged events first (bounded) and falls back to GitHub closed COMPLETED issues and PRs merged into the
// default branch only when a new-work candidate is evaluated. Caches remote lookups per tick and across ticks with a
// bounded TTL invalidated by new local `merged` or `issue.closed` events. Fails open on offline or rate-limited reads
// so idle ticks add zero GitHub API calls.
import { ignore } from "../../../shared/ignore.mjs";
import { normalizeTitle } from "../../../shared/intake.mjs";
import { allDecisions, requestDecision } from "./decisions.mjs";
import { engineState, stateOf } from "./state/index.mjs";

export const DUPLICATE_ROLE = "duplicate";
const LOCAL_MERGED_LIMIT = 500;
const REMOTE_CACHE_TTL_MS = 5 * 60_000;

const REMOTE_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  defaultBranchRef{name}
  issues(states:CLOSED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title stateReason closedAt}}
  pullRequests(states:MERGED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title baseRefName mergedAt}}
}}`;

// Cross-tick remote lookup cache keyed by engine state object: avoids disk I/O and cleans up automatically when a
// state object is garbage-collected.
const remoteCaches = new WeakMap();

const matchIdOf = (match) => {
  if (typeof match === "string") return match;
  if (!match) return "";
  if (match.id) return String(match.id);
  if (match.kind && match.number != null) return `${match.kind}-${match.number}`;
  return "";
};

export const duplicateKey = (issue, match) => `ask:duplicate:issue-${Number(issue)}:${matchIdOf(match)}`;

export const isDuplicateCard = (d) => Boolean(d && d.kind === "ask" && d.context?.role === DUPLICATE_ROLE);

export function formatDuplicateMatch(match) {
  if (!match) return "completed work";
  const title = match.title ? ` "${match.title}"` : "";
  if (match.kind === "pr") return `merged PR #${match.number}${title}`;
  return `completed issue #${match.number}${title}`;
}

function readWaivers(st) {
  if (!st) return [];
  const doc = stateOf(st).doc("duplicate-waivers").get(null);
  return Array.isArray(doc?.waivers) ? doc.waivers : [];
}

export function isDuplicateWaived(st, issue, match) {
  if (!st || !issue) return false;
  const id = matchIdOf(match);
  if (!id) return false;
  const num = Number(issue);
  return readWaivers(st).some((w) => w.issue === num && w.match === id);
}

export function recordDuplicateWaiver(st, issue, match, { by = "maintainer", decision = null, now = Date.now() } = {}) {
  const state = stateOf(st);
  const num = Number(issue);
  const id = matchIdOf(match);
  if (!num || !id) return false;
  let added = false;
  state.doc("duplicate-waivers").update((cur) => {
    const waivers = Array.isArray(cur?.waivers) ? [...cur.waivers] : [];
    if (waivers.some((w) => w.issue === num && w.match === id)) return undefined;
    waivers.push({ issue: num, match: id, at: new Date(now).toISOString(), by, ...(decision ? { decision } : {}) });
    added = true;
    return { v: 1, waivers };
  });
  if (added) state.events.append({ kind: "duplicate.waived", issue: num, match: id, by, ...(decision ? { decision } : {}) }, now);
  return added;
}

function eventWatermark(st) {
  if (!st) return "";
  const merged = st.events.read({ kind: "merged" });
  const closed = st.events.read({ kind: "issue.closed" });
  return `${merged.length}:${merged.at(-1)?.at ?? ""}|${closed.length}:${closed.at(-1)?.at ?? ""}`;
}

function localMergedMatchOf(e, target, { selfIssue, defaultBranch }) {
  if (!e?.pr) return null;
  if (selfIssue && e.issue === selfIssue) return null;
  if (defaultBranch && e.base && e.base !== defaultBranch) return null;
  if (normalizeTitle(e.title) !== target) return null;
  const num = Number(e.pr);
  return { kind: "pr", number: num, title: e.title ?? "", id: `pr-${num}`, source: "local", base: e.base ?? null, mergedAt: e.mergedAt ?? e.at ?? null };
}

function findLocalMergedMatch(st, target, { selfIssue = null, defaultBranch = null, maxLocalEvents = LOCAL_MERGED_LIMIT, skipWaived = true } = {}) {
  if (!st || !target) return null;
  const events = st.events.read({ kind: "merged" });
  const start = Math.max(0, events.length - maxLocalEvents);
  for (let i = events.length - 1; i >= start; i--) {
    const match = localMergedMatchOf(events[i], target, { selfIssue, defaultBranch });
    if (match && !(skipWaived && selfIssue && isDuplicateWaived(st, selfIssue, match))) return match;
  }
  return null;
}

function settleAsync(value) {
  if (value && typeof value.then === "function") {
    value.catch((e) => ignore("async gh mock rejected during sync duplicate lookup: admission fails open", e));
    return null;
  }
  return value;
}

export function extractRemoteCompleted(repo, defaultBranch = null) {
  if (!repo) return null;
  const resolvedBranch = defaultBranch || repo.defaultBranchRef?.name || null;
  const rawIssues = repo.closedIssues?.nodes ?? repo.issues?.nodes ?? [];
  const rawPrs = repo.mergedPrs?.nodes ?? repo.pullRequests?.nodes ?? [];
  const issues = rawIssues
    .filter((i) => i && String(i.stateReason ?? "").toUpperCase() === "COMPLETED")
    .map((i) => ({ number: Number(i.number), title: i.title ?? "", closedAt: i.closedAt ?? null }));
  const prs = rawPrs
    .filter((p) => p && (!resolvedBranch || !p.baseRefName || p.baseRefName === resolvedBranch))
    .map((p) => ({ number: Number(p.number), title: p.title ?? "", base: p.baseRefName ?? null, mergedAt: p.mergedAt ?? null }));
  return { defaultBranch: resolvedBranch, issues, prs };
}

function fetchRemoteCompleted(gh, defaultBranch = null) {
  if (!gh) return null;
  if (typeof gh.graphql === "function") {
    try {
      const res = settleAsync(gh.graphql(REMOTE_QUERY));
      return extractRemoteCompleted(res?.repository, defaultBranch);
    } catch (e) {
      ignore("duplicate lookup GraphQL query failed: admission fails open", e);
      return null;
    }
  }
  if (typeof gh.json === "function") {
    try {
      const rawIssues = settleAsync(gh.json("api", "repos/{owner}/{repo}/issues?state=closed&per_page=100"));
      if (rawIssues === null) return null;
      const issues = (Array.isArray(rawIssues) ? rawIssues : [])
        .filter((i) => i && !i.pull_request && String(i.state_reason ?? i.stateReason ?? "").toLowerCase() === "completed")
        .map((i) => ({ number: Number(i.number), title: i.title ?? "", closedAt: i.closed_at ?? i.closedAt ?? null }));
      const rawPrs = settleAsync(gh.json("api", "repos/{owner}/{repo}/pulls?state=closed&per_page=100"));
      if (rawPrs === null) return null;
      const prs = (Array.isArray(rawPrs) ? rawPrs : [])
        .filter((p) => p && (p.merged_at || p.mergedAt) && (!defaultBranch || !(p.base?.ref ?? p.baseRefName) || (p.base?.ref ?? p.baseRefName) === defaultBranch))
        .map((p) => ({ number: Number(p.number), title: p.title ?? "", base: p.base?.ref ?? p.baseRefName ?? null, mergedAt: p.merged_at ?? p.mergedAt ?? null }));
      return { defaultBranch, issues, prs };
    } catch (e) {
      ignore("duplicate lookup REST query failed: admission fails open", e);
      return null;
    }
  }
  return null;
}

function findRemoteIssueMatch(issues, target, { st, selfIssue, skipWaived }) {
  for (const i of issues || []) {
    if (selfIssue && i.number === selfIssue) continue;
    if (normalizeTitle(i.title) !== target) continue;
    const match = { kind: "issue", number: i.number, title: i.title ?? "", id: `issue-${i.number}`, source: "github", closedAt: i.closedAt ?? null };
    if (!(skipWaived && st && selfIssue && isDuplicateWaived(st, selfIssue, match))) return match;
  }
  return null;
}

function findRemotePrMatch(prs, target, { st, selfIssue, branch, skipWaived }) {
  for (const p of prs || []) {
    if (selfIssue && p.number === selfIssue) continue;
    if (branch && p.base && p.base !== branch) continue;
    if (normalizeTitle(p.title) !== target) continue;
    const match = { kind: "pr", number: p.number, title: p.title ?? "", id: `pr-${p.number}`, source: "github", base: p.base ?? null, mergedAt: p.mergedAt ?? null };
    if (!(skipWaived && st && selfIssue && isDuplicateWaived(st, selfIssue, match))) return match;
  }
  return null;
}

function findRemoteMatch(remote, target, { st = null, selfIssue = null, defaultBranch = null, skipWaived = true } = {}) {
  if (!remote || !target) return null;
  const branch = defaultBranch || remote.defaultBranch || null;
  return findRemoteIssueMatch(remote.issues, target, { st, selfIssue, skipWaived })
    ?? findRemotePrMatch(remote.prs, target, { st, selfIssue, branch, skipWaived });
}

// Find a completed-issue or merged-PR match for one candidate issue.
export function findCompletedDuplicate({ issue, state = null, gh = null, defaultBranch = null, maxLocalEvents = LOCAL_MERGED_LIMIT, remote = undefined, skipWaived = true } = {}) {
  const target = normalizeTitle(issue?.title);
  if (!target) return null;
  const st = state ? stateOf(state) : null;
  const selfIssue = Number(issue?.number) || null;
  const local = findLocalMergedMatch(st, target, { selfIssue, defaultBranch, maxLocalEvents, skipWaived });
  if (local) return local;
  const remoteData = remote !== undefined ? remote : fetchRemoteCompleted(gh, defaultBranch);
  return findRemoteMatch(remoteData, target, { st, selfIssue, defaultBranch, skipWaived });
}

// Per-tick lazy duplicate checker: performs zero GitHub API calls unless a new-work candidate is evaluated and has no
// local match. Shares one remote fetch across the tick and caches remote results across ticks for `ttlMs`, invalidated
// when new local `merged` or `issue.closed` events appear.
export function makeDuplicateChecker({ state = null, gh = null, defaultBranch = null, now = Date.now(), rateLimited = false, ttlMs = REMOTE_CACHE_TTL_MS, maxLocalEvents = LOCAL_MERGED_LIMIT } = {}) {
  const st = state ? stateOf(state) : null;
  const byCandidate = new Map();
  let tickRemote = undefined;
  const loadRemote = () => {
    if (tickRemote !== undefined) return tickRemote;
    const watermark = eventWatermark(st);
    const cached = st ? remoteCaches.get(st) : null;
    if (cached && cached.watermark === watermark && now - cached.fetchedAt < ttlMs && (!defaultBranch || !cached.defaultBranch || cached.defaultBranch === defaultBranch)) {
      tickRemote = cached.data;
      return tickRemote;
    }
    if (rateLimited || !gh) {
      tickRemote = null;
      return tickRemote;
    }
    const fetched = fetchRemoteCompleted(gh, defaultBranch);
    tickRemote = fetched;
    if (st && fetched) {
      remoteCaches.set(st, { fetchedAt: now, watermark, defaultBranch: fetched.defaultBranch ?? defaultBranch, data: fetched });
    }
    return tickRemote;
  };
  return (issue) => {
    const target = normalizeTitle(issue?.title);
    if (!target) return null;
    const cacheKey = `${Number(issue?.number) || 0}:${target}`;
    if (byCandidate.has(cacheKey)) return byCandidate.get(cacheKey);
    const selfIssue = Number(issue?.number) || null;
    const local = findLocalMergedMatch(st, target, { selfIssue, defaultBranch, maxLocalEvents, skipWaived: true });
    const match = local ?? findRemoteMatch(loadRemote(), target, { st, selfIssue, defaultBranch, skipWaived: true });
    byCandidate.set(cacheKey, match);
    return match;
  };
}

// Open one maintainer-only ask card for a candidate issue whose normalized title matches completed or merged work.
// Reuses the standard issue ask options (reply, block, close, drop) with no new option shapes or labels.
export function openDuplicateAsk(engine, issue, match, now = engine.now()) {
  if (!issue?.number || !match || engine.dryRun) return null;
  const st = engineState(engine);
  const key = duplicateKey(issue.number, match);
  const existing = allDecisions(st).find((d) => isDuplicateCard(d) && d.key === key && ["open", "answered"].includes(d.status));
  if (existing) return { created: false, decision: existing };
  const target = issue.title ? `#${issue.number} "${issue.title}"` : `#${issue.number}`;
  const matchTitle = match.title ? ` "${match.title}"` : "";
  const isPr = match.kind === "pr";
  const question = isPr
    ? `${target} has the same title as merged PR #${match.number}${matchTitle}. Work did not start. How should APM handle it?`
    : `${target} has the same title as completed issue #${match.number}${matchTitle}. Work did not start. How should APM handle it?`;
  const questionMsg = {
    key: isPr ? "kit.decision.duplicate.pr.question" : "kit.decision.duplicate.issue.question",
    vars: { target, matchNumber: Number(match.number), matchTitle },
  };
  const options = [
    {
      id: "reply",
      label: "Reply",
      labelMsg: { key: "kit.decision.option.reply.label" },
      needsNote: true,
      effect: "your answer (the note) is posted on the issue and the worker goes on with it",
      effectMsg: { key: "kit.decision.option.replyWorker.effect" },
    },
    {
      id: "block",
      label: "Block (park)",
      labelMsg: { key: "kit.decision.option.block.label" },
      effect: "the issue is parked in Blocked and its runs stop until you resume it",
      effectMsg: { key: "kit.decision.option.block.effect" },
    },
    {
      id: "close",
      label: "Close issue as not planned",
      labelMsg: { key: "kit.decision.option.close.label" },
      effect: `the engine stops all work on #${issue.number}, closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned`,
      effectMsg: { key: "kit.decision.option.close.effect", vars: { issue: issue.number } },
    },
    {
      id: "drop",
      label: "Give up",
      labelMsg: { key: "kit.decision.option.giveUp.label" },
      effect: "the work is given up: its runs stop, its PR closes and the issue goes back to Triage",
      effectMsg: { key: "kit.decision.option.giveUpWorker.effect" },
    },
  ];
  return requestDecision(st, {
    kind: "ask",
    key,
    target: `issue-${issue.number}`,
    ref: { issue: issue.number, pr: null },
    maintainerOnly: true,
    title: issue.title ?? null,
    question,
    questionMsg,
    options,
    context: {
      role: DUPLICATE_ROLE,
      issue: issue.number,
      pr: null,
      match: {
        id: matchIdOf(match),
        kind: match.kind,
        number: Number(match.number),
        title: match.title ?? "",
        source: match.source ?? "github",
      },
    },
  }, now);
}
