import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configHome, repoConfigDir } from "../workflow/lib/config/paths.mjs";
import { actor, ConfigStore, grantCovers, isExpired, parseUntil, withLock } from "../workflow/lib/config/store.mjs";
import { badge, explain, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { isBelow, joinKey, SCHEMA, splitKey, validateValue } from "../shared/config-schema.mjs";
import { NOTIFY_EVENT_IDS } from "../shared/notify-events.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { conditionMet, deferredIssues, dispatchPause } from "../workflow/lib/config/runtime.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const setup = ({ example = "maintainers: [alice]\ndispatch:\n  capacity:\n    implementer: 4\nlabels: []\n", personal } = {}) => {
  const root = tmp("apm-v2-repo-");
  const env = { APM_CONFIG_HOME: tmp("apm-v2-home-"), XDG_STATE_HOME: tmp("apm-v2-state-"), HOME: "/nonexistent" };
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  if (example !== null) fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
  if (personal) fs.writeFileSync(path.join(root, ".github", "apm.yml"), personal);
  let t = Date.parse("2026-12-06T10:00:00Z");
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: clock.now });
  return { root, env, store, clock };
};
const recommend = (root, name, text) => fs.writeFileSync(path.join(root, ".github", "apm", "profiles", `${name}.yml`), text);

test("config paths: APM_CONFIG_HOME, else XDG_CONFIG_HOME/apm, keyed by owner/repo", () => {
  assert.equal(configHome({ APM_CONFIG_HOME: "/x" }), "/x");
  assert.equal(configHome({ XDG_CONFIG_HOME: "/c", HOME: "/h" }), "/c/apm");
  assert.equal(configHome({ HOME: "/h" }), "/h/.config/apm");
  assert.equal(repoConfigDir("acme/widgets", { APM_CONFIG_HOME: "/x" }), "/x/repos/acme/widgets");
  assert.equal(repoConfigDir("local/scratch", { APM_CONFIG_HOME: "/x" }), "/x/repos/local/scratch");
  assert.throws(() => repoConfigDir("../etc", { APM_CONFIG_HOME: "/x" }));
});

