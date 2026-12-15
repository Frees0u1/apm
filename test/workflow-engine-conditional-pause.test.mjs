// Conditional dependency wait on `work pause --wait-for <issue>[,...]`:
// CLI validation, runtime schema validation, confirmed-completed reconciliation across restarts,
// redirected-work scenario (occupied slot, no duplicate starts, subsequent independent manual pause),
// manual overrides, open decisions / plain holds / other dependencies preservation, and surfacing.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateRuntimeEntry } from "../shared/config-schema.mjs";
import { pausedLine } from "../shared/cards.ts";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import * as v2 from "../workflow/lib/config/commands.mjs";
import { describeEntry, pausedWork } from "../workflow/lib/config/runtime.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { requestDecision } from "../workflow/lib/engine/decisions.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { createRun, newRun, transition } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { holdReleaseStep } from "../workflow/lib/engine/waits.mjs";
import { pausedEntry, workCommand, workStep } from "../workflow/lib/engine/work.mjs";
import { formatSummary } from "../workflow/lib/status.mjs";
import { planItem } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const baseConfig = { ...parseConfig(template.replace("[octocat]", "[alice]")).config };
const T0 = Date.parse("2026-12-13T08:00:00Z");
const issueObj = (number, labels = ["Working"], body = "") => ({
  number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })), items: [planItem()], complete: true,
});

function makeEnv(t, { issue = 658, labels = ["Working"], maxImplementers = 1, ghResponses = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cpause-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cpause-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  let clock = T0;
  const now = () => clock;
  const config = { ...baseConfig, dispatch: { ...baseConfig.dispatch, maxImplementers, capacity: { ...baseConfig.dispatch?.capacity, implementer: maxImplementers } } };
  const makeStore = () => new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now });
  const store = makeStore();
  const mem = memoryBackend();
  const calls = [];
  const mergeGh = { setState: (n, _states, state) => calls.push(["state", n, state]), comment: (n, body) => calls.push(["comment", n, body]), gh: () => {} };
  const gh = {
    json: async (_cmd, url) => {
      const m = /issues\/(\d+)$/.exec(url);
      if (!m) throw new Error(`unexpected url: ${url}`);
      const n = Number(m[1]);
      if (!(n in ghResponses)) throw new Error("HTTP 404 Not Found");
      const r = ghResponses[n];
      if (r instanceof Error) throw r;
      return r;
    },
  };
  const snap = { v: 1, repo: "acme/widgets", at: new Date(T0).toISOString(), defaultBranch: "main", issues: [issueObj(issue, labels)], prs: [] };
  const engine = { dir, repo: "acme/widgets", state: filesState(dir), config, store, now, backends: { memory: mem }, mergeGh, gh };
  return { dir, home, config, store, makeStore, mem, calls, mergeGh, gh, snap, engine, ghResponses, tick: (ms) => (clock += ms) };
}

test("AC-1: work pause --wait-for validates issue numbers, rejects self, and never infers from --reason", (t) => {
  const s = makeEnv(t);
  // Free-form --reason never creates a conditional wait.
  const plain = workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "waiting for #661" });
  assert.match(plain.out, /pause recorded/);
  assert.doesNotMatch(plain.out, /resumes automatically/);

  // Invalid --wait-for values throw usage errors.
  for (const bad of ["", "abc", "0", "-5", "661,abc", "658", "661,658"]) {
    assert.throws(() => workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "redirected", waitFor: bad }), (e) => e.usage === true);
  }
  // --wait-for is rejected on resume/close.
  assert.throws(() => workCommand(s.store, s.dir, { sub: "resume", issue: 658, by: "alice", waitFor: "661" }), (e) => e.usage === true);

  // Valid structured --wait-for deduplicates and sorts.
  const cond = workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "redirected", waitFor: "#662, 661, 662" });
  assert.match(cond.out, /resumes automatically when #661, #662 complete/);

  // Runtime schema validation rejects malformed waitFor entries.
  const base = { id: "h1", kind: "hold", issue: 658, by: "alice", at: new Date(T0).toISOString(), paused: true };
  assert.deepEqual(validateRuntimeEntry({ ...base, waitFor: [661] }), []);
  assert.ok(validateRuntimeEntry({ ...base, waitFor: [] }).some((e) => e.includes("at least one issue")));
  assert.ok(validateRuntimeEntry({ ...base, waitFor: [658] }).some((e) => e.includes("cannot wait for #658 itself")));
  assert.ok(validateRuntimeEntry({ id: "h2", kind: "hold", issue: 658, by: "alice", at: new Date(T0).toISOString(), waitFor: [661] }).some((e) => e.includes("only valid on a paused hold")));
});

