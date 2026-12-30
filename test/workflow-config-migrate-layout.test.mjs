// The read-only plan of the step `layout` (section P7, steps 1 to 10, of workflow/spec/config.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { machineProfilesDir, preferencesPath, settingsPath } from "../workflow/lib/config/paths.mjs";
import { formatLayout, planLayout } from "../workflow/lib/config/migrate-layout.mjs";
import { clearResolvedConfig, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { writeRegistry } from "../workflow/lib/repos.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const BASE = "maintainers: [alice]\nlabels: []\n";

// One config home for every repository of a test, as on a machine.
function world() {
  const env = { APM_CONFIG_HOME: tmp("apm-lp-home-"), XDG_STATE_HOME: tmp("apm-lp-state-"), HOME: "/nonexistent" };
  const stores = [];
  const w = {
    env,
    stores,
    // A repository of the old layout: its repository file, its profiles and its active name.
    legacy(slug, { file = BASE, profiles = {}, active = Object.keys(profiles)[0] ?? "" } = {}) {
      const root = tmp("apm-lp-repo-");
      fs.mkdirSync(path.join(root, ".github"), { recursive: true });
      fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), file);
      const store = new ConfigStore({ root, slug, env });
      fs.mkdirSync(store.profilesDir, { recursive: true });
      for (const [name, text] of Object.entries(profiles)) fs.writeFileSync(path.join(store.profilesDir, `${name}.yml`), text);
      fs.writeFileSync(store.activeFile, active);
      stores.push(store);
      writeRegistry({ repos: stores.map((s) => ({ slug: s.slug, path: s.root })) }, { env });
      return store;
    },
    // A repository of the new layout: no `active` file.
    migrated(slug) {
      const root = tmp("apm-lp-repo-");
      fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
      fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), BASE);
      const store = new ConfigStore({ root, slug, env });
      stores.push(store);
      writeRegistry({ repos: stores.map((s) => ({ slug: s.slug, path: s.root })) }, { env });
      return store;
    },
    settings: (text) => fs.writeFileSync(settingsPath(env), text),
    profile(name, text) {
      fs.mkdirSync(machineProfilesDir(env), { recursive: true });
      fs.writeFileSync(path.join(machineProfilesDir(env), `${name}.yml`), text);
    },
    plan(store, opts) {
      clearResolvedConfig();
      return planLayout(store, opts);
    },
  };
  return w;
}
const conflictOf = (plan, key) => plan.conflicts.find((c) => c.key === key || c.name === key);

test("AC-1: sources of legacy repositories, migrated repositories and the v1 file", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { a: "dispatch:\n  capacity:\n    implementer: 2\n", b: "" }, active: "a" });
  const z = w.legacy("acme/z", { active: "" });
  fs.writeFileSync(path.join(z.root, ".github", "apm.yml"), "maintainers: [alice]\n");
  w.migrated("acme/y");
  w.settings("report:\n  language: en\n");
  w.profile("top3", "dispatch:\n  capacity:\n    implementer: 4\n");
  fs.writeFileSync(preferencesPath(w.env), JSON.stringify({ language: "en" }));
  const plan = w.plan(x);
  const has = (repo, kind, name) => plan.sources.some((s) => s.repo === repo && s.kind === kind && s.name === name);
  assert.ok(has("acme/x", "repository file", ".github/apm.example.yml"));
  assert.ok(has("acme/x", "preferences.json", "preferences.json"));
  assert.ok(has("acme/x", "profile", "a") && has("acme/x", "profile", "b") && has("acme/x", "active", "a"));
  assert.ok(!plan.sources.some((s) => s.repo === "acme/x" && s.kind === "v1 file"));
  assert.ok(has("acme/z", "v1 file", ".github/apm.yml"), "the v1 file is a source when no profile is active");
  assert.ok(!plan.sources.some((s) => s.repo === "acme/y"), "a migrated repository has no old file");
  assert.ok(has(null, "settings.yml", "settings.yml") && has(null, "machine profile", "profile:top3"));
  assert.deepEqual(plan.conflicts, []);
  assert.match(formatLayout(plan), /sources:/);
});

