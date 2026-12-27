// A queued job that waits on a provider that cannot take work: an engine-queued reviewer's provider is a
// preference that admission swaps; a fixed provider (pinned, or a maintainer's `start --provider`) is listed by
// `engine handoff --job|--pr|--issue` and moved with --yes. Temp state directories only, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { FLAGS } from "../workflow/lib/cli-flags.mjs";
import { HELP } from "../workflow/lib/help.mjs";
import { formatQueuedJob, queuedList, runHandoffCli } from "../workflow/lib/engine/cli.mjs";
import { handOffQueued, queuedHandoffs } from "../workflow/lib/engine/control.mjs";
import { editQueue, enqueueJobs, fill } from "../workflow/lib/engine/queue.mjs";
import { readQueue } from "../workflow/lib/engine/store.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { attachStore, bare, issue, setup } from "./engine-tick-helper.mjs";

const profile = (engine, providers) => (engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: providers[0], providers, roles: {} } });
const head = "f".repeat(40);
const reviewer = (slot, extra = {}) => ({ role: "reviewer", issue: 12, pr: 30, cause: `review:pr-30:${slot}:0`, attempt: 1, review: { focus: `f${slot}`, paths: ["a.mjs"], head, slot }, ...extra });
const snap = (engine) => ({ ...engine.github.refresh(), issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });

async function ready(t, extra = {}) {
  const ctx = setup(t, { launcher: false, issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });
  profile(ctx.engine, ["claude", "codex"]);
  const store = attachStore(t, ctx.engine);
  ctx.pause = (provider) => store.addRuntime({ kind: "pause", provider, reason: "maintenance", by: "alice", until: new Date(ctx.engine.now() + 3600_000).toISOString() });
  return { ...ctx, ...extra };
}
const fail = (m) => { throw new Error(m); };
const args = (engine, extra) => ({ issue: null, from: null, job: null, pr: null, to: null, yes: false, json: false, runId: undefined, engine, by: "alice", fail, ...extra });

test("an engine-queued reviewer on a paused provider starts on the next one, and the override reaches a queued job (AC-3, AC-7)", async (t) => {
  const { engine, pause } = await ready(t);
  pause("codex");
  const out = await fill(engine, [reviewer(0, { prefer: "codex" }), reviewer(1, { provider: "codex" })], snap(engine));
  assert.deepEqual(out.admitted.map((a) => [a.job.review.slot, a.decision.provider]), [[0, "claude"], [1, "claude"]]);
  assert.match(out.admitted[0].decision.providerReason, /fallback to claude: codex paused/);
  assert.match(out.admitted[1].decision.providerReason, /fallback to claude: codex paused/, "the legacy job with a provider is a preference too");
});

test("a pinned reviewer or a maintainer's start keeps its provider and waits, with a line naming the move (AC-2, AC-6)", async (t) => {
  const { engine, dir, pause } = await ready(t);
  pause("codex");
  const out = await fill(engine, [reviewer(0, { provider: "codex", pinned: true }), reviewer(1, { provider: "codex", cause: "start" })], snap(engine));
  assert.equal(out.admitted.length, 0);
  const entries = readQueue(dir);
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.match(entry.reasons.join("; "), /paused: codex/);
    assert.ok(entry.reasons.includes(`waits for codex; move it: apm-flow engine handoff --job ${entry.key}`), entry.reasons.join("; "));
  }
  // `engine status` prints the reasons of the entry.
  assert.match(queuedList(dir).map(formatQueuedJob).join("\n"), /waits for codex; move it: apm-flow engine handoff --job reviewer:pr-30:head-f+:slot-0:1/);
});

