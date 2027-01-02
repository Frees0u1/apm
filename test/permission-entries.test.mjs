import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { ruleLayers } from "../workflow/lib/rule-list.mjs";
import { permissionPanel } from "../workflow/lib/config/commands.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { groupRules } from "../client/permission-settings.ts";
import { activeEntries, derivedId, isActive, legacyEntries, normalizeEntries, selectEntry, validateEntry } from "../workflow/lib/config/permission-entries.mjs";
import { validateValue } from "../shared/config-schema.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const EXAMPLE = `# repository config
maintainers: [alice]
permissions:
  rules:
    implementer:
      # keep npm view
      - match: "command npm view *"
        decision: allow
      - match: "command npm view *"
        decision: deny
    "*":
      - { match: "command git status", decision: allow, id: any-status, reason: "read only", until: "2099-01-01T00:00:00Z" }
labels: []
`;
const setup = ({ example = EXAMPLE } = {}) => {
  const root = tmp("apm-entries-repo-");
  const env = { APM_CONFIG_HOME: tmp("apm-entries-home-"), XDG_STATE_HOME: tmp("apm-entries-state-"), HOME: "/nonexistent" };
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), example);
  let t = Date.parse("2026-12-26T10:00:00Z");
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => t });
  return { root, env, store, advance: (ms) => (t += ms), exampleFile: path.join(root, ".github", "apm", "config.yml") };
};
const events = (store, type) => readEvents(store.stateDir, { days: 2 }).filter((e) => e.type === type);

test("model: one list over repository rules, profile rules, grants and entries, each in its own grammar", () => {
  const list = normalizeEntries({
    repoRules: { implementer: [{ match: "command npm view *", decision: "allow" }], "*": [{ match: "command git status", decision: "allow", id: "r1", reason: "x", by: "alice", at: "2026-12-01T00:00:00Z" }] },
    profileRules: { verifier: [{ match: "skill configured", decision: "ask" }] },
    profile: "me",
    grants: [{ id: "grant-aaaaaa", role: "*", pattern: "cat *", by: "alice", at: "2026-12-01T00:00:00Z" }],
    entries: [{ id: "perm-bbbbbb", role: "implementer", pattern: "rm *", decision: "deny", by: "alice", at: "2026-12-02T00:00:00Z", until: "2099-01-01T00:00:00Z" }],
    slug: "acme/widgets",
  });
  assert.deepEqual(list.map((e) => [e.source, e.role, e.grammar, e.decision, e.scope]), [
    ["profile:me", "verifier", "rule", "ask", "local"],
    ["repo", "implementer", "rule", "allow", "repo"],
    ["repo", "*", "rule", "allow", "repo"],
    ["grants", "*", "glob", "allow", "local"],
    ["entries", "implementer", "glob", "deny", "local"],
  ]);
  const byId = Object.fromEntries(list.map((e) => [e.id, e]));
  assert.equal(byId.r1.reason, "x");
  assert.equal(byId.r1.by, "alice");
  assert.equal(byId["perm-bbbbbb"].until, "2099-01-01T00:00:00Z");
  assert.equal(byId["grant-aaaaaa"].decision, "allow");
  assert.equal(byId["grant-aaaaaa"].match, "cat *");
  assert.deepEqual(legacyEntries(list).map((e) => e.source), ["profile:me", "repo", "grants"]);
  assert.equal(byId.r1.legacy, false);
});

test("model: a grant or rule for another repository is left out; rule order stays", () => {
  const list = normalizeEntries({ repoRules: { planner: [{ match: "b", decision: "allow" }, { match: "a", decision: "deny" }] }, grants: [{ role: "x", pattern: "y", scope: { repo: "other/repo" } }, { role: "x", pattern: "z", scope: { repo: "ACME/Widgets" } }], slug: "acme/widgets" });
  assert.deepEqual(list.map((e) => e.match), ["b", "a", "z"]);
});

test("expiry: past until is not active; an until that does not parse is never active", () => {
  const now = Date.parse("2026-12-26T10:00:00Z");
  assert.equal(isActive({}, now), true);
  assert.equal(isActive({ until: "2026-12-26T09:00:00Z" }, now), false);
  assert.equal(isActive({ until: "2026-12-26T11:00:00Z" }, now), true);
  assert.equal(isActive({ until: "soon" }, now), false);
  const list = [{ id: "a", until: "2020-01-01T00:00:00Z" }, { id: "b" }];
  assert.deepEqual(activeEntries(list, { now }).map((e) => e.id), ["b"]);
  assert.equal(activeEntries(list, { now, includeExpired: true }).length, 2);
});

test("validateEntry: decision, role or *, match and an ISO until", () => {
  assert.deepEqual(validateEntry({ role: "*", match: "x", decision: "deny", until: "2026-12-30T00:00:00Z" }), []);
  assert.match(validateEntry({ role: "boss", match: "x", decision: "allow" }).join(), /role/);
  assert.match(validateEntry({ role: "planner", match: "x", decision: "maybe" }).join(), /decision/);
  assert.match(validateEntry({ role: "planner", match: " ", decision: "allow" }).join(), /match/);
  assert.match(validateEntry({ role: "planner", match: "x", decision: "allow", until: "tomorrow" }).join(), /until/);
});

test("validateEntry: a `command ` prefix is refused on a local glob entry and kept on a rule (#2880)", () => {
  const base = { role: "planner", decision: "allow" };
  assert.match(validateEntry({ ...base, match: " command npm view *", scope: "local" }).join(), /"npm view \*"/);
  assert.match(validateEntry({ ...base, match: "command x", grammar: "glob", scope: "repo" }).join(), /"x"/);
  assert.deepEqual(validateEntry({ ...base, match: "command x", scope: "repo" }), []);
  assert.deepEqual(validateEntry({ ...base, match: "command x", scope: "local", grammar: "rule" }), []);
  assert.deepEqual(validateEntry({ ...base, match: "command x" }), []);
  assert.deepEqual(validateEntry({ ...base, match: "commandx *", scope: "local" }), []);
  // `command -v` is the shell builtin with a flag, a real command line.
  assert.deepEqual(validateEntry({ ...base, match: "command -v *", scope: "local" }), []);
  // An edit that keeps the match skips the check.
  assert.deepEqual(validateEntry({ ...base, match: "command x", scope: "local" }, true), []);
});

test("select: a derived id selects an old rule; equal rules are ambiguous and name their candidates", () => {
  const list = normalizeEntries({ repoRules: { implementer: [{ match: "m", decision: "allow" }, { match: "m", decision: "allow" }, { match: "n", decision: "deny" }] } });
  assert.equal(selectEntry(list, derivedId("repo", "implementer", "n", "deny")).match, "n");
  assert.throws(() => selectEntry(list, derivedId("repo", "implementer", "m", "allow")), /matches 2 entries; nothing was changed/);
  assert.throws(() => selectEntry(list, "nope"), /no permission entry nope/);
});

test("schema: rules accept metadata and the * role; an old rule item still validates", () => {
  const ok = { permissions: { rules: { "*": [{ match: "command ls", decision: "allow", id: "a", until: "2099-01-01T00:00:00Z", reason: "r", by: "alice", at: "2026-12-01T00:00:00Z" }], implementer: [{ match: "command ls", decision: "deny" }] } } };
  assert.deepEqual(validateValue(ok).errors, []);
  assert.match(validateValue({ permissions: { rules: { boss: [] } } }).errors.join(), /boss/);
});

test("store: old grants and rules load with no edit; grants() output and events keep their form", () => {
  const { store } = setup();
  const g = store.addGrant({ role: "implementer", pattern: "npm view *", by: "alice" });
  assert.match(g.id, /^grant-[0-9a-f]{6}$/);
  assert.equal(events(store, "grant.add").length, 1);
  const all = store.permissionEntries();
  const rules = all.filter((e) => e.source === "repo");
  assert.deepEqual(rules.map((e) => [e.role, e.match, e.decision, e.legacy]), [
    ["implementer", "command npm view *", "allow", true],
    ["implementer", "command npm view *", "deny", true],
    ["*", "command git status", "allow", false],
  ]);
  const grant = all.find((e) => e.id === g.id);
  assert.equal(grant.grammar, "glob");
  assert.equal(grant.decision, "allow");
  assert.equal(grant.legacy, true);
  assert.deepEqual(store.grants().map((x) => x.id), [g.id]);
  assert.equal(store.revokeGrant(g.id, { by: "alice" }).id, g.id);
  assert.equal(events(store, "grant.revoke").length, 1);
});

test("store: expired entries are left out unless includeExpired", () => {
  const { store, advance } = setup();
  store.addPermissionEntry({ role: "planner", match: "git log *", decision: "allow", by: "alice", until: "2026-12-26T11:00:00Z" });
  assert.equal(store.permissionEntries().some((e) => e.match === "git log *"), true);
  advance(2 * 3600e3);
  assert.equal(store.permissionEntries().some((e) => e.match === "git log *"), false);
  assert.equal(store.permissionEntries({ includeExpired: true }).some((e) => e.match === "git log *"), true);
});

test("store add: a local ask or deny entry goes to entries, never to grants", () => {
  const { store } = setup();
  const deny = store.addPermissionEntry({ role: "*", match: "rm *", decision: "deny", by: "alice", reason: "never" });
  const ask = store.addPermissionEntry({ role: "verifier", match: "gh pr *", decision: "ask", by: "alice" });
  const allow = store.addPermissionEntry({ role: "setup", match: "npm ci *", decision: "allow", by: "alice" });
  assert.match(deny.id, /^perm-[0-9a-f]{6}$/);
  assert.deepEqual([deny, ask, allow].map((e) => [e.decision, e.scope, e.grammar, e.legacy]), [["deny", "local", "glob", false], ["ask", "local", "glob", false], ["allow", "local", "glob", false]]);
  assert.deepEqual(store.grants({ includeExpired: true }), []);
  const text = fs.readFileSync(store.permissionsFile, "utf8");
  assert.doesNotMatch(text, /^grants:/m);
  assert.match(text, /^entries:/m);
  assert.equal(events(store, "permission.entry.add").length, 3);
});

test("store add: a repository entry is a rule in the working tree with metadata; comments stay", () => {
  const { store, exampleFile } = setup();
  const e = store.addPermissionEntry({ role: "reviewer", match: "command git diff *", decision: "allow", scope: "repo", by: "alice", reason: "read" });
  assert.equal(e.scope, "repo");
  assert.equal(e.grammar, "rule");
  const text = fs.readFileSync(exampleFile, "utf8");
  assert.match(text, /# repository config/);
  assert.match(text, /# keep npm view/);
  assert.match(text, new RegExp(`id: ${e.id}`));
  assert.equal(store.permissionEntries().find((x) => x.id === e.id).reason, "read");
});

test("store add: a repository file with no permissions key gets the rule and keeps its comments", () => {
  const { store, exampleFile } = setup({ example: "# top\nmaintainers: [alice]\nlabels: []\n" });
  const e = store.addPermissionEntry({ role: "planner", match: "command ls", decision: "deny", scope: "repo", by: "alice" });
  assert.equal(e.role, "planner");
  assert.match(fs.readFileSync(exampleFile, "utf8"), /# top/);
  assert.equal(store.permissionEntries().filter((x) => x.source === "repo").length, 1);
});

test("store: a rule gets no until and no * role from the store, so no expiry is lost and no older reader fails", () => {
  const { store, exampleFile } = setup();
  const before = fs.readFileSync(exampleFile, "utf8");
  assert.throws(() => store.addPermissionEntry({ role: "implementer", match: "command npm publish *", decision: "allow", scope: "repo", by: "alice", until: "2099-01-01T00:00:00Z" }), /until: a rule has no expiry/);
  assert.throws(() => store.addPermissionEntry({ role: "*", match: "command ls", decision: "deny", scope: "repo", by: "alice" }), /needs a newer apm-flow/);
  const id = derivedId("repo", "implementer", "command npm view *", "deny");
  assert.throws(() => store.editPermissionEntry(id, { until: "2099-01-01T00:00:00Z" }, { by: "alice" }), /until: a rule has no expiry/);
  assert.equal(fs.readFileSync(exampleFile, "utf8"), before);
  // a timed entry stays possible as a local entry, and an until on a rule can be cleared
  assert.equal(store.addPermissionEntry({ role: "*", match: "ls *", decision: "deny", by: "alice", until: "2099-01-01T00:00:00Z" }).until, "2099-01-01T00:00:00Z");
  assert.equal(store.editPermissionEntry("any-status", { until: null }, { by: "alice" }).until, undefined);
});

test("store: an old error in another item never blocks a write, even when the item moves in its list", () => {
  const { store, exampleFile } = setup();
  fs.mkdirSync(path.dirname(store.permissionsFile), { recursive: true });
  fs.writeFileSync(store.permissionsFile, "grants:\n  - { id: grant-111111, role: x, pattern: 'a *', by: alice, at: t }\n  - { id: grant-222222, role: x, pattern: 'b *', by: alice, at: t, reason: 5 }\n");
  assert.equal(store.removePermissionEntry("grant-111111", { by: "alice" }).id, "grant-111111");
  assert.deepEqual(store.grants({ includeExpired: true }).map((g) => g.id), ["grant-222222"]);
  fs.writeFileSync(exampleFile, "permissions:\n  rules:\n    planner:\n      - { match: a, decision: allow }\n      - { match: b, decision: allow, reason: 5 }\n");
  assert.equal(store.removePermissionEntry(derivedId("repo", "planner", "a", "allow"), { by: "alice" }).match, "a");
  assert.match(fs.readFileSync(exampleFile, "utf8"), /match: b/);
  // a new error is still refused
  assert.throws(() => store.addPermissionEntry({ role: "planner", match: "c", decision: "allow", scope: "repo", by: 7 }), /by/);
});

test("store add: invalid input writes nothing", () => {
  const { store, exampleFile } = setup();
  const before = fs.readFileSync(exampleFile, "utf8");
  assert.throws(() => store.addPermissionEntry({ role: "*", match: "x", decision: "allow", by: "alice", until: "tomorrow" }), /until/);
  assert.throws(() => store.addPermissionEntry({ role: "boss", match: "x", decision: "allow", by: "alice" }), /role/);
  assert.throws(() => store.addPermissionEntry({ role: "*", match: "x", decision: "allow" }), /by: required/);
  assert.throws(() => store.addPermissionEntry({ role: "*", match: "x", decision: "allow", by: "a", scope: "repo", provider: "codex" }), /provider/);
  assert.equal(fs.readFileSync(exampleFile, "utf8"), before);
  assert.equal(fs.existsSync(store.permissionsFile), false);
});

test("store edit and remove: a derived id selects an old rule; ambiguity changes nothing", () => {
  const { store, exampleFile } = setup();
  const ambiguous = derivedId("repo", "implementer", "command npm view *", "allow");
  const dup = `${EXAMPLE}`.replace('decision: deny', "decision: allow");
  fs.writeFileSync(exampleFile, dup);
  const before = fs.readFileSync(exampleFile, "utf8");
  assert.throws(() => store.editPermissionEntry(ambiguous, { decision: "ask" }, { by: "alice" }), /matches 2 entries/);
  assert.throws(() => store.removePermissionEntry(ambiguous, { by: "alice" }), /matches 2 entries/);
  assert.equal(fs.readFileSync(exampleFile, "utf8"), before);
  assert.equal(events(store, "permission.entry.remove").length, 0);
  fs.writeFileSync(exampleFile, EXAMPLE);
  const id = derivedId("repo", "implementer", "command npm view *", "deny");
  const edited = store.editPermissionEntry(id, { decision: "ask", reason: "check" }, { by: "alice" });
  assert.equal(edited.decision, "ask");
  assert.equal(edited.reason, "check");
  const text = fs.readFileSync(exampleFile, "utf8");
  assert.match(text, /# keep npm view/);
  const gone = store.removePermissionEntry(edited.id, { by: "alice" });
  assert.equal(gone.decision, "ask");
  assert.equal(store.permissionEntries().filter((e) => e.role === "implementer").length, 1);
  assert.equal(events(store, "permission.entry.edit").length, 1);
  assert.equal(events(store, "permission.entry.remove").length, 1);
});

test("store edit: a grant stays allow-only; a local entry changes in place; until can be cleared", () => {
  const { store } = setup();
  const g = store.addGrant({ role: "implementer", pattern: "npm view *", by: "alice" });
  assert.throws(() => store.editPermissionEntry(g.id, { decision: "deny" }, { by: "alice" }), /allow-only/);
  assert.equal(store.editPermissionEntry(g.id, { reason: "ok" }, { by: "alice" }).reason, "ok");
  assert.equal(store.grants()[0].reason, "ok");
  const e = store.addPermissionEntry({ role: "planner", match: "ls *", decision: "ask", by: "alice", until: "2099-01-01T00:00:00Z" });
  const e2 = store.editPermissionEntry(e.id, { decision: "deny", until: null }, { by: "alice" });
  assert.equal(e2.decision, "deny");
  assert.equal(e2.until, undefined);
  assert.throws(() => store.editPermissionEntry(e.id, { until: "later" }, { by: "alice" }), /until/);
  assert.throws(() => store.editPermissionEntry(e.id, { role: "setup" }, { by: "alice" }), /cannot change/);
  assert.deepEqual(store.grants().map((x) => x.id), [g.id]);
});

test("machine profile rules appear in both lists and reject entry writes (#2474)", () => {
  const { store, env } = setup();
  fs.writeFileSync(path.join(env.APM_CONFIG_HOME, "settings.yml"), "profiles: { default: me }");
  const file = store.machineProfileFile("me");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const yaml = 'permissions: { rules: { verifier: [{ match: "skill configured", decision: allow }] } }';
  fs.writeFileSync(file, yaml);
  const layer = ruleLayers(store).find((l) => l.source === "profile");
  assert.equal(layer.file, file);
  assert.equal(layer.raw.permissions.rules.verifier[0].match, "skill configured");
  const rule = store.permissionEntries().find((e) => e.source === "profile:me");
  assert.equal(rule.match, "skill configured");
  const panel = permissionPanel(store, resolveConfig(store).config);
  const verifier = panel.permissionRules.find((list) => list.role === "verifier");
  const { allow } = groupRules(verifier, panel.permissionEntries, "me");
  const profileRule = allow.find(({ row }) => row.source === "profile" && row.pattern === rule.match);
  assert.equal(profileRule.row.file, file);
  assert.equal(profileRule.entry, null);
  assert.ok(panel.permissionEntries.some((e) => e.source === "repo"));
  const refused = (err) => err.message.includes(file) && err.message.includes("apm-flow profile edit");
  assert.throws(() => store.editPermissionEntry(rule.id, { decision: "ask" }), refused);
  assert.throws(() => store.removePermissionEntry(rule.id), refused);
  assert.equal(fs.readFileSync(file, "utf8"), yaml);
  assert.equal(fs.existsSync(store.profileFile("me")), false);
});

test("store: an old active profile requires migration before permission edits", () => {
  const { store } = setup();
  store.writeProfileText("me", "permissions: {rules: {verifier: [{match: skill configured, decision: allow}]}}\n");
  store.use("me", "alice");
  const before = fs.readFileSync(store.profileFile("me"), "utf8");
  assert.throws(() => store.permissionEntries(), /old config location/);
  assert.equal(fs.readFileSync(store.profileFile("me"), "utf8"), before);
});

test("store: comments and old grants in permissions.yml survive an entry write", () => {
  const { store } = setup();
  fs.mkdirSync(path.dirname(store.permissionsFile), { recursive: true });
  fs.writeFileSync(store.permissionsFile, "# my grants\ngrants:\n  # first\n  - { id: grant-111111, role: '*', pattern: 'cat *', by: alice, at: '2026-12-01T00:00:00Z' }\n");
  store.addPermissionEntry({ role: "*", match: "rm *", decision: "deny", by: "alice" });
  const text = fs.readFileSync(store.permissionsFile, "utf8");
  assert.match(text, /# my grants/);
  assert.match(text, /# first/);
  assert.deepEqual(store.grants().map((g) => g.id), ["grant-111111"]);
  assert.equal(store.permissionEntries().length >= 5, true);
});

test("store: localPermissions lists the grants and entries in force as glob items and drops the expired ones", () => {
  const { store, advance } = setup();
  fs.mkdirSync(path.dirname(store.permissionsFile), { recursive: true });
  fs.writeFileSync(store.permissionsFile, "grants:\n  - { id: grant-111111, role: '*', pattern: 'cat *', by: alice, at: '2026-12-01T00:00:00Z' }\n");
  store.addPermissionEntry({ role: "implementer", match: "rm *", decision: "deny", by: "alice", until: "2026-12-26T11:00:00Z" });
  store.addPermissionEntry({ role: "*", match: "ls *", decision: "ask", by: "alice", provider: "codex" });
  const rows = () => store.localPermissions().map((e) => [e.source, e.decision, e.pattern, e.provider ?? null]);
  assert.deepEqual(rows(), [["grants", "allow", "cat *", null], ["entries", "deny", "rm *", null], ["entries", "ask", "ls *", "codex"]]);
  advance(2 * 3600_000);
  assert.deepEqual(rows().map((r) => r[2]), ["cat *", "ls *"]);
});
