import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { machineProfilesDir } from "../workflow/lib/config/paths.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { upgradeProfiles } from "../workflow/lib/config/upgrade.mjs";
import { applyCapacity, capacityIsEmpty, formatCapacity, planCapacity } from "../workflow/lib/config/migrate-capacity.mjs";
import { migrate } from "../workflow/lib/config/commands.mjs";
import { validateConfig } from "../workflow/lib/config.mjs";
import { capacityFor, maxOpenIssuesFor } from "../workflow/lib/engine/admit.mjs";

const NOW = Date.parse("2026-12-18T10:00:00Z");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

// A valid repository config: the kit's template, with the old `dispatch.capacity` of a repository file that these tests migrate.
const TEMPLATE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]").replace("dispatch:\n", "dispatch:\n  capacity:\n    implementer: 5\n");

test("capacity: insert after a block scalar before the next comment", () => {
  const example = "maintainers: [alice]    # Owners\ndispatch:\n  maxImplementers: 4    # Limit\n  capacity:\n    note: |\n      Text\n# Review\nreview: {}\n";
  const { root, store } = setup({ example });
  applyCapacity(store);
  assert.equal(read(path.join(root, ".github", "apm.example.yml")),
    "maintainers: [alice]    # Owners\ndispatch:\n  capacity:\n    note: |\n      Text\n    implementer: 4    # Limit\n# Review\nreview: {}\n");
});
const CAP = "capacity:\n    implementer: 5\n";
const withOldKey = (value) => TEMPLATE.replace(CAP, `maxImplementers: ${value}\n`);

function setup({ example = TEMPLATE } = {}) {
  const root = tmp("apm-cap-repo-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
  const env = { APM_CONFIG_HOME: tmp("apm-cap-home-"), XDG_STATE_HOME: tmp("apm-cap-state-"), HOME: "/nonexistent" };
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => NOW });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  return { root, store };
}
const profile = (store, name, text) => fs.writeFileSync(store.profileFile(name), text);
const read = (file) => fs.readFileSync(file, "utf8");
// loadConfig for this fixture's store: the layers and the validation, as loadConfig runs them.
function loadConfig(store) {
  const r = resolveConfig(store, { includeKit: false, local: true });
  const errors = [...r.errors, ...validateConfig(r.config).errors];
  if (errors.length) throw new Error(`invalid:\n- ${errors.join("\n- ")}`);
  return validateConfig(r.config).config;
}

test("capacity: an old dispatch.maxImplementers in any layer is a warning that applies its value; writes still refuse it", () => {
  const { store } = setup({ example: withOldKey(3) });
  profile(store, "p", "dispatch:\n  maxImplementers: 2\n");
  const r = resolveConfig(store, { local: true, profile: "p", runtime: false, includeKit: false });
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /^profile p: dispatch\.maxImplementers: renamed to dispatch\.capacity\.implementer; .*apm-flow migrate/.test(w)), r.warnings.join());
  assert.ok(r.warnings.some((w) => /apm\.example\.yml: dispatch\.maxImplementers: renamed to/.test(w)), "the repository layer warns too");
  assert.equal(r.config.dispatch.capacity.implementer, 2, "the profile's old key still overrides the repository's old key");
  const merged = validateConfig({ maintainers: ["alice"], dispatch: { maxImplementers: 3 } });
  assert.deepEqual(merged.errors.filter((e) => /dispatch|maxImplementers/.test(e)), [], "the label errors of this bare input are not about the key");
  assert.equal(merged.config.dispatch.capacity.implementer, 3);
  assert.match(merged.warnings.join(), /apm-flow migrate/);
  assert.throws(() => store.writeProfileText("q", "dispatch:\n  maxImplementers: 2\n", { by: "alice" }), /dispatch\.capacity\.implementer.*|apm-flow migrate/);
  assert.throws(() => store.editProfile("p", "dispatch.maxImplementers", 2, { by: "alice" }), /apm-flow migrate/);
  assert.throws(() => store.addRuntime({ kind: "override", key: "dispatch.maxImplementers", value: 1, reason: "x", by: "alice" }), /apm-flow migrate/);
  // A runtime override already on disk applies to the new key, with a warning, and the new key's own override wins.
  fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries: [
    { id: "o2", kind: "override", at: "2026-12-18T09:00:00Z", by: "alice", key: "dispatch.capacity.implementer", value: 4 },
    { id: "o1", kind: "override", at: "2026-12-18T09:00:00Z", by: "alice", key: "dispatch.maxImplementers", value: 1 },
  ] }));
  store.use("p", "alice");
  const live = resolveConfig(store, { includeKit: false, local: true });
  assert.deepEqual(live.errors, []);
  assert.ok(live.warnings.some((w) => /^runtime o1: dispatch\.maxImplementers is renamed to dispatch\.capacity\.implementer/.test(w)));
  assert.equal(live.config.dispatch.capacity.implementer, 4);
  assert.equal(loadConfig(store).dispatch.capacity.implementer, 4);
});