test("AC-2: the old values equal the config the old loader gives, additive and prepend lists included", () => {
  const w = world();
  const x = w.legacy("acme/x", {
    file: `${BASE}permissions:\n  readable: [/a]\n  rules:\n    implementer:\n      - {match: "git push", decision: deny}\n`,
    profiles: { p: 'permissions:\n  readable: [/b]\n  rules:\n    implementer:\n      - {match: "npm test", decision: allow}\n' },
  });
  const plan = w.plan(x);
  clearResolvedConfig();
  const loaded = resolveConfig(x, { runtime: false, local: true });
  assert.deepEqual(plan.old["acme/x"].p, loaded.config);
  assert.deepEqual(loaded.config.permissions.readable, ["/a", "/b"]);
  assert.equal(loaded.config.permissions.rules.implementer[0].match, "npm test");
  assert.deepEqual(plan.settings.target.permissions.readable, ["/a", "/b"]);
  // AC-6: the planned rules are exactly the rules of the active profile file, not the merged list.
  assert.deepEqual(plan.rules["acme/x"], { implementer: [{ match: "npm test", decision: "allow" }] });
  assert.equal(plan.settings.target.permissions.rules, undefined);
});

test("AC-1 and AC-2 (#2393): identity and appSlug of one repository go to repos.<slug>, never to the top level, and are no conflict", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "identity: app\nappSlug: x-bot\n" } });
  const one = w.plan(x);
  assert.deepEqual(one.errors, []);
  assert.equal(one.ready, true);
  assert.equal(one.settings.target.identity, undefined);
  assert.equal(one.settings.target.appSlug, undefined);
  assert.deepEqual(one.settings.target.repos, { "acme/x": { identity: "app", appSlug: "x-bot" } });
  // Two repositories, X with the App and Y without: no conflict, and Y stays on the kit default.
  w.legacy("acme/y", { profiles: { p: "" } });
  const two = w.plan(x);
  assert.equal(two.ready, true);
  assert.equal(conflictOf(two, "identity"), undefined);
  assert.deepEqual(two.settings.target.repos, { "acme/x": { identity: "app", appSlug: "x-bot" } });
  assert.equal(two.settings.target.identity, undefined);
  assert.deepEqual(two.settings.changes, []);
  // The old repository file of X sets identity, so the top level holds the kit default explicitly (W7).
  const filed = w.legacy("acme/f", { file: `${BASE}identity: app\n`, profiles: { p: "" } });
  const explicit = w.plan(filed);
  assert.equal(explicit.settings.target.identity, "human");
  assert.equal(explicit.settings.target.repos["acme/f"].identity, "app");
});

test("review (#2393): a top-level identity: app that settings.yml holds stays, and a legacy repository without the App keeps human", () => {
  const w = world();
  w.settings("identity: app\n");
  const y = w.legacy("acme/y", { profiles: { p: "" } });
  const plan = w.plan(y);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.settings.target.identity, "app", "the existing top-level value stays");
  assert.deepEqual(plan.settings.target.repos, { "acme/y": { identity: "human" } });
});

test("review (#2393): --pick of an unknown source for a key that still conflicts says no such source", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "engine:\n  intervalSeconds: 45\n" } });
  w.legacy("acme/y", { profiles: { p: "" } });
  assert.match(w.plan(x, { answers: { pick: { "engine.intervalSeconds": "acme/q:p" } } }).errors.join("\n"), /--pick engine\.intervalSeconds=acme\/q:p: no such source/);
});

test("AC-4 (#2393): --pick identity and --pick appSlug are refused, --per-repo stays accepted", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "identity: app\nappSlug: x-bot\n" } });
  assert.match(w.plan(x, { answers: { pick: { identity: "kit" } } }).errors.join("\n"), /--pick identity: refused\. identity is per repository since #2393/);
  assert.match(w.plan(x, { answers: { pick: { appSlug: "acme/x:p" } } }).errors.join("\n"), /--pick appSlug: refused/);
  assert.match(w.plan(x, { answers: { pick: { identity: "kit" } } }).errors.join("\n"), /Remove --pick identity \(or --pick appSlug\) from the command and run again\./);
  const ok = w.plan(x, { answers: { perRepo: ["identity", "appSlug"] } });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.settings.target.repos, { "acme/x": { identity: "app", appSlug: "x-bot" } });
});

