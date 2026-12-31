// Hand-off by issue or provider (workflow/lib/engine/control.mjs pinnedHandoffs, handOffIssues): lists the implementer
// bindings pinned to a provider that cannot take work, and re-pins them. Temp state directories only, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { runHandoffCli } from "../workflow/lib/engine/cli.mjs";
import { handOffIssues, handoffTargets, pickHandoffTarget, pinnedHandoffs } from "../workflow/lib/engine/control.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { slimRun } from "../workflow/lib/engine/panel.mjs";
import { handoffDecision } from "../workflow/lib/engine/stalled.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { attachStore, issue, report, setup } from "./engine-tick-helper.mjs";
import { PLAN, planItem } from "./plan-helper.mjs";
import { withoutBrowser } from "./no-browser-helper.mjs";

const LONG = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5h0m0s.";
const profile = (engine, providers) => (engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: providers[0], providers, roles: {} } });

// Issue 12 pinned to agy:gemini with its turn suspended for quota; the profile still lists agy and claude.
// With `quota: false` the turn just runs: the provider can take work.
async function suspendedOnAgy(t, { quota = true } = {}) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  profile(ctx.engine, ["agy:gemini", "claude"]);
  const run = (await tick(ctx.engine)).started[0].run;
  if (!quota) return { ...ctx, run };
  ctx.mem.fail(run, LONG);
  await tick(ctx.engine);
  assert.equal(runs.readRun(ctx.dir, run).state, "suspended");
  return { ...ctx, run };
}

const bindingOf = (dir) => implementers.readBinding(filesState(dir), 12);

test("listing names why the pinned provider cannot take work and changes no state", async (t) => {
  const { dir, engine, run } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  const before = JSON.stringify([bindingOf(dir), runs.readRun(dir, run)]);
  const rows = pinnedHandoffs(engine, { from: "agy" });
  assert.deepEqual(rows.map((r) => [r.issue, r.provider, r.runs]), [[12, "agy:gemini", [run]]]);
  assert.equal(rows[0].reasons[0], "not in the active profile");
  assert.match(rows[0].reasons[1], /^out of quota: /, "the quota rejection of the suspended run is named too");
  assert.deepEqual(pinnedHandoffs(engine, { from: "agy:gemini" }).map((r) => r.issue), [12], "the exact target matches too");
  assert.deepEqual(pinnedHandoffs(engine, { from: "codex" }), [], "another provider lists nothing");
  assert.equal(JSON.stringify([bindingOf(dir), runs.readRun(dir, run)]), before, "listing changed nothing");
});

const pause = (engine, provider) => engine.store.addRuntime({ kind: "pause", provider, reason: "maintenance", by: "alice", until: new Date(engine.now() + 3600_000).toISOString() });

test("a provider paused but still in the profile is listed as paused, by its base provider or by the full target", async (t) => {
  const { engine } = await suspendedOnAgy(t, { quota: false });
  assert.deepEqual(pinnedHandoffs(engine, { from: "agy" }), [], "nothing is stuck while agy can take work");
  attachStore(t, engine);
  pause(engine, "agy");
  assert.equal(pinnedHandoffs(engine, { from: "agy" }).length, 0, "a running turn is left alone even when its provider is paused");
  const other = await suspendedOnAgy(t);
  attachStore(t, other.engine);
  pause(other.engine, "agy");
  assert.ok(pinnedHandoffs(other.engine, { from: "agy" })[0].reasons.some((r) => /^paused: maintenance/.test(r)), "a pause on the base provider");
  const third = await suspendedOnAgy(t);
  attachStore(t, third.engine);
  pause(third.engine, "agy:gemini");
  assert.ok(pinnedHandoffs(third.engine, { issue: 12 })[0].reasons.some((r) => /^paused: maintenance/.test(r)), "a pause on the full target, as admission reads it");
});

test("a running turn, or a binding with nothing queued, is not listed and --issue says why", async (t) => {
  const { engine } = await suspendedOnAgy(t, { quota: false });
  profile(engine, ["claude"]);
  assert.deepEqual(pinnedHandoffs(engine, { from: "agy" }), [], "its turn is running on the old provider");
  assert.throws(() => pinnedHandoffs(engine, { issue: 12 }), { code: "NOT_STUCK", message: /a turn is running/ });
});

