// The pure steps of the permission settings panel (client/PermissionSettings.tsx): which rows of a role's list a
// maintainer may edit, the three lists in broker order, and what the Add and Edit form may change. No React, so node tests run it.
import { PERMISSION_DECISIONS, type PermissionDecision, type PermissionEntry, type PermissionEntryInput, type PermissionScope, type RuleList, type RuleRow } from "../shared/permission-panel.ts";

// A row of a role's list; `entry` is the user entry behind it when the maintainer may edit or remove it.
export type PanelRow = { row: RuleRow; entry: PermissionEntry | null };
type RoleLists = Record<PermissionDecision, PanelRow[]>;

// Only these layers hold what a user wrote. The kit's rules, the Tier 0 invariants, the capability rows and the runtime rows are read-only.
const USER_LAYERS = new Set(["entry", "grant", "config"]);

// Config rows lack IDs. Only a unique selector identifies an editable entry.


const owners = ["repo", "local", "runtime", "kit", "unknown"] as const;
function ownerOf(row: RuleRow) {
  switch (row.source) {
    case "entry": case "grant": case "profile": case "local-rules": return "local";
    case "repo": case "runtime": case "kit": return row.source;
    default: return "unknown";
  }
}

// Only the entries of this machine have write controls. A kit rule is built in, a shared rule changes by PR, and a runtime rule is temporary.
export const writableOwner = (owner: (typeof owners)[number]) => owner === "local";

export const appliesToAll = ({ row, entry }: PanelRow) => entry?.role === "*" || !!row.note?.includes("any role");

export function byOwner(rows: PanelRow[]) {
  return owners.map((owner) => ({ owner, rows: rows.filter(({ row }) => ownerOf(row) === owner) })).filter((g) => g.rows.length);
}

function entryOf(row: RuleRow, role: string, entries: PermissionEntry[], profile?: string | null): PermissionEntry | null {
  if (!USER_LAYERS.has(row.layer)) return null;
  if (row.layer !== "config") {
    const id = row.note?.split("; ")[0];
    if (row.source !== row.layer || !id) return null;
    return entries.find((e) => e.id === id && e.source === (row.layer === "grant" ? "grants" : "entries")) ?? null;
  }
  const profileSource = row.source === "profile" && profile ? `profile:${profile}` : null;
  const source = row.source === "repo" || row.source === "local-rules" ? row.source : profileSource;
  if (!source) return null;
  const anyRole = row.note?.includes("any role") ?? false;
  const matches = entries.filter((e) => e.source === source && e.grammar === "rule" && e.match === row.pattern && e.decision === row.decision && e.role === (anyRole ? "*" : role));
  return matches.length === 1 ? matches[0] : null;
}

// The three lists of one role, each in broker order (the order of the list).
export function groupRules(list: RuleList, entries: PermissionEntry[], profile?: string | null): RoleLists {
  const out: RoleLists = { allow: [], ask: [], deny: [] };
  for (const row of [...list.entries].sort((a, b) => a.order - b.order)) out[row.decision].push({ row, entry: entryOf(row, list.role, entries, profile) });
  return out;
}

// Overrides share a file. Only the row note identifies its own expiry.
export function runtimeExpiry(row: RuleRow) {
  if (row.source !== "runtime") return;
  return row.note?.match(/(?:^|; )until ([^;]+)/)?.[1];




}

export const kitCount = (lists: RoleLists) => PERMISSION_DECISIONS.reduce((n, d) => n + lists[d].filter((r) => r.row.source === "kit").length, 0);

export type Expiry = "keep" | "none" | "1h" | "1d" | "7d";
export type Form = { role: string; scope: PermissionScope; decision: PermissionDecision; match: string; reason: string; expiry: Expiry };

export const emptyForm = (role: string): Form => ({ role: role || "implementer", scope: "local", decision: "ask", match: "", reason: "", expiry: "none" });
export const formOf = (e: PermissionEntry): Form => ({ role: e.role, scope: e.scope, decision: e.decision, match: e.match, reason: e.reason ?? "", expiry: e.until ? "keep" : "none" });

// What the store allows on an edit (workflow/lib/config/store.mjs): the role and the scope of an entry stay, and an entry of the
// old `grants` list stays an allow. A repository entry has no `*` role and no expiry, and neither has any rule (also a profile's,
// which is saved on this machine): the store refuses `until` on a rule.
export function limits(entry: PermissionEntry | null, scope: PermissionScope) {
  return { roleFixed: !!entry, scopeFixed: !!entry, decisionFixed: entry?.source === "grants", repoOnlyRoles: scope === "repo", noExpiry: scope === "repo" || entry?.grammar === "rule" };
}

