// Waits (engine/waits.mjs): a binding that records a wait gets no turn until it holds, then exactly one resume event.
// Everything is fake: a snapshot object, a fake gh REST reader, a temp state dir. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import * as snap from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { waitStep } from "../workflow/lib/engine/waits.mjs";
import { formatSummary, summarize } from "../workflow/lib/status.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-12T10:00:00Z");
const SHA = "abc1234" + "0".repeat(33);

function setup(t, { wait, pr = null, issues = [], prs = [], main = { oid: SHA, ci: "green", failed: [] }, rest = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-waits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  impl.editBinding(filesState(dir), 7, (b) => Object.assign(b, { pr }), T0);
  impl.setWait(filesState(dir), 7, { by: "engine", why: "test", ...wait }, T0);
  const state = { issues, prs, main };
  const engine = {
    dir, state: filesState(dir), repo: "acme/widgets", now: () => T0 + 60_000, dryRun: false,
    gh: { json: async (_api, url) => { if (!(url in rest)) throw new Error("no such read"); return rest[url]; } },
  };
  return { dir, engine, state, run: () => waitStep(engine, state) };
}
const issueRest = (n, state) => ({ number: n, state, repository_url: "https://api.github.com/repos/acme/widgets", labels: [] });
const resumes = (dir) => impl.readBinding(filesState(dir), 7).inbox.filter((e) => e.key.startsWith("wait:"));

test("issue-closed: no resume while open, exactly one after it closes, the wait is cleared", async (t) => {
  const s = setup(t, { wait: { on: "issue-closed", issue: 5 }, issues: [{ number: 5 }], rest: { "repos/{owner}/{repo}/issues/5": issueRest(5, "closed") } });
  assert.deepEqual(await s.run(), []);
  assert.equal(resumes(s.dir).length, 0);
  assert.ok(impl.readBinding(filesState(s.dir), 7).wait);
  s.state.issues = [];
  assert.equal((await s.run()).length, 1);
  assert.equal((await s.run()).length, 0);
  const [e] = resumes(s.dir);
  assert.equal(resumes(s.dir).length, 1);
  assert.match(e.text, /#5 is closed/);
  assert.equal(e.kind, "implement");
  assert.equal(impl.readBinding(filesState(s.dir), 7).wait, null);
});

test("issue-closed: a failed or open REST read keeps the wait", async (t) => {
  const s = setup(t, { wait: { on: "issue-closed", issue: 5 }, rest: {} });
  assert.deepEqual(await s.run(), []);
  assert.ok(impl.readBinding(filesState(s.dir), 7).wait);
});

test("main-green: resumes only when main is green, the text names the sha, a PR makes it a revise", async (t) => {
  const s = setup(t, { wait: { on: "main-green" }, pr: 40, main: { oid: SHA, ci: "red", failed: ["test"] } });
  assert.deepEqual(await s.run(), []);
  s.state.main = { oid: SHA, ci: "pending", failed: [] };
  assert.deepEqual(await s.run(), []);
  s.state.main = null;
  assert.deepEqual(await s.run(), []);
  assert.equal(resumes(s.dir).length, 0);
  s.state.main = { oid: SHA, ci: "green", failed: [] };
  assert.equal((await s.run()).length, 1);
  const [e] = resumes(s.dir);
  assert.match(e.text, /main is green at abc1234/);
  assert.equal(e.kind, "revise");
});

test("pr-merged: resumes after the merge, not when the PR closed unmerged", async (t) => {
  const url = "repos/{owner}/{repo}/pulls/9";
  const s = setup(t, { wait: { on: "pr-merged", pr: 9 }, prs: [{ number: 9 }], rest: { [url]: { number: 9, state: "closed", merged_at: null } } });
  assert.deepEqual(await s.run(), []);
  s.state.prs = [];
  assert.deepEqual(await s.run(), []);
  assert.ok(impl.readBinding(filesState(s.dir), 7).wait);
  s.engine.gh.json = async () => ({ number: 9, state: "closed", merged_at: "2026-12-12T09:00:00Z" });
  assert.equal((await s.run()).length, 1);
  assert.match(resumes(s.dir)[0].text, /#9 merged/);
});

test("issue-closed: a PR number closed unmerged is not a closed issue", async (t) => {
  const s = setup(t, { wait: { on: "issue-closed", issue: 5 }, rest: { "repos/{owner}/{repo}/issues/5": { ...issueRest(5, "closed"), pull_request: {} } } });
  assert.deepEqual(await s.run(), []);
  assert.ok(impl.readBinding(filesState(s.dir), 7).wait);
});

test("a wait changed during the REST read is left alone: no stale resume", async (t) => {
  const s = setup(t, { wait: { on: "issue-closed", issue: 5 } });
  s.engine.gh.json = async () => {
    impl.clearWait(filesState(s.dir), 7, "maintainer", T0 + 1000);
    impl.setWait(filesState(s.dir), 7, { on: "main-green", by: "engine" }, T0 + 2000);
    return issueRest(5, "closed");
  };
  await s.run();
  assert.equal(resumes(s.dir).length, 0);
  assert.equal(impl.readBinding(filesState(s.dir), 7).wait.signal, "main-green");
});

test("setWait refuses an issue-closed wait without an issue and a pr-merged wait without a pr", (t) => {
  const s = setup(t, { wait: { on: "main-green" } });
  assert.throws(() => impl.setWait(filesState(s.dir), 7, { on: "issue-closed" }), /issue as a positive integer/);
  assert.throws(() => impl.setWait(filesState(s.dir), 7, { on: "pr-merged", issue: 3 }), /pr as a positive integer/);
  assert.throws(() => impl.setWait(filesState(s.dir), 7, { on: "pr-merged", pr: "9" }), /positive integer/);
});

test("a dry run writes nothing", async (t) => {
  const s = setup(t, { wait: { on: "main-green" } });
  s.engine.dryRun = true;
  assert.equal((await s.run()).length, 1);
  assert.ok(impl.readBinding(filesState(s.dir), 7).wait);
  assert.equal(resumes(s.dir).length, 0);
});

test("bindingWaits is true for a waiting binding, and a maintainer event clears the wait", (t) => {
  const s = setup(t, { wait: { on: "main-green" } });
  let b = impl.readBinding(filesState(s.dir), 7);
  impl.postEvent(filesState(s.dir), 7, { key: "x", kind: "implement", source: "engine", text: "hi" }, T0);
  b = impl.readBinding(filesState(s.dir), 7);
  assert.equal(impl.bindingWaits(b), true);
  impl.postEvent(filesState(s.dir), 7, { key: "m", kind: "implement", source: "maintainer", text: "go" }, T0 + 1);
  b = impl.readBinding(filesState(s.dir), 7);
  assert.equal(b.wait, null);
  assert.equal(impl.bindingWaits(b), false);
  assert.equal(impl.clearWait(filesState(s.dir), 7, "x"), null);
});

test("snapshot: main { oid, ci, failed } comes from the default branch's newest commit", () => {
  const target = (state, nodes) => ({ oid: SHA, statusCheckRollup: { state, contexts: { nodes } } });
  assert.deepEqual(snap.mainChecks(target("SUCCESS", [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }])), { oid: SHA, ci: "green", failed: [] });
  assert.deepEqual(snap.mainChecks(target("FAILURE", [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }])), { oid: SHA, ci: "red", failed: ["test"] });
  assert.equal(snap.mainChecks({ oid: SHA }).ci, "none");
  const graphql = () => ({ data: { repository: { defaultBranchRef: { name: "main", target: target("PENDING", [{ __typename: "CheckRun", name: "ci", status: "IN_PROGRESS" }]) } } } });
  const s = snap.fetchSnapshot({ graphql, repo: "acme/widgets", now: () => T0 });
  assert.deepEqual(s.main, { oid: SHA, ci: "pending", failed: [] });
  assert.match(snap.snapshotQuery(), /defaultBranchRef\{name target\{oid ... on Commit\{statusCheckRollup/);
});

test("status: a Waiting on line, and a waiting issue is not Blocked", () => {
  const s = { prs: [], blocked: [{ number: 607, title: "t" }, { number: 8, title: "u" }], unanswered: [], ready: [], waiting: [] };
  // One new-shape and one old-shape record.
  const waits = [{ issue: 607, wait: { signal: "main-green", target: null } }, { issue: 255, wait: { on: "pr-merged", pr: 623 } }];
  const sum = summarize(s, { waits });
  assert.deepEqual(sum.blocked.map((b) => b.number), [8]);
  const text = formatSummary(sum);
  assert.match(text, /Waiting on {3}issue #607 \(waiting on main-green\), issue #255 \(waiting on pr-merged #623\)/);
  assert.doesNotMatch(text, /Decisions/);
});

test("subscriptionOf reads the new and the old shape; setWait stores the new one", (t) => {
  assert.deepEqual(impl.subscriptionOf({ on: "pr-merged", pr: 9, since: "s", by: "b", why: "w" }), { signal: "pr-merged", target: 9, since: "s", by: "b", why: "w" });
  assert.deepEqual(impl.subscriptionOf({ on: "issue-closed", issue: 5 }), { signal: "issue-closed", target: 5, since: undefined, by: undefined, why: undefined });
  assert.equal(impl.subscriptionOf({ signal: "pr-closed", target: 3 }).target, 3);
  assert.equal(impl.subscriptionOf({ on: "main-green" }).target, null);
  assert.equal(impl.subscriptionOf({ signal: "nope" }), null);
  assert.equal(impl.subscriptionOf(null), null);
  assert.deepEqual(impl.WAIT_KINDS, ["main-green", "issue-closed", "pr-merged", "pr-closed", "pr-ci-finished"]);
  const s = setup(t, { wait: { signal: "pr-ci-finished", target: 9 } });
  const w = impl.readBinding(filesState(s.dir), 7).wait;
  assert.deepEqual([w.signal, w.target, "on" in w], ["pr-ci-finished", 9, false]);
  assert.throws(() => impl.setWait(filesState(s.dir), 7, { signal: "pr-closed" }), /pr as a positive integer/);
  assert.throws(() => impl.setWait(filesState(s.dir), 7, { signal: "bogus", target: 1 }), /a wait is on one of/);
});

test("an old-shape wait already stored on a binding still resumes", async (t) => {
  const s = setup(t, { wait: { on: "main-green" } });
  impl.editBinding(filesState(s.dir), 7, (b) => { b.wait = { on: "pr-merged", pr: 9, since: "2026-12-12T09:00:00.000Z", by: "engine", why: "old" }; return b; }, T0);
  assert.deepEqual(await s.run(), []);
  s.engine.gh.json = async () => ({ number: 9, state: "closed", merged_at: "2026-12-12T09:00:00Z" });
  const [r] = await s.run();
  assert.deepEqual([r.signal, r.target], ["pr-merged", 9]);
  assert.match(resumes(s.dir)[0].text, /wait on pr-merged #9 \(old\) is over/);
});

test("a snapshot taken before the subscription was set cannot fire it; one taken after can", async (t) => {
  const s = setup(t, { wait: { signal: "main-green" } });
  s.state.at = new Date(T0 - 1000).toISOString();
  assert.deepEqual(await s.run(), []);
  assert.equal(resumes(s.dir).length, 0);
  assert.ok(impl.readBinding(filesState(s.dir), 7).wait);
  s.state.at = new Date(T0 + 1000).toISOString();
  assert.equal((await s.run()).length, 1);
});

test("the resume's cleared event names the signal and target", async (t) => {
  const done = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
  const s = setup(t, { wait: { signal: "pr-ci-finished", target: 9 }, prs: [{ number: 9, headRefOid: SHA, statusCheckRollup: [done], checkState: null }] });
  await s.run();
  const [e] = readEvents(s.dir, { kind: "implementer.wait.cleared" });
  assert.deepEqual([e.signal, e.target, e.by], ["pr-ci-finished", 9, "engine"]);
});

test("pr-closed: holds for a PR closed with or without a merge, not while open", async (t) => {
  const url = "repos/{owner}/{repo}/pulls/9";
  const s = setup(t, { wait: { signal: "pr-closed", target: 9 }, prs: [{ number: 9 }], rest: { [url]: { number: 9, state: "closed", merged_at: null } } });
  assert.deepEqual(await s.run(), []);
  s.state.prs = [];
  s.engine.gh.json = async () => ({ number: 9, state: "open", merged_at: null });
  assert.deepEqual(await s.run(), []);
  s.engine.gh.json = async () => ({ number: 9, state: "closed", merged_at: null });
  assert.equal((await s.run()).length, 1);
  assert.match(resumes(s.dir)[0].text, /#9 is closed \(not merged\).*pr-closed #9/);
  const m = setup(t, { wait: { signal: "pr-closed", target: 9 }, rest: { [url]: { number: 9, state: "closed", merged_at: "2026-12-12T09:00:00Z" } } });
  assert.equal((await m.run()).length, 1);
  assert.match(resumes(m.dir)[0].text, /\(merged\)/);
});

test("pr-ci-finished: holds once the PR head's CI is green or red, not while pending or with no checks", async (t) => {
  const run = (status, conclusion) => ({ __typename: "CheckRun", name: "ci", status, conclusion });
  const s = setup(t, { wait: { signal: "pr-ci-finished", target: 9 }, prs: [{ number: 9, headRefOid: SHA, statusCheckRollup: [], checkState: null }] });
  assert.deepEqual(await s.run(), []);
  s.state.prs[0].statusCheckRollup = [run("IN_PROGRESS", null)];
  assert.deepEqual(await s.run(), []);
  assert.equal(resumes(s.dir).length, 0);
  s.state.prs[0].statusCheckRollup = [run("COMPLETED", "SUCCESS")];
  assert.equal((await s.run()).length, 1);
  assert.match(resumes(s.dir)[0].text, /checks on #9 \(abc1234\) finished: green/);
  const r = setup(t, { wait: { signal: "pr-ci-finished", target: 9 }, prs: [{ number: 9, headRefOid: SHA, statusCheckRollup: [run("COMPLETED", "FAILURE")], checkState: null }] });
  assert.equal((await r.run()).length, 1);
  assert.match(resumes(r.dir)[0].text, /finished: red/);
});

test("pr-ci-finished: a PR missing from the snapshot reads its head's check runs and status over REST", async (t) => {
  const s = setup(t, { wait: { signal: "pr-ci-finished", target: 9 } });
  const rest = {
    "repos/{owner}/{repo}/pulls/9": { number: 9, state: "closed", merged_at: null, head: { sha: SHA } },
    [`repos/{owner}/{repo}/commits/${SHA}/check-runs?per_page=100`]: { check_runs: [{ name: "ci", status: "in_progress", conclusion: null }] },
    [`repos/{owner}/{repo}/commits/${SHA}/status?per_page=100`]: { statuses: [] },
  };
  s.engine.gh.json = async (_a, url) => { if (!(url in rest)) throw new Error("no such read"); return rest[url]; };
  assert.deepEqual(await s.run(), []);
  rest[`repos/{owner}/{repo}/commits/${SHA}/check-runs?per_page=100`] = { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] };
  assert.equal((await s.run()).length, 1);
  assert.equal(impl.readBinding(filesState(s.dir), 7).wait, null);
});
