import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// A blocker comment's first line must start with the marker, so a comment merely quoting it does not count.
export const markerRegex = (pattern: string) => new RegExp(`^(?:${pattern})`, "i");

// Comment posted when a card moves into the blocked state; its first line is the marker that finds it again.
export const BLOCKED_TEMPLATE = "<!-- blocked -->\n**Reason**\n\n{reason}\n\n**Needed**\n\n{needed}\n";
const blockedSchema = z
  .object({
    // The state label that means "waiting on me". The feature is off when it is not one of stateLabels.
    label: z.string().default("Blocked"),
    // Regex for the first line of the comment that explains a block; the newest match is shown on the card.
    markerPattern: z.string().default("<!-- blocked"),
    template: z.string().default(BLOCKED_TEMPLATE),
  })
  .superRefine((b, ctx) => {
    let re: RegExp;
    try {
      re = markerRegex(b.markerPattern);
    } catch {
      return ctx.addIssue({ code: "custom", path: ["markerPattern"], message: "Not a valid regular expression" });
    }
    if (!re.test(b.template.split("\n", 1)[0].trim())) ctx.addIssue({ code: "custom", path: ["template"], message: "The first line must match the marker pattern" });
    else if (!b.template.includes("{reason}") || !b.template.includes("{needed}")) ctx.addIssue({ code: "custom", path: ["template"], message: "Include {reason} and {needed}" });
  });

// Config file ~/.config/apm/config.json (override with APM_CONFIG). Defaults work for any GitHub repo.
export const configSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Use owner/name").or(z.literal("")).default(""),
  // Board columns = issue state labels, at most one per open issue; order is column order.
  stateLabels: z.array(z.string().min(1)).min(1, "Add at least one state label").default(["Backlog", "Todo", "In progress", "Blocked", "In review"]),
  // Which logged-in gh account to act as; empty = the active one. GH_TOKEN/GITHUB_TOKEN in the environment are
  // always ignored, so a bot token inherited by the daemon is never used by accident.
  ghUser: z.string().default(""),
  ghPath: z.string().min(1, "Enter the gh command or its full path").default("gh"),
  // The newest PR comment whose start matches this regex is shown as the verdict in the summary.
  verdictPattern: z.string().default("verdict|review"),
  blocked: blockedSchema.prefault({}),
});
export type Config = z.infer<typeof configSchema>;
export const blockedLabel = (c: Config) => (c.stateLabels.includes(c.blocked.label) ? c.blocked.label : null);

// Fixed server messages the client recognises to pick a dedicated state.
export const GH_SIGNED_OUT = "gh is not signed in";
export const STALE_HEAD = "New commits since you looked. Not approved.";

export const issueSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string().nullable(),
  updatedAt: z.string(),
  // Blocked issues only: the newest blocker comment without its marker line; null when none (or not blocked).
  blocker: z.string().nullable(),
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
// reason and needed are required when `to` is the blocked label; the server posts the blocker comment before moving.
export const moveIssue = defineRpc({
  name: "apm.issue.move",
  input: z.object({ number: z.number(), to: z.string(), reason: z.string().optional(), needed: z.string().optional() }),
  output: issueSchema,
});
export const commentIssue = defineRpc({
  name: "apm.issue.comment",
  input: z.object({ number: z.number(), body: z.string().trim().min(1) }),
  output: z.object({ ok: z.literal(true) }),
});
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
