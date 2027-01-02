import assert from "node:assert/strict";
import test from "node:test";
import { writableOwner, runtimeExpiry, appliesToAll, byOwner, addInput, canSave, choices, editChanges, emptyForm, formErrors, formOf, groupRules, limits, localCommandBare, patchForm, previewable, kitCount } from "../client/permission-settings.ts";
import type { PermissionEntry, RuleList } from "../shared/permission-panel.ts";

const entry = (o: Partial<PermissionEntry>): PermissionEntry => ({ id: "perm-1", role: "implementer", match: "npm pack *", grammar: "glob", decision: "ask", scope: "local", source: "entries", ...o });
test("A refreshed follow-up list shows the local Allow entry", () => {
  const added = entry({ role: "follow-up", decision: "allow", match: "git status" });
  const row = { ...list.entries[2], decision: "allow" as const, pattern: added.match };
  const refreshed = groupRules({ ...list, role: "follow-up", entries: [row] }, [added]);
  assert.deepEqual(refreshed.allow[0].entry, added);
});
test("Equal selectors use the active source and preserve order within each owner", () => {
  const rule = { order: 1, layer: "config", pattern: "npm test", decision: "ask", file: null } as const;
  const rows = ["runtime", "repo", "profile", "unknown", "repo"].map((source, i) => ({ ...rule, source, order: i + 1 }));
  const repo = entry({ grammar: "rule", match: rule.pattern, source: "repo", scope: "repo" });
  const profile = entry({ ...repo, id: "profile", source: "profile:fast", scope: "local" });
  const groups = byOwner(groupRules({ ...list, entries: rows }, [repo, profile], "fast").ask);
  assert.deepEqual(groups.map((g) => [g.owner, g.rows.map((r) => r.entry?.id)]), [
    ["repo", [repo.id, repo.id]], ["local", [profile.id]], ["runtime", [undefined]], ["unknown", [undefined]],
  ]);
  assert.equal(groupRules({ ...list, entries: rows }, [repo], "fast").ask[2].entry, null);
});

test("Equal repository rules with distinct IDs stay read-only", () => {
  const first = entries[3];
  const second = { ...first, id: "second" };
  const rules = [list.entries[4], { ...list.entries[4], order: 10 }];
  assert.deepEqual(groupRules({ ...list, entries: rules }, [first, second]).allow.map((r) => r.entry), [null, null]);
});

test("Runtime rules in one file cannot borrow the latest override expiry", () => {
  const row = { ...list.entries[4], source: "runtime", file: "runtime.yml" };

  assert.equal(runtimeExpiry(row), undefined);
  assert.equal(runtimeExpiry({ ...row, order: 10, pattern: "npm view" }), undefined);
  assert.equal(runtimeExpiry({ ...row, note: "until 2026-12-31" }), "2026-12-31");
});

const list: RuleList = {
  role: "implementer", policy: "implement",
  entries: [
    { order: 1, layer: "tier0", decision: "deny", pattern: "invariant:credentials", source: "kit", file: "workflow/lib/rules.mjs" },
    { order: 2, layer: "entry", decision: "deny", pattern: "npm publish *", source: "entry", file: "permissions.yml", note: "perm-9; any role" },
    { order: 3, layer: "entry", decision: "ask", pattern: "npm pack *", source: "entry", file: "permissions.yml", note: "perm-1" },
    { order: 4, layer: "grant", decision: "allow", pattern: "npm view *", source: "grant", file: "permissions.yml", note: "grant-1" },
    { order: 5, layer: "config", decision: "allow", pattern: "command npm test", source: "repo", file: null },
    { order: 6, layer: "config", decision: "ask", pattern: "command git gc", source: "repo", file: null, note: "any role" },
    { order: 7, layer: "kit", decision: "allow", pattern: "read-search", source: "kit", file: "workflow/lib/rules.mjs" },
    { order: 8, layer: "capability", decision: "ask", pattern: "install", source: "kit", file: "workflow/lib/policy.mjs", note: "policy implement" },
    { order: 9, layer: "runtime", decision: "allow", pattern: "unattended-allow", source: "runtime", file: null },
  ],
};
const entries = [
  entry({}), entry({ id: "perm-9", role: "*", match: "npm publish *", decision: "deny" }),
  entry({ id: "grant-1", match: "npm view *", decision: "allow", source: "grants", legacy: true }),
  entry({ id: "rule-repo-implementer-a", match: "command npm test", grammar: "rule", decision: "allow", scope: "repo", source: "repo" }),
  entry({ id: "rule-repo-any-b", role: "*", match: "command git gc", grammar: "rule", decision: "ask", scope: "repo", source: "repo" }),
];