test("AC-4: different additive lists, a default tie and a profile name with another part are conflicts", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "permissions:\n  readable: [/a]\ndispatch:\n  capacity:\n    implementer: 2\n" } });
  w.legacy("acme/y", { profiles: { p: "permissions:\n  readable: [/b]\ndispatch:\n  capacity:\n    implementer: 3\n" } });
  const plan = w.plan(x);
  assert.deepEqual(conflictOf(plan, "permissions.readable").values.map((v) => v.value), [["/a"], ["/b"]]);
  const name = conflictOf(plan, "p");
  assert.equal(name.kind, "profile");
  assert.deepEqual(name.proposals, ["acme/x:p=p-x", "acme/y:p=p-y"]);
  assert.equal(plan.ready, false);
  // --rename resolves the name; the two active names then tie for the default.
  const renamed = w.plan(x, { answers: { rename: [{ repo: "acme/y", name: "p", to: "p-y" }], pick: { "permissions.readable": "acme/x:p" } } });
  assert.equal(conflictOf(renamed, "p"), undefined);
  assert.deepEqual(renamed.profiles.map((t) => t.name), ["p", "p-y"]);
  assert.equal(conflictOf(renamed, "profiles.default").kind, "default");
  assert.equal(renamed.ready, false);
  // --default resolves the tie, and the other repository gets an entry in profiles.repos.
  const done = w.plan(x, { answers: { rename: [{ repo: "acme/y", name: "p", to: "p-y" }], pick: { "permissions.readable": "acme/x:p" }, default: "p" } });
  assert.deepEqual(done.errors, []);
  assert.equal(done.ready, true);
  assert.deepEqual(done.settings.target.profiles, { default: "p", repos: { "acme/y": "p-y" } });
  assert.deepEqual(done.settings.changes, [{ repo: "acme/y", key: "permissions.readable", from: ["/b"], to: ["/a"] }]);
});

test("AC-4: an existing machine profile with another part is a conflict", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "dispatch:\n  capacity:\n    implementer: 2\n" } });
  w.profile("p", "dispatch:\n  capacity:\n    implementer: 9\n");
  const plan = w.plan(x);
  assert.deepEqual(conflictOf(plan, "p").values.map((v) => v.sources), [["profile:p"], ["acme/x:p"]]);
  // The same part gives no conflict and no new file.
  w.profile("p", "dispatch:\n  capacity:\n    implementer: 2\n");
  const equal = w.plan(x);
  assert.equal(conflictOf(equal, "p"), undefined);
  assert.deepEqual(equal.profiles.map((t) => [t.name, t.exists]), [["p", true]]);
});

test("AC-5: --per-repo, and the errors of a wrong answer", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "identity: app\n" } });
  w.legacy("acme/y", { profiles: { p: "" } });
  const plan = w.plan(x, { answers: { perRepo: ["identity"] } });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.settings.target.identity, undefined, "the kit default stays out of the top level");
  assert.deepEqual(plan.settings.target.repos, { "acme/x": { identity: "app" } });
  // The old repository file of X sets identity, so the top level holds the kit default explicitly.
  const filed = w.legacy("acme/f", { file: `${BASE}identity: app\n`, profiles: { p: "" } });
  const explicit = w.plan(filed, { answers: { perRepo: ["identity"] } });
  assert.equal(explicit.settings.target.identity, "human");
  assert.equal(explicit.settings.target.repos["acme/f"].identity, "app");
  const refused = w.plan(x, { answers: { perRepo: ["dispatch.capacity.implementer"] } });
  assert.match(refused.errors.join("\n"), /--per-repo dispatch\.capacity\.implementer: refused/);
  assert.equal(refused.ready, false);
  assert.match(w.plan(x, { answers: { pick: { nothing: "kit" } } }).errors.join("\n"), /--pick nothing: no conflict/);
  assert.match(w.plan(x, { answers: { default: "nope" } }).errors.join("\n"), /--default nope: no such profile/);
  assert.match(w.plan(x, { answers: { rename: [{ repo: "acme/x", name: "zz", to: "n" }] } }).errors.join("\n"), /no such profile/);
});

