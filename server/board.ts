import { latestVerifierVerdict, type Snapshot } from "./notices.ts";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";
import { labelNames, rawLabelNames } from "../shared/queue-order.mjs";
import { canonicalState } from "../shared/state-alias.mjs";
import { blockedLabel, breakdownOf, epicItemNumbers, epicOf, EPIC_LABEL, MANUAL_LABEL, markerRegex, moveRefusal, STALE_DESIGN, STALE_HEAD, unblockTarget, DEFAULT_WORKFLOW, type Issue, type IssuePreview, type Pr, type Repo, type RepoWorkflow, type Workflow } from "../shared/contracts.ts";
import { EPIC_PARKED_LABEL } from "../shared/epic-park.ts";
import { MANUAL_LABEL_DEF } from "../shared/config-schema.mjs";
import { boardPrManaged } from "../shared/review-placement.mjs";
import { BLOCKED_STATE, hasCurrentPlan, requestChangesPayload, requestChangesRefusal, acceptRefusal, blockerOf, bodyExcerpt, changesRequested, designMayWait, designSinceOf, type Check, checksOf, REVIEW_STATE, labelEdits, mergeRepos, orderQueueColumns, parseRepos, placePr, type PrDetail, prLinkedIssues, WORKING_STATE, renderTemplate, result, cardVerdict, trustedLogins, verdictComment } from "./logic.ts";
import { cachedLogin, checkRepo, gh, ghJson, reposOf, whoami } from "./gh.ts";
import { clearWorkflowCache, forgetWorkflow, listWorkflow, peekWorkflow, repoWorkflow } from "./workflow.ts";
import { DISPATCHED_STATES, issueChips } from "../shared/chips.ts";
import { agentsOf, type CachedSnapshotIssue, dispatchOrderOf, engineRecordsOf, repoAgents, repoSnapshot } from "./agents.ts";
import { progressOf } from "../shared/progress.ts";
import { detailLoader, type Comment } from "./detail-batch.ts";
import { readPrImage } from "./pr-images.ts";
import { groupedImagesOf } from "./pr-image-groups.ts";

type Label = { name: string };
// An old state name (shared/state-alias.mjs) counts as the new one.
const stateOf = (states: string[], labels: Label[]) => states.find((s) => labels.some((l) => canonicalState(l.name) === s)) ?? null;

type RawIssue = { number: number; title: string; url: string; labels: Label[]; updatedAt: string; issueType?: { name: string } | string | null };
const ISSUE_FIELDS = "number,title,url,labels,updatedAt";
// issueType needs a recent gh; an older one refuses the field, and the board then shows no type chip instead of no cards.
// The refusal is remembered, so later loads do not ask twice.
let noIssueType = false;
const ghIssues = async <T>(args: string[]): Promise<T> => {
  if (!noIssueType) {
    try { return await ghJson<T>([...args, "--json", `${ISSUE_FIELDS},issueType`]); }
    catch (e) { if (!/unknown.*field|issueType/i.test(String((e as Error).message))) throw e; noIssueType = true; }
  }
  return ghJson<T>([...args, "--json", ISSUE_FIELDS]);
};
// The chips come from the same list read: labels and issue type, no call per card.
const toIssue = (repo: string, config: Workflow, i: RawIssue): Issue => {
  const state = stateOf(config.stateLabels, i.labels);
  const type = (typeof i.issueType === "string" ? i.issueType : i.issueType?.name) || null;
  return {
    repo, number: i.number, title: i.title, url: i.url, state, updatedAt: i.updatedAt, blocker: null, context: null, unblockTo: null, breakdown: null, epic: null, agents: [],
    // The stage chip of a DesignReview card says "Design" (client Screen.tsx): a mode label of that name would repeat it.
    chips: issueChips(labelNames(i), type, config.labels, state?.toLowerCase() === "designreview" ? "Design" : null),
    manual: i.labels.some((l) => l.name === MANUAL_LABEL), planned: false,
  };
};

// The cards of a fresh engine snapshot with `planned` set: an issue not yet dispatched (no Working, DesignReview or
// PendingReview state) that holds a current plan. No GitHub call: the snapshot already holds the comments.
const markPlanned = (repo: string, config: Workflow, issues: Issue[], snapIssues: CachedSnapshotIssue[]) => {
  const byNum = new Map(snapIssues.map((i) => [i.number, i]));
  for (const i of issues) {
    const s = byNum.get(i.number);
    i.planned = !!s && !(i.state !== null && DISPATCHED_STATES.includes(i.state)) && hasCurrentPlan(s, config, repo);
  }
};

// The tracker data of the cards of a fresh engine snapshot, from the bodies it already holds (no GitHub call): a Blocked
// issue's task breakdown, and an epic's items. The preview and the full list read both the same way, so the Trackers section
// (shared/contracts.ts splitTrackers) places the same cards in each.
const fillTrackers = (issues: Issue[], snapIssues: CachedSnapshotIssue[], blocked: string | null) => {
  const byNum = new Map(snapIssues.map((i) => [i.number, i]));
  // A breakdown already read in full (a Blocked issue whose snapshot body was incomplete) is kept, and the epic rows use it.
  for (const i of issues) if (blocked && i.state === blocked) i.breakdown ??= breakdownOf(byNum.get(i.number)?.body);
  const epics = issues.filter((i) => byNum.get(i.number)?.labels.some((l) => l.name === EPIC_LABEL));
  if (!epics.length) return;
  const open = new Map(issues.map((i) => [i.number, { title: i.title, state: i.state, breakdown: i.breakdown ?? breakdownOf(byNum.get(i.number)?.body) }]));
  for (const i of epics) i.epic = epicOf(byNum.get(i.number)?.body, open, byNum.get(i.number)?.labels.some((l) => l.name === EPIC_PARKED_LABEL));
};

