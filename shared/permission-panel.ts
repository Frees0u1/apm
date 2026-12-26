import { z } from "zod";

// The permission settings panel's data (workflow/spec/permissions.md, "The board's permission panel"): the effective
// rule list of each role (`apm-flow permissions rules --json`), the user entries (`permissions entry list --json`) and the
// 7-day match count of a new entry (`permissions replay --match … --json`).

export const PERMISSION_DECISIONS = ["allow", "ask", "deny"] as const;
export type PermissionDecision = (typeof PERMISSION_DECISIONS)[number];
export const PERMISSION_SCOPES = ["local", "repo"] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];
// The roles an entry may name, `*` for every role.
export const PERMISSION_ROLES = ["implementer", "setup", "verifier", "reviewer", "planner", "follow-up", "supervisor", "*"] as const;

// One row of a role's list, in the order the broker checks it. `layer` tells a user entry from the read-only rows.
export const ruleRowSchema = z.object({
  order: z.number(), layer: z.enum(["tier0", "grant", "entry", "config", "kit", "capability", "runtime"]), decision: z.enum(PERMISSION_DECISIONS),
  pattern: z.string(), source: z.string(), file: z.string().nullable(), note: z.string().optional(),
});
export type RuleRow = z.infer<typeof ruleRowSchema>;
export const ruleListSchema = z.object({ role: z.string(), policy: z.string(), entries: z.array(ruleRowSchema) });
export type RuleList = z.infer<typeof ruleListSchema>;

// A user entry of any source. `legacy` marks a grant or a rule with no id (an old format that keeps working).
export const permissionEntrySchema = z.object({
  id: z.string(), role: z.string(), match: z.string(), grammar: z.enum(["glob", "rule"]), decision: z.enum(PERMISSION_DECISIONS), scope: z.enum(PERMISSION_SCOPES),
  source: z.string(), until: z.string().optional(), reason: z.string().optional(), by: z.string().optional(), at: z.string().optional(), provider: z.string().optional(), legacy: z.boolean().optional(),
});
export type PermissionEntry = z.infer<typeof permissionEntrySchema>;

// How many requests of the window a candidate entry matches; `unjudged` had no worktree to judge them in.
export const replayPreviewSchema = z.object({ matched: z.number(), total: z.number(), unjudged: z.number(), skipped: z.number() });
export type ReplayPreview = z.infer<typeof replayPreviewSchema>;

// The entry a maintainer writes on the board. `for` is a duration (`2h`, `7d`), `until` a time; at most one.
export const permissionEntryInput = z.object({
  role: z.enum(PERMISSION_ROLES), match: z.string().trim().min(1), decision: z.enum(PERMISSION_DECISIONS), scope: z.enum(PERMISSION_SCOPES),
  for: z.string().min(1).optional(), until: z.string().min(1).optional(), reason: z.string().optional(),
});
export type PermissionEntryInput = z.infer<typeof permissionEntryInput>;

// The 7-day match count of an edited pattern on a permission card (`permissions match --json`). `coversRequest` is null
// when no run and request were given.
export const permissionMatchSchema = z.object({ count: z.number(), window: z.string(), coversRequest: z.boolean().nullable() });
export type PermissionMatch = z.infer<typeof permissionMatchSchema>;

// The input of the match read: the role, pattern and decision of the edit, and the run and request it must cover.
export const permissionMatchShape = {
  role: z.string().min(1), pattern: z.string().min(1), decision: z.enum(PERMISSION_DECISIONS).optional(), run: z.string().optional(), request: z.string().optional(),
};

// The optional entry fields of `apm.permission.respond` (the card's editor). The engine refuses them for any answer but `always`.
export const permissionAnswerEntryShape = {
  pattern: z.string().min(1).optional(), decision: z.enum(PERMISSION_DECISIONS).optional(), role: z.string().min(1).optional(), scope: z.enum(PERMISSION_SCOPES).optional(),
};

// The edited entry of "Always allow" on a permission card: each field is sent only when it is set.
export type PermissionAnswerEntry = { pattern?: string; decision?: PermissionDecision; role?: string; scope?: PermissionScope };