test("store: profiles are validated before writing, comments are kept, the switch is recorded", () => {
  const { store, env } = setup();
  store.writeProfileText("fast", "# mine\ndispatch:\n  capacity:\n    implementer: 3 # three at once\n", { by: "alice" });
  assert.throws(() => store.writeProfileText("fast", "dispatch: {}\n", { by: "alice" }), /exists/);
  assert.throws(() => store.writeProfileText("bad", "maintainers: [bob]\n", { by: "alice" }), /maintainers is a repository fact/);
  assert.throws(() => store.writeProfileText("bad", "dispatch:\n  capacity:\n    implementer: lots\n", { by: "alice" }), /whole number/);
  assert.throws(() => store.writeProfileText("bad", "extends: repo:top3\n", { by: "alice" }), /extends is not supported; a profile is complete on its own/);
  assert.throws(() => store.profileFile("../x"), /profile name/);
  assert.equal(store.hasProfile("bad"), false);
  store.editProfile("fast", "quota.enabled", true, { by: "alice" });
  const text = fs.readFileSync(store.profileFile("fast"), "utf8");
  assert.match(text, /# mine/);
  assert.match(text, /# three at once/);
  assert.match(text, /enabled: true/);
  assert.throws(() => store.editProfile("fast", "no.such", 1), /not a config key/);
  store.editProfile("fast", "quota", undefined, { by: "alice" });
  assert.doesNotMatch(fs.readFileSync(store.profileFile("fast"), "utf8"), /quota/);
  assert.equal(store.active(), null);
  assert.deepEqual(store.use("fast", "alice"), { from: null, to: "fast" });
  assert.equal(store.active(), "fast");
  assert.throws(() => store.use("missing", "alice"), /no local profile/);
  const events = readEvents(path.join(env.XDG_STATE_HOME, "apm", "acme-widgets"));
  assert.deepEqual(events.map((e) => e.type), ["profile.write", "profile.set", "profile.unset", "profile.use"]);
  assert.equal(events.at(-1).by, "alice");
  // Atomic writes leave no temp files behind.
  assert.deepEqual(fs.readdirSync(store.profilesDir), ["fast.yml"]);
});

test("store: runtime entries are typed, expire, and prune records the expiry", () => {
  const { store, clock } = setup();
  const o = store.addRuntime({ kind: "override", key: "dispatch.capacity.implementer", value: 1, until: parseUntil("2h", clock.now()), reason: "land one", by: "alice" });
  assert.match(o.id, /^override-/);
  assert.equal(o.until, "2026-12-06T12:00:00.000Z");
  store.addRuntime({ kind: "defer", issue: 7, until: { labelled: "Size:*" }, reason: "no size", by: "alice" });
  assert.throws(() => store.addRuntime({ kind: "override", key: "labels", value: [], by: "alice" }), /repository fact/);
  assert.throws(() => store.addRuntime({ kind: "bogus", by: "alice" }), /runtime kind/);
  assert.equal(store.runtime().length, 2);
  clock.advance(3 * 3600e3);
  assert.equal(store.runtime().length, 1, "the override expired; the label-conditioned deferral did not");
  assert.equal(store.runtime({ includeExpired: true }).length, 2);
  assert.deepEqual(store.pruneRuntime().map((e) => e.id), [o.id]);
  assert.equal(store.readRuntime().length, 1);
  assert.equal(isExpired({ until: "2000-01-01T00:00:00Z" }), true);
  assert.equal(isExpired({ until: { labelled: "x" } }), false);
  assert.throws(() => parseUntil("tomorrowish"), /not a duration/);
  assert.equal(parseUntil("30m", 0), "1970-01-01T00:30:00.000Z");
});

test("store: permission grants apply to a role and command glob and can be revoked", () => {
  const { store } = setup();
  const g = store.addGrant({ role: "implementer", pattern: "npm view *", by: "alice", reason: "#98" });
  store.addGrant({ role: "*", pattern: "git status", by: "alice" });
  assert.equal(store.grants().length, 2);
  assert.equal(grantCovers(g, "implementer", "npm view puppeteer version"), true);
  assert.equal(grantCovers(g, "verifier", "npm view puppeteer version"), false);
  assert.equal(grantCovers(g, "implementer", "npm publish"), false);
  assert.equal(grantCovers(store.grants()[1], "verifier", "git status"), true);
  assert.equal(grantCovers({ role: "*", pattern: "cat *" }, "x", "cat /etc/passwd"), true);
  assert.throws(() => store.addGrant({ role: "implementer", by: "alice" }), /pattern/);
  assert.equal(store.revokeGrant(g.id, { by: "alice" }).pattern, "npm view *");
  assert.equal(store.revokeGrant(g.id), null);
  assert.equal(store.grants().length, 1);
  assert.match(fs.readFileSync(store.permissionsFile, "utf8"), /^# Permission grants/);
});

test("store: the lock serializes writers and a stale lock is taken over", () => {
  const dir = tmp("apm-v2-lock-");
  fs.mkdirSync(path.join(dir, ".lock"));
  assert.throws(() => withLock(dir, () => 1, { retries: 2, waitMs: 1 }), /locked/);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, ".lock"), old, old);
  assert.equal(withLock(dir, () => 42), 42);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("store: two concurrent reclaims of a stale lock produce one holder", async () => {
  const { spawn } = await import("node:child_process");
  const { sleepSync } = await import("../workflow/lib/mutex.mjs");
  const dir = tmp("apm-v2-lock-race-");
  const go = path.join(tmp("apm-v2-lock-sync-"), "go");
  // Pre-seed a stale legacy .lock directory.
  const lock = path.join(dir, ".lock");
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const storeUrl = new URL("../workflow/lib/config/store.mjs", import.meta.url).href;
  const mutexUrl = new URL("../workflow/lib/mutex.mjs", import.meta.url).href;
  const worker = () =>
    new Promise((resolve, reject) => {
      const code = `
        import fs from "node:fs";
        const { withLock } = await import(${JSON.stringify(storeUrl)});
        const { sleepSync } = await import(${JSON.stringify(mutexUrl)});
        while (!fs.existsSync(${JSON.stringify(go)})) sleepSync(1);
        try {
          withLock(${JSON.stringify(dir)}, () => { sleepSync(1000); }, { retries: 0, waitMs: 10, staleMs: 5000 });
          process.stdout.write("won");
        } catch (e) {
          if (/locked/.test(e.message)) process.stdout.write("busy");
          else throw e;
        }
      `;
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (c) => (c === 0 ? resolve(out) : reject(new Error(err || `exit ${c}`))));
    });
  const p1 = worker();
  const p2 = worker();
  sleepSync(50);
  fs.writeFileSync(go, "go");
  const results = await Promise.all([p1, p2]);
  assert.deepEqual(results.sort(), ["busy", "won"]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("store: a holder outliving staleMs does not delete the new holder's lock on release", async () => {
  const { spawn } = await import("node:child_process");
  const { sleepSync } = await import("../workflow/lib/mutex.mjs");
  const dir = tmp("apm-v2-lock-outlive-");
  const syncDir = tmp("apm-v2-lock-outlive-sync-");
  const bAcquired = path.join(syncDir, "b-acquired");
  const aReleased = path.join(syncDir, "a-released");
  const storeUrl = new URL("../workflow/lib/config/store.mjs", import.meta.url).href;
  const mutexUrl = new URL("../workflow/lib/mutex.mjs", import.meta.url).href;
  let child;
  const childDone = new Promise((resolve, reject) => {
    const code = `
      import fs from "node:fs";
      import path from "node:path";
      const { withLock } = await import(${JSON.stringify(storeUrl)});
      const { sleepSync } = await import(${JSON.stringify(mutexUrl)});
      const lock = path.join(${JSON.stringify(dir)}, ".lock");
      // Wait until holder A has acquired and outlived staleMs.
      while (!fs.existsSync(lock)) sleepSync(5);
      sleepSync(80);
      withLock(${JSON.stringify(dir)}, () => {
        const mine = fs.readFileSync(lock, "utf8");
        fs.writeFileSync(${JSON.stringify(bAcquired)}, mine);
        while (!fs.existsSync(${JSON.stringify(aReleased)})) sleepSync(5);
        const stillThere = fs.existsSync(lock) ? fs.readFileSync(lock, "utf8") : null;
        if (stillThere !== mine) {
          process.stderr.write("lock was deleted or changed by old holder: " + JSON.stringify(stillThere));
          process.exit(2);
        }
      }, { retries: 0, waitMs: 5, staleMs: 50 });
    `;
    child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err || `exit ${c}`))));
  });
  withLock(dir, () => {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(bAcquired)) {
      if (Date.now() > deadline) throw new Error("timed out waiting for second holder to reclaim stale lock");
      sleepSync(5);
    }
  }, { retries: 0, waitMs: 5, staleMs: 50 });
  fs.writeFileSync(aReleased, "done");
  await childDone;
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("resolve: permissions.readable is additive across settings layers", () => {
  const { store } = setup({ example: null });
  store.editSettings({ "permissions.readable": ["/opt/a", "/opt/b"] }, { by: "alice" });
  store.editSettings({ "permissions.readable": ["/opt/b", "~/c"] }, { repo: store.slug, by: "alice" });
  const r = resolveConfig(store, { runtime: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.config.permissions.readable, ["/opt/a", "/opt/b", "~/c"]);
});

test("resolve: kit -> repo -> local profile -> runtime, with a source per value; a template is never a layer", () => {
  const { root, store } = setup({ example: null });
  recommend(root, "claude-only", "dispatch: {provider: codex}\n");
  store.editSettings({ "report.language": "zh-CN" }, { by: "alice" });
  store.writeMachineProfile("mine", "dispatch: {capacity: {implementer: 4}}\n", { by: "alice" });
  fs.writeFileSync(path.join(store.env.APM_CONFIG_HOME, "settings.yml"), "report: {language: zh-CN}\nprofiles: {default: mine}\n");
  store.addRuntime({ kind: "override", key: "dispatch.capacity.implementer", value: 1, until: "2026-12-06T18:00:00Z", reason: "land one", by: "alice" });
  const r = resolveConfig(store);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.profile, { name: "mine" });
  assert.deepEqual(r.layers.map((l) => l.layer), ["kit", "settings", "profile", "runtime"]);
  assert.equal(r.config.dispatch.capacity.implementer, 1);
  assert.equal(r.config.verifier.timeoutMinutes, 20);
  assert.equal(r.config.report.language, "zh-CN");
  assert.deepEqual(r.config.review.providers, [], "the template's values do not apply");
  const e = explain(r, "dispatch.capacity.implementer");
  assert.deepEqual(e.chain.map((s) => [s.layer, s.value]), [["kit", 5], ["profile", 4], ["runtime", 1]]);
  assert.equal(badge(e.chain.at(-1)), "override until 2026-12-06T18:00:00Z");
  assert.equal(badge(r.sources.get("report.language").at(-1)), "settings");
  assert.equal(badge(r.sources.get("verifier.timeoutMinutes").at(-1)), "kit");
  assert.ok(explain(r, "dispatch").leaves["dispatch.provider"]);
  // A template resolves on its own (profile diff <name> repo:<template>).
  assert.deepEqual(resolveConfig(store, { profile: "repo:claude-only", runtime: false }).config.review.providers, ["claude"]);
  // Another profile, without runtime, for diffs.
  assert.equal(resolveConfig(store, { profile: "mine", runtime: false }).config.dispatch.capacity.implementer, 4);
  assert.notEqual(resolveConfig(store).revision, resolveConfig(store, { runtime: false }).revision);
  assert.equal(resolveConfig(store).revision, r.revision, "the revision is stable");
});

test("resolve: .github/apm.yml is never read; without an active profile only the kit and repository layers apply", () => {
  const { store } = setup({ example: null, personal: "dispatch:\n  capacity:\n    implementer: 2\n" });
  const r = resolveConfig(store);
  assert.equal(r.config.dispatch.capacity.implementer, 5);
  assert.equal(r.profile, null);
  assert.ok(!r.layers.some((l) => l.layer === "legacy"));
  store.writeMachineProfile("p", "dispatch:\n  capacity:\n    implementer: 3\n", { by: "alice" });
  fs.writeFileSync(path.join(store.env.APM_CONFIG_HOME, "settings.yml"), "profiles: {default: p}\n");
  assert.equal(resolveConfig(store).config.dispatch.capacity.implementer, 3);
});

test("resolve: the kit default of skillPreflight follows handoverPreflight, as validateConfig does", () => {
  const resolve = (keys) => { const store = setup({ example: null, personal: `maintainers: [alice]\nlabels: []\n${keys}` }).store; fs.writeFileSync(path.join(store.root, ".github", "apm", "config.yml"), `maintainers: [alice]\nlabels: []\n${keys}`); return resolveConfig(store); };
  assert.equal(resolve("").config.skillPreflight, true, "the kit default");
  const off = resolve("handoverPreflight: false\n");
  assert.deepEqual(off.errors, []);
  assert.equal(off.config.skillPreflight, false);
  assert.deepEqual(explain(off, "skillPreflight").chain.map((s) => [s.layer, s.value]), [["kit", false]]);
  assert.equal(resolve("handoverPreflight: false\nskillPreflight: false\n").config.skillPreflight, false);
  // A value the repository sets is not changed here: validateConfig reports an explicit true without handoverPreflight.
  assert.equal(resolve("handoverPreflight: false\nskillPreflight: true\n").config.skillPreflight, true);
  assert.equal(resolve("skillPreflight: false\n").config.skillPreflight, false);
});

test("resolve: a profile with extends (from before v2) and an incoherent profile are errors", () => {
  const { store } = setup();
  store.writeProfileText("a", "dispatch: {}\n", { by: "x" });
  fs.writeFileSync(store.profileFile("a"), "extends: b\n");
  assert.match(resolveConfig(store, { local: true, profile: "a" }).errors.join(), /extends is not supported/);
  assert.throws(() => store.editProfile("a", "extends", "b", { by: "x" }), /not a config key/);
  const { store: s2 } = setup();
  s2.writeProfileText("cb", "dispatch:\n  provider: codebuddy\n  providers: [codebuddy]\n", { by: "x" });
  assert.throws(() => s2.editProfile("cb", "dispatch.roles.verifier", ["claude"], { by: "x" }), /not in dispatch.providers/);
});

test("runtime bridge: a dispatch-wide pause and deferrals reach the current commands; a met label condition clears", () => {
  const { root, env, store } = setup();
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: root });
  const live = new ConfigStore({ root, slug: "acme/widgets", env });
  assert.equal(dispatchPause(root, { env }), null);
  live.addRuntime({ kind: "pause", provider: "agy", reason: "agy quota", by: "alice" });
  assert.equal(dispatchPause(root, { env }), null, "a provider pause does not stop all dispatch");
  live.addRuntime({ kind: "pause", reason: "maintainer away", by: "alice" });
  assert.equal(dispatchPause(root, { env }).reason, "maintainer away");
  live.addRuntime({ kind: "defer", issue: 5, until: { labelled: "Size:*" }, reason: "size first", by: "alice" });
  live.addRuntime({ kind: "defer", issue: 6, reason: "later", by: "alice" });
  assert.deepEqual([...deferredIssues(root, { env })].sort(), [5, 6]);
  const issues = [{ number: 5, labels: [{ name: "Size:S" }] }, { number: 6, labels: [] }];
  assert.deepEqual([...deferredIssues(root, { env, issues })], [6]);
  assert.equal(conditionMet({ labelled: "Size:*" }, ["Size:M"]), true);
  assert.equal(conditionMet({ labelled: "Size:*" }, ["Priority:P1"]), false);
  assert.equal(store.runtime().length, 4);
  fs.writeFileSync(live.runtimeFile, "{ broken");
  const warnings = [];
  assert.deepEqual([...deferredIssues(root, { env, warn: (m) => warnings.push(m) })], [], "a broken runtime.json never stops the old paths");
  assert.equal(dispatchPause(root, { env, warn: (m) => warnings.push(m) }), null);
  assert.equal(warnings.length, 2, "but each reader says so");
  assert.match(warnings[0], /runtime entries not applied: .*runtime\.json: not valid JSON/);
});