// A repository's workflow file problems are shown with the board errors; its cards still load with defaults.
const configErrors = (workflows: PromiseSettledResult<RepoWorkflow>[]) =>
  workflows.flatMap((w) => (w.status === "fulfilled" && w.value.error ? [{ repo: w.value.repo, message: w.value.error }] : []));

// Every repository's states in order of first appearance, and each one's own; the board orders the columns
// (shared/contracts.ts boardColumns).
// The repositories a list read covers: all configured ones, or with `repo` only that one (matched case-insensitively,
// in the configured spelling). A repository that is not configured is not read: the answer covers none.
async function scopeRepos(repo?: string): Promise<string[]> {
  const all = await reposOf();
  return repo === undefined ? all : all.filter((r) => sameName(r, repo));
}

export async function listIssues(repo?: string, fresh = false) {
  // A Retry reads each config again; a config that still fails is forgotten, so the next ordinary list reports it too
  // (the same as listPrs).
  if (fresh) clearWorkflowCache();
  const readWorkflow = fresh ? repoWorkflow : listWorkflow;
  const repos = await scopeRepos(repo);
  const workflows = await Promise.allSettled(repos.map(readWorkflow));
  if (fresh) repos.forEach((r, i) => { if (workflows[i].status === "rejected") forgetWorkflow(r); });
  const merged = mergeRepos(repos, await Promise.allSettled(repos.map(async (repo, i) => {
    const w = workflows[i];
    if (w.status === "rejected") throw w.reason;
    return repoIssues(repo, w.value.workflow);
  })));
  const flows = workflows.flatMap((w) => (w.status === "fulfilled" ? [w.value.workflow] : []));
  const states = [...new Set(flows.flatMap((w) => w.stateLabels))];
  const blockedLabels = [...new Set(flows.map(blockedLabel).filter((b): b is string => !!b))];
  const blocked = blockedLabels[0] ?? null;
  // Each repository's own states, so the board folds columns and checks moves per issue.
  const repoStates = Object.fromEntries(workflows.flatMap((w) => (w.status === "fulfilled" ? [[w.value.repo, w.value.workflow.stateLabels]] : [])));
  // Agent avatars (docs/design.md 2.6): current and archived supervisor ledgers on this host, for every open issue.
  const supervisors: { repo: string; agentId: string }[] = [];
  for (const repo of repos) {
    if (!merged.items.some((i) => i.repo === repo)) continue;
    const r = repoAgents(repo);
    if (r.supervisor) supervisors.push({ repo, agentId: r.supervisor });
    for (const i of merged.items) if (i.repo === repo) i.agents = agentsOf(r, i.number);
  }
  // repos: the repositories this answer covers, so the client never reads "not in the answer" as "no issues".
  return { ...merged, repos, errors: [...merged.errors, ...configErrors(workflows)], states, repoStates, blocked, blockedLabels, supervisors };
}

// The Tasks preview: the engine's fresh snapshot of a configured repository as cards, with no GitHub call. The workflow is
// the last good one in memory, else the defaults. Blocked cards carry no blocker text (that needs the full list). Null when
// there is no usable snapshot.
export async function issuePreview(repo: string): Promise<{ repo: string; preview: IssuePreview | null }> {
  await checkRepo(repo);
  const snap = repoSnapshot(repo);
  // A snapshot entry that lacks a number, a title or labels makes the whole preview unusable, not the RPC fail.
  const usable = snap && snap.issues.every((i) => !!i && Number.isInteger(i.number) && typeof i.title === "string" && typeof i.updated_at === "string" && Array.isArray(i.labels) && i.labels.every((l) => !!l && typeof l.name === "string"));
  if (!snap || !usable) return { repo, preview: null };
  const config = peekWorkflow(repo)?.workflow ?? DEFAULT_WORKFLOW;
  const issues = inDispatchOrder(repo, config, snap.issues).map((i) => toIssue(repo, config, {
    number: i.number, title: i.title, url: `https://github.com/${repo}/issues/${i.number}`, labels: i.labels, updatedAt: i.updated_at, issueType: i.type ?? null,
  }));
  const r = repoAgents(repo);
  for (const i of issues) i.agents = agentsOf(r, i.number);
  markPlanned(repo, config, issues, snap.issues);
  const blocked = blockedLabel(config);
  fillTrackers(issues, snap.issues, blocked);
  return { repo, preview: { at: snap.at, issues, states: config.stateLabels, repoStates: { [repo]: config.stateLabels }, blocked, blockedLabels: blocked ? [blocked] : [] } };
}

// The Ready and Backlog issues in the order the engine takes them (the engine's dispatch-order.json), the rest of each
// column in queue order; without a fresh record, queue order alone. Other columns keep their positions.
const inDispatchOrder = <T extends { number: number; labels: Label[] }>(repo: string, config: Workflow, issues: T[]): T[] =>
  orderQueueColumns(issues, (i) => stateOf(config.stateLabels, i.labels), dispatchOrderOf(repo), config.labels);

