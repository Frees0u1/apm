// A PR outside APM that a maintainer handed back (PendingReview) but that conflicts or has red checks: a hold that
// needs the maintainer, one ask card per head and cause, status and watch (workflow/spec/merge.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { askStep, dismissAsks } from "../workflow/lib/engine/asks.mjs";
import { decide, openDecisions, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { readDrops } from "../workflow/lib/engine/drop.mjs";
import { mergeQueue } from "../workflow/lib/engine/merge-queue.mjs";
import { outsideBlock, outsideBlockedStep } from "../workflow/lib/engine/outside-blocked.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { computeWatch } from "../workflow/lib/engine/watch.mjs";
import { scan, summarize } from "../workflow/lib/status.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/repo" };
const NOW = Date.parse("2026-12-06T10:05:00Z");
const H = "a".repeat(40);
const H2 = "b".repeat(40);
const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
const green = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];
const pr = (extra = {}) => ({
  number: 839, title: "Provider balancer", isDraft: false, isCrossRepository: false, author: { login: "alice" }, headRefName: "feat/provider-balancer-838",
  headRefOid: H, baseRefName: "main", headAt: "2026-12-06T09:00:00Z", headSeenAt: "2026-12-06T09:01:00Z", labels: [{ name: "PendingReview" }],
  closes: [], comments: [], reviewItems: [], statusCheckRollup: green, mergeable: "MERGEABLE", complete: true, ...extra,
});
const snapOf = (prs, issues = []) => ({ at: "2026-12-06T10:05:00Z", defaultBranch: "main", issues, prs });

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-outside-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const comments = [];
  const mergeGh = { issueItems: () => [], json: () => ({ state: "open", labels: [] }), comment: (n, body) => comments.push([n, body]), setState: () => {} };
  return { dir, comments, engine: { dir, state: filesState(dir), config, now: () => NOW, mergeGh, store: null, repo: "acme/widgets" } };
}
const cards = (engine) => openDecisions(engine.state).filter((d) => d.context?.role === "outside-pr");

test("outsideBlock: conflict wins over red checks; drafts, Manual, agent branches and unreviewed PRs are skipped; the closed issue counts", () => {
  const s = (p, issues = []) => outsideBlock(p, snapOf([p], issues), config);
  assert.equal(s(pr({ mergeable: "CONFLICTING", statusCheckRollup: red })), "conflict");
  assert.equal(s(pr({ statusCheckRollup: red })), "ci-red");
  assert.equal(s(pr()), null);
  assert.equal(s(pr({ mergeable: "CONFLICTING", isDraft: true })), null);
  assert.equal(s(pr({ mergeable: "CONFLICTING", labels: [{ name: "PendingReview" }, { name: "Manual" }] })), null);
  assert.equal(s(pr({ mergeable: "CONFLICTING", headRefName: "agent/issue-12" })), null);
  assert.equal(s(pr({ mergeable: "CONFLICTING", labels: [] })), null);
  const linked = pr({ mergeable: "CONFLICTING", labels: [], closes: [518] });
  assert.equal(s(linked, [{ number: 518, labels: [{ name: "PendingReview" }] }]), "conflict", "PendingReview on the closed issue");
  assert.equal(s(linked, [{ number: 518, labels: [{ name: "PendingReview" }, { name: "Manual" }] }]), null);
});