test("a recovery probe alone is no reason, and a run whose resume may have been delivered is not moved", async (t) => {
  const { dir, engine, advance, run } = await suspendedOnAgy(t);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  assert.equal(pinnedHandoffs(engine, { from: "agy" })[0].delivering, true);
  advance(6 * 3600_000);
  assert.deepEqual(pinnedHandoffs(engine, { from: "agy" }), [], "the quota is back; the probe wait is no reason");
  profile(engine, ["claude"]);
  const [row] = pinnedHandoffs(engine, { from: "agy" });
  assert.deepEqual(row.reasons, ["not in the active profile"]);
  const [res] = handOffIssues(engine, { from: "agy", by: "alice" });
  assert.match(res.error, /may have been delivered/);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  assert.equal(bindingOf(dir).provider, "agy:gemini");
});

test("unreadable runtime entries or a dispatch-wide pause hold the hand-off", async (t) => {
  const { dir, engine } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  const store = attachStore(t, engine);
  store.addRuntime({ kind: "pause", reason: "maintenance", by: "alice", until: new Date(engine.now() + 3600_000).toISOString() });
  assert.throws(() => pinnedHandoffs(engine, { from: "agy" }), { code: "PAUSED" });
  engine.store = Object.assign(Object.create(store), { runtime: () => { throw new Error("corrupt"); } });
  assert.throws(() => handOffIssues(engine, { from: "agy", by: "alice" }), { code: "PAUSED", message: /unreadable/ });
  assert.equal(bindingOf(dir).provider, "agy:gemini");
});

test("the default target skips a paused provider", async (t) => {
  const { dir, engine } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  attachStore(t, engine);
  pause(engine, "claude");
  const [res] = handOffIssues(engine, { from: "agy", by: "alice" });
  assert.match(res.error, /no other provider of the active profile has quota and no pause.*claude \(paused: maintenance/);
  assert.equal(bindingOf(dir).provider, "agy:gemini");
});

test("a suspended implementer run is cancelled and its turn returns to the inbox when the issue is handed off", async (t) => {
  const { dir, engine, run } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  const res = handOffIssues(engine, { from: "agy", by: "alice" });
  assert.deepEqual(res, [{ issue: 12, from: "agy:gemini", to: "claude", available: true }]);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const b = bindingOf(dir);
  assert.equal(b.provider, "claude");
  assert.equal(b.turn, null);
  assert.ok(b.inbox.length > 0, "the events wait for the next turn");
  const [event] = filesState(dir).events.read({ kind: "implementer.handoff" });
  assert.deepEqual([event.issue, event.by, event.from, event.to], [12, "alice", "agy:gemini", "claude"]);
  const next = (await tick(engine)).started.find((s) => s.job.role === "implementer");
  assert.equal(runs.readRun(dir, next.run).provider, "claude", "the next turn runs on the new provider");
});

test("an issue with only a queued inbox turn is re-pinned, keeps its inbox and loses its stall", async (t) => {
  const { dir, engine, advance, run } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "the profile change gave the run way");
  const stalled = bindingOf(dir);
  assert.ok(stalled.stall, "the pin stall is open");
  assert.equal(stalled.turn, null);
  const inbox = stalled.inbox.length;
  assert.ok(inbox > 0);
  const [row] = pinnedHandoffs(engine, { issue: 12 });
  assert.deepEqual(row.runs, [], "no run waits");
  const res = handOffIssues(engine, { issue: 12, to: "claude", by: "alice" });
  assert.equal(res[0].to, "claude");
  const after = bindingOf(dir);
  assert.equal(after.provider, "claude");
  assert.equal(after.stall, null, "the stall is lifted");
  assert.ok(after.inbox.length >= inbox, "the inbox is kept");
});

test("--issue refuses an issue without a binding and one whose provider can take work", async (t) => {
  const { engine } = await suspendedOnAgy(t, { quota: false });
  assert.throws(() => pinnedHandoffs(engine, { issue: 12 }),{ code: "NOT_STUCK", message: /agy:gemini/ });
  assert.throws(() => pinnedHandoffs(engine, { issue: 99 }), { code: "NO_BINDING" });
});

