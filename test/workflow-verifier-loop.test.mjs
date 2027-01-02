// The verifier fail loop: past verifier.failsTolerated fails in a row on one PR the engine opens a card, not a revise turn.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { askStep } from "../workflow/lib/engine/asks.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { mergeGate, OVERRIDDEN_VERDICT, WAIVED_VERDICT } from "../workflow/lib/engine/merge.mjs";
import { listRuns, newRun, createRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { conflictEvents, route } from "../workflow/lib/engine/tick.mjs";
import { failStreak, isVerifierLoopCard, loopCardOpen, verifierOverrideOf } from "../workflow/lib/engine/verifier-loop.mjs";
import { readWorks } from "../workflow/lib/engine/work.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, maintainers: ["alice"] };
const T0 = Date.parse("2026-12-06T10:00:00Z");
const sha = (c) => c.repeat(40);

function setup(t, cfg = config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-vloop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const comments = [];
  const engine = {
    dir, state: filesState(dir), config: cfg, repo: "acme/widgets", now: () => clock,
    mergeGh: { issueItems: () => comments, comment: (_n, body) => comments.push({ body, at: new Date(clock).toISOString() }), json: () => null, setState: () => {} },
  };
  const advance = (ms = 60_000) => (clock += ms);
  // A verifier run that reported `status` on head `h`.
  const verify = (n, status, h, extra = {}) => {
    const at = new Date(advance()).toISOString();
    const run = newRun({ run: `v${n}`, role: "verifier", issue: 11, pr: 50 }, clock);
    createRun(engine.state, {
      ...run, state: "published", times: { ...run.times, reported: at },
      result: { v: 1, role: "verifier", issue: 11, pr: 50, status, next: status === "pass" ? "maintainer" : "implementer", head: h, run: run.run, summary: `${status} ${n}`, needs: null, ...extra },
      delivery: { text: `Blocking: item ${n}\n\n\`\`\`apm-report\n{}\n\`\`\`` },
    }, clock);
    return run.run;
  };
  const routeAll = () => route(engine, listRuns(engine.state), null);
  const cards = () => decisions.openDecisions(engine.state).filter(isVerifierLoopCard);
  return { engine, verify, routeAll, cards, comments, advance, state: engine.state };
}

const revisesFor = (jobs) => jobs.filter((j) => j.role === "implementer" && j.phase === "revise");

test("verifier loop: the third fail in a row on three heads opens one card and queues no revise (AC-1)", (t) => {
  const s = setup(t);
  s.verify(1, "fail", sha("1"));
  assert.equal(revisesFor(s.routeAll().jobs).length, 1, "the first fail revises");
  s.verify(2, "fail", sha("2"));
  assert.equal(revisesFor(s.routeAll().jobs).length, 1, "the second fail revises");
  assert.equal(s.cards().length, 0);
  s.verify(3, "fail", sha("3"));
  const out = s.routeAll();
  assert.equal(revisesFor(out.jobs).length, 0, "no revise turn");
  assert.deepEqual(out.routed.map((r) => r.next), ["decision"]);
  const [d] = s.cards();
  assert.equal(d.target, "pr-50");
  assert.deepEqual(d.options.map((o) => o.id), ["rework", "approve", "hold"]);
  assert.equal(d.options.find((o) => o.id === "approve").maintainerOnly, true);
  assert.equal(d.maintainerOnly, undefined, "the supervisor may answer rework and hold");
});

test("verifier loop: verifier.failsTolerated sets the threshold, 0 opens the card on the first fail", (t) => {
  const s = setup(t, { ...config, verifier: { ...config.verifier, failsTolerated: 0 } });
  s.verify(1, "fail", sha("1"));
  assert.equal(revisesFor(s.routeAll().jobs).length, 0);
  assert.equal(s.cards().length, 1);
});

test("verifier loop: a pass resets the count and a second fail on one head counts once (AC-2)", (t) => {
  const runs = (t2) => listRuns(t2.state);
  const s = setup(t);
  s.verify(1, "fail", sha("1"));
  s.verify(2, "fail", sha("1"), { summary: "again" });
  s.verify(3, "fail", sha("2"));
  assert.equal(failStreak(runs(s), 50).length, 2, "two heads");
  s.verify(4, "pass", sha("3"));
  assert.equal(failStreak(runs(s), 50).length, 0, "a pass ends the count");
  s.verify(5, "fail", sha("4"));
  s.verify(6, "fail", sha("5"));
  assert.equal(failStreak(runs(s), 50).length, 2);
  assert.equal(failStreak(runs(s), 51).length, 0, "another PR");
  assert.equal(s.cards().length, 0);
});

test("verifier loop: the card names each failed head with its summary and quotes the newest report (AC-3)", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  const [d] = s.cards();
  for (const n of [1, 2, 3]) assert.match(d.question, new RegExp(`head ${String(n).repeat(12)} \\(run v${n}\\): fail ${n}`));
  assert.match(d.question, /Blocking: item 3/);
  assert.doesNotMatch(d.question, /apm-report/);
  for (const o of d.options) assert.ok(o.effect.length > 20, `${o.id} has a plain effect`);
});

