// A stall hold set with `decide <id> hold --on <signal>` lifts itself (engine/waits.mjs holdReleaseStep) and retries the
// stall once. Everything is fake: a snapshot object, a fake gh REST reader, a temp config store and state dir.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { describeEntry } from "../workflow/lib/config/runtime.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { runtimeGates } from "../workflow/lib/engine/admit.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { parseOn } from "../workflow/lib/engine/subscription.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { holdReleaseStep } from "../workflow/lib/engine/waits.mjs";
import { validateRuntimeEntry } from "../shared/config-schema.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-12T10:00:00Z");
const SHA = "abc1234" + "0".repeat(33);
const PR_URL = "repos/{owner}/{repo}/pulls/627";

function setup(t, { stall = {}, rest = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hold-release-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "engine");
  fs.mkdirSync(dir, { recursive: true });
  const store = new ConfigStore({ root: home, slug: "o/r", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: () => T0 + 60_000 });
  const engine = {
    dir, state: filesState(dir), store, now: () => T0 + 60_000, dryRun: false, config: {},
    gh: { json: async (_api, url) => { if (!(url in rest)) throw new Error("no such read"); return rest[url]; } },
  };
  recordStall(filesState(dir), { key: "verifier:5", kind: "verifier", pr: 5, role: "verifier", reason: "no report", retry: { job: { role: "verifier", pr: 5 } }, ...stall }, T0);
  const [d] = openStallDecisions(engine, null, T0).length ? decisions.openDecisions(dir) : [];
  assert.ok(d, "the stall opened its decision");
  const state = { at: new Date(T0 + 120_000).toISOString(), issues: [], prs: [{ number: 627 }], main: { oid: SHA, ci: "green", failed: [] } };
  return { dir, engine, store, d, state };
}
const answer = (s, opts) => decisions.decide(s.dir, s.d.id, "hold", { by: "supervisor:abc", now: T0 + 1000, ...opts });
const apply = (s) => applyDecision(s.engine, decisions.readDecision(s.dir, s.d.id), { authorized: true, now: T0 + 1000 });
const mergedRest = { [PR_URL]: { number: 627, state: "closed", merged_at: "2026-12-12T10:01:00Z" } };

test("a model key stall rejects plain agent holds and reopens after a signal", async (t) => {
  const s = setup(t, { stall: { key: "implementer:12", kind: "implementer", role: "implementer",
    issue: 12, pr: null, cause: "executor-unknown-model-key", retry: null } });
  assert.ok(!s.d.options.some((o) => o.id === "retry"));
  assert.throws(() => answer(s, { fromAgent: true }), { code: "MAINTAINER_ONLY" });
  assert.equal(decisions.readDecision(s.dir, s.d.id).status, "open");
  assert.deepEqual(s.store.runtime({ kind: "hold" }), []);
  const { setMode } = await import("../workflow/lib/supervisor-mode.mjs");
  setMode(s.dir, "autopilot", { by: "alice", now: T0, authorize: true });
  answer(s);
  applyDecision(s.engine, decisions.readDecision(s.dir, s.d.id), { authorized: false, now: T0 + 1000 });
  assert.equal(decisions.readDecision(s.dir, s.d.id).status, "open");
  assert.deepEqual(s.store.runtime({ kind: "hold" }), []);
  answer(s, { fromAgent: true, on: parseOn("main-green") });
  apply(s);
  const out = await holdReleaseStep(s.engine, s.state);
  assert.equal(out.released.length, 1);
  assert.deepEqual(out.jobs, []);
  s.state.issues.push({ number: 12, labels: ["Working"] });
  assert.equal(openStallDecisions(s.engine, s.state, T0 + 120_000).length, 1);
});

