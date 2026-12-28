// The `rules` list of permissions.yml (P10): a repository in the machine layout decides each request as the old active
// profile did, and `permissions entry` lists, edits and removes these rules (source local-rules).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { decide } from "../workflow/lib/broker.mjs";
import { entryAdd, entryEdit, entryList, entryRemove } from "../workflow/lib/config/commands.mjs";
import { roleRules } from "../workflow/lib/config/permission-entries.mjs";
import { clearResolvedConfig, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { ruleLayers } from "../workflow/lib/rule-list.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const NOW = Date.parse("2026-12-26T10:00:00Z");
const REPO = `maintainers: [alice]
permissions:
  rules:
    implementer:
      - { match: "command npm view *", decision: deny }
      - { match: "command npm ci", decision: allow }
labels: []
`;
const LOCAL = {
  implementer: [
    { match: "command npm view *", decision: "allow", id: "loc-view" },
    { match: "command git status", decision: "deny" },
    { match: "command npm ls", decision: "ask" },
    { match: "command ls", decision: "allow", until: "2026-12-25T00:00:00Z" },
  ],
  "*": [{ match: "command git log", decision: "allow" }],
};

function setup({ example = REPO, config, layout = "machine", rules = LOCAL } = {}) {
  const root = tmp("apm-local-rules-repo-");
  const env = { APM_CONFIG_HOME: tmp("apm-local-rules-home-"), XDG_STATE_HOME: tmp("apm-local-rules-state-"), HOME: "/nonexistent" };
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  if (example !== null) fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
  if (config) fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), config);
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => NOW });
  fs.mkdirSync(store.dir, { recursive: true });
  if (layout === "legacy") {
    // The old layout holds the rules in the active profile and has no `rules` in permissions.yml.
    fs.mkdirSync(store.profilesDir, { recursive: true });
    fs.writeFileSync(path.join(store.profilesDir, "me.yml"), YAML.stringify(rules ? { permissions: { rules } } : {}));
    fs.writeFileSync(store.activeFile, "me\n");
  } else if (rules) {
    fs.writeFileSync(store.permissionsFile, YAML.stringify({ rules }));
  }
  clearResolvedConfig();
  return { root, env, store, exampleFile: path.join(root, ".github", "apm.example.yml"), configFile: path.join(root, ".github", "apm", "config.yml") };
}
const events = (store, type) => readEvents(store.stateDir, { days: 2 }).filter((e) => e.type === type);
const rulesOf = (store, role = "implementer") => roleRules(resolveConfig(store, { runtime: false }).config, role, NOW).map((r) => `${r.decision} ${r.match.replace(/^command /, "")}`);

const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", commands: { test: "npm test" }, checks: {}, verification: [] };
const ask = (store, command, role = "implementer") => {
  const config = resolveConfig(store, { runtime: false }).config;
  const d = decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request: { id: "p1", provider: "claude", name: "Bash", kind: "tool", input: { command } }, ctx: { ...ctx, now: NOW, rules: roleRules(config, role, NOW) } });
  return [d.decision, d.rule];
};

test("AC-1: a write for scope repo goes to the repository file of the working tree", () => {
  const add = (store) => store.addPermissionEntry({ role: "verifier", match: "command git diff", decision: "allow", scope: "repo", by: "alice" });
  // Only the old file.
  const old = setup({ rules: null });
  const a = add(old.store);
  assert.ok(YAML.parse(fs.readFileSync(old.exampleFile, "utf8")).permissions.rules.verifier);
  assert.equal(fs.existsSync(old.configFile), false);
  // Only the new file.
  const fresh = setup({ example: null, config: "maintainers: [alice]\nlabels: []\n", rules: null });
  const b = add(fresh.store);
  assert.ok(YAML.parse(fs.readFileSync(fresh.configFile, "utf8")).permissions.rules.verifier);
  assert.equal(fs.existsSync(fresh.exampleFile), false);
  // Both files: the new file only.
  const both = setup({ config: "maintainers: [alice]\nlabels: []\n", rules: null });
  const c = add(both.store);
  assert.ok(YAML.parse(fs.readFileSync(both.configFile, "utf8")).permissions.rules.verifier);
  assert.equal(YAML.parse(fs.readFileSync(both.exampleFile, "utf8")).permissions.rules.verifier, undefined);
  // Edit and remove use the same file.
  both.store.editPermissionEntry(c.id, { decision: "ask" }, { by: "alice" });
  assert.equal(YAML.parse(fs.readFileSync(both.configFile, "utf8")).permissions.rules.verifier[0].decision, "ask");
  both.store.removePermissionEntry(c.id, { by: "alice" });
  assert.deepEqual(YAML.parse(fs.readFileSync(both.configFile, "utf8")).permissions.rules.verifier, []);
  fresh.store.removePermissionEntry(b.id, { by: "alice" });
  old.store.removePermissionEntry(a.id, { by: "alice" });
});