test("outside PR card: one per head and cause, no second after ack, dismissed when the block clears or the head moves", async (t) => {
  const { engine, comments } = setup(t);
  const blocked = pr({ mergeable: "CONFLICTING" });
  const [id] = outsideBlockedStep(engine, snapOf([blocked]), NOW);
  assert.ok(id);
  assert.deepEqual(outsideBlockedStep(engine, snapOf([blocked]), NOW), [], "no second card for the same head and cause");
  const [d] = cards(engine);
  assert.equal(d.key, `ask:outside:pr-839@${H.slice(0, 12)}:conflict`);
  assert.equal(d.target, "pr-839");
  assert.equal(d.maintainerOnly, true);
  assert.deepEqual(d.options.map((o) => o.id), ["ack", "drop"]);
  // ack: a comment on the PR, applied, nothing woken, and the card is not reopened for this head and cause.
  decide(engine.state, d.id, "ack", { by: "alice", now: NOW });
  assert.deepEqual(await askStep(engine, snapOf([blocked])), []);
  assert.equal(readDecision(engine.state, d.id).status, "applied");
  assert.equal(comments[0][0], 839);
  assert.match(comments[0][1], /Maintainer decision/);
  assert.deepEqual(outsideBlockedStep(engine, snapOf([blocked]), NOW), []);
  // The same head with another cause (the conflict clears, checks are red) is a new card.
  const ciRed = pr({ statusCheckRollup: red });
  assert.equal(outsideBlockedStep(engine, snapOf([ciRed]), NOW).length, 1);
  // The block clears: the card is dismissed.
  assert.deepEqual(outsideBlockedStep(engine, snapOf([pr()]), NOW), []);
  assert.deepEqual(cards(engine), []);
  // A head that moves dismisses a card (dismissAsks).
  outsideBlockedStep(engine, snapOf([pr({ headRefOid: H2, mergeable: "CONFLICTING" })]), NOW);
  assert.equal(cards(engine).length, 1);
  dismissAsks(engine, snapOf([pr({ headRefOid: H, mergeable: "CONFLICTING" })]), NOW);
  assert.deepEqual(cards(engine), []);
});

test("outside PR card: drop closes only the PR, never the linked issue; another open ask on the PR is not superseded", async (t) => {
  const { engine } = setup(t);
  const p = pr({ mergeable: "CONFLICTING", labels: [], closes: [518] });
  const snap = snapOf([p], [{ number: 518, labels: [{ name: "PendingReview" }] }]);
  outsideBlockedStep(engine, snap, NOW);
  const [d] = cards(engine);
  assert.equal(d.ref.issue, 518);
  decide(engine.state, d.id, "drop", { by: "alice", now: NOW });
  await askStep(engine, snap);
  assert.deepEqual(readDrops(engine.state).map((x) => [x.issue, x.pr]), [[null, 839]]);
  // A refused-merge card on the PR stays alone.
  const other = setup(t);
  requestDecision(other.engine.state, { kind: "ask", key: "ask:merge:pr-839@x", target: "pr-839", ref: { issue: null, pr: 839 }, question: "refused?", options: [{ id: "retry", label: "r", effect: "e" }, { id: "drop", label: "d", effect: "e" }], context: { role: "merge", head: H } }, NOW);
  assert.deepEqual(outsideBlockedStep(other.engine, snapOf([pr({ mergeable: "CONFLICTING" })]), NOW), []);
  assert.equal(openDecisions(other.engine.state).length, 1);
});

test("merge queue: a blocked outside PR is a needs-you hold that says nobody syncs or fixes it and links its card", (t) => {
  const { engine } = setup(t);
  const hold = (p, issues) => {
    const q = mergeQueue(engine, snapOf([p], issues), { now: NOW });
    return [...q.prs, ...q.holds].find((e) => e.pr === 839);
  };
  const conflict = pr({ mergeable: "CONFLICTING" });
  outsideBlockedStep(engine, snapOf([conflict]), NOW);
  const c = hold(conflict);
  assert.deepEqual([c.code ?? "conflicting", c.needsYou, c.outside], ["conflicting", true, true]);
  assert.equal(c.why, "conflicts with the default branch: outside APM, so nobody syncs it");
  assert.equal(c.clears, "you merge the default branch in and push, or close the PR");
  assert.equal(c.decision, cards(engine)[0].id);
  const r = hold(pr({ statusCheckRollup: red }));
  assert.equal(r.needsYou, true);
  assert.match(r.why, /^checks failed on head a{12}: outside APM, so nobody fixes them$/);
  assert.match(r.clears, /you fix the failing checks/);
  // PendingReview only on the issue the PR closes: still listed.
  const viaIssue = hold(pr({ labels: [], closes: [518], mergeable: "CONFLICTING" }), [{ number: 518, labels: [{ name: "PendingReview" }] }]);
  assert.equal(viaIssue.needsYou, true);
});