test("store: a corrupt runtime.json is never overwritten; writes refuse and record it, reads say so", () => {
  const { store } = setup();
  store.addRuntime({ kind: "pause", reason: "away", by: "alice" });
  for (const broken of ["{broken", '{"version":1}']) {
    fs.writeFileSync(store.runtimeFile, broken);
    assert.throws(() => store.runtime(), /runtime\.json: (not valid JSON \(.*\)|no entries list)\. Nothing was changed/);
    assert.throws(() => store.addRuntime({ kind: "defer", issue: 5, reason: "later", by: "alice" }), /Nothing was changed/);
    assert.throws(() => store.removeRuntime(() => true, { by: "alice" }), /Nothing was changed/);
    assert.throws(() => store.pruneRuntime(), /Nothing was changed/);
    assert.equal(fs.readFileSync(store.runtimeFile, "utf8"), broken, "the file is left for the maintainer to fix");
  }
  const events = readEvents(store.stateDir);
  assert.ok(events.filter((e) => e.type === "runtime.corrupt").length >= 2);
  // The effective config still resolves, without the overrides, and says why.
  const r = resolveConfig(store, { local: true });
  assert.equal(r.config.dispatch.capacity.implementer, 4);
  assert.ok(r.warnings.some((w) => /runtime overrides not applied/.test(w)));
  // A missing file is simply empty.
  fs.rmSync(store.runtimeFile);
  assert.deepEqual(store.runtime(), []);
});