test("the CLI lists without --yes, moves with it, and takes exactly one of <run>, --issue and --from", async (t) => {
  const { dir, engine } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  const fail = (m) => { throw new Error(m); };
  const base = { issue: null, from: null, to: null, yes: false, json: false, runId: undefined, engine, by: "alice", fail };
  assert.throws(() => runHandoffCli({ ...base, issue: "12", from: "agy" }), /exactly one/);
  assert.throws(() => runHandoffCli(base), /exactly one/);
  assert.throws(() => runHandoffCli({ ...base, issue: "x" }), /issue number/);
  const { text } = runHandoffCli({ ...base, from: "agy" });
  assert.match(text, /^#12 on agy:gemini: not in the active profile; out of quota/);
  assert.match(text, /Would move to claude/);
  assert.match(text, /Nothing changed/);
  assert.equal(bindingOf(dir).provider, "agy:gemini");
  const moved = runHandoffCli({ ...base, from: "agy", yes: true });
  assert.match(moved.text, /^#12: agy:gemini -> claude$/);
  assert.equal(moved.code, 0);
  assert.equal(bindingOf(dir).provider, "claude");
  assert.deepEqual(runHandoffCli({ ...base, from: "agy" }), { text: "no issue pinned to agy is stuck", code: 0 });
});

test("the preview of a --to nobody can take fails like --yes does", async (t) => {
  const { dir, engine } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  const fail = (m) => { throw new Error(m); };
  const args = { issue: null, from: "agy", to: "codex", yes: false, json: false, runId: undefined, engine, by: "alice", fail };
  assert.throws(() => runHandoffCli(args), /codex is not a provider of the active profile/);
  assert.throws(() => runHandoffCli({ ...args, yes: true }), /codex is not a provider of the active profile/);
  assert.equal(bindingOf(dir).provider, "agy:gemini");
});

test("a target outside the profile is refused before any move", async (t) => {
  const { dir, engine } = await suspendedOnAgy(t);
  profile(engine, ["claude"]);
  assert.throws(() => handOffIssues(engine, { from: "agy", to: "codex", by: "alice" }), { code: "NO_TARGET" });
  assert.equal(bindingOf(dir).provider, "agy:gemini");
});

// Issue 12 started on `providers[0]`; its plan needs a browser (admission saw it on the first start: binding.browser).
async function browserIssue(t, providers) {
  withoutBrowser(t);
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  profile(ctx.engine, providers);
  const run = (await tick(ctx.engine)).started[0].run;
  const b = bindingOf(ctx.dir);
  implementers.bindAgent(filesState(ctx.dir), 12, { agent: b.agent, provider: b.provider, model: b.model, browser: true }, "create", ctx.engine.now());
  return { ...ctx, run };
}

test("a failed implementer on a provider without a browser opens an implementer-handoff card that offers only browser providers (#2459)", async (t) => {
  const { dir, mem, engine, run, advance } = await browserIssue(t, ["codex", "claude", "agy:gemini"]);
  assert.equal(bindingOf(dir).provider, "codex");
  mem.finish(run, report({ role: "implementer", issue: 12, pr: null, status: "failed", next: "retry", summary: "Chrome stopped" }));
  advance(30_000);
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.kind, "implementer-handoff");
  assert.deepEqual(Object.values(d.context.targets), ["claude", "agy:gemini"]);
});

test("a stall of browser work on a provider that can run a browser keeps the plain stalled card (#2459)", async (t) => {
  const { dir, mem, engine, run, advance } = await browserIssue(t, ["claude", "codex"]);
  mem.finish(run, report({ role: "implementer", issue: 12, pr: null, status: "failed", next: "retry", summary: "tests would not run" }));
  advance(30_000);
  await tick(engine);
  assert.equal(decisions.openDecisions(dir)[0].kind, "stalled");
});

test("handoff of browser work never offers or defaults to a provider that cannot run a browser (#2459)", async (t) => {
  const { dir, engine } = await browserIssue(t, ["claude", "codex", "agy:gemini"]);
  const s = { key: "implementer:12", kind: "implementer", issue: 12, provider: "claude", reason: "stopped", at: new Date(engine.now()).toISOString() };
  const d = handoffDecision(engine, s);
  assert.deepEqual(Object.values(d.context.targets), ["agy:gemini"], "codex is not offered");
  const row = { issue: 12, provider: "claude", role: "implementer" };
  const targets = handoffTargets(engine, { ...row, ref: { issue: 12 } }, engine.now());
  assert.deepEqual(targets.find((x) => x.target === "codex"), { target: "codex", available: false, detail: "cannot run a browser" });
  // The quota cards and the board read the same targets from a run, or from the binding's provider with its issue.
  assert.equal(handoffTargets(engine, { role: "implementer", provider: "claude", ref: { issue: 12 } }, engine.now()).find((x) => x.target === "codex").available, false);
  assert.equal(handoffTargets(engine, { role: "reviewer", provider: "claude", ref: { issue: 12 } }, engine.now()).find((x) => x.target === "codex").available, true, "a reviewer of the issue may use codex");
  assert.equal(pickHandoffTarget(engine, row).target, "agy:gemini", "the default skips codex");
  assert.equal(pickHandoffTarget(engine, row, "codex").target, "codex", "a maintainer's explicit --to still names it");
  assert.equal(bindingOf(dir).provider, "claude");
});

test("the board's run handoff does not list a target that cannot run a browser for browser work (#2459)", async (t) => {
  withoutBrowser(t);
  const { dir, engine, run } = await suspendedOnAgy(t);
  profile(engine, ["agy:gemini", "claude", "codex"]);
  const listed = () => slimRun(runs.readRun(dir, run), engine).handoff.map((x) => x.target);
  assert.deepEqual(listed(), ["claude", "codex"], "work with no browser lists both");
  const b = bindingOf(dir);
  implementers.bindAgent(filesState(dir), 12, { agent: b.agent, provider: b.provider, model: b.model, browser: true }, "create", engine.now());
  assert.deepEqual(listed(), ["claude"]);
});

test("work with no browser hands off as before (#2459)", async (t) => {
  const { engine } = await suspendedOnAgy(t, { quota: false });
  profile(engine, ["claude", "codex"]);
  const row = { issue: 12, provider: "claude", role: "implementer" };
  assert.equal(pickHandoffTarget(engine, row).target, "codex");
});

test("a binding made before `browser` existed learns it from the issue plan, and its failed turn opens the handoff card (#2459)", async (t) => {
  withoutBrowser(t);
  const ctx = setup(t, { issues: [{ ...issue(12, ["Ready"]), items: [planItem({ plan: { ...PLAN, paths: ["client/x.tsx"] } })] }] });
  const { dir, mem, engine, advance } = ctx;
  profile(engine, ["codex", "claude"]);
  const run = (await tick(engine)).started[0].run;
  assert.equal(bindingOf(dir).provider, "codex", "the start ran before the config named a browser entry");
  implementers.editBinding(filesState(dir), 12, (b) => {
    delete b.browser;
    return b;
  }, engine.now());
  engine.config = { ...engine.config, verification: [{ name: "shots", paths: ["client/**"], artifact: "a", command: "c", browser: true }] };
  advance(30_000);
  await tick(engine);
  assert.equal(bindingOf(dir).browser, true);
  mem.finish(run, report({ role: "implementer", issue: 12, pr: null, status: "failed", next: "retry", summary: "Chrome stopped" }));
  advance(30_000);
  await tick(engine);
  assert.equal(decisions.openDecisions(dir)[0].kind, "implementer-handoff");
});

test("repinBinding clears stale refusal, refuseIfActive rejects active turns atomically, and default moveImplementer keeps detached suspended-run handoff working (#2647)", async (t) => {
  const { dir, engine, run } = await suspendedOnAgy(t, { quota: false });
  const st = filesState(dir);
  // Active run holds b.turn: moveImplementer with refuseIfActive throws NOT_STUCK atomically inside editBinding and leaves binding and inbox untouched.
  const before = implementers.readBinding(st, 12);
  assert.throws(
    () => implementers.moveImplementer({ ...engine, state: st }, 12, "claude", { by: "alice", why: "handoff", refuseIfActive: true }, engine.now()),
    { code: "NOT_STUCK", message: /already has an active implementer turn/ },
  );
  const after = implementers.readBinding(st, 12);
  assert.equal(after.provider, before.provider);
  assert.equal(after.inbox.length, before.inbox.length);

  // Default moveImplementer (used by suspended-run handOffRun and quota-handoff answers) does not throw NOT_STUCK.
  const moved = implementers.moveImplementer({ ...engine, state: st }, 12, "claude", { by: "alice", why: "suspended run handoff" }, engine.now());
  assert.equal(moved.provider, "claude");

  // Once the turn is cleared and a refusal is recorded, repinBinding removes the stale refusal immediately.
  runs.transition(dir, run, "cancelled", { note: "done" }, engine.now());
  implementers.editBinding(st, 12, (b) => ({ ...b, turn: null }), engine.now());
  implementers.postEvent(st, 12, { key: "ev1", kind: "revise", source: "maintainer", text: "go" }, engine.now());
  implementers.setRefusal(st, 12, { kind: "revise", reasons: ["quota: claude unavailable"], selfClearing: true, pinWait: "claude" }, engine.now());
  assert.ok(implementers.readBinding(st, 12).refusal);
  implementers.repinBinding(st, 12, { provider: "agy:gemini" }, "alice", engine.now());
  assert.equal(implementers.readBinding(st, 12).refusal, undefined);
});
