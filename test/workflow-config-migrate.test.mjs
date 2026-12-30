import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { applyMigration, formatMigration, planMigration } from "../workflow/lib/config/migrate.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";

// A valid repository config (the kit's template), so the profile migrate writes leaves a working config.
const EXAMPLE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const PERSONAL = "# my choices\ndispatch:\n  provider: claude\n  maxImplementers: 2 # two\nreport:\n  language: zh-CN\nbranchPrefix: mine/\n";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const at = (ms) => new Date(NOW + ms).toISOString();

function setup() {
  const root = tmp("apm-mig-repo-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), EXAMPLE);
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), PERSONAL);
  const state = tmp("apm-mig-state-");
  fs.writeFileSync(path.join(state, "PAUSED_DISPATCH"), "away until Monday\n");
  fs.writeFileSync(path.join(state, "deferred.txt"), "12 # needs a size\n# a comment\n13\n");
  return { root, state, store: storeOf(root) };
}
const storeOf = (root) => new ConfigStore({ root, slug: "acme/widgets", env: { APM_CONFIG_HOME: tmp("apm-mig-home-"), XDG_STATE_HOME: tmp("apm-mig-xdg-") }, now: () => NOW });

// Every v1 state file migrate imports, next to ones it leaves (expired, or naming nothing).
function v1State(state) {
  fs.writeFileSync(path.join(state, "PAUSED"), `${at(-60_000)} claude over quota (resets ${at(3600_000)}); codex cooling down (until ${at(1800_000)})`);
  fs.writeFileSync(path.join(state, "dispatch.json"), JSON.stringify({ handled: {}, providerCooldowns: { agy: { until: NOW + 900_000, reason: "429", setAt: NOW }, codex: { until: NOW - 1, reason: "old" } } }));
  fs.mkdirSync(path.join(state, "holds"));
  fs.writeFileSync(path.join(state, "holds", encodeURIComponent("77:land")), JSON.stringify({ key: "77:land", reason: "awaiting confirmation", until: null }));
  fs.writeFileSync(path.join(state, "holds", encodeURIComponent("63:land")), JSON.stringify({ key: "63:land", reason: "old", until: at(-1000) }));
  fs.writeFileSync(path.join(state, "override.json"), JSON.stringify({ until: NOW + 7200_000, at: NOW }));
  fs.writeFileSync(path.join(state, "override-claude.json"), JSON.stringify({ until: NOW + 3600_000, at: NOW }));
  fs.writeFileSync(path.join(state, "override-codex.json"), JSON.stringify({ until: NOW - 1, at: NOW }));
  fs.writeFileSync(path.join(state, "agents.md"), [
    `#5 implementer running -> report · since ${at(-3600_000)} · id:abcdef12 · provider:claude · run:r5`,
    `PR #30 verifier running -> report · since ${at(-600_000)}`,
    `#6 implementer awaiting-approval -> verify · since ${at(-60_000)}`,
  ].join("\n"));
  fs.mkdirSync(path.join(state, "previous", "2026-12-05"), { recursive: true });
  fs.writeFileSync(path.join(state, "previous", "2026-12-05", "agents.md"), `#8 planner running -> report · since ${at(-86400_000)}\n#5 implementer running -> report · since ${at(-90000_000)}\n`);
}

