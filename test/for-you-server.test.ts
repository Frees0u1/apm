// The For you server read (server/for-you.ts, `apm.for-you` in server/apm.ts): the PR list joined with the inbox and runs
// parts, classified by the shared classifier, validated by the shared schema, and pushed again on an engine change with
// no new PR list read.
import assert from "node:assert/strict";
import test from "node:test";
import { createApm, PR_LIST_MS, PUSH_MS, type ApmDeps } from "../server/apm.ts";
import { forYouOf, forYouPr } from "../server/for-you.ts";
import { cardVerdict } from "../server/logic.ts";
import { reconcileReviews } from "../client/format.ts";
import { boardPrManaged, placePrReview } from "../shared/review-placement.mjs";
import { HEARTBEAT_MS, isHeartbeat } from "../shared/heartbeat.ts";
import { sidebarSummarySchema, forYouFeed, prSchema, type Decision, type ForYouFeed, type Pr, type RunRow } from "../shared/contracts.ts";

const REPO = "acme/widgets";
const AT = "2026-12-24T10:00:00.000Z";

const pr = (over: Partial<Pr> = {}): Pr => prSchema.parse({
  repo: REPO, number: 10, title: "Add widgets", url: `https://github.com/${REPO}/pull/10`, author: "bot", column: "review",
  draft: false, changes: false, verdict: "pass", checks: "pass", state: "PendingReview", blocked: false, headSha: "h1",
  updatedAt: AT, mine: false, selfApprove: null, issues: [5], ...over,
});

test("A standalone PR with no verdict stays available for review", () => {
  const verdict = cardVerdict([{ group: "verdict" }], []);
  assert.equal(verdict, "none");
  const standalone = pr({ verdict, state: null, issues: [], conflicting: false });
  assert.equal(reconcileReviews([standalone], new Map())[0].column, "review");
  assert.equal(placePrReview(forYouPr(standalone)).readyForReview, true);
  const feed = forYouOf([standalone], null, null, { bindings: new Map(), reviews: new Map() });
  assert.deepEqual(feed.needsYou.items.map((item) => item.key), ["pr:10"]);
  assert.deepEqual(feed.inFlight, []);
});

test("Both board readers respect workflow management and the Manual override", () => {
  const verdict = cardVerdict([{ group: "verdict" }], []);
  for (const facts of [{ states: ["PendingReview"], issues: [] }, { states: [], issues: [5] }]) {
    assert.equal(verdict, "none");
    const fields: Partial<Pr> = { state: facts.states[0] ?? null, issues: facts.issues, verdict };
    const managed = boardPrManaged(facts, ["PendingReview"]);
    assert.equal(managed, true);
    for (const record of [pr(fields), pr({ ...fields, managed })]) {
      assert.equal(reconcileReviews([record], new Map())[0].column, "working");
      assert.equal(placePrReview(forYouPr(record)).reason, "Awaiting verification");
    }
    const custom = boardPrManaged(facts, ["Ready"]);
    assert.equal(custom, false);
    assert.equal(boardPrManaged({ ...facts, manual: true }, ["PendingReview"]), false);
    for (const record of [
      pr({ ...fields, managed: custom }),
      pr({ ...fields, managed, manual: true }),
      pr({ ...fields, managed, verdict: cardVerdict([], []) }),
    ]) {
      assert.equal(reconcileReviews([record], new Map())[0].column, "review");
      assert.equal(placePrReview(forYouPr(record)).readyForReview, true);
    }
  }
});

const run = (over: Partial<RunRow> = {}): RunRow => ({
  run: "r1", role: "implementer", phase: "ci-fix", ref: { issue: 5, pr: 10 }, state: "running", attempt: 1, provider: "claude", model: "opus",
  startedBy: { kind: "engine" }, times: { admitted: AT }, note: null, agentId: "a1", result: null, delivery: null, routed: null, ...over,
});

const ask = (id: string): Decision => ({
  id, kind: "ask", question: "Which option?", facts: null, options: [{ id: "A", label: "A", effect: "does A" }],
  ref: { issue: 5, pr: 10 }, run: "r1", at: AT, maintainerOnly: false, recommendation: null,
});