test("store: addRuntime with replace swaps entries in one locked step", () => {
  const { store } = setup();
  const a = store.addRuntime({ kind: "pause", reason: "first", by: "alice" });
  store.addRuntime({ kind: "pause", provider: "agy", reason: "agy", by: "alice" });
  const b = store.addRuntime({ kind: "pause", reason: "second", by: "bob" }, { replace: (e) => e.kind === "pause" && !e.provider });
  assert.deepEqual(store.runtime().map((e) => e.reason).sort(), ["agy", "second"]);
  const events = readEvents(store.stateDir);
  assert.deepEqual(events.filter((e) => e.type === "runtime.remove").map((e) => [e.id, e.reason, e.by]), [[a.id, "replaced", "bob"]]);
  assert.notEqual(a.id, b.id);
});

test("store: concurrent profile edits from several processes all land", async () => {
  const { env, store } = setup();
  store.writeProfileText("fast", "# mine\ndispatch:\n  capacity:\n    implementer: 3\n", { by: "alice" });
  const storeUrl = new URL("../workflow/lib/config/store.mjs", import.meta.url).href;
  const edits = [["verifier.timeoutMinutes", 30], ["dispatch.backlog.quotaPercent", 60], ["quota.enabled", true], ["quota.pausePercent", 80], ["report.language", "zh-CN"], ["schedule.intervalMinutes", 7]];
  const { spawn } = await import("node:child_process");
  const run = ([key, value]) =>
    new Promise((resolve, reject) => {
      const code = `const { ConfigStore } = await import(${JSON.stringify(storeUrl)}); new ConfigStore({ root: ${JSON.stringify(store.root)}, slug: "acme/widgets", env: ${JSON.stringify(env)} }).editProfile("fast", ${JSON.stringify(key)}, ${JSON.stringify(value)}, { by: "alice" });`;
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err))));
    });
  await Promise.all(edits.map(run));
  const text = fs.readFileSync(store.profileFile("fast"), "utf8");
  assert.match(text, /# mine/);
  assert.match(text, /implementer: 3/);
  for (const [key] of edits) assert.match(text, new RegExp(`${key.split(".").at(-1)}:`), `${key} kept`);
});

