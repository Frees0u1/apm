// Result delivery and the publisher (docs/architecture-v2/03 section 3.4): last message, outbox, re-ask, no_report;
// publishing with an injected gh layer (idempotent, verdict label, archive); the verifier timeout and the PendingReview
// rule. Acceptance scenarios A3 and A5 (docs/architecture-v2/05).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { cliEngine } from "../workflow/lib/engine/cli.mjs";
import { outboxReport, pendingReviewJobs, reask, reportContract, verifierTimeouts } from "../workflow/lib/engine/delivery.mjs";
import { archiveAfterPublish, botGh, COMMENT_MAX, commentBody, makePublisher, targetOf } from "../workflow/lib/engine/publisher.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { extractReport, reportSchema } from "../workflow/lib/report.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, maxImplementers: 1 } };
const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const block = (r) => "```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```";
const report = (r, details = "Details.") => `${details}\n\n${block(r)}\n`;
const names = (labels) => labels.map((name) => ({ name }));

// A fake gh layer: comments per issue/PR, PR views, label writes. Comments are posted as `login`.
function fakeGh({ login = "alice", bot = false, prs = {} } = {}) {
  const items = new Map();
  const calls = [];
  let clock = Date.parse("2026-12-06T10:00:00Z");
  return {
    items, calls, prs,
    issueItems: (n) => [...(items.get(n) || [])],
    comment(n, body) {
      calls.push(["comment", n]);
      items.set(n, [...(items.get(n) || []), { body, at: new Date((clock += 1000)).toISOString(), login, bot }]);
    },
    json(...args) {
      if (args[0] === "pr" && args[1] === "view") return prs[Number(args[2])] ?? null;
      return null;
    },
    gh(...args) {
      calls.push(["gh", ...args]);
      const m = /issues\/(\d+)\/labels(?:\/(.+))?$/.exec(args[3] || "");
      const pr = m && prs[Number(m[1])];
      if (pr && args[2] === "POST") pr.labels.push({ name: args[5].slice("labels[]=".length) });
      if (pr && args[2] === "DELETE") pr.labels = pr.labels.filter((l) => l.name !== decodeURIComponent(m[2]));
      return "";
    },
    list: () => [],
  };
}

function setup(t, { prs = [], issues = [], publisher = false, gh = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-delivery-"));
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => [dir, wt].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, config, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, gh: null,
    launcher: { backend: "memory", build: () => ({ prompt: "verify it", cwd: wt, title: "Check" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  if (publisher) engine.publisher = makePublisher({ config, gh, backends: engine.backends });
  return { dir, wt, mem, engine, snapshot, advance: (ms) => (clock += ms) };
}

// A running verifier run for PR 30 / issue 12, as the launcher leaves it.
async function verifierRun({ dir, wt, mem, engine }, run = "v1") {
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", {}, engine.now());
  const handle = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "verifier", "apm.run": run }, idempotencyKey: run });
  return runs.transition(dir, r.run, "running", { backend: handle, cwd: wt }, engine.now());
}

const openPr = (labels = ["PendingReview"], extra = {}) => ({ number: 30, title: "PR", isDraft: false, headRefName: "agent/issue-12", headRefOid: HEAD, labels: names(labels), comments: [], complete: true, headAt: "2026-12-06T09:00:00Z", ...extra });
const ghPr = (labels = []) => ({ state: "OPEN", isDraft: false, headRefOid: HEAD, labels: names(labels) });

test("contract: the prompt carries the schema, the run id and the outbox; the re-ask names the outbox", () => {
  const c = reportContract({ run: "r-42" });
  assert.match(c, /"run": "r-42"/);
  assert.ok(c.includes(JSON.stringify(reportSchema())), "the full schema");
  assert.match(c, /\.apm\/outbox\/r-42\/report\.md/);
  assert.match(c, /Do not post the report to GitHub/);
  assert.match(reask("r-42"), /\.apm\/outbox\/r-42\/report\.md/);
});

test("collect: a report in the last message is taken first; the launcher's prompt carries the contract", async (t) => {
  const s = setup(t, { issues: [{ number: 12, title: "x", body: "", labels: names(["PendingPick"]), items: [], complete: true }] });
  const started = (await tick(s.engine)).started[0].run;
  assert.match(s.mem.byRun(started).spec.prompt, /^verify it\n\n## Your report \(required\)/);
  assert.equal(runs.readRun(s.dir, started).cwd, s.wt, "the worktree is recorded for the outbox");
  // An outbox report is there too, but the last message wins.
  fs.mkdirSync(path.dirname(outboxReport(s.wt, started)), { recursive: true });
  fs.writeFileSync(outboxReport(s.wt, started), report({ role: "implementer", issue: 12, pr: 30, status: "failed", next: "retry" }));
  s.mem.finish(started, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }, "Long details") + "\nusage: 12 tokens");
  s.advance(30_000);
  await tick(s.engine);
  const r = runs.readRun(s.dir, started);
  assert.equal(r.result.status, "awaiting-approval");
  assert.equal(r.delivery.source, "last-message");
  assert.ok(r.delivery.text.startsWith("Long details") && r.delivery.text.endsWith("```"), "details kept, provider output after the block dropped");
});