test("--job, --pr and --issue list the queued jobs fixed to a provider that cannot take work and change nothing without --yes (AC-5)", async (t) => {
  const { engine, dir, pause } = await ready(t);
  const [pinned, preferred] = [reviewer(0, { provider: "codex", pinned: true }), reviewer(1, { prefer: "codex" })];
  enqueueJobs(dir, [pinned, preferred], engine.now());
  assert.deepEqual(queuedHandoffs(engine, { pr: 30 }), [], "codex can take work: nothing is stuck");
  pause("codex");
  const rows = queuedHandoffs(engine, { pr: 30 });
  assert.deepEqual(rows.map((r) => [r.key, r.provider, r.role]), [["reviewer:pr-30:head-" + head + ":slot-0:1", "codex", "reviewer"]], "a preference is not listed");
  assert.match(rows[0].reasons[0], /^paused: maintenance/);
  assert.deepEqual(queuedHandoffs(engine, { issue: 12 }).map((r) => r.key), [rows[0].key]);
  assert.deepEqual(queuedHandoffs(engine, { job: rows[0].key }).map((r) => r.key), [rows[0].key]);
  assert.throws(() => queuedHandoffs(engine, { job: "reviewer:pr-9:head-x:slot-0:1" }), { code: "NO_JOB" });
  assert.throws(() => queuedHandoffs(engine, { job: readQueue(dir)[1].key }), { code: "NOT_STUCK", message: /no fixed provider/ });

  const before = JSON.stringify(readQueue(dir));
  const shown = runHandoffCli(args(engine, { job: rows[0].key }));
  assert.match(shown.text, /^reviewer:pr-30:head-f+:slot-0:1 on codex: paused: maintenance/);
  assert.match(shown.text, /Would move to claude/);
  assert.match(shown.text, /Nothing changed\. Add --yes to move\./);
  assert.equal(runHandoffCli(args(engine, { issue: "12" })).text.split("\n")[0], shown.text.split("\n")[0], "--issue lists the queued jobs of the issue (it has no binding)");
  assert.equal(JSON.stringify(readQueue(dir)), before, "listing changed nothing");
  assert.equal(filesState(dir).events.read({ kind: "queue.handoff" }).length, 0);
  assert.throws(() => runHandoffCli(args(engine, { job: rows[0].key, pr: "30" })), /exactly one/);
  assert.throws(() => runHandoffCli(args(engine, { pr: "x" })), /PR number/);
});

test("--yes rewrites the provider in the queue, clears the stale reasons and records queue.handoff; --to nobody can take is refused first (AC-5)", async (t) => {
  const { engine, dir, pause } = await ready(t);
  enqueueJobs(dir, [reviewer(0, { provider: "codex", pinned: true })], engine.now());
  pause("codex");
  await fill(engine, [], snap(engine));
  assert.ok(readQueue(dir)[0].reasons.length, "admission wrote its refusal");
  assert.throws(() => handOffQueued(engine, { pr: 30, to: "agy:gemini", by: "alice" }), { code: "NO_TARGET" });
  assert.equal(readQueue(dir)[0].job.provider, "codex", "nothing moved");
  const moved = runHandoffCli(args(engine, { pr: "30", yes: true }));
  assert.match(moved.text, /^reviewer:pr-30:head-f+:slot-0:1: codex -> claude$/);
  assert.equal(moved.code, 0);
  const [entry] = readQueue(dir);
  assert.equal(entry.job.provider, "claude");
  assert.equal(entry.job.pinned, true, "the job stays fixed, on the new provider");
  assert.deepEqual(entry.reasons, []);
  const [event] = filesState(dir).events.read({ kind: "queue.handoff" });
  assert.deepEqual([event.key, event.from, event.to, event.by, event.pr], [entry.key, "codex", "claude", "alice", 30]);
  assert.equal(runHandoffCli(args(engine, { pr: "30" })).text, "no issue or queued job of PR #30 is stuck");
  const out = await fill(engine, [], snap(engine));
  assert.deepEqual(out.admitted.map((a) => a.decision.provider), ["claude"], "the next tick admits it on the new provider");
});

