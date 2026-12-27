import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { entryAdd, entryEdit, entryList, entryRemove, grantAdd, grantRevoke, grantsList, legacyWarning } from "../workflow/lib/config/commands.mjs";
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
  const exampleFile = path.join(root, ".github", "apm.example.yml");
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
  const { store, exampleFile } = setup(CLEAN);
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
