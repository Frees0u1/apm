import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// A blocker comment's first line must start with the marker, so a comment merely quoting it does not count.
export const markerRegex = (pattern: string) => new RegExp(`^(?:${pattern})`, "i");

// Comment posted when a card moves into the blocked state; its first line is the marker that finds it again.
// Markers follow the workflow kit's protocol (workflow/spec/states.md): `<!-- apm:blocked -->` from people,
// `<!-- apm:needs-user -->` from an agent that got stuck.
export const BLOCKED_TEMPLATE = "<!-- apm:blocked -->\n**Reason**\n\n{reason}\n\n**Needed**\n\n{needed}\n";
// The kit's default states, in column order.
export const DEFAULT_STATES = ["Backlog", "Triage", "PendingPick", "Working", "PendingDesign", "PendingReview", "Blocked"];
const blockedSchema = z
  .object({
    // The state label that means "waiting on me". The feature is off when it is not one of stateLabels.
    label: z.string().default("Blocked"),
    // Regex for the first line of the comment that explains a block; the newest match is shown on the card.
    markerPattern: z.string().default("<!-- apm:(blocked|needs-user)"),
    template: z.string().default(BLOCKED_TEMPLATE),
    // Where "Reply & unblock" moves the card; empty means the first state label that is not the blocked one.
    unblockTo: z.string().default("PendingPick"),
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

export const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Use owner/name");

// Repository names are case-insensitive on GitHub: keep the first spelling of each.
export const uniqRepos = (repos: string[]) => repos.filter((r, i) => repos.findIndex((x) => x.toLowerCase() === r.toLowerCase()) === i);

// The legacy config file had a single `repo` at first; read it as `repos: [repo]`. `repos`, when present, wins.
export function upgradeConfig(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { repo, ...rest } = raw as Record<string, unknown>;
  if (!("repos" in rest) && typeof repo === "string" && repo) rest.repos = [repo];
  return rest;
}

// Plugin-level settings only, stored by Paseo (host scope). Workflow rules live in each repository's .github/apm.yml.
export const settingsSchema = z.object({
  // The boards merge every repository listed here; empty means not set up yet.
  repos: z.array(repoName).default([]).transform(uniqRepos),
  // Which logged-in gh account to act as; empty = the active one. GH_TOKEN/GITHUB_TOKEN in the environment are
  // always ignored, so a bot token inherited by the daemon is never used by accident.
  ghUser: z.string().default(""),
  ghPath: z.string().min(1, "Enter the gh command or its full path").default("gh"),
  // Set once the old ~/.config/apm/config.json was imported (or found absent); it is never read again.
  legacyImported: z.boolean().default(false),
});
export type Settings = z.infer<typeof settingsSchema>;
// The one-time import: the old file's repos and gh account fill empty settings; either way it is never read again.
export const importLegacy = (current: Settings, found: Pick<Settings, "repos" | "ghUser" | "ghPath"> | null): Settings =>
  ({ ...current, ...(found && !current.repos.length ? found : {}), legacyImported: true });
export const apmSettings = defineSettings({ id: "apm", scope: "host", version: 1, schema: settingsSchema });

// One repository's workflow, resolved from its .github/apm.yml (server/workflow.ts). Defaults are the kit's.
export const workflowSchema = z.object({
  // Board columns = issue state labels, at most one per open issue; order is column order.
  stateLabels: z.array(z.string().min(1)).min(1, "Add at least one state label").default(DEFAULT_STATES),
  // The newest PR comment whose start matches this regex is shown as the verdict in the summary.
  verdictPattern: z.string().refine((p) => { try { new RegExp(p); return true; } catch { return false; } }, "Not a valid regular expression").default("verdict|review"),
  blocked: blockedSchema.prefault({}),
  // GitHub forbids approving your own PR; this comment stands in for it.
  selfApprove: z.string().trim().refine((s) => !/[\r\n]/.test(s), "Use a single line").default("/approve"),
});
export type Workflow = z.infer<typeof workflowSchema>;
export const DEFAULT_WORKFLOW: Workflow = workflowSchema.parse({});
// Kept for the pure helpers below, which take a repository's workflow.
export type Config = Workflow;

// Checked on save, not on read: a hand-edited stateLabels must not take the boards down, so reads fall back.
export const unblockProblem = (c: Config) => {
  const to = c.blocked.unblockTo;
  return to && (!c.stateLabels.includes(to) || to === c.blocked.label) ? "Use a state label other than the blocked one" : null;
};
export const unblockTarget = (c: Config) =>
  (!unblockProblem(c) && c.blocked.unblockTo) || c.stateLabels.find((s) => s !== c.blocked.label) || null;
export const blockedLabel = (c: Config) => (c.stateLabels.includes(c.blocked.label) ? c.blocked.label : null);

// Fixed server messages the client recognises to pick a dedicated state.
export const GH_SIGNED_OUT = "gh is not signed in";
export const STALE_HEAD = "New commits since you looked. Not approved.";

// Numbers repeat across repositories, so an issue or PR is addressed by repo and number.
export const keyOf = (x: { repo: string; number: number }) => `${x.repo}#${x.number}`;
const ref = { repo: z.string(), number: z.number() };

// One repository failing to load does not hide the others; it is reported here instead.
const repoErrors = z.array(z.object({ repo: z.string(), message: z.string() }));

export const issueSchema = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string().nullable(),
  updatedAt: z.string(),
  // Blocked issues only: the newest blocker comment, body without its marker line; null when none (or not blocked).
  blocker: z.object({ body: z.string(), author: z.string(), createdAt: z.string(), url: z.string() }).nullable(),
  // Blocked issues only: the opening of the issue body, so the reason can be read in context.
  context: z.string().nullable(),
  // Blocked issues only: where "Reply & unblock" moves it in its repository; null when nowhere.
  unblockTo: z.string().nullable(),
});
export type Issue = z.infer<typeof issueSchema>;