// The batched read first; the item's own `gh issue view` when the batch failed or has no node for it.
const issueView = async (details: ReturnType<typeof detailLoader>, repo: string, number: number): Promise<{ comments: Comment[]; body: string }> =>
  (await details.get(number)) ?? ghJson<{ comments: Comment[]; body: string }>(["issue", "view", String(number), "-R", repo, "--json", "comments,body"]);

// live: read from GitHub, never from the engine's cached snapshot (the notifier must see the change that just happened).
// epicItems: false skips the body read of each open epic item (the live read only); an epic then has no item breakdowns.
async function repoIssues(repo: string, config: Workflow, live = false, epicItems = true): Promise<Issue[]> {
  const blocked = blockedLabel(config);
  const marker = markerRegex(config.blocked.markerPattern);
  const snap = live ? null : repoSnapshot(repo);
  if (snap) {
    const issues = inDispatchOrder(repo, config, snap.issues).map((i) => toIssue(repo, config, {
      number: i.number, title: i.title, url: `https://github.com/${repo}/issues/${i.number}`,
      labels: i.labels, updatedAt: i.updated_at, issueType: i.type ?? null,
    }));
    markPlanned(repo, config, issues, snap.issues);
    const byNum = new Map(snap.issues.map((i) => [i.number, i]));
    const details = detailLoader(repo);
    const blockedIssues = issues.filter((i) => blocked && i.state === blocked);
    for (const i of blockedIssues) if (!byNum.get(i.number)?.complete) details.want(i.number);
    await Promise.all(blockedIssues.map(async (i) => {
      const s = byNum.get(i.number);
      i.unblockTo = unblockTarget(config);
      if (s?.complete) {
        i.context = bodyExcerpt(s.body);
        const comments = s.items.map((c) => ({ body: c.body, author: c.login ? { login: c.login } : null, createdAt: c.at, url: c.url || i.url }));
        const hit = blockerOf(comments, marker);
        i.blocker = hit && { body: hit.body, author: hit.author?.login || "ghost", createdAt: hit.createdAt, url: hit.url };
        return;
      }
      const { comments, body } = await issueView(details, repo, i.number);
      i.context = bodyExcerpt(body);
      i.breakdown ??= breakdownOf(body);
      const hit = blockerOf(comments, marker);
      i.blocker = hit && { body: hit.body, author: hit.author?.login ?? "ghost", createdAt: hit.createdAt, url: hit.url };
    }));
    // After the reads above, so an epic's rows take the breakdown of a blocked item whose snapshot body was incomplete.
    fillTrackers(issues, snap.issues, blocked);
    return issues;
  }
  const raw =await ghIssues<RawIssue[]>(["issue", "list", "-R", repo, "--state", "open", "--limit", "200"]);
  const issues = inDispatchOrder(repo, config, raw).map((i) => toIssue(repo, config, i));
  // Comments are fetched only for blocked issues, to show what is needed from the user; bodies also for epics.
  const details = detailLoader(repo);
  const blockedIssues = issues.filter((i) => blocked && i.state === blocked);
  const epicIssues = issues.filter((i) => raw.find((r) => r.number === i.number)?.labels.some((l) => l.name === EPIC_LABEL));
  for (const i of [...blockedIssues, ...epicIssues]) details.want(i.number);
  await Promise.all(blockedIssues.map(async (i) => {
    const { comments, body } = await issueView(details, repo, i.number);
    i.context = bodyExcerpt(body);
    i.breakdown = breakdownOf(body);
    i.unblockTo = unblockTarget(config);
    const hit = blockerOf(comments, marker);
    i.blocker = hit && { body: hit.body, author: hit.author?.login ?? "ghost", createdAt: hit.createdAt, url: hit.url };
  }));
  // Only epics add reads: their bodies, then the bodies of their open items that are not Blocked (a Blocked item's
  // breakdown is read above). The list read has no bodies.
  if (epicIssues.length) {
    const epicBodies = new Map(await Promise.all(epicIssues.map(async (i) => [i.number, (await issueView(details, repo, i.number)).body] as const)));
    const byNum = new Map(issues.map((i) => [i.number, i]));
    const split = new Map<number, Issue["breakdown"]>();
    // The notifier only needs to know an issue is an epic: it asks for no item bodies.
    const listed = new Set(epicItems ? [...epicBodies.values()].flatMap(epicItemNumbers) : []);
    await Promise.all([...listed].map(async (n) => {
      const item = byNum.get(n);
      if (!item) return;
      split.set(n, item.state === blocked ? item.breakdown : breakdownOf((await issueView(details, repo, n)).body));
    }));
    const open = new Map(issues.map((i) => [i.number, { title: i.title, state: i.state, breakdown: split.get(i.number) ?? null }]));
    for (const i of epicIssues) i.epic = epicOf(epicBodies.get(i.number), open, raw.find((r) => r.number === i.number)?.labels.some((l) => l.name === EPIC_PARKED_LABEL));
  }
  return issues;
}

const postComment = (repo: string, number: number, body: string) =>
  gh(["issue", "comment", String(number), "-R", repo, "--body-file", "-"], body);