// Fakes: the engine parts, the PR list and the clock are mutable; `prsCalls` counts the PR list reads, `timers` holds
// the read timers (a heartbeat timer is never armed: test/board-heartbeat.test.ts covers it). A PR list read takes the
// list (or the error) when it starts, like a read of the snapshot of that time, and waits for `hold` before it answers.
function fakes(over: Partial<ApmDeps> = {}) {
  const state = { decisions: [] as Decision[], runs: [] as RunRow[], prs: [pr()] as Pr[], prsError: null as string | null, clock: Date.parse(AT), hold: null as Promise<void> | null, mergeQueue: null as unknown };
  let prsCalls = 0;
  const timers: (() => void)[] = [];
  const deps = {
    checkoutOf: async () => "/src/widgets",
    host: () => null,
    cli: async () => "done",
    read: async (_checkout: string, op: string) => {
      if (op === "panel-inbox") return { at: AT, decisions: state.decisions, permissions: [], noVerdict: [], mergeQueue: state.mergeQueue };
      if (op === "panel-runs") return { at: AT, runs: state.runs, runsTotal: state.runs.length, runsMore: 0, runsCursor: null, queued: [] };
      throw new Error(`unexpected read ${op}`);
    },
    checkRepo: async (repo: string) => {
      if (repo !== REPO) throw new Error(`${repo} is not one of the configured repositories.`);
      return repo;
    },
    login: async () => "alice",
    nudge: () => {},
    now: () => state.clock,
    setTimer: (fn: () => void, ms: number) => (ms === HEARTBEAT_MS ? 0 : (timers.push(fn), timers.length)),
    clearTimer: () => {},
    line: { forgetRepo: () => {} },
    prs: async () => {
      prsCalls++;
      const { prs, prsError, hold } = state;
      if (hold) await hold;
      if (prsError) throw new Error(prsError);
      return prs;
    },
    records: () => ({ bindings: new Map(), reviews: new Map() }),
    language: () => null,
    ...over,
  } as unknown as ApmDeps;
  return { deps, state, timers, prsCalls: () => prsCalls };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

async function subscribe(f: ReturnType<typeof fakes>) {
  const apm = createApm(f.deps);
  const pushed: ForYouFeed[] = [];
  const ctl = new AbortController();
  // Heartbeats are covered in test/board-heartbeat.test.ts: here only the model events count.
  await apm.watchForYou(REPO, (e) => void (isHeartbeat(e) || pushed.push(e)), ctl.signal);
  return { apm, pushed, ctl };
}

test("sidebar reports a failed first PR read even when the sidebar panel succeeds", async () => {
  const f = fakes();
  f.state.prsError = "gh: HTTP 502";
  const read = f.deps.read;
  const apm = createApm({
    ...f.deps,
    read: (checkout, op, args) => op === "panel-sidebar"
      ? Promise.resolve({
        at: AT, stale: false, paused: false, supervisorMode: "idle", supervisorOnline: false,
        decisions: 0, supervisorDecisions: 0, toApprove: 0, runs: 1, day: { opened: [], merged: [] },
      })
      : read(checkout, op, args),
  });
  const ctl = new AbortController();
  const events: unknown[] = [];
  await apm.watchSidebar([REPO], 0, (e) => void events.push(e), ctl.signal);
  const first = sidebarSummarySchema.parse(events[0]);
  assert.equal(first.running, 1);
  assert.deepEqual(first.errors, [{ repo: REPO, message: "gh: HTTP 502" }]);
  assert.equal(first.engine.error, 1);
  f.state.prsError = null;
  apm.prsChanged(REPO);
  await settle();
  const recovered = sidebarSummarySchema.parse(events.at(-1));
  assert.deepEqual(recovered.errors, []);
  assert.equal(recovered.needsYou, 1);
  ctl.abort();
});

test("sidebar shares the For you PR list, including changes, and releases its listener", async () => {
  const f = fakes();
  const { apm, pushed, ctl } = await subscribe(f);
  const sidebar = new AbortController();
  const events: unknown[] = [];
  await apm.watchSidebar([REPO], 0, (e) => void (isHeartbeat(e) || events.push(e)), sidebar.signal);
  const model = pushed[0].forYou;
  const first = sidebarSummarySchema.parse(events[0]);
  assert.equal(first.needsYou, model.needsYou.total);
  assert.equal(first.inFlight, model.inFlight.length);
  assert.equal(f.prsCalls(), 1);
  f.state.clock += PR_LIST_MS;
  apm.changed(REPO);
  await settle();
  assert.equal(f.prsCalls(), 1);
  f.state.prs = [pr({ checks: "pending" })];
  apm.prsChanged(REPO);
  await settle();
  assert.equal(f.prsCalls(), 2);
  assert.equal(sidebarSummarySchema.parse(events.at(-1)).inFlight, 1);
  ctl.abort();
  sidebar.abort();
  apm.prsChanged(REPO);
  assert.equal(f.prsCalls(), 2);
});

test("for-you server: apm.for-you pushes the model checked by the shared schema (AC-1)", async () => {
  assert.equal(forYouFeed.name, "apm.for-you");
  const f = fakes();
  const { pushed, ctl } = await subscribe(f);
  assert.equal(pushed.length, 1);
  // The pushed event is what the contract's event schema accepts, unchanged.
  assert.deepEqual(forYouFeed.event.parse(pushed[0]), pushed[0]);
  assert.equal(pushed[0].error, null);
  assert.deepEqual(pushed[0].forYou.needsYou.items.map((i) => i.key), ["pr:10"]);
  assert.deepEqual(pushed[0].forYou.needsYou.counts, { question: 0, approval: 0, run: 0, pr: 1, followUp: 0 });
  ctl.abort();
  await assert.rejects(createApm(f.deps).watchForYou("evil/repo", () => {}, new AbortController().signal), /not one of/);
});

test("for-you server: a new decision and changed(repo) push a model with the question item, with no new PR list read (AC-2)", async () => {
  const f = fakes();
  const { apm, pushed, ctl } = await subscribe(f);
  assert.equal(f.prsCalls(), 1);
  f.state.decisions = [ask("d-1")];
  apm.changed(REPO);
  await settle();
  assert.equal(pushed.length, 2);
  const items = pushed[1].forYou.needsYou.items;
  assert.deepEqual(items.map((i) => [i.key, i.category]), [["d:d-1", "question"], ["pr:10", "pr"]]);
  assert.equal(pushed[1].forYou.needsYou.total, 2);
  assert.equal(f.prsCalls(), 1, "the engine change used the kept PR list");
  // An engine change that leaves the model as it was pushes nothing.
  apm.changed(REPO);
  await settle();
  assert.equal(pushed.length, 2);
  ctl.abort();
});

test("for-you server: an approved PR with a live ci-fix run is In flight, then goes to the approved stage when the run ends (AC-3)", async () => {
  const f = fakes();
  // The board placed the PR in Agents revising (live run), so its column no longer says approved; the fact does.
  f.state.prs = [pr({ column: "revise", approved: true })];
  f.state.runs = [run()];
  const { apm, pushed, ctl } = await subscribe(f);
  assert.equal(pushed[0].forYou.needsYou.total, 0);
  assert.deepEqual(pushed[0].forYou.inFlight.map((r) => [r.pr, r.stage]), [[10, "coding"]]);
  f.state.runs = [run({ state: "done" })];
  apm.changed(REPO);
  await settle();
  assert.deepEqual(pushed.at(-1)!.forYou.inFlight.map((r) => [r.pr, r.stage]), [[10, "approved"]]);
  assert.equal(pushed.at(-1)!.forYou.needsYou.total, 0);
  assert.equal(f.prsCalls(), 1, "no new PR list read");
  ctl.abort();
});

test("for-you server: a PendingReview PR with a null verdict and no head-matched queue entry is not in Needs you (#2729)", async () => {
  const f = fakes();
  f.state.prs = [pr({ column: "review", verdict: null, checks: "pass" })];
  // The engine's merge-queue record exists but holds no entry for the head of this PR.
  f.state.mergeQueue = { snapshotAt: null, prs: [], merged: [], holds: [] };
  const { pushed, ctl } = await subscribe(f);
  assert.equal(pushed[0].forYou.needsYou.total, 0);
  assert.deepEqual(pushed[0].forYou.inFlight.map((r) => r.pr), [10]);
  ctl.abort();
});

test("for-you server: a verdicts-off repository with no engine records keeps a green PendingReview PR in Needs you", async () => {
  const f = fakes();
  f.state.prs = [pr({ column: "review", verdict: null, checks: "pass" })];
  const { pushed, ctl } = await subscribe(f);
  assert.deepEqual(pushed[0].forYou.needsYou.items.map((i) => i.key), ["pr:10"]);
  assert.deepEqual(pushed[0].forYou.inFlight, []);
  ctl.abort();
});

test("for-you server: the placement input takes the approval from the PR's fact, not from its column (AC-3)", () => {
  assert.equal(forYouPr(pr({ column: "merge", approved: false })).approved, false);
  assert.equal(forYouPr(pr({ column: "revise", approved: true })).approved, true);
  assert.equal(forYouPr(pr({ manual: true })).managed, false);
  assert.equal(forYouPr(pr({ state: null, issues: [], verdict: null })).managed, false);
  assert.equal(forYouPr(pr()).managed, true);
});

test("for-you server: only the timer and a board change read the PR list again", async () => {
  const f = fakes();
  const { apm, pushed, ctl } = await subscribe(f);
  assert.equal(f.prsCalls(), 1);
  assert.equal(f.timers.length, 1, "one timer, PUSH_MS while no engine host serves the repository");
  // A timer before the kept list is PR_LIST_MS old reads nothing.
  f.state.prs = [pr(), pr({ number: 11, url: `https://github.com/${REPO}/pull/11` })];
  f.state.clock += PUSH_MS;
  f.timers[0]();
  await settle();
  assert.equal(f.prsCalls(), 1);
  // A timer after PR_LIST_MS reads the PR list again: a PR the list now shows comes in.
  f.state.clock += PR_LIST_MS;
  f.timers[1]();
  await settle();
  assert.equal(f.prsCalls(), 2);
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["pr:10", "pr:11"]);
  // A board change reads it again, whatever the case of the repository's name.
  f.state.prs = [pr()];
  apm.prsChanged("ACME/Widgets");
  await settle();
  assert.equal(f.prsCalls(), 3);
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["pr:10"]);
  // An aborted subscription leaves no listener: no more reads and no pushes.
  const count = pushed.length;
  ctl.abort();
  apm.prsChanged(REPO);
  apm.changed(REPO);
  await settle();
  assert.equal(f.prsCalls(), 3);
  assert.equal(pushed.length, count);
});