test("the CLI accepts --job and --pr with a value, and the help and usage name them", () => {
  assert.equal(FLAGS["engine handoff"]["--job"], true);
  assert.equal(FLAGS["engine handoff"]["--pr"], true);
  assert.match(HELP, /engine handoff --issue <n> \| --from <provider> \| --job <queue key> \| --pr <n>/);
});

test("a job that started or moved between the listing and the write is not changed", async (t) => {
  const { engine, dir, pause } = await ready(t);
  enqueueJobs(dir, [reviewer(0, { provider: "codex", pinned: true })], engine.now());
  pause("codex");
  const [row] = queuedHandoffs(engine, { pr: 30 });
  // The tick takes the job meanwhile: the key is gone from the queue.
  editQueue(dir, () => []);
  assert.throws(() => handOffQueued(engine, { job: row.key, by: "alice" }), { code: "NO_JOB" });
  assert.deepEqual(handOffQueued(engine, { pr: 30, by: "alice" }), [], "nothing is listed, nothing moves");
  assert.equal(filesState(dir).events.read({ kind: "queue.handoff" }).length, 0);
});

test("a hand-off clears the job's model and effort, which belong to the old provider", async (t) => {
  const { engine, dir, pause } = await ready(t);
  enqueueJobs(dir, [reviewer(0, { provider: "codex", cause: "start", model: "gpt-x", effort: "high" })], engine.now());
  pause("codex");
  assert.match(runHandoffCli(args(engine, { pr: "30", yes: true })).text, /: codex -> claude$/);
  const [entry] = readQueue(dir);
  assert.deepEqual([entry.job.provider, entry.job.model, entry.job.effort], ["claude", null, null]);
});

test("a maintainer's job whose provider left the role's list is listed, and --job moves it", async (t) => {
  const { engine, dir } = await ready(t);
  enqueueJobs(dir, [reviewer(0, { provider: "codex", cause: "start" })], engine.now());
  assert.deepEqual(queuedHandoffs(engine, { pr: 30 }), [], "codex can take reviewer work");
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, roles: { reviewer: ["claude"] } } };
  const [row] = queuedHandoffs(engine, { pr: 30 });
  assert.deepEqual(row.reasons, ["not among reviewer's providers (claude)"]);
  assert.equal(queuedHandoffs(engine, { job: row.key }).length, 1, "--job no longer says nothing is stuck");
  assert.match(runHandoffCli(args(engine, { job: row.key, yes: true })).text, /: codex -> claude$/);
});

// The tick reads the queue, then awaits; a hand-off lands in that window (the clock is read once after the read).
function handoffDuringFill(engine, dir) {
  const clock = engine.now;
  let calls = 0;
  engine.now = () => {
    if (++calls === 2) editQueue(dir, (q) => q.map((x) => ({ ...x, job: { ...x.job, provider: "claude" } })));
    return clock();
  };
}

test("a tick that read the queue before a hand-off does not write its refusal over the moved job", async (t) => {
  const { engine, dir, pause } = await ready(t);
  enqueueJobs(dir, [reviewer(0, { provider: "codex", pinned: true })], engine.now());
  pause("codex");
  handoffDuringFill(engine, dir);
  await fill(engine, [], snap(engine));
  const [entry] = readQueue(dir);
  assert.equal(entry.job.provider, "claude");
  assert.deepEqual(entry.reasons, [], "the hint for codex is not written on the job that moved to claude");
});

test("a tick does not start a job that a hand-off moved after the tick read it", async (t) => {
  const { engine, dir } = await ready(t);
  enqueueJobs(dir, [reviewer(0, { provider: "codex", pinned: true })], engine.now());
  handoffDuringFill(engine, dir);
  const out = await fill(engine, [], snap(engine));
  assert.equal(out.admitted.length, 0, "admission judged codex; the job now names claude");
  assert.equal(readQueue(dir)[0].job.provider, "claude", "the job stays queued");
});
