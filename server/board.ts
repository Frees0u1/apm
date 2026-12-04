import { blockedLabel, markerRegex, STALE_HEAD, unblockTarget, type Config, type Issue, type Pr, type Repo } from "../shared/contracts";
import { blockerOf, bodyExcerpt, type Check, checksOf, labelEdits, mergeRepos, parseRepos, prColumn, renderTemplate, result, selfApproved } from "./logic";
import { readConfig } from "./config";
import { checkRepo, gh, ghJson, reposOf, whoami } from "./gh";

type Label = { name: string };
const stateOf = (states: string[], labels: Label[]) => states.find((s) => labels.some((l) => l.name === s)) ?? null;

type RawIssue = { number: number; title: string; url: string; labels: Label[]; updatedAt: string };
const ISSUE_FIELDS = "number,title,url,labels,updatedAt";
const toIssue = (repo: string, states: string[], i: RawIssue): Issue => ({
  repo, number: i.number, title: i.title, url: i.url, state: stateOf(states, i.labels), updatedAt: i.updatedAt, blocker: null, context: null,
});

export async function listIssues() {
  const [repos, config] = await Promise.all([reposOf(), readConfig()]);
  return mergeRepos(repos, await Promise.allSettled(repos.map((repo) => repoIssues(repo, config))));
}