test("AC-6: inactive profiles are dropped and not copied, and the repo part of a profile gives notes only", () => {
  const w = world();
  const x = w.legacy("acme/x", {
    file: `${BASE}submit:\n  language: en\n`,
    profiles: {
      a: "submit:\n  language: en\n",
      b: "identity: app\nsubmit:\n  language: zh-CN\npermissions:\n  rules:\n    implementer:\n      - {match: \"ls\", decision: allow}\n",
    },
    active: "a",
  });
  const plan = w.plan(x);
  assert.deepEqual(plan.dropped.map((d) => [d.repo, d.profile, d.key, d.value]), [["acme/x", "b", "identity", "app"]]);
  assert.equal(plan.settings.target.identity, undefined, "an inactive profile never enters the merge");
  assert.deepEqual(plan.rulesNotCopied, [{ repo: "acme/x", profile: "b", roles: ["implementer"] }]);
  assert.deepEqual(plan.rules, {});
  assert.deepEqual(plan.repoPart.map((r) => [r.profile, r.key, r.action]), [["a", "submit.language", "drop"], ["b", "submit.language", "change"]]);
  assert.match(plan.repoPart[1].note, /Change \.github\/apm\/config\.yml by PR, or drop the value\./);
  assert.ok(plan.profiles.every((t) => !JSON.stringify(t.part).includes("submit")), "a repo value is never planned into a profile");
});

test("AC-7: the checkout rename, the stale branches, the rollout order and the runtime overrides", () => {
  const w = world();
  const x = w.legacy("acme/x", { file: `${BASE}identity: app\ndispatch:\n  capacity:\n    implementer: 2\n`, profiles: { p: "" } });
  fs.writeFileSync(x.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "r1", kind: "override", key: "submit.language", value: "de", by: "m" }, { id: "r2", kind: "override", key: "quota.enabled", value: false, by: "m" }] }));
  const before = fs.readFileSync(x.runtimeFile, "utf8");
  const content = (text) => ({ content: Buffer.from(text).toString("base64") });
  const gh = {
    openPrs: () => [
      { number: 7, headRefName: "old", isCrossRepository: false },
      { number: 8, headRefName: "new", isCrossRepository: false },
    ],
    json: (_api, url) => {
      const branch = decodeURIComponent(url.split("ref=")[1]);
      if (url.includes(".github/apm/config.yml") && branch === "old") throw Object.assign(new Error("x"), { stderr: "HTTP 404 Not Found" });
      return content(BASE);
    },
  };
  const plan = w.plan(x, { gh });
  assert.deepEqual(plan.checkout.rename, { from: ".github/apm.example.yml", to: ".github/apm/config.yml" });
  assert.deepEqual(plan.checkout.removed.map((r) => [r.key, r.file]), [["identity", "settings.yml"], ["dispatch.capacity", "a machine profile"]]);
  assert.deepEqual(plan.checkout.staleBranches, ["#7 (old)"]);
  assert.equal(plan.checkout.rollout.length, 2);
  assert.deepEqual(plan.runtime.map((r) => [r.repo, r.id]), [["acme/x", "r1"]]);
  assert.equal(fs.readFileSync(x.runtimeFile, "utf8"), before, "no override is removed");
  assert.match(formatLayout(plan), /rollout order:/);
  assert.match(w.plan(x).checkout.notes.join("\n"), /GitHub is not available/);
});

// Every file and mtime under the given folders.
function snapshot(...dirs) {
  const out = {};
  const walk = (p) => {
    const st = fs.statSync(p);
    out[p] = `${st.mtimeMs}:${st.size}`;
    if (st.isDirectory()) for (const f of fs.readdirSync(p).sort()) walk(path.join(p, f));
  };
  for (const d of dirs) walk(d);
  return out;
}