test("collect: without a report in the last message the outbox file counts, before any re-ask", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  fs.mkdirSync(path.dirname(outboxReport(s.wt, r.run)), { recursive: true });
  fs.writeFileSync(outboxReport(s.wt, r.run), report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD }, "Very long findings"));
  s.mem.finish(r.run, "Report written to the outbox.");
  s.advance(30_000);
  await tick(s.engine);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "reported");
  assert.equal(got.delivery.source, "outbox");
  assert.equal(got.delivery.path, outboxReport(s.wt, r.run));
  assert.match(got.delivery.text, /^Very long findings/);
  assert.deepEqual(s.mem.sent, [], "no re-ask");
});

test("collect: an outbox report of another run or role does not count; re-asked twice, then no_report with both sources (A5)", async (t) => {
  const s = setup(t);
  s.engine.retryBudget = 0;
  const r = await verifierRun(s);
  fs.mkdirSync(path.dirname(outboxReport(s.wt, r.run)), { recursive: true });
  fs.writeFileSync(outboxReport(s.wt, r.run), report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: "someone-else" }));
  for (let i = 1; i <= 3; i++) {
    s.mem.finish(r.run, "no block");
    s.advance(30_000);
    await tick(s.engine);
  }
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "no_report");
  assert.deepEqual(got.delivery.checked, ["last message", outboxReport(s.wt, r.run)]);
  assert.match(got.note, /last message: no ```apm-report block; outbox: the report names another run \(someone-else\)/);
  assert.deepEqual(s.mem.sent.map((x) => x.text), [reask(r.run), reask(r.run)]);
});

test("collect: a run without a recorded worktree says so in the sources checked", async (t) => {
  const s = setup(t);
  s.engine.reasks = 0;
  const r = await verifierRun(s);
  runs.updateRun(s.dir, r.run, { cwd: null });
  s.mem.finish(r.run, "nothing");
  s.advance(30_000);
  await tick(s.engine);
  assert.deepEqual(runs.readRun(s.dir, r.run).delivery.checked, ["last message", "outbox (no worktree recorded for the run)"]);
});

test("publisher: posts the report with the run id, syncs the verdict label, archives the verifier; recorded (A3)", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
  const s = setup(t, { publisher: true, gh, prs: [openPr()] });
  const r = await verifierRun(s);
  // A verifier that could run no command still returns its report in the last message.
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD }, "All checks pass."));
  s.advance(30_000);
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.errors, []);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "recorded");
  assert.equal(got.times.published !== null, true);
  assert.equal(got.delivery.published.comment, "posted");
  assert.equal(got.delivery.published.verdict, "Verdict:Pass");
  assert.equal(got.delivery.published.archived, true);
  assert.equal(s.mem.byRun(r.run).archived, true);
  const posted = gh.issueItems(30);
  assert.equal(posted.length, 1);
  assert.match(posted[0].body, /^<!-- apm:report -->\nAll checks pass\./);
  assert.equal(extractReport(posted[0].body).report.run, r.run, "the run id is in the block");
  assert.ok(gh.prs[30].labels.some((l) => l.name === "Verdict:Pass"));
  // The verdict is now on GitHub for the head: the PendingReview rule queues no new verifier.
  assert.deepEqual(t1.reviewJobs, []);
});

test("publisher: a re-run never posts twice; a failure is recorded and retried next tick", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr() } });
  const pub = makePublisher({ config, gh, backends: {} });
  const run = { run: "v9", role: "verifier", ref: { issue: 12, pr: 30 }, result: extractReport(block({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD })).report, delivery: { text: block({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD }) } };
  assert.equal((await pub(run)).comment, "posted");
  assert.equal((await pub(run)).comment, "already posted");
  assert.equal(gh.calls.filter((c) => c[0] === "comment").length, 1);
  await assert.rejects(pub({ ...run, result: { ...run.result, status: "nope" } }), /invalid report/);

  // In a tick: the first publish fails, the run stays reported with the error, the next tick publishes it.
  const s = setup(t, { publisher: true, gh: fakeGh({ prs: { 30: ghPr() } }) });
  let fail = true;
  const real = s.engine.publisher;
  s.engine.publisher = async (r) => {
    if (fail) throw new Error("gh: HTTP 502");
    return real(r);
  };
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD }));
  s.advance(30_000);
  const t1 = await tick(s.engine);
  assert.match(t1.health.error, /publish: run v1: gh: HTTP 502/);
  assert.equal(runs.readRun(s.dir, r.run).state, "reported");
  assert.equal(runs.readRun(s.dir, r.run).delivery.publishError, "gh: HTTP 502");
  assert.equal(runs.readRun(s.dir, r.run).routed, undefined, "not routed before it is on GitHub");
  fail = false;
  s.advance(30_000);
  await tick(s.engine);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "recorded");
  assert.equal(got.routed.next, "implementer");
  assert.equal(got.delivery.publishError, null);
});

test("publisher: target, archive policy, trimming and the bot identity", async () => {
  assert.equal(targetOf({ ref: { issue: 12, pr: 30 } }), 30);
  assert.equal(targetOf({ ref: { issue: 12, pr: null }, result: { pr: null } }), 12);
  assert.equal(targetOf({ ref: { issue: null, pr: null }, result: { issue: null, pr: null } }), null);
  assert.equal(archiveAfterPublish("verifier", "needs-user"), true);
  assert.equal(archiveAfterPublish("implementer", "awaiting-approval"), true);
  assert.equal(archiveAfterPublish("implementer", "needs-user"), false);
  assert.equal(archiveAfterPublish("implementer", "failed"), false);

  const long = `${"x".repeat(COMMENT_MAX * 2)}\n\n${block({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" })}`;
  const body = commentBody(long, "r1");
  assert.ok(body.length <= COMMENT_MAX);
  assert.match(body, /details trimmed/);
  assert.equal(extractReport(body).report.run, "r1");

  const made = [];
  const make = (root, opts) => (made.push({ root, opts }), { kind: "gh" });
  await botGh({ identity: "human", root: "/repo" }, "/repo", { make });
  assert.equal(made[0].opts, undefined, "human: the person's own gh");
  await botGh({ identity: "app", root: "/repo" }, "/repo", { make, token: async (slug) => `tok-for-${slug}`, env: { PATH: "/bin" } });
  assert.equal(made[1].opts.env.PATH, "/bin", "the rest of the environment is kept");
  assert.match(made[1].opts.env.GH_TOKEN, /^tok-for-/, "app: the installation token in GH_TOKEN");

  // `apm-flow engine tick` publishes with the gh it is given.
  const e = cliEngine({ ...config, root: "/repo" }, null, "/tmp/x", { refresh: false, publishGh: fakeGh() });
  assert.equal(typeof e.publisher, "function");
});

test("verifier timeout: a verifier past verifier.timeoutMinutes is archived and lost, then retried", async (t) => {
  const s = setup(t);
  s.engine.config = { ...config, verifier: { timeoutMinutes: 5 } };
  const r = await verifierRun(s);
  s.advance(4 * 60_000);
  assert.deepEqual(await verifierTimeouts(s.engine, runs.listRuns(s.dir)), []);
  s.advance(60_000);
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.timedOut.map((x) => x.run), [r.run]);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "lost");
  assert.equal(got.note, "timed out after 5 min");
  assert.equal(s.mem.byRun(r.run).archived, true);
  assert.equal(got.routed.next, "retry");
  // Other roles have no such timeout; the default is 20 minutes.
  s.engine.config = config;
  const v2 = await verifierRun(s, "v2");
  s.advance(19 * 60_000);
  assert.deepEqual(await verifierTimeouts(s.engine, [runs.readRun(s.dir, v2.run)]), []);
  s.advance(60_000);
  assert.equal((await verifierTimeouts(s.engine, [runs.readRun(s.dir, v2.run)])).length, 1);
});