// The reply RPC exists for the Blocked sheet only, so it refuses issues that are not blocked right now.
// With unblock, the comment goes first and the label moves only after it posted.
export async function replyBlocked(repo: string, number: number, body: string, unblock: boolean): Promise<string | null> {
  await checkRepo(repo);
  const config = (await repoWorkflow(repo)).workflow;
  const blocked = blockedLabel(config);
  const fresh = await ghJson<{ labels: Label[] }>(["issue", "view", String(number), "-R", repo, "--json", "labels"]);
  const have = labelNames(fresh);
  const haveRaw = rawLabelNames(fresh);
  if (!blocked ||!have.includes(blocked)) throw new Error(`#${number} is not blocked any more, so the reply was not sent. Refresh the board.`);
  const to = unblock ? unblockTarget(config) : null;
  if (unblock && !to) throw new Error(`No state to unblock to. Set board.unblockTo in ${repo}'s .github/apm.yml.`);
  await postComment(repo, number, body);
  if (to) {
    const edits = labelEdits(config.stateLabels, haveRaw, to);
    if (edits.length) await gh(["issue", "edit", String(number), "-R", repo, ...edits]);
  }
  return to;
}

// Dropping on a column swaps the state label: read fresh labels and remove only other state labels, so an issue keeps at most one state.
// Moving into the blocked label posts the blocker comment first; if that fails, nothing moves.
export async function moveIssue(repo: string, number: number, to: string, note?: { reason?: string; needed?: string }): Promise<Issue> {
  await checkRepo(repo);
  const config = (await repoWorkflow(repo)).workflow;
  const { stateLabels } = config;
  if (!stateLabels.includes(to)) throw new Error(`"${to}" is not a state in ${repo}'s workflow.`);
  const view = () => ghIssues<RawIssue>(["issue", "view", String(number), "-R", repo]);
  const current = await view();
  const have = labelNames(current);
  const haveRaw = rawLabelNames(current);
  // Checked on the fresh labels, so a board that is behind cannot skip a step of the state machine.
  const refusal = moveRefusal(stateLabels, have, to);
  if (refusal) throw new Error(refusal);
  if (to === blockedLabel(config) && !have.includes(to)) {
    const reason = note?.reason?.trim(), needed = note?.needed?.trim();
    if (!reason || !needed) throw new Error("Reason and Needed are both required to block an issue.");
    await postComment(repo, number, renderTemplate(config.blocked.template, { reason, needed }));
  }
  const edits = labelEdits(stateLabels, haveRaw, to);
  if (edits.length) await gh(["issue", "edit", String(number), "-R", repo, ...edits]);
  return toIssue(repo, config, await view());
}


type RawPr = {
  number: number; title: string; url: string; isDraft: boolean; updatedAt: string; headRefName?: string; headRefOid: string; baseRefName?: string; body?: string;
  author: { login: string }; labels: Label[]; statusCheckRollup: Check[];
  reviews: { author: { login: string } | null; state: string; commit?: { oid: string } | null }[];
};

// Plugin start: fill the login and config caches so the first list is already warm. Never waits, never throws.
export function warmListReads(): void {
  void Promise.allSettled([cachedLogin(), reposOf().then((repos) => Promise.allSettled(repos.map(listWorkflow)))]);
}

// Columns: to review / revise / working / pending merge, from the state and verdict labels, the draft flag and my
// approval (logic.ts prColumn).
export async function listPrs(fresh = false, repo?: string) {
  // The login and the configs are read together; both come from the caches when warm. A Retry reads each config again.
  if (fresh) clearWorkflowCache();
  const readWorkflow = fresh ? repoWorkflow : listWorkflow;
  const reposRead = scopeRepos(repo);
  const meRead = cachedLogin();
  const workflowsRead = reposRead.then((repos) => Promise.allSettled(repos.map(readWorkflow)));
  const [repos, me, workflows] = await Promise.all([reposRead, meRead, workflowsRead]);
  // A Retry whose config read failed drops the last good config, so the next ordinary list reports the failure again
  // until a read succeeds, and does not bring the review actions back on the old config.
  if (fresh) repos.forEach((repo, i) => { if (workflows[i].status === "rejected") forgetWorkflow(repo); });
  const merged = mergeRepos(repos, await Promise.allSettled(repos.map(async (repo, i) => {
    const w = workflows[i];
    if (w.status === "rejected") throw w.reason;
    return repoPrs(repo, w.value.workflow, me);
  })));
  // Agent avatars (docs/design.md 2.6): current and archived supervisor ledgers on this host, for every open PR.
  const supervisors: { repo: string; agentId: string }[] = [];
  for (const repo of repos) {
    if (!merged.items.some((p) => p.repo === repo)) continue;
    const r = repoAgents(repo);
    if (r.supervisor) supervisors.push({ repo, agentId: r.supervisor });
    for (const p of merged.items) if (p.repo === repo) p.agents = agentsOf(r, [p.number, ...p.issues]);
  }
  // repos: the repositories this answer covers, so the client never reads "not in the answer" as "no pull requests".
  return { ...merged, repos, errors: [...merged.errors, ...configErrors(workflows)], supervisors };
}

// The For you preview: the engine's fresh snapshot of a configured repository, cut to number, title and URL. It needs no
// login and no config, so it can show while those are slow or failing. Null when there is no usable snapshot.
export async function prPreview(repo: string): Promise<{ repo: string; preview: { at: string; prs: { number: number; title: string; url: string }[] } | null }> {
  await checkRepo(repo);
  const snap = repoSnapshot(repo);
  // A snapshot entry that lacks a number or a title makes the whole preview unusable, not the RPC fail.
  const usable = snap && snap.prs.every((p) => !!p && Number.isInteger(p.number) && typeof p.title === "string");
  return { repo, preview: snap && usable ? { at: snap.at, prs: snap.prs.map((p) => ({ number: p.number, title: p.title, url: `https://github.com/${repo}/pull/${p.number}` })) } : null };
}

