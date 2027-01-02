// The standby supervisor's watch (docs/architecture-v3 section 9): the facts the engine computes, the wake rules, and the
// status the supervisor records for the maintainer (apm-flow supervisor say).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { briefSupervisor, SUPERVISOR_CHECK_MS } from "../workflow/lib/engine/supervisor-agent.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { editBinding, postEvent, setWait } from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { recordStall } from "../workflow/lib/engine/stalls.mjs";
import { appendEvent } from "../workflow/lib/engine/store.mjs";
import { computeWatch, OUTBOX_KEEP, readNarrative, readOutbox, readWatch, reportRates, updateWatch, writeNarrative } from "../workflow/lib/engine/watch.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-10T10:00:00Z");
const H = 3_600_000;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-watch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const config = { ...base, root: dir, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".config"), XDG_STATE_HOME: path.join(dir, ".state") }, now: () => clock });
  const mem = memoryBackend();
  const engine = { dir, state: filesState(dir), config, store, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, launcher: { backend: "memory", build: () => ({}) } };
  return { dir, mem, engine, store, advance: (ms) => (clock += ms), now: () => clock };
}

const run = (dir, id, { role = "implementer", issue = 12, pr = null, state = "running", provider = "claude", model = "sonnet", at = T0 } = {}) =>
  runs.createRun(dir, {
    v: 2, run: id, role, ref: { issue, pr }, provider, model, state, backend: { kind: "memory", agentId: `ag-${id}` },
    times: { admitted: new Date(at).toISOString(), started: new Date(at).toISOString(), updated: new Date(at).toISOString() },
  }, at);