test("groupRules: three lists in broker order; kit, Tier 0, capability and runtime rows have no entry", () => {
  const g = groupRules(list, entries);
  assert.deepEqual(g.deny.map((r) => r.row.order), [1, 2]);
  assert.deepEqual(g.ask.map((r) => r.row.order), [3, 6, 8]);
  assert.deepEqual(g.allow.map((r) => r.row.order), [4, 5, 7, 9]);
  const editable = (d: "allow" | "ask" | "deny") => g[d].filter((r) => r.entry).map((r) => r.entry?.id);
  assert.deepEqual(editable("deny"), ["perm-9"]);
  assert.deepEqual(editable("ask"), ["perm-1", "rule-repo-any-b"]);
  assert.deepEqual(editable("allow"), ["grant-1", "rule-repo-implementer-a"]);
  assert.equal(appliesToAll(g.ask[1]), true);
  assert.equal(appliesToAll(g.allow[1]), false);
  assert.equal(kitCount(g), 3);
});

test("groupRules: a rule row whose entry is missing stays read-only; the order of a shuffled list is restored", () => {
  const g = groupRules({ ...list, entries: [...list.entries].reverse() }, []);
  assert.equal(appliesToAll(g.ask[1]), true);
  assert.equal(appliesToAll(g.allow[1]), false);
  assert.equal(kitCount(g), 3);
  assert.deepEqual(g.allow.map((r) => r.row.order), [4, 5, 7, 9]);
});

test("limits: role and scope stay on an edit; a grant stays an allow; a repo entry has no expiry", () => {
  assert.deepEqual(limits(null, "local"), { roleFixed: false, scopeFixed: false, decisionFixed: false, repoOnlyRoles: false, noExpiry: false });
  const edit = limits(entry({}), "local");
  assert.deepEqual([edit.roleFixed, edit.scopeFixed, edit.decisionFixed], [true, true, false]);
  assert.equal(limits(entry({ source: "grants" }), "local").decisionFixed, true);
  assert.deepEqual([limits(null, "repo").noExpiry, limits(null, "repo").repoOnlyRoles], [true, true]);
  // A profile rule is saved locally but is a rule: the store refuses an expiry on it.
  const profileRule = entry({ id: "rule-profile-a", grammar: "rule", match: "command npm test", source: "profile:fast" });
  assert.equal(limits(profileRule, "local").noExpiry, true);
  assert.equal(limits(entry({}), "local").noExpiry, false);
});

test("formErrors: an empty match, a repo entry for every role and a repo expiry are refused", () => {
  assert.deepEqual(formErrors({ ...emptyForm("implementer"), match: "  " }), ["match"]);
  assert.deepEqual(formErrors({ ...emptyForm("*"), scope: "repo", match: "command x" }), ["repoRole"]);
  assert.deepEqual(formErrors({ ...emptyForm("planner"), scope: "repo", match: "command x", expiry: "1d" }), ["repoExpiry"]);
  assert.deepEqual(formErrors({ ...emptyForm("*"), match: "npm *" }), []);
});

test("formErrors: a local glob entry refuses a `command ` prefix on add and edit; a rule keeps it (#2880)", () => {
  const f = { ...emptyForm("implementer"), match: " command npm view *" };
  assert.deepEqual(formErrors(f), ["localCommandPrefix"]);
  assert.equal(localCommandBare(f.match), "npm view *");
  assert.equal(canSave(f, null), false);
  assert.equal(localCommandBare("command -v node"), null);
  assert.deepEqual(formErrors({ ...f, match: "command -v *" }), []);
  assert.equal(previewable(f, false), false);
  assert.deepEqual(formErrors({ ...f, scope: "repo" }), []);
  const glob = entry({ grammar: "glob", match: "rm *" });
  assert.deepEqual(formErrors({ ...formOf(glob), match: "command rm *" }, glob), ["localCommandPrefix"]);
  assert.equal(canSave({ ...formOf(glob), match: "command rm *" }, glob), false);
  const rule = entry({ id: "rule-local-rules-x", grammar: "rule", match: "command npm test", source: "local-rules" });
  assert.deepEqual(formErrors({ ...formOf(rule), match: "command npm run *" }, rule), []);
  assert.equal(canSave({ ...formOf(rule), match: "command npm run *" }, rule), true);
});