async function repoPrs(repo: string, config: Workflow, me: string, live = false): Promise<Pr[]> {
  const { stateLabels, selfApprove, maintainers, branchPrefix } = config;
  const blockedState = blockedLabel(config);
  const owner = repo.split("/")[0];
  const people = [me, ...maintainers.map((m) => (m === "@owner" ? owner : m))].map((m) => m.toLowerCase());
  const trusted = (login: string) => people.includes(login.toLowerCase());
  const snap = live ? null : repoSnapshot(repo);
  const raw: RawPr[] = snap
    ? snap.prs.map((p) => ({
      number: p.number, title: p.title, url: `https://github.com/${repo}/pull/${p.number}`,
      isDraft: p.isDraft, updatedAt: p.updated_at, headRefName: p.headRefName, headRefOid: p.headRefOid, baseRefName: p.baseRefName, body: p.body,
      author: p.author, labels: p.labels, statusCheckRollup: (p.statusCheckRollup ?? []) as Check[],
      reviews: p.reviewItems.filter((r) => r.approved || r.changes || r.commit !== undefined).map((r) => ({
        author: { login: r.login }, state: r.approved ? "APPROVED" : r.changes ? "CHANGES_REQUESTED" : "COMMENTED",
        commit: r.commit ? { oid: r.commit } : null,
      })),
    }))
    : await ghJson<RawPr[]>(["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json",
      "number,title,url,isDraft,updatedAt,headRefName,headRefOid,baseRefName,body,author,labels,statusCheckRollup,reviews"]);
  const snapPrs = snap ? new Map(snap.prs.map((p) => [p.number, p])) : null;
  const snapIssues = snap ? new Map(snap.issues.map((i) => [i.number, i])) : null;
  // An approved PR whose issue is Blocked (a merge GitHub refused, the PR label was never moved) is blocked too: the issue's
  // state decides, so one read of the repository's blocked issues places every PR. A failed read changes nothing.
  const blockedIssues = new Set<number>(blockedState
    ? snap
      ? snap.issues.filter((i) => i.labels.some((l) => l.name === blockedState)).map((i) => i.number)
      : await ghJson<{ number: number }[]>(["issue", "list", "-R", repo, "--state", "open", "--label", blockedState, "--limit", "100", "--json", "number"])
        .then((l) => l.map((i) => i.number)).catch((e) => { ignore("blocked-issue list unavailable; no issue counts as blocked", e); return []; })
    : []);
  const manualIssues = new Set<number>(snap
    ? snap.issues.filter((i) => i.labels.some((l) => l.name === MANUAL_LABEL)).map((i) => i.number)
    : await ghJson<{ number: number }[]>(["issue", "list", "-R", repo, "--state", "open", "--label", MANUAL_LABEL, "--limit", "100", "--json", "number"])
      .then((l) => l.map((i) => i.number)).catch((e) => { ignore("manual-issue list unavailable; no issue counts as manual", e); return []; }));
  const marker = markerRegex(config.blocked.markerPattern);
  const engine = engineRecordsOf(repo);
  const details = detailLoader(repo);
  return Promise.all(raw.map(async (p): Promise<Pr> => {
    const mine = sameName(p.author.login, me);
    const issues = prLinkedIssues(repo, p.headRefName ?? "", mine || trusted(p.author.login) ? p.body ?? "" : "", branchPrefix);
    const blockingIssue = issues.find((n) => blockedIssues.has(n));
    const isBlocked = !!blockedState && (p.labels.some((l) => l.name === blockedState) || blockingIssue !== undefined);
    const state = isBlocked ? blockedState : stateOf(stateLabels, p.labels);
    // Columns read the kit's PendingReview/DesignReview labels; a workflow without PendingReview is placed as unlabeled.
    const states = stateLabels.includes(REVIEW_STATE) ? stateLabels.filter((s) => p.labels.some((l) => canonicalState(l.name) === s)) : [];
    if (isBlocked && !states.includes(BLOCKED_STATE)) states.push(BLOCKED_STATE);
    const shown = cardVerdict(config.labels, labelNames(p));
    const sp = snapPrs?.get(p.number);
    const implIssue = issues.find((n) => engine.bindings.has(n)) ?? issues[0];
    const binding = implIssue !== undefined ? engine.bindings.get(implIssue) : undefined;
    const isManual = p.labels.some((l) => l.name === MANUAL_LABEL) || issues.some((n) => manualIssues.has(n));
    const checks = checksOf(p.statusCheckRollup);
    const designWaits = designMayWait({ isDraft: p.isDraft, blocked: isBlocked, labels: labelNames(p), pr: p.number, issues, runs: engine.runs, queued: engine.queued, binding });
    // Register what this card may read before any await, so the first read sends one request for every card.
    if (!sp?.complete && ((mine && !!selfApprove && !p.isDraft) || designWaits)) details.want(p.number);
    if (blockingIssue !== undefined && !snapIssues?.get(blockingIssue)?.complete) details.want(blockingIssue);
    const prEngine = {
      mergeQueue: engine.mergeQueue,
      runs: engine.runs,
      queued: engine.queued,
      binding: binding ?? null,
      review: engine.reviews.get(p.number) ?? null,
      issues,
    };
    const managed = boardPrManaged({ manual: isManual, states, issues }, stateLabels);
    const { column, approved } = await placePr(
      {
        ...p,
        states,
        verdict: shown,
        checks,
        conflicting: sp?.mergeable === "CONFLICTING",
        manual: isManual,
        managed,
        blocked: isBlocked,
        engine: prEngine,
      },
      { me, mine, selfApprove: selfApprove || null },
      sp?.complete
        ? async () => ({
          comments: sp.comments.map((c) => ({ author: { login: c.login }, body: c.body, createdAt: c.at })),
          commits: sp.headAt ? [{ oid: sp.headRefOid, committedDate: sp.headAt }] : [],
        })
        : async () => (await details.get(p.number)) ?? ghJson<PrDetail>(["pr", "view", String(p.number), "-R", repo, "--json", "comments,commits"]),
    );
    // A design draft's wait counts from its newest apm:design-review marker, not from the last update. It shows only
    // while the draft really waits for the maintainer: not Blocked, no engine work on it (a live or queued run, a bound
    // turn, a queued message) and no maintainer comment after the marker (the revision is on its way).
    const designSince = designWaits
      ? designSinceOf(sp?.complete
        ? sp.comments.map((c) => ({ body: c.body, createdAt: c.at, login: c.login }))
        : await (async () => (await details.get(p.number)) ?? await ghJson<{ comments: { body: string; createdAt: string; author?: { login: string } | null }[] }>(["pr", "view", String(p.number), "-R", repo, "--json", "comments"]))()
          .then((v) => v.comments.map((c) => ({ ...c, login: c.author?.login }))).catch((e) => { ignore("PR comments unavailable; the design date falls back to no comments", e); return []; }),
      (login) => trusted(login))
      : null;
    // The Needed text comes from the blocking issue's newest blocker comment. A PR labeled Blocked whose issue is not
    // blocked has none (an older comment there would be stale); `apm-flow audit` flags that mismatch.
    const reasonOf = blockingIssue;
    const si = reasonOf !== undefined ? snapIssues?.get(reasonOf) : undefined;
    const blocker = reasonOf === undefined ? null
      : si?.complete
        ? (blockerOf(si.items.map((c) => ({ body: c.body })), marker)?.body ?? null)
        : await (async () => (await details.get(reasonOf)) ?? await ghJson<{ comments: { body: string }[] }>(["issue", "view", String(reasonOf), "-R", repo, "--json", "comments"]))()
          .then((v) => blockerOf(v.comments, marker)?.body ?? null).catch((e) => { ignore("blocker comments unavailable; the card shows no Needed text", e); return null; });
    return {
      repo, number: p.number, title: p.title, url: p.url, author: p.author.login, column, approved,
      draft: p.isDraft, changes: changesRequested(p.reviews, me), verdict: shown, blocker,
      progress: (() => {
        const issue = implIssue;
        const planItems = issue !== undefined ? snapIssues?.get(issue)?.items : undefined;
        return progressOf({
          binding: issue !== undefined ? engine.bindings.get(issue) ?? null : null,
          stall: engine.stalls.find((s) => (issue !== undefined && s.issue === issue) || s.pr === p.number) ?? null,
          review: engine.reviews.get(p.number) ?? null,
          runWaits: engine.runWaits.get(p.number) ?? [],
          planned: planItems ? planItems.some((c) => c.body.includes("<!-- apm:plan")) : null,
        });
      })(),
      checks, state, blocked: isBlocked, headSha: p.headRefOid, updatedAt: p.updatedAt, mine,
      selfApprove: mine && selfApprove ? selfApprove : null,
      // Closing keywords count only from a trusted author: anyone can write `Fixes #28` in a PR body.
      issues,
      agents: [],
      manual: isManual,
      managed,
      conflicting: sp?.mergeable === "CONFLICTING",
      designSince,
    };
  }));
}

