import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { entryAdd, entryEdit, entryList, entryRemove, grantAdd, grantRevoke, grantsList, legacyWarning, migrate } from "../workflow/lib/config/commands.mjs";
import { FLAGS } from "../workflow/lib/cli-flags.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const EXAMPLE = `maintainers: [alice]
permissions:
  rules:
    implementer:
      - match: "command npm view *"
        decision: allow
      - { match: "command git log", decision: allow, id: keep-log }
labels: []
`;
const CLEAN = "maintainers: [alice]\nlabels: []\n";
const setup = (example = EXAMPLE) => {
  const root = tmp("apm-entry-cli-repo-");
  const env = { APM_CONFIG_HOME: tmp("apm-entry-cli-home-"), XDG_STATE_HOME: tmp("apm-entry-cli-state-"), HOME: "/nonexistent" };
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  const exampleFile = path.join(root, ".github", "apm", "config.yml");
  fs.writeFileSync(exampleFile, example);
  let t = Date.parse("2026-12-26T10:00:00Z");
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => t });
  return { store, exampleFile, advance: (ms) => (t += ms) };
};
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
const add = (store, o) => entryAdd(store, { by: "alice", ...o });

test("add: allow, ask and deny entries go to permissions.yml entries; --for and --until set until", () => {
  const { store } = setup(CLEAN);
  const a = add(store, { role: "implementer", match: "rm *", decision: "deny", for: "2h", reason: "no deletes", json: true }).json;
  assert.equal(a.decision, "deny");
  assert.equal(a.until, "2026-12-26T12:00:00.000Z");
  assert.equal(a.reason, "no deletes");
  assert.equal(a.scope, "local");
  const b = add(store, { role: "*", match: "curl *", decision: "ask", until: "2099-01-01T00:00:00Z", json: true }).json;
  assert.equal(b.until, "2099-01-01T00:00:00.000Z");
  const c = add(store, { role: "verifier", match: "cat *", decision: "allow", provider: "claude", json: true }).json;
  assert.equal(c.provider, "claude");
  const file = YAML.parse(read(store.permissionsFile));
  assert.deepEqual(file.entries.map((e) => [e.role, e.pattern, e.decision]), [["implementer", "rm *", "deny"], ["*", "curl *", "ask"], ["verifier", "cat *", "allow"]]);
  assert.equal(file.entries[0].until, "2026-12-26T12:00:00.000Z");
  assert.match(add(store, { role: "planner", match: "ls", decision: "allow" }).out, /^added perm-/);
});

test("add: repo scope writes into the file the working tree has, in the order of section P6 (the new path first)", () => {
  const { store } = setup(CLEAN);
  const exampleFile = path.join(store.root, ".github", "apm.example.yml");
  fs.writeFileSync(exampleFile, CLEAN);
  const newFile = path.join(store.root, ".github", "apm", "config.yml");
  fs.writeFileSync(newFile, CLEAN);
  const before = read(exampleFile);
  const e = add(store, { role: "implementer", match: "command npm view *", decision: "ask", scope: "repo", json: true }).json;
  assert.deepEqual(YAML.parse(read(newFile)).permissions.rules.implementer.map((r) => r.id), [e.id]);
  assert.equal(read(exampleFile), before, "the old file is not touched when the new file exists");
});

test("add: repo scope writes the rule into .github/apm.example.yml; a bad value writes nothing", () => {
  const { store, exampleFile } = setup(CLEAN);
  const e = add(store, { role: "implementer", match: "command npm view *", decision: "ask", scope: "repo", json: true }).json;
  assert.equal(e.scope, "repo");
  assert.deepEqual(YAML.parse(read(exampleFile)).permissions.rules.implementer.map((r) => [r.match, r.decision, r.id]), [["command npm view *", "ask", e.id]]);
  const before = read(exampleFile);
  assert.throws(() => add(store, { role: "implementer", match: "x", decision: "maybe" }), /decision/);
  assert.throws(() => add(store, { role: "implementer", match: "x", decision: "allow", scope: "repo", for: "1h" }), /until/);
  assert.throws(() => add(store, { role: "implementer", match: "x", decision: "allow", for: "soon" }), /not a duration/);
  assert.throws(() => entryAdd(store, { role: "implementer", match: "x" }), /permissions entry add/);
  assert.equal(read(exampleFile), before);
  assert.equal(read(store.permissionsFile), null);
});

test("list: every source with stable IDs; expired entries only with --all, marked; --json has no locator", () => {
  const { store, advance } = setup();
  const timed = add(store, { role: "implementer", match: "rm *", decision: "deny", for: "1h", json: true }).json;
  add(store, { role: "*", match: "ls", decision: "ask", json: true });
  const first = entryList(store, { json: true }).json;
  const second = entryList(store, { json: true }).json;
  assert.deepEqual(first.map((e) => e.id), second.map((e) => e.id));
  assert.equal(first.length, 4);
  assert.ok(first.some((e) => e.id === "keep-log"));
  assert.ok(first.some((e) => /^rule-repo-implementer-[0-9a-f]{6}$/.test(e.id)), "a rule with no id gets its derived ID");
  assert.ok(first.every((e) => !("locator" in e)));
  advance(2 * 3600 * 1000);
  assert.equal(entryList(store, { json: true }).json.length, 3);
  const all = entryList(store, { all: true });
  assert.equal(all.out.split("\n").length, 4);
  assert.match(all.out.split("\n").find((l) => l.startsWith(timed.id)), /\[expired\]/);
  assert.doesNotMatch(entryList(store).out, /\[expired\]/);
  assert.equal(entryList(setup(CLEAN).store).out, "no permission entries");
});

test("edit: changes match, decision, until and reason; --no-until and --no-reason clear them", () => {
  const { store } = setup(CLEAN);
  const e = add(store, { role: "implementer", match: "rm *", decision: "deny", for: "1h", reason: "r", json: true }).json;
  const e2 = entryEdit(store, e.id, { match: "rm -rf *", decision: "ask", for: "3h", reason: "new", json: true }).json;
  assert.deepEqual([e2.match, e2.decision, e2.until, e2.reason], ["rm -rf *", "ask", "2026-12-26T13:00:00.000Z", "new"]);
  const e3 = entryEdit(store, e.id, { noUntil: true, noReason: true, json: true }).json;
  assert.equal(e3.until, undefined);
  assert.equal(e3.reason, undefined);
  assert.equal(YAML.parse(read(store.permissionsFile)).entries[0].pattern, "rm -rf *");
  assert.match(entryEdit(store, e.id, { decision: "allow" }).out, /^edited /);
});

test("command prefix: a local glob entry refuses `command ` on add and edit, names the bare glob and writes nothing (#2880)", () => {
  const { store, exampleFile } = setup();
  const local = add(store, { role: "implementer", match: "rm *", decision: "deny", json: true }).json;
  store.addGrant({ role: "implementer", pattern: "cat *", by: "alice" });
  const grant = store.grants()[0];
  const snapshot = () => [read(exampleFile), read(store.permissionsFile)];
  const before = snapshot();
  assert.throws(() => add(store, { role: "implementer", match: "  command npm view *", decision: "allow" }), /"npm view \*"[^]*--scope repo/);
  assert.throws(() => entryEdit(store, local.id, { by: "alice", match: "command rm *" }), /"rm \*"/);
  assert.throws(() => entryEdit(store, grant.id, { by: "alice", match: "command cat *" }), /"cat \*"/);
  assert.deepEqual(snapshot(), before);
  // A glob that merely contains the word stays valid, and so does the shell builtin `command -v`.
  assert.ok(add(store, { role: "implementer", match: "commandline *", decision: "allow", json: true }).json.id);
  assert.ok(add(store, { role: "implementer", match: "command -v *", decision: "deny", json: true }).json.id);
  // The legacy grant command refuses the prefix too.
  const grantBefore = snapshot();
  assert.throws(() => grantAdd(store, { role: "implementer", pattern: "command npm *", by: "alice" }), /"npm \*"/);
  assert.deepEqual(snapshot(), grantBefore);
  assert.ok(grantAdd(store, { role: "implementer", pattern: "command -v *", by: "alice" }).out);
});

test("command prefix: --scope repo and edits of a rule keep `command <glob>` (#2880)", () => {
  const { store } = setup();
  const r = add(store, { role: "implementer", match: "command npm view *", decision: "ask", scope: "repo", json: true }).json;
  assert.equal(r.match, "command npm view *");
  const edited = entryEdit(store, "keep-log", { by: "alice", match: "command git log -1", json: true }).json;
  assert.equal(edited.match, "command git log -1");
});

test("command prefix: an old local entry loads unchanged, warns on list only, and other edits still work (#2880)", () => {
  const { store } = setup(CLEAN);
  fs.mkdirSync(path.dirname(store.permissionsFile), { recursive: true });
  fs.writeFileSync(store.permissionsFile, [
    "entries:",
    "  - { id: old-1, role: implementer, pattern: \"command npm view *\", decision: allow, by: alice, at: \"2026-12-01T00:00:00Z\" }",
    "  - { id: ok-1, role: implementer, pattern: \"rm *\", decision: deny, by: alice, at: \"2026-12-01T00:00:00Z\" }",
    "",
  ].join("\n"));
  const before = read(store.permissionsFile);
  const text = entryList(store);
  assert.equal(text.warn.split("\n").length, 1);
  assert.match(text.warn, /old-1/);
  assert.match(text.warn, /"npm view \*"/);
  assert.ok(!/ok-1/.test(text.warn));
  assert.ok(!text.out.includes("warning"));
  const json = entryList(store, { json: true });
  assert.match(json.warn, /old-1/);
  assert.ok(json.json.find((e) => e.id === "old-1"));
  assert.equal(read(store.permissionsFile), before);
  assert.equal(entryEdit(store, "ok-1", { by: "alice", reason: "still works", json: true }).json.reason, "still works");
  // An edit that keeps the old match is not blocked; one that sets a prefixed match is.
  assert.equal(entryEdit(store, "old-1", { by: "alice", reason: "later", json: true }).json.reason, "later");
  assert.throws(() => entryEdit(store, "old-1", { by: "alice", match: "command npm ls *" }), /"npm ls \*"/);
  // The fix the warning names works.
  assert.equal(entryEdit(store, "old-1", { by: "alice", match: "npm view *", json: true }).json.match, "npm view *");
  assert.equal(entryList(store).warn, undefined);
});

test("edit: each invalid edit throws and leaves every file unchanged", () => {
  const { store, exampleFile } = setup();
  const local = add(store, { role: "implementer", match: "rm *", decision: "deny", json: true }).json;
  store.addGrant({ role: "implementer", pattern: "cat *", by: "alice" });
  const grant = store.grants()[0];
  const rule = entryList(store, { json: true }).json.find((e) => e.id === "keep-log");
  const snapshot = () => [read(exampleFile), read(store.permissionsFile)];
  const before = snapshot();
  const cases = [
    [local.id, { decision: "maybe" }, /decision/],
    [local.id, { for: "someday" }, /not a duration/],
    [local.id, {}, /no changes/],
    [grant.id, { decision: "deny" }, /allow-only/],
    [rule.id, { for: "1h" }, /until/],
    ["perm-nothere", { match: "x" }, /no permission entry/],
    [local.id, { role: "verifier" }, /role cannot change/],
    [local.id, { role: "verifier", match: "rm -rf *" }, /role cannot change/],
    [local.id, { scope: "repo" }, /scope cannot change/],
    [local.id, { scope: "repo", match: "rm -rf *" }, /scope cannot change/],
    [rule.id, { role: "verifier", match: "command x" }, /role cannot change/],
    [grant.id, { scope: "repo" }, /scope cannot change/],
    [local.id, { noUntil: true, for: "1h" }, /--no-until/],
    [local.id, { noReason: true, reason: "x" }, /--no-reason/],
  ];
  for (const [id, opts, re] of cases) {
    assert.throws(() => entryEdit(store, id, { by: "alice", ...opts }), re, JSON.stringify([id, opts]));
    assert.deepEqual(snapshot(), before);
  }
  assert.throws(() => entryEdit(store, undefined, { match: "x" }), /permissions entry edit/);
});

test("edit: an ID that matches two entries is refused", () => {
  const { store, exampleFile } = setup(`maintainers: [alice]