test("for-you server: a slow PR list read never pushes engine parts older than a push that went out while it ran", async () => {
  const f = fakes();
  const { apm, pushed, ctl } = await subscribe(f);
  // The timer's PR list read is held.
  let release: () => void = () => {};
  f.state.hold = new Promise<void>((r) => { release = r; });
  f.state.clock += PR_LIST_MS;
  f.timers[0]();
  await settle();
  assert.equal(f.prsCalls(), 2);
  // An engine change while the list read is held pushes the new card.
  f.state.decisions = [ask("d-3")];
  apm.changed(REPO);
  await settle();
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["d:d-3", "pr:10"]);
  // The held read ends: the last push still has the card.
  release();
  await settle();
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["d:d-3", "pr:10"]);
  ctl.abort();
});

test("for-you server: a slow PR list read that started first never replaces the list of a read that started later", async () => {
  const f = fakes();
  const { apm, pushed, ctl } = await subscribe(f);
  // The timer's read starts on the old list and is held.
  let release: () => void = () => {};
  f.state.hold = new Promise<void>((r) => { release = r; });
  f.state.clock += PR_LIST_MS;
  f.timers[0]();
  await settle();
  // A board change reads the new list, which answers first.
  f.state.hold = null;
  f.state.prs = [pr(), pr({ number: 11, url: `https://github.com/${REPO}/pull/11` })];
  apm.prsChanged(REPO);
  await settle();
  assert.equal(f.prsCalls(), 3);
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["pr:10", "pr:11"]);
  // The slow read answers with the old list: it is dropped, and an engine change still shows the new list.
  release();
  await settle();
  apm.changed(REPO);
  await settle();
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["pr:10", "pr:11"]);
  ctl.abort();
});