// Stands in for approval on my own PR: posts the configured comment, refusing others' PRs, closed PRs and a moved head.
export async function selfApprovePr(repo: string, number: number, headSha: string): Promise<void> {
  await checkRepo(repo);
  const { selfApprove } = (await repoWorkflow(repo)).workflow;
  if (!selfApprove) throw new Error(`Approving your own pull requests with a comment is off for ${repo}.`);
  const [pr, me] = await Promise.all([
    ghJson<{ head: { sha: string }; user: { login: string }; state: string }>(["api", `repos/${repo}/pulls/${number}`]),
    whoami(),
  ]);
  if (!sameName(pr.user.login, me)) throw new Error("Only your own pull requests are approved with a comment.");
  if (pr.state.toLowerCase() !== "open") throw new Error(`#${number} is no longer open.`);
  if (pr.head.sha !== headSha) throw new Error(STALE_HEAD);
  await gh(["pr", "comment", String(number), "-R", repo, "--body-file", "-"], selfApprove);
}

// Approval is pinned to the commit the user saw: refuse if the head moved, so unseen code is never approved.
// Uses REST for the pre-check so maintainer actions stay off the GraphQL quota.
export async function approvePr(repo: string, number: number, headSha: string): Promise<void> {
  await checkRepo(repo);
  const [pr, me] = await Promise.all([
    ghJson<{ head: { sha: string }; user: { login: string } }>(["api", `repos/${repo}/pulls/${number}`]),
    whoami(),
  ]);
  if (sameName(pr.user.login, me)) throw new Error("You can't approve your own pull request.");
  const head = pr.head.sha;
  if (head !== headSha) throw new Error(STALE_HEAD);
  await gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], JSON.stringify({ commit_id: head, event: "APPROVE" }));
}