test("AC-8: a plan writes nothing, and migrated values stay with no conflict", () => {
  const w = world();
  const x = w.legacy("acme/x", { file: `${BASE}identity: app\n`, profiles: { p: "engine:\n  intervalSeconds: 45\n" } });
  const y = w.migrated("acme/y");
  w.settings("engine:\n  intervalSeconds: 45\nprofiles:\n  default: top3\nrepos:\n  acme/y:\n    identity: app\n");
  w.profile("top3", "dispatch:\n  capacity:\n    implementer: 4\n");
  fs.writeFileSync(preferencesPath(w.env), JSON.stringify({ language: "en" }));
  const dirs = [w.env.APM_CONFIG_HOME, x.root, y.root];
  const before = snapshot(...dirs);
  const plan = w.plan(x);
  assert.deepEqual(snapshot(...dirs), before);
  // Y keeps its own identity under repos, X gets its own; the engine interval of both is equal, so it is no conflict.
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.settings.target.engine.intervalSeconds, 45);
  assert.deepEqual(plan.settings.target.repos, { "acme/x": { identity: "app" }, "acme/y": { identity: "app" } });
  assert.equal(plan.settings.target.profiles.default, "top3");
  assert.deepEqual(plan.settings.target.profiles.repos, { "acme/x": "p" });
  assert.equal(conflictOf(plan, "engine.intervalSeconds"), undefined);
  // A stale entry of a repository that still has the old layout would select a profile after the switch: it is not kept.
  w.settings("engine:\n  intervalSeconds: 45\nprofiles:\n  default: top3\n  repos:\n    acme/x: top3\n    acme/y: top3\n");
  const stale = w.plan(x);
  assert.deepEqual(stale.settings.target.profiles.repos, { "acme/x": "p", "acme/y": "top3" });
  // The module imports no helper that writes.
  const source = fs.readFileSync(new URL("../workflow/lib/config/migrate-layout.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /atomicWrite|withFileLock|withLock|editSettings|writeFileSync|renameSync|copyFileSync|mkdirSync/);
});

test("review: a key outside the merge, a subtree --per-repo, an additive repo list and an old-layout repos entry", () => {
  const w = world();
  const x = w.legacy("acme/x", {
    file: `${BASE}permissions:\n  trustedDomains: [docs.example.org]\n`,
    profiles: {
      a: "schedule:\n  jobs: [report]\npermissions:\n  trustedDomains: [docs.example.org]\n",
      b: "appSlug: other\npermissions:\n  trustedDomains: [docs.example.org, new.example.org]\n",
    },
    active: "a",
  });
  w.legacy("acme/y", { profiles: { a: "" } });
  w.settings("repos:\n  acme/x:\n    identity: app\n");
  // 1: appSlug has no kit default, so no active part holds it; the value of the inactive profile is still listed as dropped.
  const plan = w.plan(x, { answers: { perRepo: ["schedule"] } });
  assert.ok(plan.dropped.some((d) => d.profile === "b" && d.key === "appSlug" && d.value === "other"));
  // 3: `schedule` covers the conflict on schedule.jobs.
  assert.deepEqual(plan.errors, []);
  assert.equal(conflictOf(plan, "schedule.jobs"), undefined);
  assert.deepEqual(plan.settings.target.repos["acme/x"], { schedule: { jobs: ["report"] } });
  // 2: an additive list that is already there is dropped. Only the missing items are named.
  const part = Object.fromEntries(plan.repoPart.map((r) => [r.profile, r]));
  assert.equal(part.a.action, "drop");
  assert.equal(part.b.action, "change");
  assert.match(part.b.note, /missing: \["new\.example\.org"\]/);
  // 4: the repos entry of a repository in the old layout was never read. It is not kept and its value is listed.
  assert.ok(plan.dropped.some((d) => d.repo === "acme/x" && d.profile === null && d.key === "identity" && d.value === "app"));
  assert.equal(plan.settings.target.repos["acme/x"].identity, undefined);
});

test("#2375: the removed engine.hostLoad.testRunner is not copied, gives no conflict, and a note says so", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "engine:\n  hostLoad:\n    testRunner: container\n" } });
  w.legacy("acme/y", { profiles: { q: "engine:\n  hostLoad:\n    testRunner: host\n" } });
  const plan = w.plan(x);
  assert.equal(conflictOf(plan, "engine.hostLoad.testRunner"), undefined);
  assert.equal(plan.settings.target.engine?.hostLoad?.testRunner, undefined);
  assert.ok(plan.notes.includes("acme/x: profile p: engine.hostLoad.testRunner is not a config key; not planned"), plan.notes.join("\n"));
  assert.match(formatLayout(plan), /notes:\n(.*\n)*.*testRunner/);
});

test("#2375: the loader warns once about the removed engine.hostLoad.testRunner, and a config without it gives no warning", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { p: "engine:\n  hostLoad:\n    testRunner: container\n" } });
  const y = w.legacy("acme/y", { file: `${BASE}testContainer: {}\n`, profiles: { q: "" } });
  clearResolvedConfig();
  const old = resolveConfig(x, { runtime: false, local: true });
  assert.deepEqual(old.errors, []);
  assert.equal(old.warnings.filter((m) => m.includes("engine.hostLoad.testRunner: removed; it has no effect")).length, 1, old.warnings.join("\n"));
  assert.equal(old.warnings.some((m) => m.includes("unknown key")), false);
  clearResolvedConfig();
  const own = resolveConfig(y, { runtime: false, local: true });
  assert.deepEqual(own.errors, []);
  assert.deepEqual(own.config.testContainer, {});
  assert.equal(own.warnings.some((m) => m.includes("testRunner")), false);
});