test("for-you server: subscriptions of one repository share the PR list read; a board change reads it once", async () => {
  const f = fakes();
  const { apm, pushed, ctl } = await subscribe(f);
  const second: ForYouFeed[] = [];
  await apm.watchForYou(REPO, (e) => void (isHeartbeat(e) || second.push(e)), ctl.signal);
  assert.equal(f.prsCalls(), 1, "the second subscription uses the kept list");
  assert.equal(second.length, 1);
  // Both timers after PR_LIST_MS: one read, shared.
  f.state.clock += PR_LIST_MS;
  f.state.prs = [pr(), pr({ number: 11, url: `https://github.com/${REPO}/pull/11` })];
  f.timers[0]();
  f.timers[1]();
  await settle();
  assert.equal(f.prsCalls(), 2);
  // One board change: one read for both subscriptions, and both push the new list.
  f.state.prs = [pr({ number: 12, url: `https://github.com/${REPO}/pull/12` })];
  apm.prsChanged(REPO);
  await settle();
  assert.equal(f.prsCalls(), 3);
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["pr:12"]);
  assert.deepEqual(second.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["pr:12"]);
  ctl.abort();
});

test("for-you server: a failing PR list is not read again on an engine change, only on the timer or a board change", async () => {
  const f = fakes();
  f.state.prsError = "gh: not signed in";
  const { apm, pushed, ctl } = await subscribe(f);
  assert.equal(f.prsCalls(), 1);
  assert.equal(pushed[0].error, "gh: not signed in");
  f.state.decisions = [ask("d-4")];
  apm.changed(REPO);
  apm.changed(REPO);
  await settle();
  assert.equal(f.prsCalls(), 1, "no PR list read on an engine change");
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["d:d-4"]);
  assert.equal(pushed.at(-1)!.error, "gh: not signed in");
  f.state.clock += PR_LIST_MS;
  f.timers[0]();
  await settle();
  assert.equal(f.prsCalls(), 2, "the timer reads it again after PR_LIST_MS");
  ctl.abort();
});