test("status: an outside PR's needs-you hold stays under Your review while the placement says revise", () => {
  const sum = summarize(
    { prs: [{ number: 839, issue: null, title: "x", isDraft: false, working: false, headSha: H, verdict: null, ci: "green", conflicting: true, approved: false, signal: null }], blocked: [], ready: [], waiting: [], open: new Set(), unanswered: [] },
    { queue: { prs: [], holds: [{ pr: 839, head: H, stage: "waiting", code: "conflicting", why: "w", needsYou: true, outside: true }] }, decisions: [{ id: "d-1", kind: "ask", ref: { issue: null, pr: 839 }, question: "q", context: { role: "outside-pr" }, maintainerOnly: true }] },
  );
  assert.deepEqual(sum.awaitingReview.map((x) => x.number), [839]);
  assert.deepEqual(sum.decisions.map((d) => d.id), ["d-1"]);
});

test("watch: an outside PR in PendingReview that conflicts is a conflict fact; a conflicting agent PR is not", (t) => {
  const { engine } = setup(t);
  const facts = (p) => computeWatch(engine, snapOf([p]), NOW).filter((f) => f.kind === "conflict");
  const [f] = facts(pr({ mergeable: "CONFLICTING" }));
  assert.equal(f.pr, 839);
  assert.equal(f.key, `conflict:839:${H}`);
  assert.deepEqual(facts(pr({ mergeable: "CONFLICTING", headRefName: "agent/issue-12" })), []);
  assert.deepEqual(facts(pr()), []);
});

test("outside PR card: a dismissed card is asked again when the block returns on the same head", (t) => {
  const { engine } = setup(t);
  const blocked = pr({ mergeable: "CONFLICTING" });
  assert.equal(outsideBlockedStep(engine, snapOf([blocked]), NOW).length, 1);
  assert.deepEqual(outsideBlockedStep(engine, snapOf([pr({ mergeable: "UNKNOWN" })]), NOW), []);
  assert.deepEqual(cards(engine), []);
  assert.equal(outsideBlockedStep(engine, snapOf([blocked]), NOW).length, 1, "conflicting again at the same head");
});

test("merge queue: an approved outside PR that closes an open issue, with no verdict and red checks, holds on the checks", (t) => {
  const { engine } = setup(t);
  const p = pr({ labels: [], closes: [518], statusCheckRollup: red, reviewItems: [{ login: "alice", approved: true, changes: false, commit: H, at: "2026-12-06T10:00:00Z", body: "", bot: false }] });
  const snap = snapOf([p], [{ number: 518, labels: [{ name: "PendingReview" }] }]);
  outsideBlockedStep(engine, snap, NOW);
  const q = mergeQueue(engine, snap, { now: NOW });
  const e = [...q.prs, ...q.holds].find((x) => x.pr === 839);
  assert.equal(e.needsYou, true);
  assert.match(e.why, /outside APM, so nobody fixes them/);
  assert.equal(e.decision, cards(engine)[0].id);
});

test("status scan: an outside PR in PendingReview that conflicts reaches Your review without any signal", () => {
  const raw = { number: 839, title: "x", isDraft: false, isCrossRepository: false, reviewDecision: "", author: { login: "bob" }, headRefOid: H, headRefName: "feat/x", baseRefName: "main", labels: [{ name: "PendingReview" }], statusCheckRollup: green, mergeable: "CONFLICTING" };
  const gh = { openIssues: () => [], openPrs: () => [raw], prItems: () => [], headAt: () => null, defaultBranch: () => "main", issueItems: () => [] };
  const s = scan(config, gh);
  assert.deepEqual(s.prs.map((p) => p.number), [839]);
  const sum = summarize(s, { queue: { prs: [], holds: [{ pr: 839, head: H, stage: "waiting", code: "conflicting", why: "w", needsYou: true, outside: true }] } });
  assert.deepEqual(sum.awaitingReview.map((x) => x.number), [839]);
  const plain = scan(config, { ...gh, openPrs: () => [{ ...raw, labels: [] }] });
  assert.deepEqual(plain.prs, [], "not handed back: left out as before");
});