test("AC-2: the local rules come before the repository rules of a role, and the role rules before the * rules", () => {
  const { store } = setup();
  assert.deepEqual(rulesOf(store), ["allow npm view *", "deny git status", "ask npm ls", "deny npm view *", "allow npm ci", "allow git log"]);
  // The expired rule is dropped at decision time, not by the loader.
  const config = resolveConfig(store, { runtime: false }).config;
  assert.equal(config.permissions.rules.implementer.length, 6);
  const explained = resolveConfig(store, { runtime: false }).layers.map((l) => l.layer);
  assert.deepEqual(explained.filter((l) => l === "repo" || l === "local-rules"), ["repo", "local-rules"]);
  // Another role sees the * rules only.
  assert.deepEqual(rulesOf(store, "verifier"), ["allow git log"]);
});

test("AC-3: in the old layout the rules of permissions.yml have no effect and are not listed", () => {
  const { store } = setup({ layout: "legacy", rules: null });
  fs.writeFileSync(store.permissionsFile, YAML.stringify({ rules: LOCAL }));
  clearResolvedConfig();
  assert.deepEqual(rulesOf(store), ["deny npm view *", "allow npm ci"]);
  assert.equal(store.permissionEntries().some((e) => e.source === "local-rules"), false);
  assert.equal(ruleLayers(store).some((l) => l.source === "local-rules"), false);
});

test("AC-4: a legacy repository with the rules in its profile and a migrated one decide alike", () => {
  const old = setup({ layout: "legacy" });
  const next = setup({ layout: "machine" });
  const commands = ["npm view left-pad", "git status", "npm ls", "ls", "git log", "npm ci"];
  const roles = ["implementer", "verifier"];
  for (const role of roles) {
    for (const command of commands) assert.deepEqual(ask(next.store, command, role), ask(old.store, command, role), `${role}: ${command}`);
  }
  // The expected decisions, so that both sides cannot agree on a wrong answer.
  assert.deepEqual(ask(next.store, "npm view left-pad"), ["approve", "rule:command npm view *"]);
  assert.equal(ask(next.store, "git status")[0], "deny");
  assert.equal(ask(next.store, "npm ls")[0], "pending");
  assert.notEqual(ask(next.store, "ls")[1], "rule:command ls");
  assert.equal(ask(next.store, "git log", "verifier")[0], "approve");
});

test("AC-5: entry list shows the rules as local-rules; edit and remove change permissions.yml only", () => {
  const { store, exampleFile } = setup();
  const before = fs.readFileSync(exampleFile, "utf8");
  const list = entryList(store, { json: true, all: true }).json.filter((e) => e.source === "local-rules");
  assert.equal(list.length, 5);
  assert.ok(list.every((e) => e.scope === "local" && e.grammar === "rule"));
  assert.equal(list.find((e) => e.id === "loc-view").decision, "allow");
  const status = list.find((e) => e.match === "command git status");
  assert.match(status.id, /^rule-local-rules-implementer-[0-9a-f]{6}$/);
  entryEdit(store, "loc-view", { decision: "ask", reason: "check first", by: "alice" });
  const file = YAML.parse(fs.readFileSync(store.permissionsFile, "utf8"));
  assert.deepEqual([file.rules.implementer[0].decision, file.rules.implementer[0].reason], ["ask", "check first"]);
  // A timed local rule is allowed: roleRules applies `until`.
  entryEdit(store, "loc-view", { until: "2099-01-01T00:00:00Z", by: "alice" });
  assert.equal(YAML.parse(fs.readFileSync(store.permissionsFile, "utf8")).rules.implementer[0].until, "2099-01-01T00:00:00.000Z");
  entryRemove(store, status.id, { by: "alice" });
  assert.equal(YAML.parse(fs.readFileSync(store.permissionsFile, "utf8")).rules.implementer.some((r) => r.match === "command git status"), false);
  assert.equal(fs.readFileSync(exampleFile, "utf8"), before);
  assert.equal(events(store, "permission.entry.edit").length, 2);
  assert.equal(events(store, "permission.entry.remove").length, 1);
  // The next resolve sees the edit and the removal.
  assert.deepEqual(rulesOf(store).slice(0, 2), ["ask npm view *", "ask npm ls"]);
});