test("for-you server: forgetRepo drops the kept PR list and the board-change listener", async () => {
  const f = fakes();
  const { apm, ctl } = await subscribe(f);
  apm.forgetRepo("ACME/WIDGETS");
  apm.prsChanged(REPO);
  await settle();
  assert.equal(f.prsCalls(), 1, "the forgotten subscription is not called on a board change");
  // A new subscription has no kept list, so it reads the PR list.
  const again = await subscribe(f);
  assert.equal(f.prsCalls(), 2);
  ctl.abort();
  again.ctl.abort();
});

test("for-you server: a failed PR list read is the error; the model keeps the engine's cards and the last good list", async () => {
  const f = fakes();
  f.state.prsError = "gh: HTTP 502";
  f.state.decisions = [ask("d-2")];
  const { apm, pushed, ctl } = await subscribe(f);
  assert.equal(pushed[0].error, "gh: HTTP 502");
  assert.deepEqual(pushed[0].forYou.needsYou.items.map((i) => i.key), ["d:d-2"]);
  // The list reads again on a board change; a later failure keeps the last good list.
  f.state.prsError = null;
  apm.prsChanged(REPO);
  await settle();
  assert.equal(pushed.at(-1)!.error, null);
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["d:d-2", "pr:10"]);
  f.state.prsError = "gh: HTTP 502";
  apm.prsChanged(REPO);
  await settle();
  assert.equal(pushed.at(-1)!.error, "gh: HTTP 502");
  assert.deepEqual(pushed.at(-1)!.forYou.needsYou.items.map((i) => i.key), ["d:d-2", "pr:10"]);
  ctl.abort();
});

