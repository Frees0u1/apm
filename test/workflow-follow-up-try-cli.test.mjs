// `apm-flow follow-up try` and `add --try`, run as the real CLI on a scratch repository and its own state folder. The
// quota readings are the ones of test/workflow-follow-up-schedule.test.mjs: 45% is normal, 96% is over the 90% pause line,
// and a window whose reset time has passed no longer counts. No network: the gh stub of the scratch answers `[]`.
import assert from "node:assert/strict";
import test from "node:test";
import { recordFollowUpReport } from "../workflow/lib/engine/follow-ups.mjs";
import { readQueue } from "../workflow/lib/engine/store.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { scratch } from "./engine-cli-helper.mjs";

const HOUR = 3600_000;
const usage = (usedPct, resetsAt) => ({ v: 1, at: new Date().toISOString(), providers: { claude: { status: "available", fetchedAt: new Date().toISOString(), windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: new Date(resetsAt).toISOString() }], error: null } } });
const jobs = (dir) => readQueue(filesState(dir)).filter((e) => e.job?.role === "follow-up");
// The example file turns the quota guard off, so each test turns it on in its local profile.
const guarded = (s) => { s.store.writeProfileText("default", "quota:\n  enabled: true\n  pausePercent: 90\n", { by: "test", replace: true }); return s; };
const addArgs = ["follow-up", "add", "--title", "Does it land?", "--question", "Did the PR merge?", "--json"];

test("cli: add --try with quota available adds the record and queues one job; try again queues nothing (#2314 AC-1, AC-2)", (t) => {
  const { dir, run } = guarded(scratch(t));
  filesState(dir).doc("usage").set(usage(45, Date.now() + 3 * HOUR));
  const r = run(...addArgs, "--try");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.id, out.trial], ["fu-1", { queued: true }]);
  assert.equal(JSON.parse(run("follow-up", "show", "fu-1", "--json").stdout).title, "Does it land?");
  assert.equal(jobs(dir).length, 1);
  const again = JSON.parse(run("follow-up", "try", "fu-1", "--json").stdout);
  assert.deepEqual([again.queued, again.followUp], [false, "fu-1"]);
  assert.match(again.why, /already queued/);
  assert.equal(jobs(dir).length, 1, "no second job");
});

test("cli: add without --try adds the record and queues no job, with no trial in the output (#2314 AC-2)", (t) => {
  const { dir, run } = guarded(scratch(t));
  const r = run(...addArgs);
  assert.equal(r.status, 0, r.stderr);
  assert.equal("trial" in JSON.parse(r.stdout), false);
  assert.equal(jobs(dir).length, 0);
});

test("cli: under a quota pause add --try keeps the record, exits 0 and queues nothing; after the reset try queues (#2314 AC-1, AC-2)", (t) => {
  const { dir, run } = guarded(scratch(t));
  filesState(dir).doc("usage").set(usage(96, Date.now() + 3 * HOUR));
  const r = run(...addArgs, "--try");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.id, "fu-1");
  assert.equal(out.trial.queued, false);
  assert.match(out.trial.why, /no quota: claude 5h 96% >= 90%/);
  assert.equal(JSON.parse(run("follow-up", "show", "fu-1", "--json").stdout).id, "fu-1", "the record stays");
  assert.equal(jobs(dir).length, 0);
  const text = run("follow-up", "try", "fu-1");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^queued nothing: no quota/);
  // The reset time has passed: nothing else is changed by hand.
  filesState(dir).doc("usage").set(usage(96, Date.now() - 60_000));
  const after = run("follow-up", "try", "fu-1", "--json");
  assert.equal(after.status, 0, after.stderr);
  assert.equal(JSON.parse(after.stdout).queued, true);
  assert.equal(jobs(dir).length, 1);
});

test("cli: try on an unknown id exits 1 and queues nothing (#2314 AC-1)", (t) => {
  const { dir, run } = guarded(scratch(t));
  const r = run("follow-up", "try", "fu-9");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no follow-up fu-9/);
  assert.equal(jobs(dir).length, 0);
});

test("cli: Ignore accepts literal dash keys and keeps the JSON and actor flags", (t) => {
  const { dir, run } = guarded(scratch(t));
  run(...addArgs);
  const keys = ["--", "--version check of gh"];
  const missing = keys.map((what) => ({ what, reason: "no rule", provider: "claude", source: "broker" }));
  const report = { v: 3, run: "r1", status: "on-track", summary: "s", needsYou: [], items: [], metrics: [], missing, changes: [], action: null };
  recordFollowUpReport(filesState(dir), "fu-1", report, { run: "r1" });
  for (const key of keys) {
    const result = run("follow-up", "missing", "fu-1", "--ignore", key, "--json", "--by", "alice");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).ignored, [key]);
  }
  assert.deepEqual(JSON.parse(run("follow-up", "show", "fu-1", "--json").stdout).ignoredMissing, keys);
});

test("cli: follow-up missing lists the items, --allow adds a follow-up entry that show marks, --ignore stores the key (#2315 AC-4)", (t) => {
  const { dir, run } = guarded(scratch(t));
  run(...addArgs);
  const item = (what) => ({ what, reason: "no rule", provider: "claude", source: "broker" });
  const report = { v: 3, run: "r1", status: "on-track", summary: "s", needsYou: [], items: [], metrics: [], missing: [item("head"), item("wc")], changes: [], action: null };
  recordFollowUpReport(filesState(dir), "fu-1", report, { run: "r1" });
  const listed = run("follow-up", "missing", "fu-1", "--json");
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).items.map((i) => i.key), ["head *", "wc *"]);
  assert.match(run("follow-up", "missing", "fu-1").stdout, /head \* {2}allows head \*, 0 in 7d/);
  assert.notEqual(run("follow-up", "missing", "fu-1", "--allow", "nope").status, 0);
  const allowed = run("follow-up", "missing", "fu-1", "--allow", "head *", "--by", "alice");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(run("follow-up", "show", "fu-1").stdout, /missing: head \(.*\(allowed\)/);
  assert.equal(JSON.parse(run("follow-up", "show", "fu-1", "--json").stdout).reports[0].missing[0].allowed, true);
  assert.equal(run("follow-up", "missing", "fu-1", "--ignore", "wc *").status, 0);
  assert.deepEqual(JSON.parse(run("follow-up", "show", "fu-1", "--json").stdout).ignoredMissing, ["wc *"]);
  assert.match(run("follow-up", "missing", "fu-1").stdout, /no unresolved missing items/);
});