test("watch: stalls, slow turns, unanswered decisions, idle work, red CI without a turn, no-report rates and merges", (t) => {
  const { dir, engine, now } = setup(t);
  recordStall(filesState(dir), { key: "implementer:7", kind: "implementer", issue: 7, reason: "15 turns spent" }, T0 - H);
  run(dir, "slow", { issue: 12, at: T0 - 3 * H });
  run(dir, "fresh", { issue: 13, at: T0 - 10 * 60_000 });
  decisions.requestDecision(dir, { kind: "stalled", key: "k", target: "issue-7", ref: { issue: 7 }, question: "Q?", options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds it" }] }, T0 - 2 * H);
  for (let i = 0; i < 4; i++) run(dir, `v${i}`, { role: "verifier", pr: 40, state: i < 2 ? "no_report" : "published", provider: "codex", model: "gpt-5", at: T0 - H });
  appendEvent(dir, { kind: "merged", pr: 41, issue: 9, sha: "abc" }, T0 - 10 * 60_000);
  const snap = {
    issues: [
      { number: 20, labels: [{ name: "Working" }], updated_at: new Date(T0 - 30 * H).toISOString() },
      { number: 12, labels: [{ name: "Working" }], updated_at: new Date(T0 - 30 * H).toISOString() }, // a live run covers it
      { number: 21, labels: [{ name: "Ready" }], updated_at: new Date(T0 - 30 * H).toISOString() },
    ],
    prs: [{ number: 50, labels: [], headRefOid: "f".repeat(40), checkState: "FAILURE", statusCheckRollup: [] }],
  };
  const facts = computeWatch(engine, snap, now());
  const kinds = (k) => facts.filter((f) => f.kind === k);
  assert.deepEqual(kinds("stall").map((f) => f.issue), [7]);
  assert.deepEqual(kinds("slow-turn").map((f) => f.key), ["slow-turn:slow"]);
  assert.equal(kinds("decision").length, 1);
  assert.deepEqual(kinds("idle").map((f) => f.issue), [20]);
  assert.deepEqual(kinds("no-report").map((f) => f.key), ["no-report:verifier:codex:gpt-5"]);
  assert.match(kinds("no-report")[0].text, /2 of 4 times/);
  assert.deepEqual(kinds("merged").map((f) => f.pr), [41]);
  assert.deepEqual(kinds("ci-red").map((f) => f.pr), [50]);
  assert.deepEqual(reportRates(runs.listRuns(dir), now()).find((r) => r.role === "verifier"), { role: "verifier", provider: "codex", model: "gpt-5", runs: 4, noReport: 2, rate: 0.5 });
});

test("watch: a PR parked on main-green raises no ci-red fact", (t) => {
  const { dir, engine, now } = setup(t);
  postEvent(filesState(dir), 12, { key: "s", kind: "implement", source: "engine" }, T0);
  setWait(filesState(dir), 12, { on: "main-green", by: "engine" }, T0);
  editBinding(filesState(dir), 12, (b) => { b.pr = 50; b.inbox = []; return b; }, T0);
  const snap = { issues: [], prs: [{ number: 50, labels: [], headRefOid: "f".repeat(40), checkState: "FAILURE", statusCheckRollup: [] }] };
  assert.deepEqual(computeWatch(engine, snap, now()).filter((f) => f.kind === "ci-red"), []);
});

test("watch: a design draft waiting for the maintainer is a design-wait fact; accepted, young, revised-over and covered drafts are not", async (t) => {
  const { dir, mem, engine, now } = setup(t);
  const at = (ms) => new Date(T0 - ms).toISOString();
  const note = (body, ms) => ({ body, at: at(ms), login: "bot", bot: true });
  const draft = (number, over = {}) => ({
    number, title: "Draft", isDraft: true, labels: [{ name: "DesignReview" }], updated_at: at(0), complete: true,
    comments: [note("<!-- apm:design-review -->\n[claude] Design", 3 * H)], ...over,
  });
  const snap = (...prs) => ({ issues: [], prs });
  const waits = (...prs) => computeWatch(engine, snap(...prs), now()).filter((f) => f.kind === "design-wait");
  const [f] = waits(draft(60));
  assert.equal(f.pr, 60);
  assert.equal(f.key, `design-wait:60:${at(3 * H)}`);
  assert.match(f.text, /PR #60.*3 h.*convert the draft to Ready for review to accept, or comment to change it/);
  // Younger than the threshold, not a draft, the design was revised over by another phase, another label.
  assert.deepEqual(waits(draft(61, { comments: [note("<!-- apm:design-review -->", 10 * 60_000)] })), []);
  assert.deepEqual(waits(draft(62, { isDraft: false })), []);
  assert.deepEqual(waits(draft(63, { comments: [note("<!-- apm:design-review -->", 3 * H), note("<!-- apm:awaiting-approval -->", 2 * H)] })), []);
  assert.deepEqual(waits(draft(64, { labels: [{ name: "Working" }] })), []);
  // A draft that still carries the old label name waits the same way.
  assert.equal(waits(draft(90, { labels: [{ name: "PendingDesign" }] }))[0]?.pr, 90);
  assert.deepEqual(waits(draft(65, { comments: [note("LGTM. No change requested.", 2 * H)] })), [], "a plain comment is no marker");
  // No marker among the comments read (a cut list): no fact, so the key never follows updated_at.
  assert.deepEqual(waits(draft(66, { complete: false, comments: [], updated_at: at(5 * H) })), []);
  // The marker is read though the list is incomplete (older comments cut): the marker time is still the clock.
  assert.equal(waits(draft(67, { complete: false }))[0].since, at(3 * H));
  // The maintainer commented after the marker: the draft no longer waits for them.
  assert.deepEqual(waits(draft(68, { comments: [note("<!-- apm:design-review -->", 3 * H), { body: "please change X", at: at(2 * H), login: "alice", bot: false }] })), []);
  // The bound implementer has a turn or queued message for it, or a quota-suspended run.
  postEvent(filesState(dir), 14, { key: "s", kind: "revise", source: "engine" }, T0);
  editBinding(filesState(dir), 14, (b) => { b.pr = 69; return b; }, T0);
  assert.deepEqual(waits(draft(69)), []);
  // The text names the linked issue's title, not the PR's.
  editBinding(filesState(dir), 14, (b) => { b.pr = 70; b.inbox = []; b.turn = null; b.wait = null; return b; }, T0);
  const titled = computeWatch(engine, { issues: [{ number: 14, title: "Issue title", labels: [] }], prs: [draft(70, { title: "[claude] PR title" })] }, now()).find((x) => x.kind === "design-wait");
  assert.match(titled.text, /\(#14 Issue title\)/);
  // A revised draft is a new key; an aging draft keeps its key.
  const revised = waits(draft(60, { comments: [note("<!-- apm:design-review -->", 3 * H), note("<!-- apm:design-review -->", 2 * H)] }));
  assert.notEqual(revised[0].key, f.key);
  assert.equal(computeWatch(engine, snap(draft(60)), now() + 5 * H).find((x) => x.kind === "design-wait").key, f.key);
  // A live run on the PR suppresses it.
  run(dir, "rev", { issue: 12, pr: 60 });
  assert.deepEqual(waits(draft(60)), []);
  runs.transition(dir, "rev", "cancelled", {}, T0);
  // A quota-suspended run on the PR suppresses it too (a suspended run is not live).
  run(dir, "sus", { issue: 15, pr: 60, state: "suspended" });
  assert.deepEqual(waits(draft(60)), []);
  runs.transition(dir, "sus", "cancelled", {}, T0);
  // The brief names the PR next to the supervisor say line.
  updateWatch(engine, snap(draft(60)));
  const brief = await briefSupervisor(engine);
  assert.match(mem.agents.get(brief.agentId).spec.prompt, /\* the design draft PR #60/);
  assert.match(mem.agents.get(brief.agentId).spec.prompt, /apm-flow supervisor say --now/);
});

test("watch: the supervisor wakes for a new fact, not for the same facts, and re-checks changed facts every 30 minutes", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  updateWatch(engine, null);
  assert.equal(await briefSupervisor(engine), null, "nothing stuck: no supervisor");
  recordStall(filesState(dir), { key: "implementer:7", kind: "implementer", issue: 7, reason: "15 turns spent" }, T0);
  updateWatch(engine, null);
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const agent = mem.agents.get(first.agentId);
  assert.match(agent.spec.prompt, /\* #7 stalled: 15 turns spent/);
  assert.match(agent.spec.prompt, /apm-flow supervisor say --now/);
  agent.status = "idle";
  updateWatch(engine, null);
  assert.equal(await briefSupervisor(engine), null, "the same facts do not wake it");
  // A fact that goes away is a change, but not urgent: it waits for the 30-minute check.
  run(dir, "slow", { issue: 12, at: T0 - 3 * H });
  updateWatch(engine, null);
  assert.ok((await briefSupervisor(engine)).watch, "a new fact wakes it at once");
  runs.transition(dir, "slow", "cancelled", {}, T0);
  updateWatch(engine, null);
  assert.equal(await briefSupervisor(engine), null);
  agent.status = "idle";
  advance(SUPERVISOR_CHECK_MS);
  updateWatch(engine, null);
  assert.ok((await briefSupervisor(engine)).watch, "changed facts wake it on the 30-minute check");
});

test("supervisor say: three required parts, stored for the panel with the watch", (t) => {
  const { dir, engine, store } = setup(t);
  assert.throws(() => writeNarrative(dir, { now: "two implementers run", stuck: "", needs: "nothing" }), /--stuck/);
  updateWatch(engine, null);
  const n = writeNarrative(dir, { now: "#12 is being implemented", stuck: "#7 used all 15 turns", needs: "answer d-1 (retry or hold)", by: "supervisor:ab" }, T0);
  assert.deepEqual(readNarrative(dir), n);
  assert.equal(n.watch, readWatch(dir).digest);
  const panel = panelState({ config: engine.config, dir, store, now: T0 });
  assert.equal(panel.narrative.needs, "answer d-1 (retry or hold)");
  assert.deepEqual(panel.watch.facts, []);
  assert.deepEqual(panel.stalls, []);
  assert.ok(Array.isArray(panel.models));
  assert.deepEqual(panel.outbox, [n]);
});

test("supervisor outbox: say appends newest first, keeps 50, and a malformed doc reads empty", (t) => {
  const { dir } = setup(t);
  assert.deepEqual(readOutbox(dir), []);
  const say = (i) => writeNarrative(dir, { now: `now ${i}`, stuck: "none", needs: "nothing", by: "supervisor:ab" }, T0 + i * 1000);
  for (let i = 0; i < OUTBOX_KEEP + 3; i++) say(i);
  const list = readOutbox(dir);
  assert.equal(list.length, OUTBOX_KEEP);
  assert.equal(list[0].now, `now ${OUTBOX_KEEP + 2}`, "newest first");
  assert.equal(list.at(-1).now, "now 3", "the oldest three fell off");
  assert.equal(readNarrative(dir).now, `now ${OUTBOX_KEEP + 2}`, "narrative.json still holds the latest");
  const doc = filesState(dir).doc("supervisor-outbox");
  doc.set({ v: 1, messages: [{ at: "x", now: "a", stuck: "b", needs: "c" }, { nope: true }, null] });
  assert.deepEqual(readOutbox(dir), [{ at: "x", now: "a", stuck: "b", needs: "c", by: null, watch: null }], "a malformed entry is dropped and a missing by/watch reads null, so the panel schema parses");
  doc.set({ v: 2, messages: "garbage" });
  assert.deepEqual(readOutbox(dir), []);
  fs.writeFileSync(path.join(dir, "supervisor-outbox.json"), "{not json");
  assert.deepEqual(readOutbox(dir), []);
});
