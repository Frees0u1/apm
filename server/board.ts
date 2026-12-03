import type { Issue, Pr } from "../shared/contracts";
import { type Check, checksOf, labelEdits, prColumn, result } from "./logic";
import { readConfig } from "./config";
import { gh, ghJson, repoOf, whoami } from "./gh";

type Label = { name: string };
const stateOf = (states: string[], labels: Label[]) => states.find((s) => labels.some((l) => l.name === s)) ?? null;

type RawIssue = { number: number; title: string; url: string; labels: Label[]; updatedAt: string };
const ISSUE_FIELDS = "number,title,url,labels,updatedAt";
const toIssue = (states: string[], i: RawIssue): Issue => ({
  number: i.number, title: i.title, url: i.url, state: stateOf(states, i.labels), updatedAt: i.updatedAt,
});

export async function listIssues(): Promise<Issue[]> {
  const [repo, { stateLabels }] = await Promise.all([repoOf(), readConfig()]);
  const raw = await ghJson<RawIssue[]>(["issue", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", ISSUE_FIELDS]);
  return raw.map((i) => toIssue(stateLabels, i));
}

// 拖到某列 = 把状态标签换成那一列：读最新标签，只摘其它状态标签，保持「至多一个状态」。
export async function moveIssue(number: number, to: string): Promise<Issue> {
  const [repo, { stateLabels }] = await Promise.all([repoOf(), readConfig()]);
  if (!stateLabels.includes(to)) throw new Error(`「${to}」不是配置里的状态列。`);
  const view = () => ghJson<RawIssue>(["issue", "view", String(number), "-R", repo, "--json", ISSUE_FIELDS]);
  const have = (await view()).labels.map((l) => l.name);
  const edits = labelEdits(stateLabels, have, to);
  if (edits.length) await gh(["issue", "edit", String(number), "-R", repo, ...edits]);
  return toIssue(stateLabels, await view());
}


type RawPr = {
  number: number; title: string; url: string; isDraft: boolean; updatedAt: string; headRefOid: string;
  author: { login: string }; labels: Label[]; statusCheckRollup: Check[];
  reviews: { author: { login: string } | null; state: string }[];
};

// 列按「我最新一次的评审结论」分：草稿 / 我要求修改 / 我已批准 / 其余都等我评审。
export async function listPrs(): Promise<Pr[]> {
  const [repo, { stateLabels }, me] = await Promise.all([repoOf(), readConfig(), whoami()]);
  const raw = await ghJson<RawPr[]>(["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json",
    "number,title,url,isDraft,updatedAt,headRefOid,author,labels,statusCheckRollup,reviews"]);
  return raw.map((p) => {
    return {
      number: p.number, title: p.title, url: p.url, author: p.author.login, column: prColumn(p, me),
      checks: checksOf(p.statusCheckRollup), state: stateOf(stateLabels, p.labels), headSha: p.headRefOid, updatedAt: p.updatedAt,
    };
  });
}

// 批准钉在用户看到的 commit：head 变了就拒绝，避免批准没看过的代码。
export async function approvePr(number: number, headSha: string): Promise<void> {
  const repo = await repoOf();
  const head = (await gh(["pr", "view", String(number), "-R", repo, "--json", "headRefOid", "--jq", ".headRefOid"])).trim();
  if (head !== headSha) throw new Error("你查看之后 PR 有新提交，刷新后再批准。");
  await gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], JSON.stringify({ commit_id: head, event: "APPROVE" }));
}

type Detail = {
  headRefOid: string; body: string; additions: number; deletions: number; changedFiles: number;
  files: { path: string }[]; statusCheckRollup: Check[]; comments: { body: string }[];
};

// 快速总结只整理 GitHub 上已有的事实，不调模型：规模、检查、改动文件、最近一条结论评论。
export async function summarize(number: number) {
  const [repo, { verdictPattern }] = await Promise.all([repoOf(), readConfig()]);
  const d = await ghJson<Detail>(["pr", "view", String(number), "-R", repo, "--json", "headRefOid,body,additions,deletions,changedFiles,files,statusCheckRollup,comments"]);
  let re: RegExp;
  try {
    re = new RegExp(verdictPattern, "i");
  } catch {
    throw new Error(`verdictPattern 不是合法正则：${verdictPattern}`);
  }
  return {
    headSha: d.headRefOid,
    stats: `${d.changedFiles} 个文件，+${d.additions} −${d.deletions}`,
    checks: d.statusCheckRollup.map((c) => `${c.name ?? c.context ?? "check"}：${result(c)}`),
    files: d.files.map((f) => f.path),
    verdict: d.comments.filter((c) => re.test(c.body.slice(0, 80))).at(-1)?.body ?? null,
    body: d.body.slice(0, 1500),
  };
}