test("capacity: both keys in one layer keep the new key and warn about the conflict", () => {
  const { store } = setup();
  profile(store, "p", "dispatch:\n  maxImplementers: 9\n  capacity:\n    implementer: 3\n");
  const r = resolveConfig(store, { local: true, profile: "p", runtime: false, includeKit: false });
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.dispatch.capacity.implementer, 3);
  assert.ok(r.warnings.some((w) => /dispatch\.maxImplementers: renamed to dispatch\.capacity\.implementer, and dispatch\.capacity\.implementer is set too; .*apm-flow migrate/.test(w)));
});

test("capacity: a bad value on the old key is still an error", () => {
  const { store } = setup();
  profile(store, "p", "dispatch:\n  maxImplementers: many\n");
  const r = resolveConfig(store, { local: true, profile: "p", runtime: false });
  assert.ok(r.errors.some((e) => /dispatch\.capacity\.implementer: a whole number/.test(e)), r.errors.join());
});

test("capacity: a profile that sets only capacity.implementer sets the cap everywhere; the default is 5 and other roles keep theirs", () => {
  const { store } = setup();
  profile(store, "p", "dispatch:\n  capacity:\n    verifier: 7\n");
  store.use("p", "alice");
  const kit = loadConfig(store);
  assert.equal(kit.dispatch.capacity.implementer, 5, "the kit default merges per key with the profile's map");
  assert.equal(kit.dispatch.capacity.verifier, 7);
  assert.equal(capacityFor(kit, "implementer"), 5);
  profile(store, "p", "dispatch:\n  capacity:\n    implementer: 3\n");
  const cfg = loadConfig(store);
  assert.equal(capacityFor(cfg, "implementer"), 3);
  assert.equal(maxOpenIssuesFor(cfg), 6);
  assert.equal(capacityFor(cfg, "planner"), 2);
});

test("capacity: loading a config never removes the old key (upgradeProfiles leaves it for migrate), and its value applies", () => {
  const { store } = setup();
  profile(store, "p", "dispatch:\n  maxImplementers: 2\n");
  store.use("p", "alice");
  assert.deepEqual(upgradeProfiles(store, NOW), []);
  assert.equal(loadConfig(store).dispatch.capacity.implementer, 2);
  assert.match(read(store.profileFile("p")), /maxImplementers: 2/);
});