test("addInput: trims, leaves out an empty reason and `none` expiry, maps a duration to `for`", () => {
  assert.deepEqual(addInput({ ...emptyForm("*"), match: " npm pack * ", decision: "deny" }), { role: "*", match: "npm pack *", decision: "deny", scope: "local" });
  assert.deepEqual(addInput({ ...emptyForm("planner"), match: "x", reason: " why ", expiry: "7d" }), { role: "planner", match: "x", decision: "ask", scope: "local", reason: "why", for: "7d" });
});

test("editChanges: only what differs; `keep` leaves the expiry, `none` clears an existing one, an emptied reason is cleared", () => {
  const e = entry({ until: "2099-01-01T00:00:00Z", reason: "old" });
  assert.deepEqual(editChanges(formOf(e), e), {});
  assert.deepEqual(editChanges({ ...formOf(e), expiry: "none" }, e), { until: null });
  assert.deepEqual(editChanges({ ...formOf(e), expiry: "1d", reason: "" }, e), { for: "1d", noReason: true });
  assert.deepEqual(editChanges({ ...formOf(e), match: "npm view *", decision: "deny", reason: "new" }, e), { match: "npm view *", decision: "deny", reason: "new" });
  const plain = entry({});
  assert.deepEqual(editChanges({ ...formOf(plain), expiry: "none" }, plain), {});
});

test("patchForm: moving to the repository scope drops a chosen expiry, so the hidden expiry cannot block the save", () => {
  const f = { ...emptyForm("planner"), match: "command x", expiry: "1d" as const };
  assert.equal(patchForm(f, { scope: "repo" }).expiry, "none");
  assert.deepEqual(formErrors(patchForm(f, { scope: "repo" })), []);
  assert.equal(patchForm(f, { match: "y" }).expiry, "1d");
});

test("canSave: an edit with no change, or a form with an error, cannot be saved", () => {
  const e = entry({});
  assert.equal(canSave(formOf(e), e), false);
  assert.equal(canSave({ ...formOf(e), decision: "deny" }, e), true);
  assert.equal(canSave({ ...formOf(e), match: " " }, e), false);
  assert.equal(canSave({ ...emptyForm("implementer"), match: "npm *" }, null), true);
  assert.equal(canSave(emptyForm("implementer"), null), false);
});

test("choices: a new entry offers every choice; an edit shows the fixed role and scope alone, and a grant shows Allow alone", () => {
  const fresh = choices(null, emptyForm("planner"));
  assert.deepEqual([fresh.decisions, fresh.scopes, fresh.expiries], [["allow", "ask", "deny"], ["local"], ["none", "1h", "1d", "7d"]]);
  assert.equal(fresh.roles.length, 8);
  const grant = entry({ source: "grants", decision: "allow", until: "2099-01-01T00:00:00Z" });
  const c = choices(grant, formOf(grant));
  assert.deepEqual([c.decisions, c.roles, c.scopes, c.expiries[0]], [["allow"], ["implementer"], ["local"], "keep"]);
});

test("previewable: a new, valid entry only", () => {
  const f = { ...emptyForm("implementer"), match: "npm pack *" };
  assert.equal(previewable(f, false), true);
  assert.equal(previewable(f, true), false);
  assert.equal(previewable({ ...f, match: "" }, false), false);
});

test("writableOwner: only the entries of this machine have write controls; kit, shared and runtime rules have none", () => {
  assert.equal(writableOwner("local"), true);
  for (const owner of ["kit", "repo", "runtime", "unknown"] as const) assert.equal(writableOwner(owner), false, owner);
});

test("A rule of the rules list in permissions.yml (source local-rules) is a local entry with a unique selector", () => {
  const row = { order: 1, layer: "config", decision: "allow", pattern: "command npm test", source: "local-rules", file: "permissions.yml" } as const;
  const mine = entry({ id: "rule-local-rules-implementer-abc123", match: row.pattern, grammar: "rule", decision: "allow", source: "local-rules" });
  const grouped = groupRules({ ...list, entries: [row] }, [mine]);
  assert.deepEqual(byOwner(grouped.allow).map((g) => [g.owner, g.rows.map((r) => r.entry?.id)]), [["local", [mine.id]]]);
  // Two equal entries are not a unique selector: the row stays read-only.
  assert.equal(groupRules({ ...list, entries: [row] }, [mine, { ...mine, id: "other" }]).allow[0].entry, null);
});