test("for-you server: forwards autopilot supervisorMode, supervisorInbox, and mine through apm.for-you (#1910)", async () => {
  assert.equal(forYouPr(pr({ mine: true })).mine, true);
  const H = "a".repeat(40);
  const f = fakes({
    read: async (_checkout: string, op: string) => {
      if (op === "panel-inbox") {
        return {
          at: AT,
          decisions: [],
          permissions: [],
          noVerdict: [],
          mergeQueue: null,
          supervisorMode: "autopilot",
          supervisorInbox: {
            byKey: { [`pr:10:${H}`]: { state: "pending", note: null, at: AT } },
            handled: [{
              key: "p:r1:q1",
              kind: "permission",
              category: "approval",
              title: "npm test",
              summary: "Allowed once",
              ref: { issue: 5, pr: null },
              pr: null,
              head: null,
              at: AT,
              supervisorStatus: { state: "handled", note: "safe", at: AT },
            }],
          },
        };
      }
      if (op === "panel-runs") return { at: AT, runs: [], runsTotal: 0, runsMore: 0, runsCursor: null, queued: [] };
      throw new Error(`unexpected read ${op}`);
    },
  });
  f.state.prs = [pr({ number: 10, headSha: H, mine: false }), pr({ number: 11, headSha: H, mine: true })];
  const { pushed, ctl } = await subscribe(f);
  assert.equal(pushed.length, 1);
  assert.deepEqual(forYouFeed.event.parse(pushed[0]), pushed[0]);
  assert.equal(pushed[0].forYou.needsYou.items.find((i) => i.key === "pr:10")?.supervisorStatus?.state, "pending");
  assert.equal(pushed[0].forYou.needsYou.items.find((i) => i.key === "pr:11")?.supervisorStatus?.state, "out-of-scope");
  assert.deepEqual(pushed[0].forYou.needsYou.handled?.map((h) => h.key), ["p:r1:q1"]);
  assert.equal(pushed[0].forYou.needsYou.items.length, 2);
  assert.equal(pushed[0].forYou.needsYou.total, 1, "the pending PR is listed but not counted");
  ctl.abort();
});

test("for-you server: a compact subscription gets the compact model, a plain one the full model, from the same cached reads (AC-3)", async () => {
  const f = fakes();
  f.state.decisions = [ask("d-1")];
  const apm = createApm(f.deps);
  const full: ForYouFeed[] = [];
  const compact: ForYouFeed[] = [];
  const ctl = new AbortController();
  await apm.watchForYou(REPO, (e) => void (isHeartbeat(e) || full.push(e)), ctl.signal);
  await apm.watchForYou(REPO, (e) => void (isHeartbeat(e) || compact.push(e)), ctl.signal, { compact: true });
  assert.equal(full.length, 1);
  assert.equal(compact.length, 1);
  // The full event is what the schema accepts unchanged; the compact one is smaller and parses to the same cards.
  assert.deepEqual(forYouFeed.event.parse(full[0]), full[0]);
  assert.ok(JSON.stringify(compact[0]).length < JSON.stringify(full[0]).length);
  const parsed = forYouFeed.event.parse(compact[0]) as ForYouFeed;
  assert.deepEqual(parsed.forYou.needsYou.items.map((i) => i.key), full[0].forYou.needsYou.items.map((i) => i.key));
  assert.deepEqual(parsed.forYou.needsYou.counts, full[0].forYou.needsYou.counts);
  assert.equal("code" in compact[0].forYou.needsYou.items.find((i) => i.kind === "pr")!, false);
  assert.equal("code" in full[0].forYou.needsYou.items.find((i) => i.kind === "pr")!, true);
  ctl.abort();
});