test("migrate: a dry run proposes the profile, lists repository facts and runtime entries, and writes nothing", () => {
  const { root, state, store } = setup();
  const plan = planMigration(store, { stateDir: state });
  assert.deepEqual(plan.facts, ["branchPrefix"]);
  assert.match(plan.profile.text, /repository facts belong in \.github\/apm\/config\.yml/);
  assert.match(plan.notes.join("\n"), /move them into \.github\/apm\/config\.yml by PR/);
  assert.deepEqual(plan.profile.keys, ["dispatch", "report"]);
  assert.match(plan.profile.text, /# two/, "comments are kept");
  assert.doesNotMatch(plan.profile.text, /branchPrefix/);
  assert.deepEqual(plan.runtime.map((e) => [e.kind, e.issue ?? null]), [["pause", null], ["defer", 12], ["defer", 13]]);
  assert.match(plan.runtime[1].reason, /needs a size/);
  const text = formatMigration(plan);
  assert.match(text, /would write local profile default/);
  assert.match(text, /Dry run: nothing written/);
  assert.equal(store.localProfiles().length, 0);
  assert.equal(store.active(), null);
  assert.equal(fs.readFileSync(path.join(root, ".github", "apm.yml"), "utf8"), PERSONAL);
});

test("migrate: apply writes a backup, the profile, activates it and records runtime entries; twice is a no-op", () => {
  const { root, state, store } = setup();
  const done = applyMigration(store, planMigration(store, { stateDir: state }), { by: "alice", stateDir: state });
  assert.ok(fs.existsSync(done.backup));
  // The imported profile holds report.language, a settings-home key: it is checked as a local profile, so the import still activates it.
  assert.match(fs.readFileSync(store.profileFile("default"), "utf8"), /language: zh-CN/);
  assert.equal(store.active(), "default");
  assert.equal(store.runtime().length, 3);
  const r = resolveConfig(store, { local: true });
  assert.equal(r.config.dispatch.capacity.implementer, 2, "a v1 dispatch.maxImplementers moves to dispatch.capacity.implementer");
  assert.equal(r.config.dispatch.maxImplementers, undefined);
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
  store.writeProfileText("default", "dispatch:\n  capacity:\n    implementer: 9\n", { by: "alice" });
  const plan = planMigration(store);
  assert.equal(plan.profile.exists, true);
  assert.equal(plan.profile.same, false);
  assert.throws(() => applyMigration(store, plan, { by: "alice" }), /--force/);
  applyMigration(store, plan, { by: "alice", force: true });
  assert.match(fs.readFileSync(store.profileFile("default"), "utf8"), /implementer: 2/);
  assert.ok(fs.readdirSync(path.join(store.dir, "backup")).some((f) => f.startsWith("default.yml.")));
});

test("migrate: without a personal file the profile starts empty, so the machine still gets an active profile", () => {
  const { root, store } = setup();
  fs.rmSync(path.join(root, ".github", "apm.yml"));
  const plan = planMigration(store);
  assert.deepEqual(plan.profile.keys, []);
  assert.match(plan.notes.join(), /the profile starts empty/);
  assert.match(formatMigration(plan), /would write local profile default \(empty\)/);
  const done = applyMigration(store, plan, { by: "alice" });
  assert.equal(done.backup, null);
  assert.equal(store.active(), "default");
  assert.equal(planMigration(store).profile.same, true, "a second run keeps it");
});

test("migrate: PAUSED, cooldowns, holds/, override*.json and open agents.md lines are imported once; expired ones are not", () => {
  const { state, store } = setup();
  v1State(state);
  const plan = planMigration(store, { stateDir: state });
  const kinds = plan.runtime.map((e) => `${e.kind}${e.provider ? `:${e.provider}` : ""}${e.issue ? `#${e.issue}` : ""}${e.key ? `:${e.key}` : ""}`);
  assert.deepEqual(kinds, ["pause", "pause:agy", "defer#12", "defer#13", "hold#77", "override:quota.providers.claude.enabled", "override:quota.enabled"]);
  assert.equal(plan.runtime.find((e) => e.provider === "agy").until, at(900_000));
  assert.deepEqual(plan.runtime.filter((e) => e.kind === "override").map((e) => [e.value, e.until]), [[false, at(3600_000)], [false, at(7200_000)]]);
  assert.match(plan.runtime.find((e) => e.kind === "hold").reason, /77:land: awaiting confirmation/);
  // PAUSED_DISPATCH wins the dispatch-wide pause; PAUSED alone becomes a pause until its latest reset ahead.
  const { store: s2 } = setup();
  fs.rmSync(path.join(state, "PAUSED_DISPATCH"));
  assert.equal(planMigration(s2, { stateDir: state }).runtime[0].until, at(3600_000));
  fs.writeFileSync(path.join(state, "PAUSED_DISPATCH"), "away\n");

  assert.deepEqual(plan.runs.map((r) => [r.run, r.state, r.role, r.ref.issue, r.ref.pr]).sort(), [
    ["r5", "lost", "implementer", 5, null],
    [`v1.issue8.planner.${at(-86400_000).replace(/\D/g, "").slice(0, 14)}`, "lost", "planner", 8, null],
    [`v1.pr30.verifier.${at(-600_000).replace(/\D/g, "").slice(0, 14)}`, "lost", "verifier", null, 30],
  ].sort());
  const r5 = plan.runs.find((r) => r.run === "r5");
  assert.equal(r5.provider, "claude");
  assert.deepEqual(r5.backend, { kind: "v1", agentId: "abcdef12" });
  assert.match(formatMigration(plan), /would record run r5 \(#5 implementer\) as lost/);
  assert.equal(runs.listRuns(state).length, 0, "a dry run writes no run");

  const done = applyMigration(store, plan, { by: "alice", stateDir: state });
  assert.equal(done.runs.length, 3);
  assert.equal(runs.readRun(state, "r5").state, "lost");
  assert.equal(store.runtime().length, 7);
  const again = planMigration(store, { stateDir: state });
  assert.deepEqual(again.runtime, []);
  assert.deepEqual(again.runs, []);
  // The old files stay.
  for (const f of ["agents.md", "PAUSED", "dispatch.json", "holds", "override.json"]) assert.ok(fs.existsSync(path.join(state, f)), f);
});

test("migrate: a repository from before the split (facts only in apm.yml, no example) is refused, nothing written", () => {
  const { root, state, store } = setup();
  const legacy = EXAMPLE;
  fs.rmSync(path.join(root, ".github", "apm.example.yml"));
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), legacy);
  const plan = planMigration(store, { stateDir: state });
  assert.ok(plan.blockers.length, "the dry run says why --apply would refuse");
  assert.match(plan.blockers[0], /maintainers/);
  assert.match(plan.blockers[0], /no \.github\/apm\/config\.yml/);
  assert.match(formatMigration(plan), /blocked: /);
  assert.throws(() => applyMigration(store, plan, { by: "alice" }), /not migrated, nothing written/);
  assert.equal(store.active(), null);
  assert.equal(store.localProfiles().length, 0);
  assert.equal(store.runtime().length, 0);
  assert.equal(fs.readFileSync(path.join(root, ".github", "apm.yml"), "utf8"), legacy);
});

test("migrate: the retired landing hooks (preMerge, postMerge) in apm.yml are dropped, with a note", () => {
  const { root, store } = setup();
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), `${PERSONAL}preMerge: .github/apm/pre-merge.md\npostMerge: docs/post-merge.md\n`);
  const plan = planMigration(store);
  assert.doesNotMatch(plan.profile.text, /pre-merge|post-merge/);
  assert.match(plan.notes.join("\n"), /preMerge, postMerge dropped: the merge only merges and cleans up/);
});