// Sends a PR back as a Request changes review on the head the user saw; the engine reads it as feedback and starts a revise turn.
export async function requestChangesPr(repo: string, number: number, headSha: string, body: string): Promise<void> {
  await checkRepo(repo);
  const [pr, me] = await Promise.all([
    ghJson<{ head: { sha: string }; user: { login: string }; state: string }>(["api", `repos/${repo}/pulls/${number}`]),
    whoami(),
  ]);
  const refused = requestChangesRefusal({ number, state: pr.state, author: pr.user.login, me, head: pr.head.sha }, headSha, body);
  if (refused) throw new Error(refused);
  await gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], requestChangesPayload(pr.head.sha, body));
}

// Accepting a design is marking its draft PR Ready for review (workflow/spec/states.md: the maintainer converts it;
// agents never do). Refused unless it is an open draft labeled DesignReview or PendingReview at the head the user saw,
// whose newest phase marker is apm:design-review: only then does the conversion count as accepting (design-ok).
// A PR already Ready for review is refused too (logic.ts acceptRefusal), except an accepted design whose label move
// failed: then only the label moves. `gh pr ready` takes no commit, so the head is read again after it: if a push
// slipped in, the PR goes back to draft. Then the state label moves to Working, tried twice: once accepted, the card
// is in Working and offers no Accept to retry with.
export async function acceptDesign(repo: string, number: number, headSha: string): Promise<void> {
  await checkRepo(repo);
  const { stateLabels } = (await repoWorkflow(repo)).workflow;
  if (!stateLabels.includes(REVIEW_STATE)) throw new Error(`${repo}'s workflow has no ${REVIEW_STATE} state, so there are no design reviews to accept.`);
  type View = { headRefOid: string; isDraft: boolean; state: string; labels: Label[]; comments: { body: string }[] };
  const view = () => ghJson<View>(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,isDraft,state,labels,comments"]);
  const pr = await view();
  const refused = acceptRefusal({ ...pr, number, labels: labelNames(pr) }, headSha);
  if (refused) throw new Error(refused);
  if (pr.isDraft) {
    await gh(["pr", "ready", String(number), "-R", repo]);
    if ((await view()).headRefOid !== headSha) {
      try {
        await gh(["pr", "ready", "--undo", String(number), "-R", repo]);
      } catch (e) {
        throw new Error(`New commits arrived while accepting, and #${number} could not be put back to draft (${(e as Error).message}). It is Ready for review on commits you have not seen; convert it to draft on GitHub.`);
      }
      throw new Error(STALE_DESIGN);
    }
  }
  // An accepted design is implemented next (states.md: DesignReview -> Working), so it leaves To review now rather
  // than showing as a code review while still labeled DesignReview or PendingReview.
  const edits = stateLabels.includes(WORKING_STATE) ? labelEdits(stateLabels, rawLabelNames(pr), WORKING_STATE) : [];
  if (edits.length) {
    const move = () => gh(["pr", "edit", String(number), "-R", repo, ...edits]);
    try {
      await move().catch(move);
    } catch (e) {
      throw new Error(`Accepted #${number}, but its label could not be moved to ${WORKING_STATE} (${(e as Error).message}). Move it to ${WORKING_STATE} on GitHub.`);
    }
  }
}

type Detail = {
  headRefOid: string; body: string; additions: number; deletions: number; changedFiles: number;
  files: { path: string }[]; statusCheckRollup: Check[]; comments: { body: string; author?: { login: string } | null }[]; labels: Label[];
};

// The quick summary only gathers facts already on GitHub, no model call: size, checks, files, latest verdict comment.
export async function summarize(repo: string, number: number) {
  await checkRepo(repo);
  const { verdictPattern, maintainers, appSlug, assetBranch } = (await repoWorkflow(repo)).workflow;
  const me = await whoami();
  const owner = repo.split("/")[0];
  const d = await ghJson<Detail>(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,body,additions,deletions,changedFiles,files,statusCheckRollup,comments,labels"]);
  let re: RegExp;
  try {
    re = new RegExp(verdictPattern, "i");
  } catch {
    throw new Error(`verdictPattern is not a valid regex: ${verdictPattern}`);
  }
  return {
    headSha: d.headRefOid,
    stats: { additions: d.additions, deletions: d.deletions, changedFiles: d.changedFiles },
    checks: d.statusCheckRollup.map((c) => ({ name: c.name ?? c.context ?? "check", state: result(c).toLowerCase() })),
    files: d.files.map((f) => f.path),
    verdict: verdictComment(d.comments, d.headRefOid, labelNames(d), re, trustedLogins([me, ...maintainers.map((m) => (m === "@owner" ? owner : m))], appSlug)),
    body: d.body.slice(0, 1500),
    images: groupedImagesOf(d.body, repo, number, assetBranch),
  };
}

// The bytes of image `index` of the PR body, read with the user's gh login. See server/pr-images.ts.
export const prImage = (repo: string, number: number, index: number) =>
  readPrImage({
    checkRepo,
    readAssetBranch: async (r) => (await repoWorkflow(r)).workflow.assetBranch,
    readBody: async (r, n) => (await ghJson<{ body: string }>(["pr", "view", String(n), "-R", r, "--json", "body"])).body,
    ghJson,
  }, { repo, number, index });

// Adds or removes the Manual mode label on an issue or PR. When handing a PR back to APM (manual: false), also
// removes Manual from any linked issue carrying it so the PR does not remain stuck in manual mode.
export async function setManual(repo: string, kind: "issue" | "pr", number: number, manual: boolean): Promise<{ manual: boolean }> {
  await checkRepo(repo);
  const addLabel = async (itemKind: "issue" | "pr", n: number) => {
    try {
      await gh([itemKind, "edit", String(n), "-R", repo, "--add-label", MANUAL_LABEL]);
    } catch (e) {
      if (!/not found|does not exist/i.test(String((e as Error).message))) throw e;
      try {
        await gh(["label", "create", MANUAL_LABEL, "--color", MANUAL_LABEL_DEF.color, "--description", MANUAL_LABEL_DEF.description, "-R", repo]);
      } catch (ce) {
        if (!/already exists/i.test(String((ce as Error).message))) throw ce;
      }
      await gh([itemKind, "edit", String(n), "-R", repo, "--add-label", MANUAL_LABEL]);
    }
  };
  const removeLabel = async (itemKind: "issue" | "pr", n: number) => {
    const have = labelNames(await ghJson<{ labels: Label[] }>([itemKind, "view", String(n), "-R", repo, "--json", "labels"]));
    if (have.includes(MANUAL_LABEL)) await gh([itemKind, "edit", String(n), "-R", repo, "--remove-label", MANUAL_LABEL]);
  };
  if (kind === "issue") {
    if (manual) await addLabel("issue", number);
    else await removeLabel("issue", number);
    return { manual };
  }
  if (manual) {
    await addLabel("pr", number);
    return { manual };
  }
  const [config, me, pr] = await Promise.all([
    repoWorkflow(repo).then((r) => r.workflow),
    whoami(),
    ghJson<{ labels: Label[]; headRefName?: string; body?: string; author: { login: string } | null }>(
      ["pr", "view", String(number), "-R", repo, "--json", "labels,headRefName,body,author"],
    ),
  ]);
  if (pr.labels.some((l) => l.name === MANUAL_LABEL)) {
    await gh(["pr", "edit", String(number), "-R", repo, "--remove-label", MANUAL_LABEL]);
  }
  const owner = repo.split("/")[0];
  const people = [me, ...config.maintainers.map((m) => (m === "@owner" ? owner : m))].map((m) => m.toLowerCase());
  const login = pr.author?.login?.toLowerCase() ?? "";
  const trusted = Boolean(login) && people.includes(login);
  const linked = prLinkedIssues(repo, pr.headRefName ?? "", trusted ? pr.body ?? "" : "", config.branchPrefix);
  await Promise.all(linked.map((n) => removeLabel("issue", n).catch((e) => {
    if (!/not found|could not resolve/i.test(String((e as Error).message))) throw e;
  })));
  return { manual };
}

// Repositories the signed-in gh user can open: own, collaborator and organisation repos.
export async function listRepos(): Promise<Repo[]> {
  return parseRepos(await gh(["api", "--paginate", "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
    "--jq", ".[] | {name: .full_name, private: .private, pushedAt: .pushed_at}"]));
}

// One repository's open PRs and blocked issues as the notifier compares them (server/notices.ts): the same reads the
// board lists use. Ready = waiting on the maintainer with checks and the verifier passing.
export async function noticeSnapshot(repo: string): Promise<Snapshot> {
  const { workflow } = await repoWorkflow(repo);
  const me = await whoami();
  const [prs, issues] = await Promise.all([repoPrs(repo, workflow, me, true), repoIssues(repo, workflow, true, false)]);
  const blocked = blockedLabel(workflow);
  const snap = repoSnapshot(repo);
  const snapPrs = new Map((snap?.prs ?? []).map((p) => [p.number, p]));
  const owner = repo.split("/")[0] ?? "";
  const trusted = new Set(trustedLogins([me, ...workflow.maintainers.map((m) => (m === "@owner" ? owner : m))], workflow.appSlug));
  return {
    prs: prs.map((p) => {
      const sp = snapPrs.get(p.number);
      const v = sp?.comments ? latestVerifierVerdict(sp.comments, p.headSha, trusted) : null;
      return {
        number: p.number, title: p.title, headSha: p.headSha,
        ready: p.column === "review" && !p.draft && p.checks === "pass" && p.verdict === "pass",
        ...(v ? { verdictAt: v.at, verdictRun: v.run } : {}),
      };
    }),
    // A split parent waits on its children, and an epic only tracks them: no notification.
    blocked: issues.filter((i) => blocked && i.state === blocked && !i.breakdown && !i.epic).map((i) => ({
      number: i.number, title: i.title, at: i.blocker?.createdAt ?? i.updatedAt,
      needed: neededLine(i.blocker?.body ?? null),
    })),
  };
}

// The first line under the blocker comment's "Needed" heading, when it has one.
const neededLine = (body: string | null) => body?.match(/\*\*Needed\*\*\s*\n+\s*([^\n]+)/)?.[1].trim() ?? null;

// Whether a PR that left the open list was merged, as GitHub says (a closed one is not).
export async function prMerged(repo: string, number: number): Promise<boolean> {
  return (await gh(["pr", "view", String(number), "-R", repo, "--json", "state", "--jq", ".state"])).trim() === "MERGED";
}
