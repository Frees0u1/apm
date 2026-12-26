// One rule for issues pinned to a provider that cannot take work (workflow/spec/engine.md, Quota: "Issues pinned to a
// provider that cannot take work"). The profile mixes one paused provider (agy:gemini) and one active provider (claude).
// Temp state directories and the fake clock only: no network, no real ports.
import assert from "node:assert/strict";
import test from "node:test";
import { runHandoffCli } from "../workflow/lib/engine/cli.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

const ISSUES = [12, 13];
const bindingOf = (dir, n) => implementers.readBinding(filesState(dir), n);
const handoffCards = (dir) => decisions.allDecisions(dir).filter((d) => d.kind === "quota-handoff");

// Each issue is bound to agy:gemini with its turn over and one event waiting in the inbox. agy:gemini is paused.
async function pausedMixed(t) {
  const ctx = setup(t, { issues: ISSUES.map((n) => issue(n, ["Ready"])) });
  const { dir, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  // One implementer starts per tick: end each turn before the next tick.
  for (let n = 0; n < ISSUES.length; n++) {
    const started = (await tick(engine)).started.filter((s) => s.job.role === "implementer");
    assert.equal(started.length, 1, "one issue starts on agy:gemini");
    runs.transition(dir, started[0].run, "cancelled", { note: "turn over" }, engine.now());
    ctx.mem.finish(started[0].run, "done"); // the session goes idle with its turn: a running one would hold a slot as an orphan
  }
  for (const n of ISSUES) {
    implementers.editBinding(filesState(dir), n, (b) => Object.assign(b, { turn: null }), engine.now());
    implementers.postEvent(filesState(dir), n, { key: `sync:${n}`, kind: "sync-main", source: "engine", text: "merge main" }, engine.now());
  }
  const store = attachStore(t, engine);
  store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "weekly quota", by: "alice" });
  return { ...ctx, store };
}

test("the CLI lists both pinned issues with the pause reason and changes nothing; --yes re-pins them and the turns start on claude", async (t) => {
  const { dir, engine, mem } = await pausedMixed(t);
  const fail = (m) => { throw new Error(m); };
  const base = { issue: null, from: "agy", to: null, yes: false, json: false, runId: undefined, engine, by: "alice", fail };
  await tick(engine);
  for (const n of ISSUES) assert.equal(bindingOf(dir, n).provider, "agy:gemini");
  const before = JSON.stringify(ISSUES.map((n) => bindingOf(dir, n)));
  const { text } = runHandoffCli(base);
  for (const n of ISSUES) assert.match(text, new RegExp(`#${n} on agy:gemini: paused: weekly quota`));
  assert.match(text, /Would move to claude/);
  assert.match(text, /Nothing changed/);
  assert.equal(JSON.stringify(ISSUES.map((n) => bindingOf(dir, n))), before, "listing changed no state");
  assert.deepEqual(handoffCards(dir), [], "no card opens by the listing");

  const { text: moved } = runHandoffCli({ ...base, yes: true });
  for (const n of ISSUES) assert.match(moved, new RegExp(`#${n}: agy:gemini -> claude`));
  for (const n of ISSUES) assert.equal(bindingOf(dir, n).provider, "claude");
  const started = [];
  for (let n = 0; n < 3; n++) {
    const got = (await tick(engine)).started.filter((s) => s.job.role === "implementer");
    started.push(...got);
    for (const s of got) {
      runs.transition(dir, s.run, "cancelled", { note: "turn over" }, engine.now());
      mem.finish(s.run, "done");
    }
  }
  assert.equal(started.length, ISSUES.length, "each waiting turn starts, one per tick");
  for (const s of started) assert.equal(runs.readRun(dir, s.run).provider, "claude");
});

test("a queued turn on the paused provider opens exactly one maintainer-only quota-handoff issue card after 2 hours, offering claude", async (t) => {
  const { dir, engine, advance } = await pausedMixed(t);
  await tick(engine);
  advance(119 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "before 2 hours");
  advance(2 * 60_000);
  for (let n = 0; n < 3; n++) await tick(engine);
  const cards = handoffCards(dir);
  assert.equal(cards.length, ISSUES.length, "one card for each issue, however many ticks");
  assert.deepEqual(cards.map((c) => c.target).sort(), ISSUES.map((n) => `issue-${n}`));
  for (const card of cards) {
    assert.match(card.key, /^quota-handoff:issue-\d+@agy:gemini:/);
    assert.equal(card.maintainerOnly, true);
    assert.equal(card.run, null);
    assert.deepEqual(card.options.map((o) => o.id), ["model-1", "wait"]);
    assert.match(card.options[0].label, /claude/);
  }
});