test("schema: postMerge is retired: an unknown key in the repository config, a warning, not a hook", () => {
  const { store } = setup({ example: "maintainers: [alice]\nlabels: []\npostMerge: docs/post-merge.md\n" });
  assert.match(resolveConfig(store, { local: true }).warnings.join(), /postMerge: unknown key/);
});

test("actor: --by, APM_ACTOR, the first maintainer, then the OS user", () => {
  assert.equal(actor({ by: "x", env: { APM_ACTOR: "y" } }), "x");
  assert.equal(actor({ env: { APM_ACTOR: "y" }, maintainers: ["z"] }), "y");
  assert.equal(actor({ env: {}, maintainers: ["@owner", "z"] }), "z");
  assert.ok(actor({ env: {} }));
});

test("keys: a dotted event id is addressed in brackets and reads back", () => {
  assert.deepEqual(splitKey('notifications.events["pr.ready"].channel'), ["notifications", "events", "pr.ready", "channel"]);
  assert.deepEqual(splitKey('notifications.events."pr.ready".channel'), ["notifications", "events", "pr.ready", "channel"]);
  assert.deepEqual(splitKey("dispatch.capacity.implementer"), ["dispatch", "capacity", "implementer"]);
  assert.equal(joinKey(["dispatch", "capacity", "implementer"]), "dispatch.capacity.implementer");
  for (const id of NOTIFY_EVENT_IDS) {
    const parts = ["notifications", "events", id, "channel"];
    assert.deepEqual(splitKey(joinKey(parts)), parts);
  }
  assert.equal(isBelow('notifications.events["pr.ready"].channel', "notifications.events"), true);
  assert.equal(isBelow("notifications.events", "notifications.events"), false);
  assert.equal(isBelow("notifications.eventsx.a", "notifications.events"), false);
});