test("AC-1: hold --on pr-merged holds while the PR is open, then removes the hold and retries the stall once", async (t) => {
  const s = setup(t, { rest: mergedRest });
  answer(s, { on: parseOn("pr-merged:627") });
  assert.deepEqual(apply(s), []);
  const [hold] = s.store.runtime({ kind: "hold" });
  assert.deepEqual(hold.release, { signal: "pr-merged", target: 627, since: new Date(T0 + 1000).toISOString() });
  assert.deepEqual(hold.stall, { key: "verifier:5", at: readStalls(filesState(s.dir))[0].at });
  // The PR is still open in the snapshot: nothing happens.
  assert.deepEqual(await holdReleaseStep(s.engine, s.state), { released: [], jobs: [] });
  assert.equal(s.store.runtime({ kind: "hold" }).length, 1);
  s.state.prs = [];
  const out = await holdReleaseStep(s.engine, s.state);
  assert.equal(out.released.length, 1);
  assert.match(out.released[0].text, /#627 merged/);
  assert.equal(out.jobs.length, 1);
  assert.equal(out.jobs[0].role, "verifier");
  assert.equal(s.store.runtime({ kind: "hold" }).length, 0);
  assert.equal(readStalls(filesState(s.dir)).length, 0);
  // A later tick finds nothing to release.
  assert.deepEqual(await holdReleaseStep(s.engine, s.state), { released: [], jobs: [] });
});

test("AC-2: --on is refused on a non-subscribable option, a bad signal, a missing target and from an agent on a maintainer-only retry", (t) => {
  const s = setup(t);
  assert.throws(() => decisions.decide(s.dir, s.d.id, "retry", { on: { signal: "main-green" } }), { code: "BAD_ON" });
  assert.throws(() => answer(s, { on: { signal: "nope" } }), { code: "BAD_ON" });
  assert.throws(() => answer(s, { on: { signal: "pr-merged", target: null } }), { code: "BAD_ON" });
  assert.throws(() => answer(s, { on: { signal: "pr-merged", target: 0 } }), { code: "BAD_ON" });
  // The default stall kind's retry starts a new agent: the maintainer's.
  assert.throws(() => answer(s, { on: { signal: "main-green" }, fromAgent: true }), { code: "MAINTAINER_ONLY" });
  assert.equal(decisions.readDecision(s.dir, s.d.id).status, "open");
  assert.equal(answer(s, { on: { signal: "main-green" } }).answer.on.signal, "main-green");
  assert.throws(() => parseOn("pr-merged"), /positive integer/);
  assert.throws(() => parseOn("pr-merged:x"), /--on reads/);
  assert.throws(() => parseOn("bogus:1"), /wait is on one of/);
  assert.deepEqual(parseOn("main-green"), { signal: "main-green", target: null });
});

test("AC-2: an agent may set --on when the stall's retry is its own (a merge stall)", (t) => {
  const s = setup(t, { stall: { key: "merge:5", kind: "merge", retry: null } });
  assert.equal(decisions.readDecision(s.dir, s.d.id).options.find((o) => o.id === "retry").maintainerOnly, undefined);
  assert.equal(answer(s, { on: { signal: "main-green" }, fromAgent: true }).answer.on.signal, "main-green");
});

test("AC-3: a stall gone before the signal fires only loses the hold", async (t) => {
  const s = setup(t);
  answer(s, { on: parseOn("main-green") });
  apply(s);
  const { clearStall } = await import("../workflow/lib/engine/stalls.mjs");
  clearStall(filesState(s.dir), "verifier:5", T0 + 5000, "lifted");
  const out = await holdReleaseStep(s.engine, s.state);
  assert.equal(out.released.length, 1);
  assert.deepEqual(out.jobs, []);
  assert.equal(s.store.runtime({ kind: "hold" }).length, 0);
});

test("AC-4: a conditional hold reads 'held until <signal>' in runtime ls and the admit context; a plain hold reads as before", (t) => {
  const s = setup(t);
  answer(s, { on: parseOn("pr-merged:627") });
  apply(s);
  const [hold] = s.store.runtime({ kind: "hold" });
  assert.match(describeEntry(hold), /PR #5 held until pr-merged #627/);
  assert.match(runtimeGates(s.store).held[0].reason, /held until pr-merged #627/);
  const plain = { id: "hold-1", kind: "hold", pr: 5, by: "x", reason: "stall hold (decision d-1)" };
  assert.match(describeEntry(plain), /^hold-1 {2}PR #5 held {2}\(x: stall hold/);
});

test("AC-5: a snapshot older than the hold's since does not release; a dry run writes nothing", async (t) => {
  const s = setup(t);
  answer(s, { on: parseOn("main-green") });
  apply(s);
  assert.deepEqual(await holdReleaseStep(s.engine, { ...s.state, at: new Date(T0).toISOString() }), { released: [], jobs: [] });
  assert.equal(s.store.runtime({ kind: "hold" }).length, 1);
  s.engine.dryRun = true;
  assert.equal((await holdReleaseStep(s.engine, s.state)).released.length, 1);
  assert.equal(s.store.runtime({ kind: "hold" }).length, 1);
  assert.equal(readStalls(filesState(s.dir)).length, 1);
});

test("a hold a maintainer released during the read retries nothing", async (t) => {
  const s = setup(t);
  answer(s, { on: parseOn("pr-merged:627") });
  apply(s);
  s.state.prs = [];
  s.engine.gh.json = async () => {
    s.store.removeRuntime(() => true, { by: "maintainer" });
    return mergedRest[PR_URL];
  };
  const out = await holdReleaseStep(s.engine, s.state);
  assert.deepEqual(out.jobs, []);
  assert.equal(readStalls(filesState(s.dir)).length, 1);
});

test("review: an unauthorized --on on a maintainer-only retry stores no hold; an authorized one does", (t) => {
  const s = setup(t);
  answer(s, { on: parseOn("main-green") });
  assert.deepEqual(applyDecision(s.engine, decisions.readDecision(s.dir, s.d.id), { authorized: false, now: T0 + 1000 }), []);
  const reopened = decisions.readDecision(s.dir, s.d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.voided.reason, "rejected-unauthorized");
  assert.equal(reopened.rejections.length, 1);
  assert.equal(s.store.runtime({ kind: "hold" }).length, 0);
});

test("review: a failing release puts its hold back and does not stop the next hold, whose jobs are queued at once", async (t) => {
  const s = setup(t);
  answer(s, { on: parseOn("main-green") });
  apply(s);
  const [first] = s.store.runtime({ kind: "hold" });
  const two = recordStall(filesState(s.dir), { key: "verifier:6", kind: "verifier", pr: 6, role: "verifier", reason: "no report", retry: { job: { role: "verifier", pr: 6 } } }, T0);
  s.store.addRuntime({ kind: "hold", pr: 6, by: "x", release: first.release, decision: "d-9", stall: { key: two.key, at: two.at } });
  const queued = [];
  const enqueue = (jobs) => {
    if (!queued.length) { queued.push("failed"); throw new Error("queue locked"); }
    queued.push(...jobs);
  };
  await holdReleaseStep(s.engine, s.state, enqueue);
  assert.deepEqual(s.store.runtime({ kind: "hold" }).map((h) => h.id), [first.id]);
  assert.equal(queued.length, 2);
  assert.equal(queued[1].pr, 6);
});

test("AC-6: the runtime schema accepts a hold with release, decision and stall, and rejects a bad release", () => {
  const base = { id: "hold-1", kind: "hold", at: "2026-12-12T10:00:00Z", by: "x", pr: 5 };
  const release = { signal: "pr-merged", target: 627, since: "2026-12-12T10:00:00Z" };
  assert.deepEqual(validateRuntimeEntry({ ...base, release, decision: "d-1", stall: { key: "verifier:5", at: "2026-12-12T10:00:00Z" } }), []);
  assert.ok(validateRuntimeEntry({ ...base, release: { ...release, target: 0 } }).length > 0);
});