test("migrate: a v1 scheduled dispatcher (dispatch in schedule.jobs, its timeout and cooldown) is dropped, so the profile is valid", () => {
  const { root, store } = setup();
  const v1 = "# my choices\ndispatch:\n  provider: claude\n  maxImplementers: 2\n  timeoutMinutes: 120\n  cooldownMinutes: 15\nschedule:\n  jobs: [dispatch, report]\n  intervalMinutes: 10\n";
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), v1);
  const plan = planMigration(store);
  assert.deepEqual(plan.blockers, []);
  const profile = YAML.parse(plan.profile.text);
  assert.deepEqual(profile.schedule, { jobs: ["report"], intervalMinutes: 10 });
  assert.deepEqual(profile.dispatch, { provider: "claude", capacity: { implementer: 2 } });
  const note = plan.notes.find((n) => n.startsWith("dispatch.timeoutMinutes"));
  assert.match(note, /^dispatch\.timeoutMinutes, dispatch\.cooldownMinutes, dispatch in schedule\.jobs dropped: the APM engine starts every worker/);
  assert.match(note, /apm-flow\.acme-widgets\.dispatch/, "names the v1 unit to remove by hand");
  applyMigration(store, plan, { by: "alice" });
  const { errors, warnings = [] } = resolveConfig(store, { local: true, includeKit: false, runtime: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings.filter((w) => /timeoutMinutes|cooldownMinutes/.test(String(w))), []);
  assert.equal(fs.readFileSync(path.join(root, ".github", "apm.yml"), "utf8"), v1, "the old file is never edited");
});