test("keys: a list index keeps its plain printed form", () => {
  assert.deepEqual(splitKey("a[0].b"), ["a[0]", "b"]);
  assert.equal(joinKey(["review", "providers[1]"]), "review.providers[1]");
  assert.deepEqual(splitKey(joinKey(["rules[0]", "match"])), ["rules[0]", "match"]);
  assert.match(validateValue({ providers: ["claude", 3] }, SCHEMA.fields.review, ["review"]).errors.join("\n"), /review\.providers\[1\]: /);
});

test("store: one notification event is set, changed and removed by its bracket key", () => {
  const { store } = setup();
  store.writeProfileText("fast", "quota:\n  enabled: true\n", { by: "alice" });
  const ev = 'notifications.events["pr.ready"]';
  store.editProfile("fast", `${ev}.channel`, "off", { by: "alice" });
  store.editProfile("fast", `${ev}.mergeWindow`, "10m", { by: "alice" });
  const text = fs.readFileSync(store.profileFile("fast"), "utf8");
  assert.match(text, /pr\.ready:/);
  assert.match(text, /quota:/);
  store.use("fast", "alice");
  const r = resolveConfig(store, { local: true });
  assert.equal(r.config.notifications.events["pr.ready"].mergeWindow, "10m");
  assert.ok(r.sources.has(`${ev}.mergeWindow`));
  assert.equal(explain(r, `${ev}.mergeWindow`).value, "10m");
  assert.ok(Object.keys(explain(r, ev).leaves).length >= 1);
  assert.ok(Object.keys(explain(r, "notifications.events").leaves).length >= 1);
  store.editProfile("fast", ev, undefined, { by: "alice" });
  assert.doesNotMatch(fs.readFileSync(store.profileFile("fast"), "utf8"), /pr\.ready/);
});