const failReport = (head, run = "run-1", at = "2026-12-06T09:30:00Z", summary = "tests missing") => ({
  body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: null, pr: 839, status: "fail", next: "implementer", needs: null, summary, head, run })}\n\`\`\``,
  at, login: "alice", bot: false,
});
const failed = (extra = {}) => pr({ comments: [failReport(H)], ...extra });

test("outsideBlock: a verifier fail on the current head is the third cause, after conflict and red checks", () => {
  const s = (p, issues = []) => outsideBlock(p, snapOf([p], issues), config);
  assert.equal(s(failed()), "verifier-fail");
  assert.equal(s(failed({ mergeable: "CONFLICTING" })), "conflict");
  assert.equal(s(failed({ statusCheckRollup: red })), "ci-red");
  assert.equal(s(failed({ comments: [failReport(H2)] })), null, "a fail on another head does not count");
  assert.equal(s(failed({ comments: [failReport(H), { ...failReport(H, "run-2", "2026-12-06T09:40:00Z"), body: failReport(H).body.replace('"fail"', '"pass"').replace('"implementer"', '"maintainer"') }] })), null, "a newer pass wins");
  assert.equal(s(failed({ labels: [] })), null, "not handed back");
  assert.equal(s(failed({ labels: [{ name: "PendingReview" }, { name: "Manual" }] })), null);
  assert.equal(s(failed({ headRefName: "agent/issue-12" })), null, "a PR that APM binds keeps its implementer path");
  assert.equal(s(failed({ comments: [{ ...failReport(H), login: "mallory" }] })), null, "an untrusted report does not count");
});

test("outside PR verifier-fail card: one per head, names issue, run, summary and branches; no second card after restart or ack", async (t) => {
  const { engine, dir } = setup(t);
  const p = failed({ labels: [], closes: [518] });
  const snap = snapOf([p], [{ number: 518, labels: [{ name: "PendingReview" }] }]);
  assert.equal(outsideBlockedStep(engine, snap, NOW).length, 1);
  assert.deepEqual(outsideBlockedStep(engine, snap, NOW), [], "repeated tick");
  const restarted = { ...engine, state: filesState(dir) };
  assert.deepEqual(outsideBlockedStep(restarted, snap, NOW), [], "restart");
  const [d] = cards(engine);
  assert.equal(d.key, `ask:outside:pr-839@${H.slice(0, 12)}:verifier-fail`);
  assert.equal(d.maintainerOnly, true);
  assert.equal(d.context.cause, "verifier-fail");
  assert.equal(d.context.run, "run-1");
  assert.equal(d.ref.issue, 518);
  for (const part of ["#518", "run-1", "tests missing", "feat/provider-balancer-838", "base main", H.slice(0, 7)]) assert.ok(d.question.includes(part), part);
  decide(engine.state, d.id, "ack", { by: "alice", now: NOW });
  await askStep(engine, snap);
  assert.deepEqual(outsideBlockedStep(engine, snap, NOW), [], "answered: not asked again for this head");
  // A new head dismisses the card (the old verdict does not count for it).
  assert.deepEqual(outsideBlockedStep(engine, snapOf([failed({ headRefOid: H2, comments: [failReport(H)] })]), NOW), []);
});