test("verifier loop: Rework sends the held revise and starts the count again (AC-4)", async (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  const [d] = s.cards();
  s.advance();
  decisions.decide(s.state, d.id, "rework", { by: "alice", maintainers: ["alice"], now: s.engine.now() });
  await askStep(s.engine, null);
  assert.equal(decisions.readDecision(s.state, d.id).status, "applied");
  assert.equal(s.comments.filter((c) => /Maintainer decision/.test(c.body)).length, 1);
  const [held] = impl.readBinding(s.state, 11).inbox;
  assert.match(held.text, /The verifier failed head 333333333333/, "a missing binding is created, as the revise of a fail did before the card");
  s.verify(4, "fail", sha("4"));
  assert.equal(revisesFor(s.routeAll().jobs).length, 1, "the next fail revises again");
  s.verify(5, "fail", sha("5"));
  assert.equal(revisesFor(s.routeAll().jobs).length, 1);
  s.verify(6, "fail", sha("6"));
  assert.equal(revisesFor(s.routeAll().jobs).length, 0, "the third fail after Rework opens a card");
  assert.equal(s.cards().length, 1);
});

test("verifier loop: a verifier pass on the card's head closes the card, so Rework cannot revise a passed head", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  assert.equal(s.cards().length, 1);
  s.verify(4, "pass", sha("2"));
  s.routeAll();
  assert.equal(s.cards().length, 1, "a pass on another head leaves it");
  s.verify(5, "pass", sha("3"));
  s.routeAll();
  assert.equal(s.cards().length, 0);
});

test("verifier loop: the implementer's turns and conflict syncs wait while the card is open", (t) => {
  const s = setup(t);
  impl.bindAgent(s.state, 11, { agentId: "a1", provider: "claude", model: "m" }, T0);
  assert.equal(loopCardOpen(s.state, 11), false);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  assert.equal(loopCardOpen(s.state, 11), true);
  assert.equal(loopCardOpen(s.state, 12), false);
  const snap = { at: new Date(s.engine.now()).toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 50, headRefOid: sha("3"), headRefName: "agent/issue-11", mergeable: "CONFLICTING", isDraft: false, labels: [] }] };
  assert.deepEqual(conflictEvents(s.engine, snap), [], "no sync-main while the card waits");
  const [d] = s.cards();
  decisions.decide(s.state, d.id, "hold", { by: "alice", maintainers: ["alice"], now: s.engine.now() });
  assert.equal(loopCardOpen(s.state, 11), false, "an answered card holds nothing");
});

test("verifier loop: Rework posts the held event to the bound implementer", async (t) => {
  const s = setup(t);
  impl.bindAgent(s.state, 11, { agentId: "a1", provider: "claude", model: "m" }, T0);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  const [d] = s.cards();
  decisions.decide(s.state, d.id, "rework", { by: "alice", maintainers: ["alice"], now: s.engine.now() });
  await askStep(s.engine, null);
  const inbox = impl.readBinding(s.state, 11).inbox;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, "revise");
  assert.match(inbox[0].text, /The verifier failed head 333333333333/);
});

test("verifier loop: Approve anyway is the maintainer's; an agent answer is refused (AC-5)", async (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  const [d] = s.cards();
  assert.throws(() => decisions.decide(s.state, d.id, "approve", { by: "supervisor", fromAgent: true, now: s.engine.now() }), /maintainer/);
  // An answer that got past decide() from a non-maintainer is reopened by the engine, with no side effect.
  decisions.decide(s.state, d.id, "approve", { by: "mallory", now: s.engine.now() });
  await askStep(s.engine, null);
  assert.equal(decisions.readDecision(s.state, d.id).status, "open");
  assert.equal(s.comments.length, 0);
  assert.equal(verifierOverrideOf(s.state, 50, sha("3")), null);
  decisions.decide(s.state, d.id, "approve", { by: "alice", maintainers: ["alice"], now: s.engine.now() });
  await askStep(s.engine, null);
  assert.match(s.comments[0].body, /The verifier failed head 333333333333 and the maintainer overrode it/);
  assert.ok(s.state.events.since(0, ["verifier.override"]).some((e) => e.pr === 50 && e.head === sha("3") && e.by === "alice"));
  assert.equal(verifierOverrideOf(s.state, 50, sha("3")).by, "alice");
  assert.equal(verifierOverrideOf(s.state, 50, sha("4")), null, "only that head");
});