export const PR_COLUMNS = ["review", "changes", "approved", "draft"] as const;
export const prSchema = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  column: z.enum(PR_COLUMNS),
  checks: z.enum(["pass", "fail", "pending", "none"]),
  state: z.string().nullable(),
  headSha: z.string(),
  updatedAt: z.string(),
  // Authored by the signed-in user: GitHub refuses to let you approve it.
  mine: z.boolean(),
  // Own PRs only: the repository's approve comment (approveCommand in .github/apm.yml); null otherwise.
  selfApprove: z.string().nullable(),
});
export type Pr = z.infer<typeof prSchema>;

export const repoSchema = z.object({ name: z.string(), private: z.boolean(), pushedAt: z.string().nullable() });
export type Repo = z.infer<typeof repoSchema>;
export const listRepos = defineRpc({ name: "apm.repos", input: z.object({}), output: z.object({ repos: z.array(repoSchema) }) });

// The signed-in gh login; user null with no error means "gh is not signed in".
export const whoami = defineRpc({ name: "apm.whoami", input: z.object({}), output: z.object({ user: z.string().nullable(), error: z.string().nullable() }) });
// Checked before the settings are saved: repositories this gh login cannot read.
export const checkRepos = defineRpc({
  name: "apm.repos.check",
  input: settingsSchema.pick({ repos: true, ghUser: true, ghPath: true }),
  output: z.object({ missing: z.array(z.string()) }),
});
// The old ~/.config/apm/config.json (or APM_CONFIG), for the one-time import; null when there is none.
export const legacyConfig = defineRpc({
  name: "apm.legacy",
  input: z.object({}),
  output: z.object({ found: settingsSchema.pick({ repos: true, ghUser: true, ghPath: true }).nullable(), path: z.string(), error: z.string().nullable() }),
});
export const repoWorkflowSchema = z.object({
  repo: z.string(),
  // file: read from the repository; defaults: neither .github/apm.example.yml nor .github/apm.yml on its default branch.
  source: z.enum(["file", "defaults"]),
  // The file read, e.g. ".github/apm.example.yml"; null with defaults.
  file: z.string().nullable(),
  url: z.string(),
  // Problems in the file; the values in effect fall back to defaults for the keys named here.
  error: z.string().nullable(),
  workflow: workflowSchema,
});
export type RepoWorkflow = z.infer<typeof repoWorkflowSchema>;
export const repoWorkflows = defineRpc({ name: "apm.workflows", input: z.object({}), output: z.object({ workflows: z.array(repoWorkflowSchema) }) });
// states: every repository's state labels in order; blocked: the blocked label when any repository has one.
export const boardIssues = defineRpc({
  name: "apm.issues",
  input: z.object({}),
  output: z.object({ issues: z.array(issueSchema), errors: repoErrors, states: z.array(z.string()), blocked: z.string().nullable() }),
});
// reason and needed are required when `to` is the blocked label; the server posts the blocker comment before moving.
export const moveIssue = defineRpc({
  name: "apm.issue.move",
  input: z.object({ ...ref, to: z.string(), reason: z.string().optional(), needed: z.string().optional() }),
  output: issueSchema,
});
export const commentIssue = defineRpc({
  name: "apm.issue.comment",
  // unblock: after the comment, move the card from the blocked label to the repository's unblockTarget().
  input: z.object({ ...ref, body: z.string().trim().min(1), unblock: z.boolean().optional() }),
  output: z.object({ movedTo: z.string().nullable() }),
});
export const boardPrs = defineRpc({ name: "apm.prs", input: z.object({}), output: z.object({ prs: z.array(prSchema), errors: repoErrors }) });
export const approvePr = defineRpc({
  name: "apm.approve",
  input: z.object({ ...ref, headSha: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});
// Posts the repository's approve comment on the user's own open PR, pinned to the head they saw like approvePr.
export const selfApprovePr = defineRpc({
  name: "apm.pr.self-approve",
  input: z.object({ ...ref, headSha: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});
export const prSummary = defineRpc({
  name: "apm.summary",
  input: z.object(ref),
  output: z.object({
    headSha: z.string(),
    stats: z.string(),
    checks: z.array(z.string()),
    files: z.array(z.string()),
    verdict: z.string().nullable(),
    body: z.string(),
  }),
});