test("PendingReview rule: a PR without a verdict for its head or a live verifier gets one queued, subject to admit", async (t) => {
  const s = setup(t, { prs: [openPr()], issues: [] });
  s.engine.launcher = null;
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.reviewJobs, [30]);
  assert.deepEqual(readQueue(s.dir).map((q) => [q.job.role, q.job.pr, q.job.issue]), [["verifier", 30, 12]]);
  assert.equal(t1.admitted[0].job.role, "verifier");
  // Already queued: not queued again.
  s.advance(30_000);
  assert.deepEqual((await tick(s.engine)).reviewJobs, []);
  assert.equal(readQueue(s.dir).length, 1);
});

test("PendingReview rule: what counts as covered", (t) => {
  const s = setup(t);
  const e = s.engine;
  const snap = (prs, issues = []) => ({ prs, issues });
  const trusted = (r, at = "2026-12-06T09:30:00Z") => ({ body: `<!-- apm:report -->\n${block(r)}`, at, login: "alice", bot: false });
  const pass = { role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD };
  // Not in PendingReview, or a draft: nothing.
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(["Working"])]), []), []);
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(["PendingReview"], { isDraft: true })]), []), []);
  // The issue in PendingReview counts as well as the PR's label.
  assert.equal(pendingReviewJobs(e, snap([openPr([])], [{ number: 12, labels: names(["PendingReview"]) }]), []).length, 1);
  // A trusted verdict (or needs-user) for the head covers it; one for an older head or from a stranger does not.
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(undefined, { comments: [trusted(pass)] })]), []), []);
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(undefined, { comments: [trusted({ ...pass, status: "needs-user", next: "maintainer", needs: "which way?", head: undefined })] })]), []), []);
  assert.equal(pendingReviewJobs(e, snap([openPr(undefined, { headRefOid: NEW_HEAD, comments: [trusted(pass)] })]), []).length, 1);
  assert.equal(pendingReviewJobs(e, snap([openPr(undefined, { comments: [{ ...trusted(pass), login: "mallory" }] })]), []).length, 1);
  // A live or undelivered verifier run, or a run whose result checked this head, covers it.
  const run = (state, extra = {}) => ({ run: "v", role: "verifier", ref: { issue: 12, pr: 30 }, state, times: { admitted: "2026-12-06T09:40:00Z" }, ...extra });
  for (const st of ["queued", "running", "waiting", "ended", "reported", "published"]) assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [run(st)]), [], st);
  assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [run("recorded", { result: pass })]), []);
  assert.equal(pendingReviewJobs(e, snap([openPr()]), [run("recorded", { result: { ...pass, head: NEW_HEAD } })]).length, 1);
  // A job already pending covers it.
  assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [], [{ role: "verifier", pr: 30 }]), []);
  // The newest verifier run went to a decision after the head commit: the overseer decides, no new verifier.
  assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [run("lost", { routed: { next: "decision" } })]), []);
  // ... unless the head moved after that run.
  assert.equal(pendingReviewJobs(e, snap([openPr(undefined, { headAt: "2026-12-06T09:50:00Z" })]), [run("lost", { routed: { next: "decision" } })]).length, 1);
  // A PR whose comments did not fit the snapshot is read live.
  e.gh = { issueItems: () => [trusted(pass)] };
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(undefined, { complete: false })]), []), []);
});
