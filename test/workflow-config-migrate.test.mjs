import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { applyMigration, formatMigration, planMigration } from "../workflow/lib/config/migrate.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";

// A valid repository config (the kit's template), so the profile migrate writes leaves a working config.
const EXAMPLE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const PERSONAL = "# my choices\ndispatch:\n  provider: claude\n  maxImplementers: 2 # two\nreport:\n  language: zh-CN\nbranchPrefix: mine/\n";

function setup() {
  const root = tmp("apm-mig-repo-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), EXAMPLE);
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), PERSONAL);
  const state = tmp("apm-mig-state-");
  fs.writeFileSync(path.join(state, "PAUSED_DISPATCH"), "away until Monday\n");
  fs.writeFileSync(path.join(state, "deferred.txt"), "12 # needs a size\n# a comment\n13\n");
  fs.writeFileSync(path.join(state, "override-agy.json"), "{}");
  const env = { APM_CONFIG_HOME: tmp("apm-mig-home-"), XDG_STATE_HOME: tmp("apm-mig-xdg-") };
  const store = new ConfigStore({ root, slug: "acme/widgets", env });
  return { root, state, store };
}

test("migrate: a dry run proposes the profile, lists repository facts and runtime entries, and writes nothing", () => {
  const { root, state, store } = setup();
  const plan = planMigration(store, { stateDir: state });
  assert.deepEqual(plan.facts, ["branchPrefix"]);
  assert.deepEqual(plan.profile.keys, ["dispatch", "report"]);
  assert.match(plan.profile.text, /# two/, "comments are kept");
  assert.doesNotMatch(plan.profile.text, /branchPrefix/);
  assert.deepEqual(plan.runtime.map((e) => [e.kind, e.issue ?? null]), [["pause", null], ["defer", 12], ["defer", 13]]);
  assert.match(plan.runtime[1].reason, /needs a size/);
  const text = formatMigration(plan);
  assert.match(text, /would write local profile default/);
  assert.match(text, /Dry run: nothing written/);
  assert.match(plan.notes.join(), /override-agy\.json/);
  assert.equal(store.localProfiles().length, 0);
  assert.equal(store.active(), null);
  assert.equal(fs.readFileSync(path.join(root, ".github", "apm.yml"), "utf8"), PERSONAL);
});

test("migrate: apply writes a backup, the profile, activates it and records runtime entries; twice is a no-op", () => {
  const { root, state, store } = setup();
  const done = applyMigration(store, planMigration(store, { stateDir: state }), { by: "alice" });
  assert.ok(fs.existsSync(done.backup));
  assert.equal(store.active(), "default");
  assert.equal(store.runtime().length, 3);
  const r = resolveConfig(store);
  assert.equal(r.config.dispatch.maxImplementers, 2);
  assert.equal(r.config.branchPrefix, "agent/issue-", "the repository fact was left out of the profile");
  assert.equal(r.sources.get("report.language").at(-1).profile, "default");
  // The old files stay.
  assert.ok(fs.existsSync(path.join(root, ".github", "apm.yml")));
  assert.ok(fs.existsSync(path.join(state, "PAUSED_DISPATCH")));
  assert.ok(fs.existsSync(path.join(state, "deferred.txt")));
  const again = planMigration(store, { stateDir: state });
  assert.equal(again.profile.same, true);
  assert.deepEqual(again.runtime, []);
  const d2 = applyMigration(store, again, { by: "alice" });
  assert.equal(d2.profile, null);
  assert.equal(store.runtime().length, 3);
});

test("migrate: a profile of the same name with other content needs --force, and is backed up", () => {
  const { store } = setup();
  store.writeProfileText("default", "dispatch:\n  maxImplementers: 9\n", { by: "alice" });
  const plan = planMigration(store);
  assert.equal(plan.profile.exists, true);
  assert.equal(plan.profile.same, false);
  assert.throws(() => applyMigration(store, plan, { by: "alice" }), /--force/);
  applyMigration(store, plan, { by: "alice", force: true });
  assert.match(fs.readFileSync(store.profileFile("default"), "utf8"), /maxImplementers: 2/);
  assert.ok(fs.readdirSync(path.join(store.dir, "backup")).some((f) => f.startsWith("default.yml.")));
});

test("migrate: without a personal file there is no profile to write", () => {
  const { root, store } = setup();
  fs.rmSync(path.join(root, ".github", "apm.yml"));
  const plan = planMigration(store);
  assert.equal(plan.profile, null);
  assert.match(plan.notes.join(), /nothing to move/);
});

test("migrate: a repository from before the split (facts only in apm.yml, no example) is refused, nothing written", () => {
  const { root, state, store } = setup();
  const legacy = EXAMPLE;
  fs.rmSync(path.join(root, ".github", "apm.example.yml"));
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), legacy);
  const plan = planMigration(store, { stateDir: state });
  assert.ok(plan.blockers.length, "the dry run says why --apply would refuse");
  assert.match(plan.blockers[0], /maintainers/);
  assert.match(plan.blockers[0], /no \.github\/apm\.example\.yml/);
  assert.match(formatMigration(plan), /blocked: /);
  assert.throws(() => applyMigration(store, plan, { by: "alice" }), /not migrated, nothing written/);
  assert.equal(store.active(), null);
  assert.equal(store.localProfiles().length, 0);
  assert.equal(store.runtime().length, 0);
  assert.equal(fs.readFileSync(path.join(root, ".github", "apm.yml"), "utf8"), legacy);
});

test("migrate: a postMerge brief path in apm.yml is a repository fact, left out of the profile", () => {
  const { root, store } = setup();
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), `${PERSONAL}postMerge: docs/post-merge.md\n`);
  const plan = planMigration(store);
  assert.ok(plan.facts.includes("postMerge"));
  assert.doesNotMatch(plan.profile.text, /post-merge\.md/);
});