test("outside PR verifier-fail card: dismissed when the head moves or the PR is held; skipped while another ask is open", (t) => {
  const { engine } = setup(t);
  assert.equal(outsideBlockedStep(engine, snapOf([failed()]), NOW).length, 1);
  assert.deepEqual(outsideBlockedStep(engine, snapOf([failed({ headRefOid: H2 })]), NOW), []);
  assert.deepEqual(cards(engine), [], "new head: card dismissed");
  assert.equal(outsideBlockedStep(engine, snapOf([failed()]), NOW).length, 1);
  assert.deepEqual(outsideBlockedStep(engine, snapOf([failed({ labels: [{ name: "PendingReview" }, { name: "Manual" }] })]), NOW), []);
  assert.deepEqual(cards(engine), [], "Manual: card dismissed");
  assert.equal(outsideBlockedStep(engine, snapOf([failed()]), NOW).length, 1);
  assert.deepEqual(outsideBlockedStep(engine, snapOf([]), NOW), []);
  assert.deepEqual(cards(engine), [], "the PR is gone: card dismissed");
  // A runtime hold on the PR silences it, and lifting the hold brings the card back.
  assert.equal(outsideBlockedStep(engine, snapOf([failed()]), NOW).length, 1);
  engine.store = { runtime: () => [{ kind: "hold", pr: 839, issue: null, reason: "later", by: "alice" }] };
  assert.deepEqual(outsideBlockedStep(engine, snapOf([failed()]), NOW), []);
  assert.deepEqual(cards(engine), [], "runtime hold: card dismissed");
  engine.store = { runtime: () => [] };
  assert.equal(outsideBlockedStep(engine, snapOf([failed()]), NOW).length, 1, "hold lifted");
  const other = setup(t);
  requestDecision(other.engine.state, { kind: "ask", key: "ask:merge:pr-839@x", target: "pr-839", ref: { issue: null, pr: 839 }, question: "refused?", options: [{ id: "retry", label: "r", effect: "e" }, { id: "drop", label: "d", effect: "e" }], context: { role: "merge", head: H } }, NOW);
  assert.deepEqual(outsideBlockedStep(other.engine, snapOf([failed()]), NOW), []);
});

test("merge queue: a verifier fail on an outside PR needs you; a PR that APM binds keeps the implementer hold", (t) => {
  const { engine } = setup(t);
  const entry = (p) => {
    const q = mergeQueue(engine, snapOf([p]), { now: NOW });
    return [...q.prs, ...q.holds].find((e) => e.pr === p.number);
  };
  outsideBlockedStep(engine, snapOf([failed()]), NOW);
  const e = entry(failed());
  assert.deepEqual([e.code, e.needsYou, e.outside], ["verifier-fail", true, true]);
  assert.equal(e.why, `the verifier failed head ${H.slice(0, 12)}: outside APM, so nobody fixes it`);
  assert.equal(e.clears, "you fix the branch and push, or close the PR");
  assert.equal(e.decision, cards(engine)[0].id);
  const bound = entry(failed({ number: 30, headRefName: "agent/issue-12" }));
  assert.deepEqual([bound.code, bound.needsYou, bound.clears], ["verifier-fail", false, "the implementer pushes a fix"]);
});

test("outside PR verifier-fail card: stays open while the snapshot's comments are partial and none judges the head; no card opens from them", (t) => {
  const { engine } = setup(t);
  assert.equal(outsideBlockedStep(engine, snapOf([failed()]), NOW).length, 1);
  const cut = failed({ complete: false, comments: [] });
  assert.deepEqual(outsideBlockedStep(engine, snapOf([cut]), NOW), []);
  assert.equal(cards(engine).length, 1, "the cut hides the fail: the card stays");
  // A cut that shows a newer verdict for the head (here a pass) clears the card.
  const pass = { ...failReport(H, "run-2", "2026-12-06T09:40:00Z"), body: failReport(H).body.replace('"fail"', '"pass"').replace('"implementer"', '"maintainer"') };
  assert.deepEqual(outsideBlockedStep(engine, snapOf([failed({ complete: false, comments: [pass] })]), NOW), []);
  assert.deepEqual(cards(engine), []);
  // Partial comments alone never open a card.
  assert.deepEqual(outsideBlockedStep(setup(t).engine, snapOf([cut]), NOW), []);
});

test("merge queue: an unapproved outside PR with a verifier fail and a conflict or red checks holds on the first cause its card names", (t) => {
  const { engine } = setup(t);
  const entry = (p) => {
    const q = mergeQueue(engine, snapOf([p]), { now: NOW });
    return [...q.prs, ...q.holds].find((e) => e.pr === p.number);
  };
  const c = entry(failed({ mergeable: "CONFLICTING" }));
  assert.deepEqual([c.code, c.needsYou], ["conflicting", true]);
  const r = entry(failed({ statusCheckRollup: red }));
  assert.deepEqual([r.code, r.needsYou], ["checks-red", true]);
  assert.equal(entry(failed()).code, "verifier-fail");
  // A PR that APM binds keeps the verifier-fail hold.
  assert.equal(entry(failed({ number: 30, headRefName: "agent/issue-12", mergeable: "CONFLICTING" })).code, "verifier-fail");
});