test("AC-2: conditional pause never releases on open, missing, erroring, PR, or not_planned dependencies", async (t) => {
  const s = makeEnv(t, {
    ghResponses: {
      661: { number: 661, repository_url: "https://api.github.com/repos/acme/widgets", state: "closed", state_reason: "not_planned", labels: [] },
      662: { number: 662, repository_url: "https://api.github.com/repos/acme/widgets", state: "closed", state_reason: "completed", pull_request: { url: "x" }, labels: [] },
      663: { number: 663, repository_url: "https://api.github.com/repos/acme/widgets", state: "closed", state_reason: null, labels: [] },
      664: new Error("network down"),
    },
  });
  for (const dep of [661, 662, 663, 664, 665]) {
    const e = s.store.addRuntime({ kind: "hold", issue: 658, paused: true, reason: `wait ${dep}`, by: "alice", waitFor: [dep], stopped: [] });
    const r = await holdReleaseStep(s.engine, s.snap);
    assert.deepEqual(r.released, [], `dep #${dep} must not release`);
    assert.ok(pausedEntry(s.store, 658), `hold for dep #${dep} stays`);
    s.store.removeRuntime((x) => x.id === e.id, { by: "test", reason: "cleanup" });
  }
  // Open in snapshot also stays paused without calling REST.
  s.snap.issues.push(issueObj(666, ["Working"]));
  s.store.addRuntime({ kind: "hold", issue: 658, paused: true, reason: "wait open", by: "alice", waitFor: [666], stopped: [] });
  const r = await holdReleaseStep(s.engine, s.snap);
  assert.deepEqual(r.released, []);
});

test("AC-4 & AC-6 (#658 scenario): redirect onto #661, release once across restart, respect occupied slot, no duplicate starts, subsequent manual pause stays indefinite", async (t) => {
  const s = makeEnv(t, {
    issue: 658,
    maxImplementers: 1,
    ghResponses: {
      661: { number: 661, repository_url: "https://api.github.com/repos/acme/widgets", state: "open", state_reason: null, labels: [] },
    },
  });
  // Start an implementer run on the paused issue.
  const h658 = s.mem.create({ labels: { "apm.run": "imp-658" }, idempotencyKey: "imp-658" });
  const r658 = newRun({ repo: "acme/widgets", issue: 658, role: "implementer", provider: "claude", backend: { kind: "memory" } }, T0);
  createRun(s.dir, r658, T0);
  transition(s.dir, r658.run, "starting", {}, T0);
  transition(s.dir, r658.run, "running", { backend: h658 }, T0);
  impl.postEvent(s.engine.state, 658, { key: "impl:658", kind: "implement", head: null, source: "engine", text: "work on 658" }, T0);
  impl.beginTurn(s.engine.state, 658, { run: r658.run, kind: "implement", head: null, events: impl.readBinding(s.engine.state, 658).inbox }, T0);

  // Pause the issue waiting on its dependency.
  workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "redirected onto #661", waitFor: "661" });
  await workStep(s.engine, s.snap);

  // AC-4: check surfacing everywhere while paused.
  const hold = pausedEntry(s.store, 658);
  assert.deepEqual(hold.waitFor, [661]);
  assert.ok(s.calls.some(([k, n, body]) => k === "comment" && n === 658 && body.includes("redirected onto #661") && body.includes("resumes automatically when #661 completes")));
  assert.match(describeEntry(hold), /waiting for #661 to complete/);
  const pw = pausedWork(s.store);
  assert.deepEqual(pw[0].waitFor, [661]);
  const summary = formatSummary({ toAct: [], awaitingReview: [], blocked: [], pausedWork: pw, waitingOn: [], unanswered: [], readyQueue: 0, nextUp: [], dependencyWait: [] });
  assert.match(summary, /redirected onto #661 \(resumes when #661 completes\)/);
  const admitWhilePaused = admit({ role: "implementer", issue: 658, turn: true }, gatherAdmitContext(s.config, s.dir, { store: s.store, job: { role: "implementer", issue: 658, turn: true }, now: T0, issue: s.snap.issues[0] }));
  assert.equal(admitWhilePaused.ok, false);
  assert.ok(admitWhilePaused.reasons.some((r) => r.includes("waiting for #661 to complete")));
  assert.match(pausedLine({ by: "alice", reason: "redirected onto #661", waitFor: [661] }, "5m"), /resumes when #661 completes/);

  // Simulate engine restart: fresh ConfigStore & engine reading persisted state; dependency now completes.
  s.tick(60_000);
  s.ghResponses[661] = { number: 661, repository_url: "https://api.github.com/repos/acme/widgets", state: "closed", state_reason: "completed", labels: [] };
  const restartedStore = s.makeStore();
  const restartedEngine = { ...s.engine, store: restartedStore, state: filesState(s.dir) };

  const rel1 = await holdReleaseStep(restartedEngine, s.snap);
  assert.equal(rel1.released.length, 1);
  assert.equal(pausedEntry(restartedStore, 658), null, "conditional hold removed after release");
  assert.equal(impl.readBinding(filesState(s.dir), 658).paused, undefined, "binding unpaused");
  assert.ok(s.calls.some(([k, n, st]) => k === "state" && n === 658 && st === "PendingPick"));
  assert.ok(s.calls.some(([k, n, body]) => k === "comment" && n === 658 && body.includes("<!-- apm:resumed -->") && body.includes("#661 completed")));

  // Re-running holdReleaseStep is a no-op (released once).
  const rel2 = await holdReleaseStep(restartedEngine, s.snap);
  assert.deepEqual(rel2.released, []);

  // Occupied implementer slot defers start until free without duplicate starts.
  const hOther = s.mem.create({ labels: { "apm.run": "imp-999" }, idempotencyKey: "imp-999" });
  const rOther = newRun({ repo: "acme/widgets", issue: 999, role: "implementer", provider: "claude", backend: { kind: "memory" } }, s.engine.now());
  createRun(s.dir, rOther, s.engine.now());
  transition(s.dir, rOther.run, "starting", {}, s.engine.now());
  transition(s.dir, rOther.run, "running", { backend: hOther }, s.engine.now());

  const turnJob = { role: "implementer", issue: 658, turn: true };
  const busyAdmit = admit(turnJob, gatherAdmitContext(s.config, s.dir, { store: restartedStore, job: turnJob, now: s.engine.now(), issue: s.snap.issues[0] }));
  assert.equal(busyAdmit.ok, false);
  assert.ok(busyAdmit.reasons.some((r) => r.startsWith("capacity:")));

  // Free the slot -> admission now succeeds.
  transition(s.dir, rOther.run, "ended", {}, s.engine.now());
  const freeAdmit = admit(turnJob, gatherAdmitContext(s.config, s.dir, { store: restartedStore, job: turnJob, now: s.engine.now(), issue: s.snap.issues[0] }));
  assert.equal(freeAdmit.ok, true);

  // Subsequent independent manual pause stays indefinite across ticks.
  workCommand(restartedStore, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "manual check" });
  await workStep(restartedEngine, s.snap);
  assert.equal(pausedEntry(restartedStore, 658)?.waitFor, undefined);
  const relAfterManual = await holdReleaseStep(restartedEngine, s.snap);
  assert.deepEqual(relAfterManual.released, []);
  assert.ok(pausedEntry(restartedStore, 658), "independent manual pause remains active");
});

