import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// 配置文件 ~/.config/apm/config.json（可用 APM_CONFIG 指定路径）；缺省值对任何 GitHub 仓库都通用。
export const configSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/name").or(z.literal("")).default(""),
  // 看板的列 = issue 上的状态标签，一个 open issue 至多一个；顺序即列顺序。
  stateLabels: z.array(z.string().min(1)).min(1).default(["Backlog", "Todo", "In progress", "In review"]),
  // 以哪个 gh 账号操作；空 = gh 当前登录账号。无论哪种，都会忽略环境里的 GH_TOKEN/GITHUB_TOKEN，
  // 以免 daemon 继承了机器人令牌而用错身份。
  ghUser: z.string().default(""),
  ghPath: z.string().default("gh"),
  // PR 评论里匹配这个正则的最新一条，当作「裁决/评审结论」显示在总结里。
  verdictPattern: z.string().default("verdict|review|裁决|复核"),
});
export type Config = z.infer<typeof configSchema>;

export const issueSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string().nullable(),
  updatedAt: z.string(),
});
export type Issue = z.infer<typeof issueSchema>;

export const PR_COLUMNS = ["review", "changes", "approved", "draft"] as const;
export const prSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  column: z.enum(PR_COLUMNS),
  checks: z.enum(["pass", "fail", "pending", "none"]),
  state: z.string().nullable(),
  headSha: z.string(),
  updatedAt: z.string(),
});
export type Pr = z.infer<typeof prSchema>;

export const getConfig = defineRpc({
  name: "apm.config.get",
  input: z.object({}),
  output: z.object({ config: configSchema, path: z.string(), user: z.string().nullable(), error: z.string().nullable() }),
});
export const saveConfig = defineRpc({ name: "apm.config.save", input: configSchema, output: z.object({ ok: z.literal(true) }) });
export const boardIssues = defineRpc({ name: "apm.issues", input: z.object({}), output: z.object({ issues: z.array(issueSchema) }) });
export const moveIssue = defineRpc({ name: "apm.issue.move", input: z.object({ number: z.number(), to: z.string() }), output: issueSchema });
export const boardPrs = defineRpc({ name: "apm.prs", input: z.object({}), output: z.object({ prs: z.array(prSchema) }) });
export const approvePr = defineRpc({
  name: "apm.approve",
  input: z.object({ number: z.number(), headSha: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});
export const prSummary = defineRpc({
  name: "apm.summary",
  input: z.object({ number: z.number() }),
  output: z.object({
    headSha: z.string(),
    stats: z.string(),
    checks: z.array(z.string()),
    files: z.array(z.string()),
    verdict: z.string().nullable(),
    body: z.string(),
  }),
});
