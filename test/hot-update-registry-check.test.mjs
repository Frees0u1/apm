// The hot update checks the config of every registered repository, not only the current one.
import assert from "node:assert/strict";
import test from "node:test";
import { checkRegisteredConfigs, formatRegisteredConfigs, runConfigCheck } from "../scripts/lib/registry-config-check.mjs";

const entries = [
  { slug: "o/this", path: "/r/this" },
  { slug: "o/other", path: "/r/other" },
  { slug: "o/gone", path: "/r/gone" },
  { slug: "local/x", path: "/r/local" },
];
const inspect = (dir) => (dir === "/r/gone" ? { ok: false, reason: "checkout not found" } : { ok: true, path: dir });
const check = (dir) => (dir === "/r/other" ? { ok: false, errors: ["intake.language: removed; run `apm-flow migrate`"] } : { ok: true, errors: [] });

test("a failing second repository is named with its key and the migrate fix", () => {
  const result = checkRegisteredConfigs({ entries, inspect, check });
  assert.deepEqual(result.failed.map((f) => f.slug), ["o/other"]);
  const text = formatRegisteredConfigs(result);
  assert.match(text, /o\/other/);
  assert.match(text, /intake\.language: removed/);
  assert.match(text, /apm-flow migrate/);
});

test("a missing checkout is skipped with a note, a local repository is not checked", () => {
  const result = checkRegisteredConfigs({ entries, inspect, check });
  assert.deepEqual(result.skipped.map((s) => s.slug), ["o/gone"]);
  assert.deepEqual(result.checked.map((c) => c.slug), ["o/this", "o/other"]);
  assert.match(formatRegisteredConfigs(result), /skipped o\/gone .*checkout not found/);
});

test("checking only the current repository misses the failure", () => {
  const result = checkRegisteredConfigs({ entries: entries.slice(0, 1), inspect, check });
  assert.equal(result.failed.length, 0);
});

test("runConfigCheck reads stdout of a failing exit, and treats a timeout or bad output as failed", () => {
  const failing = () => {
    throw Object.assign(new Error("exit 1"), { stdout: JSON.stringify({ ok: false, errors: ["k: bad"] }) });
  };
  assert.deepEqual(runConfigCheck(failing, "/x"), { ok: false, errors: ["k: bad"] });
  const timeout = () => {
    throw new Error("spawnSync node ETIMEDOUT");
  };
  assert.equal(runConfigCheck(timeout, "/x").ok, false);
  assert.equal(runConfigCheck(() => "not json", "/x").ok, false);
  assert.equal(runConfigCheck(() => JSON.stringify({ ok: true, errors: [] }), "/x").ok, true);
});

test("refreshing a second repository updates its stale record before the check", () => {
  const two = entries.slice(0, 2);
  const recorded = new Map([["/r/this", "new"], ["/r/other", "stale"]]);
  const originMain = new Map([["/r/this", "new"], ["/r/other", "new"]]);
  const order = [];
  const checkFromRecord = (dir) => {
    order.push(`check:${dir}`);
    return recorded.get(dir) === "stale"
      ? { ok: false, errors: [".github/apm.example.yml: old config location, no longer read. Run apm-flow migrate."] }
      : { ok: true, errors: [] };
  };

  // Without refresh, the stale record of the second repository fails the check.
  const stale = checkRegisteredConfigs({ entries: two, inspect, check: checkFromRecord });
  assert.deepEqual(stale.failed.map((f) => f.slug), ["o/other"]);

  // With refresh, origin/main is recorded before the check runs, so the second repository passes.
  order.length = 0;
  const refreshed = checkRegisteredConfigs({
    entries: two,
    inspect,
    refresh: (dir) => {
      order.push(`refresh:${dir}`);
      if (dir === "/r/this") return null;
      recorded.set(dir, originMain.get(dir));
      return { branch: "main", sha: "a".repeat(40) };
    },
    check: checkFromRecord,
  });
  assert.equal(refreshed.failed.length, 0);
  assert.equal(refreshed.warnings.length, 0);
  assert.deepEqual(refreshed.checked.map((c) => c.slug), ["o/this", "o/other"]);
  assert.deepEqual(order, ["refresh:/r/this", "check:/r/this", "refresh:/r/other", "check:/r/other"]);
});

test("a refresh error prints a warning and still checks the previous record", () => {
  const two = entries.slice(0, 2);
  const checkedDirs = [];
  const result = checkRegisteredConfigs({
    entries: two,
    inspect,
    refresh: (dir) => (dir === "/r/other" ? { error: "fatal: unable to access origin" } : null),
    check: (dir) => {
      checkedDirs.push(dir);
      return { ok: true, errors: [] };
    },
  });
  assert.equal(result.failed.length, 0);
  assert.deepEqual(checkedDirs, ["/r/this", "/r/other"]);
  assert.deepEqual(result.warnings, [{ slug: "o/other", path: "/r/other", error: "fatal: unable to access origin" }]);
  const text = formatRegisteredConfigs(result);
  assert.match(text, /warning: o\/other \(\/r\/other\): the default branch could not be recorded \(fatal: unable to access origin\); the check uses the previous record/);
  assert.match(text, /config check passed in 2 registered repositories/);
});