test("verifier loop: the supervisor's Rework is carried out, not reopened", async (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  const [d] = s.cards();
  decisions.decide(s.state, d.id, "rework", { by: "supervisor", fromAgent: true, now: s.engine.now() });
  await askStep(s.engine, null);
  assert.equal(decisions.readDecision(s.state, d.id).status, "applied");
});

test("verifier loop: Hold pauses the issue and starts no worker (AC-7)", async (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.verify(n, "fail", sha(String(n)));
  s.routeAll();
  const [d] = s.cards();
  decisions.decide(s.state, d.id, "hold", { by: "alice", maintainers: ["alice"], now: s.engine.now() });
  const jobs = await askStep(s.engine, null);
  assert.deepEqual(jobs, []);
  assert.equal(decisions.readDecision(s.state, d.id).status, "applied");
  assert.ok(readWorks(s.engine.dir).some((w) => w.issue === 11 && w.action === "pause"), "the same pause request as the block option");
});

const pr = (extra = {}) => ({
  number: 50, headRefOid: sha("3"), headRefName: "agent/issue-11", baseRefName: "main", isDraft: false, author: { login: "bot" },
  labels: [], comments: [], reviewItems: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], headSeenAt: "2026-12-06T09:00:00Z", ...extra,
});
const failReport = (head) => ({
  at: "2026-12-06T09:30:00Z", login: "alice", bot: false,
  body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: 11, pr: 50, status: "fail", next: "implementer", needs: null, summary: "x", head })}\n\`\`\``,
});

test("verifier loop: after Approve anyway the gate passes that head only, and a sync carries it over (AC-6)", () => {
  const override = { head: sha("3"), by: "alice", at: "2026-12-06T11:00:00Z" };
  const items = [failReport(sha("3"))];
  const cfg = { ...config, apiBase: undefined };
  const held = mergeGate(pr({ comments: items }), { config: cfg, items });
  assert.equal(held.code, "no-approval");
  const ok = mergeGate(pr({ comments: items }), { config: cfg, items, override });
  assert.equal(ok.ok, true, ok.why);
  assert.equal(ok.verdict, OVERRIDDEN_VERDICT);
  assert.equal(ok.approval.by, "alice");
  // Another head: the override does not apply (the maintainer's word was about head 3).
  const moved = mergeGate(pr({ headRefOid: sha("4"), comments: [failReport(sha("4"))] }), { config: cfg, items: [failReport(sha("4"))], override });
  assert.equal(moved.ok, false);
  // The engine's sync: the new head has no report; the record carries the approval and the overridden verdict.
  const sync = { approval: { by: "alice", sha: sha("3"), at: override.at }, verdict: ok.verdict, syncedHead: sha("5"), from: sha("3") };
  const synced = mergeGate(pr({ headRefOid: sha("5") }), { config: cfg, items: [], sync });
  assert.equal(synced.ok, true, synced.why);
  assert.equal(synced.verdict, OVERRIDDEN_VERDICT);
  assert.notEqual(synced.verdict, WAIVED_VERDICT);
});

test("verifierFailJob lists the Blocking item IDs, and a legacy run record keeps the old text", async (t) => {
  const { verifierFailJob } = await import("../workflow/lib/engine/verifier-loop.mjs");
  const s = setup(t);
  const id = s.verify(1, "fail", sha("1"));
  const run = listRuns(s.engine.state).find((r) => r.run === id);
  const legacy = verifierFailJob(s.engine, run, run.result);
  assert.doesNotMatch(legacy.text, /Blocking item IDs/);
  const withIds = { ...run, findingOutcomes: [{ id: `${id}:b1`, status: "open" }, { id: `${id}:b2`, status: "open" }] };
  assert.match(verifierFailJob(s.engine, withIds, run.result).text, new RegExp(`Blocking item IDs, in the order of the report: ${id}:b1, ${id}:b2\\.`));
  assert.doesNotMatch(verifierFailJob(s.engine, { ...run, findingOutcomes: [] }, run.result).text, /Blocking item IDs/);
});