test("AC-3: manual override upgrades conditional pause to unconditional; plain holds, open dependencies, and open decisions stay intact", async (t) => {
  const s = makeEnv(t, {
    issue: 658,
    ghResponses: {
      661: { number: 661, repository_url: "https://api.github.com/repos/acme/widgets", state: "closed", state_reason: "completed", labels: [] },
    },
  });
  // 1. Conditional pause upgraded by later unconditional `work pause`.
  workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "wait 661", waitFor: "661" });
  await workStep(s.engine, s.snap);
  assert.deepEqual(pausedEntry(s.store, 658)?.waitFor, [661]);

  const override = workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "hold indefinitely" });
  assert.match(override.out, /unconditional pause recorded/);
  await workStep(s.engine, s.snap);
  assert.equal(pausedEntry(s.store, 658)?.waitFor, undefined);

  // Attempting to downgrade an unconditional pause to a conditional wait does nothing.
  const downgrade = workCommand(s.store, s.dir, { sub: "pause", issue: 658, by: "alice", reason: "try wait", waitFor: "661" });
  assert.match(downgrade.out, /already paused/);
  assert.equal(pausedEntry(s.store, 658)?.waitFor, undefined);

  // Even though the dependency is completed, the overridden unconditional pause is never auto-released.
  assert.deepEqual((await holdReleaseStep(s.engine, s.snap)).released, []);
  assert.ok(pausedEntry(s.store, 658));

  // 2. Clean up and test plain hold + open decision preservation on conditional release.
  s.store.removeRuntime((e) => e.issue === 658, { by: "test", reason: "reset" });
  v2.hold(s.store, "658", { by: "alice", reason: "manual hold" });
  impl.editBinding(s.engine.state, 658, (b) => Object.assign(b, { pr: 700, stall: { reason: "stuck", at: new Date(T0).toISOString() } }), T0);
  requestDecision(s.engine.state, { key: "ask:issue-658", kind: "ask", target: "issue-658", ref: { issue: 658 }, question: "confirm scope?", options: [{ id: "A", label: "Yes", effect: "proceed" }, { id: "B", label: "No", effect: "stop" }] }, T0);

  s.store.addRuntime({ kind: "hold", issue: 658, pr: 700, paused: true, reason: "wait 661", by: "alice", waitFor: [661], stopped: [] });
  s.calls.length = 0;
  const rel = await holdReleaseStep(s.engine, s.snap);
  assert.equal(rel.released.length, 1);
  // Plain hold is still present.
  assert.equal(s.store.runtime({ kind: "hold" }).filter((e) => e.issue === 658 && !e.paused).length, 1);
  // Open decision prevented clearing Blocked and prevented posting a continuation event; stall is untouched.
  assert.equal(s.calls.some(([k]) => k === "state"), false);
  const b = impl.readBinding(s.engine.state, 658);
  assert.ok(b.stall, "engine-sourced release must not clear stall");
  assert.equal(b.inbox.length, 0, "must not post continuation event while open decision exists");
});
