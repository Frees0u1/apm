import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Config file ~/.config/apm/config.json (override with APM_CONFIG). Defaults work for any GitHub repo.
export const configSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Use owner/name").or(z.literal("")).default(""),
  // Board columns = issue state labels, at most one per open issue; order is column order.
  stateLabels: z.array(z.string().min(1)).min(1, "Add at least one state label").default(["Backlog", "Todo", "In progress", "In review"]),
  // Which logged-in gh account to act as; empty = the active one. GH_TOKEN/GITHUB_TOKEN in the environment are
  // always ignored, so a bot token inherited by the daemon is never used by accident.
  ghUser: z.string().default(""),
  ghPath: z.string().min(1, "Enter the gh command or its full path").default("gh"),
  // The newest PR comment whose start matches this regex is shown as the verdict in the summary.
  verdictPattern: z.string().default("verdict|review"),
});
export type Config = z.infer<typeof configSchema>;

// Fixed server messages the client recognises to pick a dedicated state.
export const GH_SIGNED_OUT = "gh is not signed in";
export const STALE_HEAD = "New commits since you looked. Not approved.";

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

export const repoSchema = z.object({ name: z.string(), private: z.boolean(), pushedAt: z.string().nullable() });
export type Repo = z.infer<typeof repoSchema>;
export const listRepos = defineRpc({ name: "apm.repos", input: z.object({}), output: z.object({ repos: z.array(repoSchema) }) });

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