permissions:
  rules:
    implementer:
      - { match: "command a", decision: allow, id: same }
      - { match: "command b", decision: allow, id: same }
labels: []
`);
  const before = read(exampleFile);
  assert.throws(() => entryEdit(store, "same", { decision: "ask" }), /matches 2 entries/);
  assert.throws(() => entryRemove(store, "same", { by: "alice" }), /matches 2 entries/);
  assert.equal(read(exampleFile), before);
});

test("remove: a local entry, a grant and a repository rule leave their own files", () => {
  const { store, exampleFile } = setup();
  const local = add(store, { role: "implementer", match: "rm *", decision: "deny", json: true }).json;
  store.addGrant({ role: "implementer", pattern: "cat *", by: "alice" });
  const grant = store.grants()[0];
  assert.match(entryRemove(store, local.id, { by: "alice" }).out, /^removed perm-/);
  assert.deepEqual(YAML.parse(read(store.permissionsFile)).entries, []);
  assert.equal(entryRemove(store, grant.id, { by: "alice", json: true }).json.id, grant.id);
  assert.deepEqual(YAML.parse(read(store.permissionsFile)).grants, []);
  assert.equal(entryRemove(store, "keep-log", { by: "alice", json: true }).json.id, "keep-log");
  assert.deepEqual(YAML.parse(read(exampleFile)).permissions.rules.implementer.map((r) => r.match), ["command npm view *"]);
  assert.throws(() => entryRemove(store, "keep-log", { by: "alice" }), /no permission entry/);
  assert.throws(() => entryRemove(store, undefined, {}), /permissions entry remove/);
});

test("old formats: grant, ls and revoke keep their output; the warning is a separate stderr text and no file changes", () => {
  const { store, exampleFile } = setup();
  const g = grantAdd(store, { role: "implementer", pattern: "cat *", by: "alice" });
  assert.match(g.out, /^grant-[0-9a-f]+: implementer may run cat \*, under every profile/);
  assert.equal(g.warn, undefined);
  const id = store.grants()[0].id;
  const before = [read(exampleFile), read(store.permissionsFile)];
  const ls = grantsList(store);
  assert.match(ls.out, new RegExp(`^${id}  implementer: cat \\*  \\(alice, `));
  assert.doesNotMatch(ls.out, /warning/);
  assert.deepEqual(grantsList(store, { json: true }).json, store.grants());
  assert.equal(ls.warn, undefined, "grantsList stays the data call the board reads; the CLI adds the warning");
  const warn = legacyWarning(store);
  assert.match(warn, /^warning: old permission formats in use: 1 grant\(s\) in permissions\.yml and 1 rule\(s\) with no id\./);
  assert.match(warn, /keep working/);
  assert.match(warn, /id:/);
  assert.match(warn, /permissions entry add/);
  assert.equal(entryList(store).warn, warn);
  assert.equal(entryList(store, { json: true }).warn, warn);
  assert.deepEqual([read(exampleFile), read(store.permissionsFile)], before);
  assert.equal(grantRevoke(store, id, { by: "alice" }).out, `revoked ${id} (implementer: cat *)`);
});

test("old formats: no warning when every entry is current", () => {
  const { store } = setup(CLEAN);
  assert.equal(legacyWarning(store), undefined);
  assert.equal(add(store, { role: "implementer", match: "rm *", decision: "deny" }).warn, undefined);
  assert.equal(entryList(store).warn, undefined);
});

test("flags: the entry group accepts its flags", () => {
  for (const f of ["--role", "--match", "--decision", "--scope", "--for", "--until", "--no-until", "--reason", "--no-reason", "--provider", "--by", "--all", "--json"]) assert.ok(f in FLAGS["permissions entry"], f);
});

// --- migrate: grants to allow entries
const GRANTS = `grants:
  - { id: g-plain, role: implementer, pattern: "cat *", by: alice, at: "2026-12-01T00:00:00Z", reason: "read files" }
  - { id: g-any, role: "*", pattern: "ls *", by: alice, at: "2026-12-01T00:00:00Z" }
  - { id: g-codex, role: implementer, pattern: "npm view *", provider: codex, by: alice, at: "2026-12-01T00:00:00Z" }
  - { id: g-old, role: implementer, pattern: "git log *", until: "2026-12-10T00:00:00Z", by: alice, at: "2026-12-01T00:00:00Z" }
  - { id: g-other, role: implementer, pattern: "git diff *", scope: { repo: other/repo }, by: alice, at: "2026-12-01T00:00:00Z" }
  - { id: g-dup, role: implementer, pattern: "git status", by: alice, at: "2026-12-01T00:00:00Z" }
  - { id: g-dupe-lim, role: implementer, pattern: "git branch *", by: alice, at: "2026-12-01T00:00:00Z" }
  - { id: g-ask, role: implementer, pattern: "curl *", by: alice, at: "2026-12-01T00:00:00Z" }
entries:
  - { id: e-dup, role: implementer, pattern: "git status", decision: allow, by: alice, at: "2026-12-02T00:00:00Z" }
  - { id: e-lim, role: implementer, pattern: "git branch *", decision: allow, provider: claude, by: alice, at: "2026-12-02T00:00:00Z" }
  - { id: e-ask, role: implementer, pattern: "curl *", decision: ask, by: alice, at: "2026-12-02T00:00:00Z" }
  - { id: e-deny, role: implementer, pattern: "npm view left-pad", decision: deny, by: alice, at: "2026-12-02T00:00:00Z" }
`;
const withGrants = (text = GRANTS) => {
  const fx = setup(CLEAN);
  fs.mkdirSync(path.dirname(fx.store.permissionsFile), { recursive: true });
  fs.writeFileSync(fx.store.permissionsFile, text);
  return fx;
};

test("migrateGrants: a dry run lists each grant and its action, and writes no file or event", () => {
  const { store } = withGrants();
  const before = read(store.permissionsFile);
  const seen = [];
  store.event = (type) => seen.push(type);
  const plan = store.migrateGrants();
  assert.deepEqual(plan.items.map((i) => `${i.grant.id}:${i.action}:${i.id}`), ["g-plain:move:g-plain", "g-any:move:g-any", "g-codex:move:g-codex", "g-old:move:g-old", "g-other:move:g-other", "g-dup:merge:e-dup", "g-dupe-lim:move:g-dupe-lim", "g-ask:move:g-ask"]);
  assert.equal(read(store.permissionsFile), before);
  assert.deepEqual(seen, []);
});

test("migrateGrants --apply: grants become allow entries with their fields; an equal allow only removes the grant", () => {
  const { store } = withGrants();
  store.migrateGrants({ apply: true, by: "alice" });
  const file = YAML.parse(read(store.permissionsFile));
  assert.deepEqual(file.grants, []);
  const byId = Object.fromEntries(file.entries.map((e) => [e.id, e]));
  assert.equal(file.entries.length, 4 + 7, "four old entries and seven moved grants; the equal allow adds none");
  assert.deepEqual(byId["g-plain"], { id: "g-plain", role: "implementer", pattern: "cat *", decision: "allow", by: "alice", at: "2026-12-01T00:00:00Z", reason: "read files" });
  assert.equal(byId["g-codex"].provider, "codex");
  assert.equal(byId["g-old"].until, "2026-12-10T00:00:00Z");
  assert.deepEqual(byId["g-other"].scope, { repo: "other/repo" });
  assert.equal(byId["g-dupe-lim"].decision, "allow", "the other entry has a provider limit, so the grant moves");
  assert.deepEqual(["e-dup", "e-lim", "e-ask", "e-deny"].map((id) => byId[id].decision), ["allow", "allow", "ask", "deny"]);
  assert.equal(file.entries.filter((e) => e.pattern === "git status").length, 1);
});

test("migrateGrants --apply: one event for each removed grant, duplicates included", () => {
  const { store } = withGrants();
  const seen = [];
  store.event = (type, fields) => seen.push({ type, ...fields });
  store.migrateGrants({ apply: true, by: "alice" });
  assert.equal(seen.length, 8);
  assert.ok(seen.every((e) => e.type === "permission.grant.migrate" && e.by === "alice"));
  const dup = seen.find((e) => e.grant.id === "g-dup");
  assert.deepEqual([dup.to, dup.action], ["e-dup", "merge"]);
  assert.equal(seen.find((e) => e.grant.id === "g-plain").action, "move");
});

test("migrateGrants --apply: a second run writes nothing and records no event", () => {
  const { store } = withGrants();
  store.migrateGrants({ apply: true, by: "alice" });
  const after = read(store.permissionsFile);
  const seen = [];
  store.event = (type) => seen.push(type);
  assert.deepEqual(store.migrateGrants({ apply: true, by: "alice" }).items, []);
  assert.equal(read(store.permissionsFile), after);
  assert.deepEqual(seen, []);
});

test("migrateGrants: a grant that the entry rules refuse is skipped by id in both modes, and the others still move", () => {
  const { store } = withGrants(`grants:\n  - { id: g-soon, role: implementer, pattern: "cat *", until: "soon", by: alice, at: "2026-12-01T00:00:00Z" }\n  - { id: g-noby, role: implementer, pattern: "ls", at: "2026-12-01T00:00:00Z" }\n  - { id: g-ok, role: implementer, pattern: "git log", by: alice, at: "2026-12-01T00:00:00Z" }\n`);
  const plan = store.migrateGrants();
  assert.deepEqual(plan.items.map((i) => i.grant.id), ["g-ok"]);
  assert.deepEqual(plan.skipped.map((s) => s.id), ["g-soon", "g-noby"]);
  assert.match(plan.skipped[0].reason, /until/);
  assert.match(plan.skipped[1].reason, /by/);
  const seen = [];
  store.event = (type, fields) => seen.push(fields.grant.id);
  store.migrateGrants({ apply: true, by: "alice" });
  const file = YAML.parse(read(store.permissionsFile));
  assert.deepEqual(file.grants.map((g) => g.id), ["g-soon", "g-noby"]);
  assert.deepEqual(file.entries.map((e) => e.id), ["g-ok"]);
  assert.deepEqual(seen, ["g-ok"]);
});

test("migrateGrants: a file that is not valid YAML is refused and left as it is", () => {
  const { store } = withGrants("grants: [\n  - { id: g1\n");
  const before = read(store.permissionsFile);
  assert.throws(() => store.migrateGrants(), /cannot be read/);
  assert.throws(() => store.migrateGrants({ apply: true, by: "alice" }), /cannot be read/);
  assert.equal(read(store.permissionsFile), before);
});

test("migrateGrants: a grant id that an entry uses gets a fresh id; a grant with no pattern stays", () => {
  const { store } = withGrants(`grants:\n  - { id: same, role: implementer, pattern: "cat *", by: alice, at: "2026-12-01T00:00:00Z" }\n  - { id: bad, role: implementer, by: alice, at: "2026-12-01T00:00:00Z" }\nentries:\n  - { id: same, role: planner, pattern: "ls", decision: deny, by: alice, at: "2026-12-02T00:00:00Z" }\n`);
  assert.deepEqual(store.migrateGrants().skipped, [{ id: "bad", reason: "no role or pattern" }]);
  store.migrateGrants({ apply: true, by: "alice" });
  const file = YAML.parse(read(store.permissionsFile));
  assert.deepEqual(file.grants.map((g) => g.id), ["bad"]);
  assert.match(file.entries.find((e) => e.pattern === "cat *").id, /^perm-[0-9a-f]{6}$/);
});

test("migrateGrants: the broker decides the same for each pattern before and after, per provider, role and time", async () => {
  const { decide } = await import("../workflow/lib/broker.mjs");
  const { rolePolicy } = await import("../workflow/lib/policy.mjs");
  const { store, advance } = withGrants(GRANTS.replace("entries:\n", `  - { id: g-soon, role: implementer, pattern: "df *", until: "2026-12-26T11:00:00Z", by: alice, at: "2026-12-01T00:00:00Z" }\nentries:\n`));
  const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", commands: { test: "npm test" }, checks: {}, verification: [] };
  const commands = ["cat x", "ls /tmp", "npm view left-pad", "npm view other", "git log -1", "git diff", "git status", "git branch -a", "curl example.com", "df -h"];
  // The store clock and the broker clock are set to the same time: one before the `until` of g-soon, one after it.
  const inForce = Date.parse("2026-12-26T10:00:00Z");
  const expired = Date.parse("2026-12-26T12:00:00Z");
  const decisions = (now) => {
    advance(now - store.now());
    return ["claude", "codex"].flatMap((provider) => ["implementer", "planner"].flatMap((role) => commands.map((command) => {
      const d = decide({ run: { role, provider }, policy: rolePolicy({}, role), grants: store.localPermissions(), request: { id: "p", provider, name: "Bash", kind: "tool", input: { command } }, ctx: { ...ctx, now } });
      return `${provider} ${role} ${command}: ${d.decision} tier ${d.tier}`;
    })));
  };
  const before = [decisions(inForce), decisions(expired)];
  assert.notDeepEqual(before[0], before[1], "the grant with an until in force changes the decision when it expires");
  assert.ok(new Set(before[0].map((l) => l.split(": ")[1])).size >= 3, "the fixture covers several decisions");
  store.migrateGrants({ apply: true, by: "alice" });
  assert.deepEqual([decisions(inForce), decisions(expired)], before);
});

test("migrateGrants: the grant warning names migrate --apply and stops after the move", () => {
  const { store } = withGrants();
  assert.match(legacyWarning(store), /7 grant\(s\) in permissions\.yml/, "the grant for another repository is not counted");
  assert.match(legacyWarning(store), /apm-flow migrate --apply/);
  store.migrateGrants({ apply: true, by: "alice" });
  assert.equal(legacyWarning(store), undefined);
});

test("migrateGrants: a rule with no id keeps its own guidance in the warning", () => {
  const { store } = setup();
  grantAdd(store, { role: "implementer", pattern: "cat *", by: "alice" });
  const both = legacyWarning(store);
  assert.match(both, /apm-flow migrate --apply/);
  assert.match(both, /give each rule an `id:`/);
  store.migrateGrants({ apply: true, by: "alice" });
  const rules = legacyWarning(store);
  assert.match(rules, /^warning: old permission formats in use: 1 rule\(s\) with no id\./);
  assert.match(rules, /give each rule an `id:`/);
  assert.doesNotMatch(rules, /migrate --apply/);
});

test("migrate command: a repository with only skipped grants still prints its name and the reason", () => {
  const { store } = withGrants(`grants:\n  - { id: g-soon, role: implementer, pattern: "cat *", until: "soon", by: alice, at: "2026-12-01T00:00:00Z" }\n`);
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("main"), "# main\n");
  fs.writeFileSync(path.join(store.dir, "active"), "main\n");
  const out = migrate(store, { stateDir: store.stateDir, ghFor: () => null }).out;
  assert.match(out, /acme\/widgets: permission grants: 0 to migrate/);
  assert.match(out, /g-soon {2}skipped: .*until/);
  assert.doesNotMatch(out, /before 0\.7\.4/, "nothing moves, so no version warning");
});

test("migrate command: dry run and --apply print each grant, the total and the 0.7.4 warning; JSON stays valid", () => {
  const { store } = withGrants();
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("main"), "# main\n");
  fs.writeFileSync(path.join(store.dir, "active"), "main\n");
  const opts = { stateDir: store.stateDir, ghFor: () => null };
  const dry = migrate(store, { ...opts, json: true });
  assert.equal(dry.json.permissions[0].items.length, 8);
  assert.match(dry.json.warnings[0], /before 0\.7\.4/);
  const text = migrate(store, opts).out;
  assert.match(text, /8 to migrate \(7 to allow entries, 1 already entries\)/);
  assert.match(text, /g-dup {2}removes \(same as entry e-dup\)/);
  assert.match(text, /before 0\.7\.4/);
  assert.equal(YAML.parse(read(store.permissionsFile)).grants.length, 8, "a dry run changes nothing");
  const done = migrate(store, { ...opts, apply: true, json: true, by: "alice" });
  assert.equal(done.json.permissions[0].items.length, 8);
  assert.deepEqual(YAML.parse(read(store.permissionsFile)).grants, []);
  assert.equal(migrate(store, { ...opts, json: true }).json.permissions[0].items.length, 0);
});