async function repoIssues(repo: string, config: Config): Promise<Issue[]> {
  const raw = await ghJson<RawIssue[]>(["issue", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", ISSUE_FIELDS]);
  const issues = raw.map((i) => toIssue(repo, config.stateLabels, i));
  // Comments are fetched only for blocked issues, to show what is needed from the user.
  const blocked = blockedLabel(config);
  const marker = markerRegex(config.blocked.markerPattern);
  await Promise.all(issues.filter((i) => blocked && i.state === blocked).map(async (i) => {
    type Comment = { body: string; author: { login: string } | null; createdAt: string; url: string };
    const { comments, body } = await ghJson<{ comments: Comment[]; body: string }>(["issue", "view", String(i.number), "-R", repo, "--json", "comments,body"]);
    i.context = bodyExcerpt(body);
    const hit = blockerOf(comments, marker);
    i.blocker = hit && { body: hit.body, author: hit.author?.login ?? "ghost", createdAt: hit.createdAt, url: hit.url };
  }));
  return issues;
}

const postComment = (repo: string, number: number, body: string) =>
  gh(["issue", "comment", String(number), "-R", repo, "--body-file", "-"], body);

// The reply RPC exists for the Blocked sheet only, so it refuses issues that are not blocked right now.
// With unblock, the comment goes first and the label moves only after it posted.
export async function replyBlocked(repo: string, number: number, body: string, unblock: boolean): Promise<string | null> {
  const [config] = await Promise.all([readConfig(), checkRepo(repo)]);
  const blocked = blockedLabel(config);
  const have = (await ghJson<{ labels: Label[] }>(["issue", "view", String(number), "-R", repo, "--json", "labels"])).labels.map((l) => l.name);
  if (!blocked || !have.includes(blocked)) throw new Error(`#${number} is not blocked any more, so the reply was not sent. Refresh the board.`);
  const to = unblock ? unblockTarget(config) : null;
  if (unblock && !to) throw new Error("No state to unblock to. Set one in Settings.");
  await postComment(repo, number, body);
  if (to) {
    const edits = labelEdits(config.stateLabels, have, to);
    if (edits.length) await gh(["issue", "edit", String(number), "-R", repo, ...edits]);
  }
  return to;
}

// Dropping on a column swaps the state label: read fresh labels and remove only other state labels, so an issue keeps at most one state.
// Moving into the blocked label posts the blocker comment first; if that fails, nothing moves.
export async function moveIssue(repo: string, number: number, to: string, note?: { reason?: string; needed?: string }): Promise<Issue> {
  const config = await readConfig();
  await checkRepo(repo);
  const { stateLabels } = config;
  if (!stateLabels.includes(to)) throw new Error(`"${to}" is not a configured state column.`);
  const view = () => ghJson<RawIssue>(["issue", "view", String(number), "-R", repo, "--json", ISSUE_FIELDS]);
  const have = (await view()).labels.map((l) => l.name);
  if (to === blockedLabel(config) && !have.includes(to)) {
    const reason = note?.reason?.trim(), needed = note?.needed?.trim();
    if (!reason || !needed) throw new Error("Reason and Needed are both required to block an issue.");
    await postComment(repo, number, renderTemplate(config.blocked.template, { reason, needed }));
  }
  const edits = labelEdits(stateLabels, have, to);
  if (edits.length) await gh(["issue", "edit", String(number), "-R", repo, ...edits]);
  return toIssue(repo, stateLabels, await view());
}


type RawPr = {
  number: number; title: string; url: string; isDraft: boolean; updatedAt: string; headRefOid: string;
  author: { login: string }; labels: Label[]; statusCheckRollup: Check[];
  reviews: { author: { login: string } | null; state: string }[];
};

// Columns follow my latest verdict: draft / changes requested / approved / everything else awaits my review.
export async function listPrs() {
  const [repos, config, me] = await Promise.all([reposOf(), readConfig(), whoami()]);
  return mergeRepos(repos, await Promise.allSettled(repos.map((repo) => repoPrs(repo, config, me))));
}

type OwnDetail = { comments: { author: { login: string } | null; body: string; createdAt: string }[]; commits: { oid: string; committedDate: string }[] };

async function repoPrs(repo: string, { stateLabels, selfApprove }: Config, me: string): Promise<Pr[]> {
  const raw = await ghJson<RawPr[]>(["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json",
    "number,title,url,isDraft,updatedAt,headRefOid,author,labels,statusCheckRollup,reviews"]);
  return Promise.all(raw.map(async (p): Promise<Pr> => {
    const mine = p.author.login.toLowerCase() === me.toLowerCase();
    let column = prColumn(p, me);
    // My own PRs: comments and commits are fetched for these only, to place them by my self-approve comment.
    if (mine && selfApprove && !p.isDraft) {
      const d = await ghJson<OwnDetail>(["pr", "view", String(p.number), "-R", repo, "--json", "comments,commits"]);
      const head = d.commits.find((c) => c.oid === p.headRefOid) ?? d.commits.at(-1);
      column = head && selfApproved(d.comments, me, selfApprove, head.committedDate) ? "approved" : "review";
    }
    return {
      repo, number: p.number, title: p.title, url: p.url, author: p.author.login, column,
      checks: checksOf(p.statusCheckRollup), state: stateOf(stateLabels, p.labels), headSha: p.headRefOid, updatedAt: p.updatedAt, mine,
    };
  }));
}

// Stands in for approval on my own PR: posts the configured comment, refusing others' PRs, closed PRs and a moved head.
export async function selfApprovePr(repo: string, number: number, headSha: string): Promise<void> {
  const [{ selfApprove }] = await Promise.all([readConfig(), checkRepo(repo)]);
  if (!selfApprove) throw new Error("Approving your own pull requests with a comment is turned off in Settings.");
  const [pr, me] = await Promise.all([
    ghJson<{ headRefOid: string; author: { login: string }; state: string }>(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,author,state"]),
    whoami(),
  ]);
  if (pr.author.login.toLowerCase() !== me.toLowerCase()) throw new Error("Only your own pull requests are approved with a comment.");
  if (pr.state !== "OPEN") throw new Error(`#${number} is no longer open.`);
  if (pr.headRefOid !== headSha) throw new Error(STALE_HEAD);
  await gh(["pr", "comment", String(number), "-R", repo, "--body-file", "-"], selfApprove);
}

// Approval is pinned to the commit the user saw: refuse if the head moved, so unseen code is never approved.
export async function approvePr(repo: string, number: number, headSha: string): Promise<void> {
  await checkRepo(repo);
  const [pr, me] = await Promise.all([
    ghJson<{ headRefOid: string; author: { login: string } }>(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,author"]),
    whoami(),
  ]);
  if (pr.author.login.toLowerCase() === me.toLowerCase()) throw new Error("You can't approve your own pull request.");
  const head = pr.headRefOid;
  if (head !== headSha) throw new Error(STALE_HEAD);
  await gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], JSON.stringify({ commit_id: head, event: "APPROVE" }));
}

type Detail = {
  headRefOid: string; body: string; additions: number; deletions: number; changedFiles: number;
  files: { path: string }[]; statusCheckRollup: Check[]; comments: { body: string }[];
};

// The quick summary only gathers facts already on GitHub, no model call: size, checks, files, latest verdict comment.
export async function summarize(repo: string, number: number) {
  const [, { verdictPattern }] = await Promise.all([checkRepo(repo), readConfig()]);
  const d = await ghJson<Detail>(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,body,additions,deletions,changedFiles,files,statusCheckRollup,comments"]);
  let re: RegExp;
  try {
    re = new RegExp(verdictPattern, "i");
  } catch {
    throw new Error(`verdictPattern is not a valid regex: ${verdictPattern}`);
  }
  return {
    headSha: d.headRefOid,
    stats: `+${d.additions} −${d.deletions} · ${d.changedFiles} ${d.changedFiles === 1 ? "file" : "files"}`,
    checks: d.statusCheckRollup.map((c) => `${c.name ?? c.context ?? "check"}: ${result(c).toLowerCase()}`),
    files: d.files.map((f) => f.path),
    verdict: d.comments.filter((c) => re.test(c.body.slice(0, 80))).at(-1)?.body ?? null,
    body: d.body.slice(0, 1500),
  };
}

// Repositories the signed-in gh user can open: own, collaborator and organisation repos.
export async function listRepos(): Promise<Repo[]> {
  return parseRepos(await gh(["api", "--paginate", "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
    "--jq", ".[] | {name: .full_name, private: .private, pushedAt: .pushed_at}"]));
}