test("store: an unknown event id is refused and the profile stays as it was", () => {
  const { store } = setup();
  store.writeProfileText("fast", "quota:\n  enabled: true\n", { by: "alice" });
  const before = fs.readFileSync(store.profileFile("fast"), "utf8");
  assert.throws(() => store.editProfile("fast", 'notifications.events["pr.readyx"].channel', "off", { by: "alice" }), /pr\.ready/);
  assert.equal(fs.readFileSync(store.profileFile("fast"), "utf8"), before);
});

test("store: a local profile removes a retired key with unset or a null change, drops the empty mappings, and refuses a value (#2378)", () => {
  const { store } = setup();
  store.writeProfileText("old", "engine:\n  hostLoad:\n    testRunner: container\nquota:\n  enabled: true # mine\n", { by: "alice" });
  assert.throws(() => store.editProfile("old", "engine.hostLoad.testRunner", "host", { by: "alice" }), /engine\.hostLoad\.testRunner: removed/);
  store.editProfile("old", "engine.hostLoad.testRunner", undefined, { by: "alice" });
  const text = fs.readFileSync(store.profileFile("old"), "utf8");
  assert.doesNotMatch(text, /engine|testRunner/);
  assert.match(text, /enabled: true # mine/);
  store.writeProfileText("many", "engine:\n  hostLoad:\n    testRunner: container\n", { by: "alice" });
  assert.throws(() => store.editProfileMany("many", { "engine.hostLoad.testRunner": "host" }, { by: "alice" }), /removed/);
  store.editProfileMany("many", { "engine.hostLoad.testRunner": null, "quota.enabled": true }, { by: "alice" });
  assert.doesNotMatch(fs.readFileSync(store.profileFile("many"), "utf8"), /testRunner|engine/);
});