const ROLES = ["implementer", "setup", "verifier", "reviewer", "planner", "follow-up", "supervisor", "*"];

// The chips each group of the sheet offers. On an edit the role and the scope show their fixed value alone, and an old grant
// shows Allow alone. The expiry offers "keep" while the entry has one.
export function choices(entry: PermissionEntry | null, f: Form) {
  const decisions = limits(entry, f.scope).decisionFixed ? (["allow"] as PermissionDecision[]) : [...PERMISSION_DECISIONS];
  const expiries: Expiry[] = [...(entry?.until ? (["keep"] as const) : []), "none", "1h", "1d", "7d"];
  // A new entry is local: a shared (repo) rule changes by PR, so the form does not offer that scope. An edit shows its own scope alone.
  return { decisions, roles: entry ? [f.role] : ROLES, scopes: entry ? [f.scope] : (["local"] as PermissionScope[]), expiries };
}

// A change of the form. A repository entry has no expiry, so moving to that scope drops the one chosen.
export const patchForm = (f: Form, patch: Partial<Form>): Form => ({ ...f, ...patch, ...(patch.scope === "repo" ? { expiry: "none" as const } : {}) });

// The bare glob of a match that starts with `command `, else null. Mirrors localCommandBare in workflow/lib/config/permission-entries.mjs.
export function localCommandBare(match: string): string | null {
  const bare = /^command\s+(.+)$/s.exec(match.trim())?.[1].trim();
  // `command -v node` is the shell builtin with a flag: a real command line, not the rule form.
  return bare && !bare.startsWith("-") ? bare : null;
}

type FormError = "match" | "repoRole" | "repoExpiry" | "localCommandPrefix";
// A local glob entry matches the command text, so `command <glob>` matches no request. An edit follows the grammar of its
// entry: a rule (repository, local-rules or profile) keeps the prefix. A new entry is a glob entry when its scope is local.
export function formErrors(f: Form, entry: PermissionEntry | null = null): FormError[] {
  const out: FormError[] = [];
  if (!f.match.trim()) out.push("match");
  if ((entry ? entry.grammar === "glob" : f.scope === "local") && localCommandBare(f.match)) out.push("localCommandPrefix");
  if (f.scope === "repo" && f.role === "*") out.push("repoRole");
  if (f.scope === "repo" && f.expiry !== "none" && f.expiry !== "keep") out.push("repoExpiry");
  return out;
}

const DURATION: Record<Exclude<Expiry, "keep" | "none">, string> = { "1h": "1h", "1d": "1d", "7d": "7d" };

// The add call's entry. An expiry the form leaves at "none" is left out.
export function addInput(f: Form): PermissionEntryInput {
  const expiry = f.expiry === "keep" || f.expiry === "none" ? {} : { for: DURATION[f.expiry] };
  return { role: f.role as PermissionEntryInput["role"], match: f.match.trim(), decision: f.decision, scope: f.scope, ...(f.reason.trim() ? { reason: f.reason.trim() } : {}), ...expiry };
}

// The edit call's changes: only what differs from the entry. "keep" leaves the expiry, "none" removes one that exists, a duration sets it.
export function editChanges(f: Form, entry: PermissionEntry) {
  const changes: { match?: string; decision?: PermissionDecision; reason?: string; for?: string; until?: null; noReason?: boolean } = {};
  if (f.match.trim() !== entry.match) changes.match = f.match.trim();
  if (f.decision !== entry.decision) changes.decision = f.decision;
  if (f.reason.trim() !== (entry.reason ?? "")) {
    if (f.reason.trim()) changes.reason = f.reason.trim();
    else changes.noReason = true;
  }
  if (f.expiry === "none" && entry.until) changes.until = null;
  else if (f.expiry !== "none" && f.expiry !== "keep") changes.for = DURATION[f.expiry];
  return changes;
}

// The store refuses an edit that changes nothing ("no changes"), so Save waits for a real change.
export const canSave = (f: Form, entry: PermissionEntry | null) => formErrors(f, entry).length === 0 && (!entry || Object.keys(editChanges(f, entry)).length > 0);

// A preview needs a valid candidate; an edit gets none (the entry is already in force).
export const previewable = (f: Form, editing: boolean) => !editing && formErrors(f).filter((e) => e !== "repoExpiry").length === 0;