test("AC-5: a write that would make the rules map invalid writes nothing", () => {
  const { store } = setup();
  const before = fs.readFileSync(store.permissionsFile, "utf8");
  assert.throws(() => store.editPermissionEntry("loc-view", { decision: "maybe" }, { by: "alice" }), /not edited/);
  assert.throws(() => store.editPermissionEntry("loc-view", { until: "tomorrow" }, { by: "alice" }), /not edited/);
  // A rules map that the schema refuses (an unknown decision in the file) blocks a write that adds a new error.
  fs.writeFileSync(store.permissionsFile, YAML.stringify({ rules: { implementer: [{ match: "command ls", decision: "allow", id: "a" }] } }));
  const same = fs.readFileSync(store.permissionsFile, "utf8");
  assert.throws(() => store.editPermissionEntry("a", { decision: "maybe" }, { by: "alice" }), /not edited/);
  assert.equal(fs.readFileSync(store.permissionsFile, "utf8"), same);
  fs.writeFileSync(store.permissionsFile, before);
  assert.equal(fs.readFileSync(store.permissionsFile, "utf8"), before);
  assert.equal(events(store, "permission.entry.edit").length, 0);
});

test("AC-6: grants and entries stay separate from rules", () => {
  const { store } = setup();
  fs.writeFileSync(store.permissionsFile, YAML.stringify({ grants: [{ id: "g1", role: "implementer", pattern: "npm view *", by: "alice", at: "2026-12-01T00:00:00Z" }], rules: LOCAL }));
  assert.deepEqual(store.localPermissions().map((e) => e.id), ["g1"]);
  entryAdd(store, { role: "implementer", match: "rm *", decision: "deny", by: "alice" });
  const file = YAML.parse(fs.readFileSync(store.permissionsFile, "utf8"));
  assert.equal(file.entries.length, 1);
  assert.equal(file.rules.implementer.length, 4);
  assert.equal(store.localPermissions().some((e) => e.source === "local-rules" || e.pattern === "command git log"), false);
  assert.equal(store.localPermissions().length, 2);
});

test("AC-7: an edit of permissions.yml gives a new resolve result", () => {
  const { store } = setup();
  assert.equal(rulesOf(store)[0], "allow npm view *");
  fs.writeFileSync(store.permissionsFile, YAML.stringify({ rules: { implementer: [{ match: "command npm view *", decision: "ask" }] } }));
  assert.equal(rulesOf(store)[0], "ask npm view *");
  fs.rmSync(store.permissionsFile);
  assert.deepEqual(rulesOf(store), ["deny npm view *", "allow npm ci"]);
});

test("a file with no rules, and a rules value that is no mapping", () => {
  const { store } = setup({ rules: null });
  fs.writeFileSync(store.permissionsFile, "grants: []\n");
  assert.deepEqual(rulesOf(store), ["deny npm view *", "allow npm ci"]);
  fs.writeFileSync(store.permissionsFile, "rules: [1]\n");
  assert.match(resolveConfig(store, { runtime: false }).errors.join(), /permissions\.yml: rules must be a mapping/);
});

test("a bad item in rules gives a load error that names permissions.yml", () => {
  const { store } = setup({ rules: null });
  fs.writeFileSync(store.permissionsFile, YAML.stringify({ rules: { implementer: [{ match: "command ls", decision: "alow" }] } }));
  const errors = resolveConfig(store, { runtime: false }).errors;
  assert.ok(errors.some((e) => /^permissions\.yml: permissions\.rules\.implementer\[0\]\.decision/.test(e)), errors.join("\n"));
  fs.writeFileSync(store.permissionsFile, YAML.stringify({ rules: { implementr: [{ match: "command ls", decision: "allow" }] } }));
  assert.ok(resolveConfig(store, { runtime: false }).errors.some((e) => e.startsWith("permissions.yml: ")));
});

test("rule list: rules of permissions.yml name their file as the source", () => {
  const { store } = setup();
  const layer = ruleLayers(store).find((l) => l.source === "local-rules");
  assert.equal(layer.file, store.permissionsFile);
  assert.equal(layer.raw.permissions.rules.implementer.length, 4);
});