test("capacity migrate: moves the value when the new key is unset, drops the old key when it is set, keeps comments and a backup, and is idempotent", () => {
  const { root, store } = setup({ example: withOldKey("4 # four") });
  profile(store, "moved", "# mine\ndispatch:\n  provider: claude\n  maxImplementers: 2 # two\nreport:\n  language: zh-CN\n");
  profile(store, "dropped", "dispatch:\n  maxImplementers: 9\n  capacity:\n    implementer: 3\n");
  profile(store, "clean", "dispatch:\n  capacity:\n    implementer: 1\n");
  store.use("moved", "alice");
  const legacy = "dispatch:\n  maxImplementers: 8\n";
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), legacy);
  store.addRuntime({ kind: "pause", reason: "away", by: "alice" });
  fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "o1", kind: "override", at: "2026-12-18T09:00:00Z", by: "alice", key: "dispatch.maxImplementers", value: 1 }, { id: "p1", kind: "pause", at: "2026-12-18T09:00:00Z", by: "alice" }] }));
  const plan = planCapacity(store);
  assert.deepEqual(plan.files.map((f) => [path.basename(f.file), f.action]).sort(), [["apm.example.yml", "move"], ["dropped.yml", "drop"], ["moved.yml", "move"]]);
  assert.deepEqual(plan.runtime, [{ id: "o1", key: "dispatch.maxImplementers", value: 1 }]);
  assert.match(formatCapacity(plan), /would move dispatch\.maxImplementers to dispatch\.capacity\.implementer in profile moved\.yml/);
  // A dry run writes nothing.
  assert.match(read(store.profileFile("moved")), /maxImplementers: 2/);

  const done = applyCapacity(store, { now: () => NOW, by: "alice" });
  assert.deepEqual(done, { files: 3, runtime: 1 });
  const moved = read(store.profileFile("moved"));
  assert.match(moved, /# mine/);
  assert.match(moved, /implementer: 2 # two/, "the value's comment moves with it");
  assert.doesNotMatch(moved, /maxImplementers/);
  assert.doesNotMatch(read(store.profileFile("dropped")), /maxImplementers/);
  assert.match(read(store.profileFile("dropped")), /implementer: 3/, "the set new key wins");
  assert.equal(read(store.profileFile("clean")), "dispatch:\n  capacity:\n    implementer: 1\n");
  assert.doesNotMatch(read(path.join(root, ".github", "apm.example.yml")), /maxImplementers/);
  assert.match(read(path.join(root, ".github", "apm.example.yml")), /implementer: 4/);
  const backups = fs.readdirSync(store.profilesDir).filter((f) => f.includes(".bak-"));
  assert.deepEqual(backups.map((f) => f.split(".yml")[0]).sort(), ["dropped", "moved"]);
  assert.match(read(path.join(store.profilesDir, backups.find((f) => f.startsWith("moved")))), /maxImplementers: 2 # two/);
  assert.equal(read(path.join(root, ".github", "apm.yml")), legacy, "the v1 file is never edited");
  assert.deepEqual(store.runtime().map((e) => e.id), ["p1"], "only the stale override is dropped");
  assert.equal(resolveConfig(store, { local: true }).errors.length, 0);
  assert.equal(loadConfig(store).dispatch.capacity.implementer, 2);

  assert.equal(capacityIsEmpty(planCapacity(store)), true);
  assert.deepEqual(applyCapacity(store, { now: () => NOW, by: "alice" }), { files: 0, runtime: 0 });
});

test("capacity migrate: apm-flow migrate lists the step in the dry run and applies it with --apply", () => {
  const { store } = setup();
  profile(store, "p", "dispatch:\n  maxImplementers: 2\n");
  store.use("p", "alice");
  const ghFor = () => null;
  const dry = migrate(store, { ghFor, by: "alice" });
  assert.match(dry.out, /acme\/widgets: would move dispatch\.maxImplementers to dispatch\.capacity\.implementer in profile p\.yml/);
  assert.match(read(store.profileFile("p")), /maxImplementers/);
  store.addRuntime({ kind: "pause", reason: "away", by: "alice" });
  const applied = migrate(store, { ghFor, apply: true, by: "alice" });
  assert.match(applied.out, /move dispatch\.maxImplementers to dispatch\.capacity\.implementer in profile p\.yml/);
  // The layout step runs after the cap step: the profile moved to the machine profiles with the new key.
  assert.match(read(path.join(machineProfilesDir(store.env), "p.yml")), /implementer: 2/);
  assert.match(migrate(store, { ghFor, by: "alice" }).out, /nothing to migrate for the implementer cap/);
});

test("capacity: a cap of 0 passes every write path and the load alike", () => {
  const { store } = setup();
  profile(store, "p", "dispatch:\n  provider: claude\n");
  store.use("p", "alice");
  store.editProfile("p", "dispatch.capacity.implementer", 0, { by: "alice" });
  assert.equal(loadConfig(store).dispatch.capacity.implementer, 0);
  store.addRuntime({ kind: "override", key: "dispatch.capacity.implementer", value: 0, until: "2026-12-18T18:00:00Z", reason: "pause implementers", by: "alice" });
  assert.equal(loadConfig(store).dispatch.capacity.implementer, 0);
});

test("capacity migrate: a comment above the old key moves with it, for a move and for a drop", () => {
  const { store } = setup();
  profile(store, "moved", "dispatch:\n  provider: claude\n  # how many at once\n  maxImplementers: 2\n");
  profile(store, "dropped", "dispatch:\n  # old cap\n  maxImplementers: 9\n  capacity:\n    implementer: 3\n");
  applyCapacity(store, { now: () => NOW, by: "alice" });
  assert.match(read(store.profileFile("moved")), /# how many at once\n\s+implementer: 2/);
  assert.match(read(store.profileFile("dropped")), /# old cap\n\s+capacity:/);
});

test("capacity migrate: repository templates and an override on the dispatch mapping are found; an empty capacity key becomes a mapping", () => {
  const { root, store } = setup();
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "profiles", "mine.yml"), "dispatch:\n  maxImplementers: 2\n");
  profile(store, "empty", "dispatch:\n  maxImplementers: 4\n  capacity:\n");
  fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "o2", kind: "override", at: "2026-12-18T09:00:00Z", by: "alice", key: "dispatch", value: { maxImplementers: 1, provider: "claude" } }] }));
  const plan = planCapacity(store);
  assert.deepEqual(plan.files.map((f) => f.kind).sort(), ["profile", "template"]);
  assert.deepEqual(plan.runtime.map((r) => r.id), ["o2"]);
  assert.match(formatCapacity(plan), /would change the runtime override o2 on dispatch/);
  assert.match(formatCapacity(plan), /note: .*rewritten in this checkout only: merge that change .* by PR/);
  assert.deepEqual(applyCapacity(store, { now: () => NOW, by: "alice" }), { files: 2, runtime: 1 });
  assert.match(read(path.join(root, ".github", "apm", "profiles", "mine.yml")), /implementer: 2/);
  assert.match(read(store.profileFile("empty")), /implementer: 4/);
  assert.deepEqual(store.runtime()[0].value, { provider: "claude", capacity: { implementer: 1 } });
  assert.equal(capacityIsEmpty(planCapacity(store)), true);
});

