// A `hold` answer to an implementer's stalled card leaves the stall and its binding as they are. After the
// maintainer releases the hold, the engine records the stall again so a fresh card opens. Everything is fake: a
// snapshot object, a temp config store and state dir.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { bindAgent, editBinding, readBinding, stallBinding } from "../workflow/lib/engine/implementers.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-29T10:00:00Z");
const SNAP = { at: new Date(T0 + 120_000).toISOString(), issues: [{ number: 7, labels: [] }], prs: [], main: { oid: "a".repeat(40), ci: "green", failed: [] } };

function setup(t, { ask = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-implementer-rehold-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "engine");
  fs.mkdirSync(dir, { recursive: true });
  const store = new ConfigStore({ root: home, slug: "o/r", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: () => T0 + 60_000 });
  let clock = T0 + 60_000;
  const engine = { dir, state: filesState(dir), store, now: () => clock, dryRun: false, config: { dispatch: { providers: ["claude", "codex"] } }, gh: {} };
  bindAgent(filesState(dir), 7, { agent: { agentId: "agent-7" }, provider: "claude", model: "m" }, "start", T0);
  stallBinding(filesState(dir), 7, "the session stopped", T0, { ask });
  const tick = (snap = SNAP) => { clock += 1000; return openStallDecisions(engine, snap, clock); };
  const cards = () => decisions.allDecisions(dir).filter((d) => d.ref?.issue === 7);
  return { dir, engine, store, tick, cards };
}

function holdIt(s, card, option = "hold") {
  decisions.decide(s.dir, card.id, option, { by: "maintainer", now: T0 + 2000 });
  applyDecision(s.engine, decisions.readDecision(s.dir, card.id), { authorized: true, now: T0 + 3000 });
}

test("AC-1/AC-4: a released hold on a stalled implementer opens one fresh stalled card, and a second tick opens none", (t) => {
  const s = setup(t);
  const [first] = s.tick();
  assert.ok(first, "the stall opened its card");
  holdIt(s, decisions.readDecision(s.dir, first));
  assert.equal(s.store.runtime({ kind: "hold" }).length, 1);
  assert.deepEqual(s.tick(), [], "the hold is active: no card");
  const before = readStalls(filesState(s.dir))[0];
  s.store.removeRuntime(() => true, { by: "maintainer" });
  const opened = s.tick();
  assert.equal(opened.length, 1, "a fresh card");
  const after = readStalls(filesState(s.dir))[0];
  assert.notEqual(after.at, before.at);
  assert.deepEqual({ ...after, at: null }, { ...before, at: null }, "every other field is kept");
  assert.equal(decisions.readDecision(s.dir, opened[0]).kind, "stalled");
  assert.ok(readBinding(filesState(s.dir), 7).stall, "the binding stays stalled");
  assert.deepEqual(s.tick(), [], "the second tick opens no other card");
  assert.equal(s.cards().length, 2);
});

test("AC-2: an open card, a Manual label and an implementer-handoff answered wait open no new card", (t) => {
  const s = setup(t);
  s.tick();
  assert.deepEqual(s.tick(), [], "an open card holds the stall");
  const manual = setup(t);
  const [m] = manual.tick();
  holdIt(manual, decisions.readDecision(manual.dir, m));
  manual.store.removeRuntime(() => true, { by: "maintainer" });
  assert.deepEqual(manual.tick({ ...SNAP, issues: [{ number: 7, labels: [{ name: "Manual" }] }] }), []);

  const h = setup(t, { ask: "implementer-handoff" });
  const [card] = h.tick();
  assert.equal(decisions.readDecision(h.dir, card).kind, "implementer-handoff");
  decisions.decide(h.dir, card, "wait", { by: "maintainer", now: T0 + 2000 });
  applyDecision(h.engine, decisions.readDecision(h.dir, card), { authorized: true, now: T0 + 3000 });
  assert.deepEqual(h.tick(), []);
  assert.deepEqual(h.tick(), []);
});

test("review: unreadable runtime entries record nothing; a PR-level hold on the binding's PR and its Manual label keep the stall quiet", (t) => {
  const s = setup(t);
  const [card] = s.tick();
  holdIt(s, decisions.readDecision(s.dir, card));
  s.store.removeRuntime(() => true, { by: "maintainer" });
  const before = readStalls(filesState(s.dir))[0].at;
  const good = s.engine.store;
  s.engine.store = { runtime() { throw new Error("bad json"); } };
  assert.deepEqual(s.tick(), []);
  assert.equal(readStalls(filesState(s.dir))[0].at, before, "the stall is untouched");
  s.engine.store = good;

  // The PR is known to the binding only, not to the stall record.
  editBinding(filesState(s.dir), 7, (b) => { b.pr = 9; return b; }, T0);
  good.addRuntime({ kind: "hold", pr: 9, by: "maintainer", reason: "parked" });
  assert.deepEqual(s.tick(), [], "a hold on the binding's PR");
  good.removeRuntime(() => true, { by: "maintainer" });
  assert.deepEqual(s.tick({ ...SNAP, prs: [{ number: 9, labels: [{ name: "Manual" }] }] }), [], "Manual on the binding's PR");
  assert.equal(s.tick({ ...SNAP, prs: [{ number: 9, labels: [] }] }).length, 1, "released: a fresh card");
});