test("capacity migrate: unsafe profiles do not block other files or overrides", () => {
  const { root, store } = setup({ example: withOldKey(3) });
  const unsafe = [
    "dispatch: {maxImplementers: 1}\n",
    "dispatch:\n  maxImplementers: &limit 2\n",
    "limit: &limit 2\ndispatch:\n  maxImplementers: *limit\n",
    "dispatch:\n  maxImplementers: 2\n  capacity: {planner: 1}\n",
  ];
  unsafe.forEach((text, i) => profile(store, `bad${i}`, text));
  profile(store, "good", "dispatch:\n  maxImplementers: 4\n");
  fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries: [
    { id: "o1", kind: "override", at: "2026-12-18T09:00:00Z", by: "alice", key: "dispatch.maxImplementers", value: 1 },
  ] }));
  const plan = planCapacity(store);
  assert.equal(plan.errors.length, unsafe.length);
  assert.equal(plan.files.length, 2);
  assert.match(formatCapacity(plan), /blocked: profile bad0\.yml: .*edit it by hand/);
  assert.deepEqual(applyCapacity(store, { by: "alice" }), { files: 2, runtime: 1 });
  unsafe.forEach((text, i) => assert.equal(read(store.profileFile(`bad${i}`)), text));
  assert.match(read(store.profileFile("good")), /implementer: 4/);
  assert.match(read(path.join(root, ".github", "apm.example.yml")), /implementer: 3/);
});

test("capacity migrate: a capacity key that is not a mapping is reported for hand edit and stops nothing else", () => {
  const { store } = setup();
  profile(store, "bad", "dispatch:\n  maxImplementers: 4\n  capacity: 3\n");
  profile(store, "good", "dispatch:\n  maxImplementers: 2\n");
  const plan = planCapacity(store);
  assert.equal(plan.errors.length, 1);
  assert.match(plan.errors[0], /profile bad\.yml: dispatch\.capacity is not a mapping; edit it by hand/);
  assert.match(formatCapacity(plan), /blocked: profile bad\.yml/);
  assert.deepEqual(applyCapacity(store, { now: () => NOW, by: "alice" }), { files: 1, runtime: 0 });
  assert.match(read(store.profileFile("good")), /implementer: 2/);
  assert.match(read(store.profileFile("bad")), /maxImplementers: 4/, "the file that cannot be edited safely is left as it is");
});

test("capacity migrate: open PR branches whose example file still has the old key are listed, clean and cross-repository ones are not", () => {
  const { store } = setup({ example: withOldKey(3) });
  const files = { "agent/issue-1": withOldKey(2), "agent/issue-2": TEMPLATE, "agent/issue-4": withOldKey(2) };
  const prs = [
    { number: 1, headRefName: "agent/issue-1" },
    { number: 2, headRefName: "agent/issue-2" },
    { number: 3, headRefName: "agent/issue-3" },
    { number: 4, headRefName: "fork/issue-4", isCrossRepository: true },
  ];
  const gh = {
    openPrs: () => prs,
    json: (_api, endpoint) => {
      const text = files[decodeURIComponent(endpoint.split("ref=")[1])];
      if (text === undefined) throw new Error("not found");
      return { content: Buffer.from(text).toString("base64") };
    },
  };
  assert.deepEqual(planCapacity(store, { gh }).branches, ["#1 (agent/issue-1)"]);
});
