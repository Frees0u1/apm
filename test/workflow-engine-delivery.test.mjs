// Result delivery and the publisher (docs/architecture-v2/03 section 3.4): last message, outbox, re-ask, no_report;
// publishing with an injected gh layer (idempotent, verdict label, archive); the verifier timeout and the PendingReview
// rule. Acceptance scenarios A3 and A5 (docs/architecture-v2/05).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { phaseOf } from "../shared/markers.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { cliEngine } from "../workflow/lib/engine/cli.mjs";
import { collect, designHandoverRefusal, excludeOutbox, outboxDir, outboxReport, pendingReviewJobs, readOutbox, reask, reportIn, verifierTimeouts } from "../workflow/lib/engine/delivery.mjs";
import { finalTurn } from "../workflow/lib/engine/backends/test-support.mjs";
import { reportContract } from "../workflow/lib/engine/launcher.mjs";
import { archiveAfterPublish, botGh, COMMENT_MAX, commentBody, makePublisher, targetOf } from "../workflow/lib/engine/publisher.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { pendingSignals } from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { PUBLISH_SIGNAL_AFTER, readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { extractReport, reportSchema } from "../workflow/lib/report.mjs";
import { planItem, planText } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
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
    openIssues: () => [],
    issueItems: (n) => [...(items.get(n) || [])],
    comment(n, body) {
      calls.push(["comment", n]);
      const url = `https://github.com/acme/widgets/issues/${n}#issuecomment-${calls.length}`;
      items.set(n, [...(items.get(n) || []), { body, at: new Date((clock += 1000)).toISOString(), login, bot, url }]);
      return JSON.stringify({ html_url: url });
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
    dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, gh: null,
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

test("contract: the prompt carries the schema and run id; implementers keep outbox while read-only verifiers omit it", () => {
  const impl = reportContract({ role: "implementer", issue: 12, pr: null }, "r-41");
  assert.match(impl, /"run": "r-41"/);
  assert.ok(impl.includes(JSON.stringify(reportSchema())), "the full schema");
  assert.match(impl, /\.apm\/outbox\/r-41\/report\.md/);
  assert.match(impl, /Do not post your report on GitHub/);
  for (const role of ["implementer", "verifier", "planner"]) assert.match(reportContract({ role, issue: 12, pr: 30 }, "r-1"), /repository-relative paths.*never put a local home path/);
  assert.match(reask("r-41"), /\.apm\/outbox\/r-41\/report\.md/);
  const ver = reportContract({ role: "verifier", issue: 12, pr: 30 }, "r-42");
  assert.match(ver, /"run": "r-42"/);
  assert.ok(ver.includes(JSON.stringify(reportSchema())), "the full schema");
  assert.doesNotMatch(ver, /\.apm\/outbox\//);
  assert.match(ver, /Do not write any report file/);
  assert.doesNotMatch(reask("r-42", null, null, "verifier"), /\.apm\/outbox\//);
  assert.match(reask("r-42", null, null, "verifier"), /Do not write any report file/);
});

test("re-ask: a planner with no valid block is asked for the whole report (plan, then block); other roles keep the generic text", () => {
  const planner = reask("r-46", null, null, "planner");
  assert.match(planner, /the plan .*closed by one ```apm-plan block, then one ```apm-report fenced JSON block/);
  assert.match(planner, /\.apm\/outbox\/r-46\/report\.md/);
  assert.ok(planner.includes(JSON.stringify(reportSchema())), "the full schema");
  assert.doesNotMatch(planner, /with only your final report/i);
  for (const role of [null, "implementer", "reviewer"]) {
    assert.match(reask("r-46", null, null, role), /Respond again with only your final report: one ```apm-report fenced JSON block/);
    assert.doesNotMatch(reask("r-46", null, null, role), /apm-plan/);
  }
});

test("collect: a bare JSON planned envelope is read as the report, and without a plan gives the plan re-ask", () => {
  const envelope = { v: 1, role: "planner", issue: 12, pr: null, status: "planned", next: "dispatch", needs: null, summary: "planned", run: "r-47" };
  const found = reportIn(JSON.stringify(envelope), { role: "planner", run: "r-47", session: "s", ref: { issue: 12, pr: null } });
  assert.equal(found.report, null);
  assert.doesNotMatch(found.why, /no ```apm-report block/);
  assert.match(found.plan, /./);
  assert.match(reask("r-47", found.plan, null, "planner"), /Your plan was not accepted/);
});

test("collect: an earlier plan message plus a bare JSON envelope, as finalTurn joins them, is read as the plan and the report", () => {
  const envelope = { v: 1, role: "planner", issue: 12, pr: null, status: "planned", next: "dispatch", needs: null, summary: "planned", run: "r-48" };
  const say = (...texts) => texts.map((text, i) => ({ turnId: "t", timestamp: String(i), item: { type: "assistant_message", text } }));
  const run = { role: "planner", run: "r-48", session: "s", ref: { issue: 12, pr: null } };
  const joined = finalTurn(say("progress", planText(), "tool note", JSON.stringify(envelope))).text;
  const found = reportIn(joined, run);
  assert.equal(found.why, null);
  assert.equal(found.report.status, "planned");
  // The same shape with no valid plan reaches the plan check, not "no apm-report block".
  const noPlan = reportIn(finalTurn(say("progress", "Some text with no plan.", JSON.stringify(envelope))).text, run);
  assert.equal(noPlan.report, null);
  assert.match(noPlan.plan, /./);
});

test("contract: a continued turn carries the envelope and outbox rule but no schema; the re-ask carries the schema", () => {
  const schema = JSON.stringify(reportSchema());
  for (const stablePrefix of [false, true]) {
    const impl = reportContract({ role: "implementer", issue: 12, pr: 30, continued: true }, "r-43", stablePrefix);
    assert.ok(!impl.includes(schema), "no full schema");
    assert.doesNotMatch(impl, /```json/);
    assert.match(impl, /Set "run": "r-43", "role": "implementer", "issue": 12, "pr": 30; status is one of awaiting-approval, design-review, split, needs-user, failed/);
    assert.match(impl, /\.apm\/outbox\/r-43\/report\.md/);
    // The pointer resolves in every managed repository: the CLI, not the kit's spec files.
    assert.match(impl, /`apm-flow report template --role implementer --status <status>` prints a valid starter block/);
    assert.doesNotMatch(impl, /report\.schema\.json/);
    assert.ok(reportContract({ role: "implementer", issue: 12, pr: 30 }, "r-43", stablePrefix).includes(schema), "a first turn keeps it");
  }
  const ver = reportContract({ role: "verifier", issue: 12, pr: 30, continued: true }, "r-44");
  assert.ok(!ver.includes(schema));
  assert.match(ver, /Do not write any report file/);
  assert.match(ver, /apm-flow report template --role verifier --status <status>/);
  // The re-ask for a missing or rejected block carries the full schema, for the verifier and the other roles.
  for (const role of [null, "implementer", "planner", "reviewer", "verifier"]) {
    assert.ok(reask("r-45", null, null, role).includes(schema), `${role} re-ask`);
    assert.ok(reask("r-45", null, "summary too long", role).includes(schema), `${role} rejected re-ask`);
  }
});

test("collect: a report in the last message is taken first", async (t) => {
  const s = setup(t, { issues: [{ number: 12, title: "x", body: "", labels: names(["Ready"]), items: [planItem()], complete: true }] });
  const started = (await tick(s.engine)).started[0].run;
  assert.equal(s.mem.byRun(started).spec.prompt, "verify it", "the prompt is the launcher's (it carries the contract)");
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
  const named = reask(r.run, null, "the report names another run (someone-else)", "verifier");
  assert.deepEqual(s.mem.sent.map((x) => x.text), [named, named]);
});

test("collect: a report block that is there but invalid is named in the re-ask, so the agent fixes it (#298)", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  const long = "x".repeat(121);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run, summary: long }));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(s.mem.sent.length, 1);
  assert.match(s.mem.sent[0].text, /yours was rejected: summary is one line of 1-120 characters/);
  // A message with no block at all gets the plain re-ask.
  s.mem.finish(r.run, "no block");
  s.advance(130_000);
  await tick(s.engine);
  assert.equal(s.mem.sent.at(-1).text, reask(r.run, null, null, "verifier"));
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

test("collect: a report with a home path is re-asked on the same session with the category only, then collected once clean (#806)", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
  const s = setup(t, { publisher: true, gh, prs: [openPr()] });
  const r = await verifierRun(s);
  const secret = "/Users/jdoe/private/worktree";
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }, `Checked ${secret}/file.mjs; see src/file.mjs.`));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(runs.readRun(s.dir, r.run).state, "running");
  assert.equal(s.mem.sent.length, 1);
  assert.match(s.mem.sent[0].text, /^Your report was not published: .*home path/);
  assert.ok(!s.mem.sent[0].text.includes("jdoe"), "the re-ask never echoes the private value");
  assert.ok(!JSON.stringify(runs.readRun(s.dir, r.run).delivery).includes("jdoe"), "nor does the stored state");
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }, "Checked src/file.mjs."));
  s.advance(30_000);
  await tick(s.engine);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "recorded");
  assert.equal(got.delivery.published.comment, "posted");
  const posted = gh.items.get(30).map((i) => i.body).join("\n");
  assert.ok(posted.includes("src/file.mjs") && !posted.includes("jdoe"), "the sanitized report is what was posted");
});

test("collect: a planner's planned report with a home path is re-asked, then published as the plan (#806)", async (t) => {
  const gh = fakeGh();
  const s = setup(t, { publisher: true, gh });
  const run = "pl1";
  const made = runs.createRun(s.dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "planner", run }, s.engine.now()), s.engine.now());
  runs.transition(s.dir, made.run, "starting", {}, s.engine.now());
  const handle = s.mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "planner", "apm.run": run }, idempotencyKey: run });
  runs.transition(s.dir, run, "running", { backend: handle, cwd: s.wt }, s.engine.now());
  const planned = (details) => `${details}\n\n${planText().split("\n\n").slice(1).join("\n\n")}\n${block({ role: "planner", issue: 12, pr: null, status: "planned", next: "dispatch", run })}\n`;
  s.mem.finish(run, planned("Plan for /Users/jdoe/private/repo, see src/x.mjs."));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(runs.readRun(s.dir, run).state, "running");
  assert.ok(!s.mem.sent[0].text.includes("jdoe"));
  s.mem.finish(run, planned("Plan for src/x.mjs."));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(runs.readRun(s.dir, run).state, "recorded");
  const posted = gh.items.get(12).map((i) => i.body).join("\n");
  assert.match(posted, /<!-- apm:plan -->/);
  assert.ok(!posted.includes("jdoe"));
});

test("collect: a report that stays private after the re-asks is no_report with the category only (#806)", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  for (let i = 0; i < 3; i++) {
    s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }, "Checked /Users/jdoe/private/file.mjs."));
    s.advance(30_000);
    await tick(s.engine);
  }
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "no_report");
  assert.equal(s.mem.sent.length, 2);
  assert.ok(!JSON.stringify(got).includes("jdoe"), "no private value anywhere in the run");
});

test("collect: a private path in a report field is caught on the exact comment body (#806)", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run, summary: "ok in /Users/jdoe/x" }));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(runs.readRun(s.dir, r.run).state, "running");
  assert.ok(!s.mem.sent[0].text.includes("jdoe"));
});

test("collect: a file:// link that the comment strips is no privacy re-ask (#806)", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }, "See [log](file:///Users/jdoe/log.txt)."));
  s.advance(30_000);
  await tick(s.engine);
  assert.deepEqual(s.mem.sent, []);
  assert.equal(runs.readRun(s.dir, r.run).state, "reported");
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
  assert.ok(got.archived, "the run records the archive, so landing cleanup skips it");
  assert.equal(s.mem.byRun(r.run).archived, true);
  const posted = gh.issueItems(30);
  assert.equal(posted.length, 1);
  assert.match(posted[0].body, /^<!-- apm:report -->\nAll checks pass\./);
  assert.equal(extractReport(posted[0].body).report.run, r.run, "the run id is in the block");
  assert.ok(gh.prs[30].labels.some((l) => l.name === "Verdict:Pass"));
  // The verdict is now on GitHub for the head: the PendingReview rule queues no new verifier.
  assert.deepEqual(t1.reviewJobs, []);
});

test("publisher: an implementer's handover report is posted with its marker first, then the Working issue and PR move", async () => {
  const labels = { 12: ["Working", "Size:M"], 30: ["Working"] };
  const events = [];
  const gh = {
    issueItems: () => [],
    comment(n) { events.push(`comment ${n}`); return JSON.stringify({ html_url: "https://example.test/c" }); },
    json(...args) {
      if (args[0] === "api") return { labels: labels[Number(/issues\/(\d+)/.exec(args[1])[1])].map((name) => ({ name })) };
      return null;
    },
    setState(n, _states, to) { events.push(`label ${n} ${to}`); labels[n] = [to]; },
    gh() { return ""; },
    list: () => [],
  };
  const publish = makePublisher({ config: base, gh });
  const run = (status, next, text) => ({ run: `r-${status}`, role: "implementer", ref: { issue: 12, pr: 30 }, result: { v: 1, run: `r-${status}`, role: "implementer", issue: 12, pr: 30, status, next, needs: null, summary: "s" }, delivery: { text } });
  await publish(run("design-review", "maintainer", "Draft."));
  assert.deepEqual(events, ["comment 30", "label 12 DesignReview", "label 30 DesignReview"], "the comment first, then both labels");
  events.length = 0;
  await publish(run("design-review", "maintainer", "Draft."));
  assert.deepEqual(events, ["comment 30"], "a state that is no longer Working is left alone");
  // A session with old skill text starts with another phase marker: only the engine's marker is left.
  assert.equal(phaseOf(commentBody("<!-- apm:awaiting-approval -->\nDraft.", { v: 1, run: "r", role: "implementer", issue: 12, pr: 30, status: "design-review", next: "maintainer", needs: null, summary: "s" })), "design-review");
});

// A handover with no PR on the run or in the report: the open PR of the issue takes the comment and the label.
function handoverGh(prs, labels = { 12: ["Working"], 30: ["Working"] }) {
  const events = [];
  return {
    events,
    issueItems: () => [],
    openPrs: () => prs,
    comment(n) { events.push(`comment ${n}`); return JSON.stringify({ html_url: "https://example.test/c" }); },
    json(...args) {
      if (args[0] === "api") return { labels: (labels[Number(/issues\/(\d+)/.exec(args[1])[1])] || []).map((name) => ({ name })) };
      return null;
    },
    setState(n, _states, to) { events.push(`label ${n} ${to}`); },
    gh() { return ""; },
    list: () => [],
  };
}
const nullPrRun = (status) => ({ run: `r-${status}`, role: "implementer", ref: { issue: 12, pr: null }, result: { v: 1, run: `r-${status}`, role: "implementer", issue: 12, pr: null, status, next: status === "design-review" ? "maintainer" : "verify", needs: null, summary: "s" }, delivery: { text: "Draft." } });

test("publisher: a handover with pr null in the run and the report finds the PR by its branch, and posts and labels there (#2131)", async () => {
  for (const [status, label] of [["design-review", "DesignReview"], ["awaiting-approval", "PendingReview"]]) {
    const gh = handoverGh([{ number: 29, headRefName: "other", isDraft: false, isCrossRepository: false }, { number: 30, headRefName: "agent/issue-12", isDraft: status === "design-review", isCrossRepository: false }, { number: 31, headRefName: "agent/issue-12", isDraft: false, isCrossRepository: true }]);
    const out = await makePublisher({ config: base, gh })(nullPrRun(status));
    assert.deepEqual(gh.events, ["comment 30", `label 12 ${label}`, `label 30 ${label}`], status);
    assert.equal(out.pr, 30);
    assert.equal(out.target, 30);
  }
});

test("publisher: a handover moves an open PR with no state label when its draft state matches, and names the reason when it does not (#2859)", async () => {
  const withDraft = (isDraft, labels) => {
    const gh = handoverGh([], labels);
    const api = gh.json;
    gh.json = (...args) => (args[0] === "pr" ? { isDraft } : api(...args));
    return gh;
  };
  const run = (status) => ({ ...nullPrRun(status), ref: { issue: 12, pr: 30 }, result: { ...nullPrRun(status).result, pr: 30 } });
  for (const [status, label, isDraft] of [["design-review", "DesignReview", true], ["awaiting-approval", "PendingReview", false]]) {
    const gh = withDraft(isDraft, { 12: ["Working"], 30: [] });
    const out = await makePublisher({ config: base, gh })(run(status));
    assert.deepEqual(gh.events, ["comment 30", `label 12 ${label}`, `label 30 ${label}`], status);
    assert.equal(out.stateError, undefined);
  }
  // A mismatch does not move the PR: the issue still moves, and stateError names the reason.
  for (const [status, label, isDraft, pattern] of [["design-review", "DesignReview", false, /ready for review.*needs a draft/], ["awaiting-approval", "PendingReview", true, /a draft.*needs ready for review/]]) {
    const gh = withDraft(isDraft, { 12: ["Working"], 30: [] });
    const out = await makePublisher({ config: base, gh })(run(status));
    assert.deepEqual(gh.events, ["comment 30", `label 12 ${label}`], status);
    assert.match(out.stateError, pattern);
  }
  // Manual and another state label leave the PR as it is.
  for (const labels of [["Manual"], ["Blocked"], ["Ready"]]) {
    const gh = withDraft(false, { 12: ["Working"], 30: labels });
    await makePublisher({ config: base, gh })(run("awaiting-approval"));
    assert.deepEqual(gh.events, ["comment 30", "label 12 PendingReview"], labels.join());
  }
  // A runtime hold on the PR leaves it as it is.
  const held = withDraft(false, { 12: ["Working"], 30: [] });
  const store = { runtime: () => [{ kind: "hold", pr: 30, by: "maintainer", reason: "hold" }] };
  await makePublisher({ config: base, gh: held, store })(run("awaiting-approval"));
  assert.deepEqual(held.events, ["comment 30", "label 12 PendingReview"]);
  // Feedback or a job waiting for the issue leaves the PR as it is: the tick check takes it after that work.
  const waiting = withDraft(false, { 12: ["Working"], 30: [] });
  await makePublisher({ config: base, gh: waiting })(run("awaiting-approval"), { pending: (issue, pr) => issue === 12 && pr === 30 });
  assert.deepEqual(waiting.events, ["comment 30", "label 12 PendingReview"]);
  // A failed draft read leaves the PR as it is.
  const failing = handoverGh([], { 12: ["Working"], 30: [] });
  const api = failing.json;
  failing.json = (...args) => { if (args[0] === "pr") throw new Error("gh: HTTP 502"); return api(...args); };
  await makePublisher({ config: base, gh: failing })(run("awaiting-approval"));
  assert.deepEqual(failing.events, ["comment 30", "label 12 PendingReview"]);
});

test("publisher: a handover with pr null finds the PR by its closing reference when no branch matches (#2131)", async () => {
  const gh = handoverGh([{ number: 40, headRefName: "feature/x", isDraft: true, isCrossRepository: false, closingIssuesReferences: { nodes: [{ number: 12 }] } }]);
  const out = await makePublisher({ config: base, gh })(nullPrRun("design-review"));
  assert.equal(out.pr, 40);
  assert.deepEqual(gh.events.slice(0, 1), ["comment 40"]);
  // Two closing PRs are ambiguous: none is chosen.
  const two = handoverGh([40, 41].map((number) => ({ number, headRefName: `f/${number}`, isDraft: true, isCrossRepository: false, closingIssuesReferences: [{ number: 12 }] })));
  assert.equal((await makePublisher({ config: base, gh: two })(nullPrRun("design-review"))).missingPr, true);
  // A PR on another issue's branch belongs to that issue, even when it also closes this one.
  const other = handoverGh([{ number: 50, headRefName: "agent/issue-100", isDraft: true, isCrossRepository: false, closingIssuesReferences: [{ number: 100 }, { number: 12 }] }]);
  const res = await makePublisher({ config: base, gh: other })(nullPrRun("design-review"));
  assert.equal(res.missingPr, true);
  assert.deepEqual(other.events, ["comment 12"], "nothing is posted or labeled on the other issue's PR");
});

test("publisher: a design-review handover with no open PR leaves the issue Working and reports a state error (#2131)", async () => {
  const gh = handoverGh([]);
  const out = await makePublisher({ config: base, gh })(nullPrRun("design-review"));
  assert.equal(out.missingPr, true);
  assert.match(out.stateError, /no open PR found for #12/);
  assert.deepEqual(gh.events, ["comment 12"], "the issue keeps its label");
  // An awaiting-approval handover with no PR still moves the issue, as before.
  const second = handoverGh([]);
  await makePublisher({ config: base, gh: second })(nullPrRun("awaiting-approval"));
  assert.deepEqual(second.events, ["comment 12", "label 12 PendingReview"]);
});

test("collect: a design-review report with pr null is refused when the issue's open PR is no longer a draft", () => {
  const views = [];
  const engine = { config: base, gh: { openPrs: () => [{ number: 30, headRefName: "agent/issue-12", isDraft: false, isCrossRepository: false }], json: (...a) => (views.push(a[2]), { isDraft: false }) } };
  const run = { role: "implementer", ref: { issue: 12, pr: null } };
  assert.match(designHandoverRefusal(engine, run, { status: "design-review", pr: null, issue: 12 }), /PR #30 is Ready for review/);
  assert.deepEqual(views, ["30"]);
  engine.gh.openPrs = () => [];
  assert.equal(designHandoverRefusal(engine, run, { status: "design-review", pr: null, issue: 12 }), null, "no PR: the report stands");
});

test("publisher: a gh failure while it looks for the PR is thrown, so the next tick retries (#2131)", async () => {
  const gh = { ...handoverGh([]), openPrs: () => { throw new Error("gh: HTTP 502"); } };
  await assert.rejects(makePublisher({ config: base, gh })(nullPrRun("design-review")), /HTTP 502/);
  assert.deepEqual(gh.events, [], "nothing is posted before the lookup");
});

test("publisher refuses a private report before any GitHub call", async () => {
  let touched = false;
  const publish = makePublisher({ config: base, gh: () => { touched = true; throw new Error("should not call GitHub"); } });
  const result = { v: 1, run: "private-run", role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", needs: null, summary: "ok", head: HEAD };
  await assert.rejects(publish({ run: result.run, role: result.role, ref: { issue: 12, pr: 30 }, result, delivery: { text: "See /Users/example/private/file." } }), /GitHub publication refused/);
  assert.equal(touched, false);
});

test("publisher: a re-run never posts twice; a failure is recorded and retried next tick", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr() } });
  const pub = makePublisher({ config, gh, backends: {} });
  const run = { run: "v9", role: "verifier", ref: { issue: 12, pr: 30 }, result: extractReport(block({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD })).report, delivery: { text: block({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD }) } };
  const first = await pub(run);
  assert.equal(first.comment, "posted");
  assert.match(first.commentUrl, /^https:\/\/github\.com\/acme\/widgets\/issues\/30#issuecomment-/, "the posted comment's own link");
  const again = await pub(run);
  assert.equal(again.comment, "already posted");
  assert.equal(again.commentUrl, first.commentUrl, "the link of the comment already there");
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

test("publisher: privacy-guard refusal transitions run to failed without stalling engine tick", async (t) => {
  const s = setup(t, { publisher: true, gh: fakeGh({ prs: { 30: ghPr() } }) });
  s.engine.publisher = async () => {
    throw new Error("GitHub publication refused: possible private information (home path). Remove it locally and retry.");
  };
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD }));
  s.advance(30_000);
  // The refusal is bounced to the same session (up to PRIVACY_SANITIZE_MAX times); the run fails once that is spent.
  for (let i = 0; i < 6; i++) {
    const t = await tick(s.engine);
    assert.equal(t.health.error, null);
    if (runs.readRun(s.dir, r.run).state === "failed") break;
    s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD }));
    s.advance(30_000);
  }
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "failed");
  assert.match(got.delivery.publishError, /GitHub publication refused/);
  assert.ok(got.delivery.sanitizeAttempts >= 1, "bounced to the same session before failing");
  s.advance(30_000);
  const t2 = await tick(s.engine);
  assert.equal(t2.health.error, null);
});

test("publisher: a lenient block (no v, no next) is posted complete, parses strictly and gets Verdict:Pass", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
  const s = setup(t, { publisher: true, gh, prs: [openPr()] });
  const r = await verifierRun(s);
  const lenient = "```apm-report\n" + JSON.stringify({ role: "verifier", issue: null, pr: 30, status: "pass", needs: null, summary: "ok", head: HEAD }) + "\n```";
  s.mem.finish(r.run, `Checked.\n\n${lenient}\n`);
  s.advance(30_000);
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.errors, []);
  assert.equal(runs.readRun(s.dir, r.run).state, "recorded");
  const [posted] = gh.issueItems(30);
  const strict = extractReport(posted.body);
  assert.deepEqual(strict.errors, [], "the posted block parses strictly");
  assert.equal(strict.report.v, 1);
  assert.equal(strict.report.next, "maintainer");
  assert.equal(strict.report.run, r.run);
  assert.match(posted.body, /^<!-- apm:report -->\nChecked\./);
  assert.ok(gh.prs[30].labels.some((l) => l.name === "Verdict:Pass"));
});

test("publisher: only a trusted comment naming the run counts as already posted", async () => {
  const gh = fakeGh({ prs: { 30: ghPr() } });
  const r = { role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD };
  const run = { run: "v9", role: "verifier", ref: { issue: 12, pr: 30 }, result: extractReport(block(r)).report, delivery: { text: block(r) } };
  gh.items.set(30, [{ body: `<!-- apm:report -->\n${block({ ...r, run: "v9" })}`, at: "2026-12-06T09:00:00Z", login: "mallory", bot: false }]);
  assert.equal((await makePublisher({ config, gh, backends: {} })(run)).comment, "posted", "an untrusted author does not suppress the post");
  assert.equal((await makePublisher({ config, gh, backends: {} })(run)).comment, "already posted");
});

test("publisher: the outbox folder is removed once the agent is archived, kept when it is not; an implementer stays bound", async (t) => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const mem = memoryBackend();
  const pub = makePublisher({ config, gh: fakeGh(), backends: { memory: mem } });
  const make = (run, r) => {
    fs.mkdirSync(outboxDir(wt, run), { recursive: true });
    fs.writeFileSync(path.join(outboxDir(wt, run), "shot.png"), "x");
    const handle = mem.create({ labels: { "apm.run": run }, idempotencyKey: run });
    const text = (r.role === "planner" && r.status === "planned" ? planText() : "") + block(r);
    return { run, role: r.role, ref: { issue: 12, pr: r.pr ?? null }, cwd: wt, backend: handle, result: extractReport(block(r)).report, delivery: { text } };
  };
  assert.equal((await pub(make("p1", { role: "planner", issue: 12, pr: null, status: "planned", next: "dispatch" }))).archived, true);
  assert.equal(fs.existsSync(outboxDir(wt, "p1")), false);
  assert.equal((await pub(make("p2", { role: "planner", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }))).archived, false);
  assert.equal(fs.existsSync(outboxDir(wt, "p2")), true, "the maintainer may still look at it");
  // The implementer session stays bound to its issue: never archived by the publisher; its run's outbox goes.
  const i1 = make("i1", { role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" });
  assert.equal((await pub(i1)).archived, false);
  assert.equal(mem.status(i1.backend).archived, false);
  assert.equal(fs.existsSync(outboxDir(wt, "i1")), false);
});

test("publish: a run that keeps failing to publish raises one run signal and keeps being retried", async (t) => {
  const s = setup(t, { publisher: true, gh: fakeGh({ prs: { 30: ghPr() } }) });
  s.engine.publisher = async () => {
    throw new Error("gh: HTTP 502");
  };
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD }));
  for (let i = 1; i <= PUBLISH_SIGNAL_AFTER + 1; i++) {
    s.advance(30_000);
    const res = await tick(s.engine);
    assert.equal(res.signals.includes(`run:${r.run}:publish-failing`), i === PUBLISH_SIGNAL_AFTER, `tick ${i}`);
  }
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "reported");
  assert.equal(got.delivery.publishFailures, PUBLISH_SIGNAL_AFTER + 1);
  assert.match(pendingSignals(s.dir).find((x) => x.key === `run:${r.run}:publish-failing`).text, /verifier report of run v1 could not be published \(3 tries\): gh: HTTP 502/);
});

test("outbox: a symlinked report or folder is not read; a regular file is", (t) => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apm-out-"));
  t.after(() => [wt, outside].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  fs.writeFileSync(path.join(outside, "report.md"), "secret");
  fs.mkdirSync(outboxDir(wt, "r1"), { recursive: true });
  fs.symlinkSync(path.join(outside, "report.md"), outboxReport(wt, "r1"));
  assert.deepEqual(readOutbox({ cwd: wt, run: "r1" }), { path: outboxReport(wt, "r1"), text: null, why: "a symlink, not a file" });
  fs.symlinkSync(outside, outboxDir(wt, "r2"));
  assert.deepEqual(readOutbox({ cwd: wt, run: "r2" }), { path: outboxReport(wt, "r2"), text: null, why: "outside the worktree" });
  fs.mkdirSync(outboxDir(wt, "r3"), { recursive: true });
  fs.writeFileSync(outboxReport(wt, "r3"), "fine");
  assert.equal(readOutbox({ cwd: wt, run: "r3" }).text, "fine");
});

test("outbox: excludeOutbox (called at launch) keeps /.apm/ out of git through info/exclude, once", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-git-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  assert.equal(excludeOutbox(repo), true);
  assert.equal(excludeOutbox(repo), false, "already there");
  fs.mkdirSync(outboxDir(repo, "r1"), { recursive: true });
  fs.writeFileSync(outboxReport(repo, "r1"), "x");
  assert.equal(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" }).stdout.trim(), "");
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "apm-nogit-"));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal(excludeOutbox(plain), false, "not a repository: nothing to do");
  assert.equal(excludeOutbox(null), false);
});

test("publisher: target, archive policy, trimming and the bot identity", async () => {
  assert.equal(targetOf({ ref: { issue: 12, pr: 30 } }), 30);
  assert.equal(targetOf({ ref: { issue: 12, pr: null }, result: { pr: null } }), 12);
  assert.equal(targetOf({ ref: { issue: null, pr: null }, result: { issue: null, pr: null } }), null);
  assert.equal(archiveAfterPublish("verifier", "needs-user"), true);
  assert.equal(archiveAfterPublish("implementer", "awaiting-approval"), false, "the bound implementer stays until the issue closes");
  assert.equal(archiveAfterPublish("planner", "planned"), true);
  assert.equal(archiveAfterPublish("planner", "needs-user"), false);
  assert.equal(archiveAfterPublish("planner", "failed"), false);

  const long = `${"x".repeat(COMMENT_MAX * 2)}\n\n${block({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" })}`;
  const body = commentBody(long, { ...extractReport(long).report, run: "r1" });
  assert.ok(body.length <= COMMENT_MAX);
  assert.match(body, /details trimmed/);
  assert.equal(extractReport(body).report.run, "r1");

  // An implementer's design-review and awaiting-approval reports lead with the phase marker; the worker's own copy is not doubled.
  const rep = (status, next) => ({ v: 1, role: "implementer", issue: 12, pr: 30, status, next, needs: null, summary: "s", run: "r5" });
  const design = commentBody("Draft.", rep("design-review", "maintainer"));
  assert.ok(design.startsWith("<!-- apm:report -->\n<!-- apm:design-review -->\nDraft."));
  assert.equal(phaseOf(design), "design-review");
  assert.ok(commentBody("Ready.", rep("awaiting-approval", "verify")).startsWith("<!-- apm:report -->\n<!-- apm:awaiting-approval -->\nReady."));
  const own = commentBody("<!-- apm:design-review -->\nDraft.", rep("design-review", "maintainer"));
  assert.equal(own.split("<!-- apm:design-review -->").length, 2);
  assert.ok(own.startsWith("<!-- apm:report -->\n<!-- apm:design-review -->\nDraft."));
  assert.ok(commentBody("x", rep("needs-user", "maintainer")).startsWith("<!-- apm:report -->\nx"), "other statuses get no phase marker");
  assert.ok(commentBody("Plan.", { ...rep("planned", "dispatch"), role: "planner" }).startsWith("<!-- apm:report -->\n<!-- apm:plan -->\nPlan."));

  // Local file links never reach GitHub; the report block stays parseable.
  const withImg = `Looked.\n\n![Image](file:///Users/x/.paseo/paseo-attachments/h.png)\nsee [log](file:///tmp/a.log) and file:///tmp/b\n\n${block({ role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", head: "a".repeat(40) })}`;
  const clean = commentBody(withImg, { ...extractReport(withImg).report, run: "r2" });
  assert.doesNotMatch(clean, /file:\/\//);
  assert.match(clean, /\(local image not published\)/);
  assert.equal(extractReport(clean).report.run, "r2");
  // Quoted code is not prose: an inline span and a js fence keep their text, quotes and backticks.
  const quoted = "Uses `new URL(\"file:///tmp/x\")` and\n\n```js\nconst u = 'file:///tmp/y';\n```\n\nbut see file:///tmp/z.";
  const kept = commentBody(`${quoted}\n\n${block({ role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", head: "a".repeat(40) })}`, { v: 1, role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", needs: null, summary: "ok", head: "a".repeat(40), run: "r3" });
  assert.ok(kept.includes("`new URL(\"file:///tmp/x\")`") && kept.includes("'file:///tmp/y'"));
  assert.doesNotMatch(kept, /file:\/\/\/tmp\/z/);
  // A local path in the report's own fields is taken out of the posted block.
  const leaky = { v: 1, role: "verifier", issue: 12, pr: 30, status: "needs-user", next: "maintainer", needs: "see file:///Users/x/h.png", summary: "ok", run: "r4", head: "a".repeat(40) };
  const posted = commentBody(`Details.\n\n${block(leaky)}`, leaky);
  assert.doesNotMatch(posted, /file:\/\//);
  assert.match(extractReport(posted).report.needs, /local path not published/);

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

test("verifier timeout: a verifier past verifier.timeoutMinutes is archived and lost, then stalls for the maintainer", async (t) => {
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
  assert.equal(got.routed.next, "stall");
  assert.deepEqual(t1.started, [], "no new verifier agent without the maintainer");
  // Other roles have no such timeout; the default is 20 minutes.
  s.engine.config = config;
  const v2 = await verifierRun(s, "v2");
  s.advance(19 * 60_000);
  assert.deepEqual(await verifierTimeouts(s.engine, [runs.readRun(s.dir, v2.run)]), []);
  s.advance(60_000);
  assert.equal((await verifierTimeouts(s.engine, [runs.readRun(s.dir, v2.run)])).length, 1);
});

test("verifier timeout: time in waiting does not count, and the run continues after the answer", async (t) => {
  const s = setup(t);
  s.engine.config = { ...config, verifier: { timeoutMinutes: 5 } };
  const r = await verifierRun(s);
  s.advance(3 * 60_000);
  runs.transition(s.dir, r.run, "waiting", { waitReason: "permission" }, s.engine.now());
  s.advance(30 * 60_000);
  assert.deepEqual(await verifierTimeouts(s.engine, runs.listRuns(s.dir)), [], "a waiting verifier is never timed out");
  runs.transition(s.dir, r.run, "running", {}, s.engine.now());
  assert.equal(runs.readRun(s.dir, r.run).waitedMs, 30 * 60_000);
  s.advance(60_000);
  assert.deepEqual(await verifierTimeouts(s.engine, runs.listRuns(s.dir)), [], "4 min of work: the wait is subtracted");
  s.advance(60_000);
  assert.equal((await verifierTimeouts(s.engine, runs.listRuns(s.dir))).length, 1, "5 min of work: lost");
});

test("a run that ends closes its open asks and logs permission.resolved", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  runs.updateRun(s.dir, r.run, { permissions: { "perm-1": "pending", "perm-2": "allow" }, asks: { "perm-1": { at: new Date(s.engine.now()).toISOString(), subject: "x" } }, userWaitSuspended: { at: "t" } }, s.engine.now());
  s.advance(1000);
  runs.transition(s.dir, r.run, "lost", { note: "timed out" }, s.engine.now());
  const got = runs.readRun(s.dir, r.run);
  assert.deepEqual(got.permissions, { "perm-2": "allow" });
  assert.deepEqual(got.asks, {});
  assert.equal(got.userWaitSuspended, undefined);
  const ev = filesState(s.dir).events.read({ kind: "permission.resolved" });
  assert.deepEqual(ev.map((e) => [e.request, e.resolution, e.waitMs, e.subject]), [["perm-1", "run-lost", 1000, "x"]]);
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
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(undefined, { comments: [trusted({ ...pass, status: "needs-user", next: "maintainer", needs: "which way?" })] })]), []), []);
  assert.equal(pendingReviewJobs(e, snap([openPr(undefined, { headRefOid: NEW_HEAD, comments: [trusted(pass)] })]), []).length, 1);
  assert.equal(pendingReviewJobs(e, snap([openPr(undefined, { comments: [{ ...trusted(pass), login: "mallory" }] })]), []).length, 1);
  // A live or undelivered verifier run, or a run whose result checked this head, covers it.
  const run = (state, extra = {}) => ({ run: "v", role: "verifier", ref: { issue: 12, pr: 30 }, state, times: { admitted: "2026-12-06T09:40:00Z" }, ...extra });
  for (const st of ["queued", "running", "waiting", "ended", "reported", "published"]) assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [run(st)]), [], st);
  assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [run("recorded", { result: pass })]), []);
  assert.equal(pendingReviewJobs(e, snap([openPr()]), [run("recorded", { result: { ...pass, head: NEW_HEAD } })]).length, 1);
  // A job already pending covers it.
  assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [], [{ role: "verifier", pr: 30 }]), []);
  // A PR outside the branch scheme that closes exactly one open issue: a verifier once it is approved or in
  // PendingReview, for that issue; none when another open PR links the issue, or when nothing asks for a review yet.
  const approved = { login: "alice", approved: true, changes: false, commit: HEAD, at: "2026-12-06T09:50:00Z", body: "", bot: false };
  const outside = (extra = {}) => openPr([], { number: 523, headRefName: "fix/relay-say", closes: [518], reviewItems: [], ...extra });
  const issues = [{ number: 518, labels: names([]), parent: null }];
  assert.deepEqual(pendingReviewJobs(e, snap([outside()], issues), []), [], "no approval, no PendingReview");
  assert.deepEqual(pendingReviewJobs(e, snap([outside({ reviewItems: [approved] })], issues), []), [{ role: "verifier", issue: null, pr: 523, cause: "pending-review" }]);
  assert.equal(pendingReviewJobs(e, snap([outside()], [{ number: 518, labels: names(["PendingReview"]) }]), []).length, 1);
  assert.deepEqual(pendingReviewJobs(e, snap([outside({ reviewItems: [approved] }), outside({ number: 524, headRefName: "fix/other" })], issues), []), [], "another open PR closes the issue too");
  assert.deepEqual(pendingReviewJobs(e, snap([outside({ reviewItems: [approved], closes: [] })], issues), []), [], "no closing reference: not linked");
  // The newest verifier run went to a decision after the head commit: the supervisor decides, no new verifier.
  assert.deepEqual(pendingReviewJobs(e, snap([openPr()]), [run("lost", { routed: { next: "decision" } })]), []);
  // ... unless the head moved after that run.
  assert.equal(pendingReviewJobs(e, snap([openPr(undefined, { headAt: "2026-12-06T09:50:00Z" })]), [run("lost", { routed: { next: "decision" } })]).length, 1);
  // A PR whose comments did not fit the snapshot is read live.
  e.gh = { issueItems: () => [trusted(pass)] };
  assert.deepEqual(pendingReviewJobs(e, snap([openPr(undefined, { complete: false })]), []), []);
});

test("publisher: an implementer's or planner's needs-user or failed keeps the issue's phase label and posts no Blocked marker (#771 AC-1)", async () => {
  const issues = { 171: { state: "open", labels: names(["Ready", "Size:S"]) }, 172: { state: "open", labels: names(["Working"]) }, 173: { state: "closed", labels: [] } };
  const gh = fakeGh();
  const moved = [];
  gh.json = (...a) => (a[0] === "api" ? issues[Number(/issues\/(\d+)/.exec(a[1])[1])] ?? null : null);
  gh.setState = (n, states, to) => moved.push([n, to, states.includes("Ready")]);
  const pub = makePublisher({ config, gh });
  const run = (issue, status, role = "implementer") => ({ run: `r${issue}${status}`, role, ref: { issue, pr: null }, result: { v: 1, role, issue, pr: null, status, next: status === "failed" ? "retry" : "maintainer", summary: "s", needs: status === "needs-user" ? "apm-flow doctor failed; run the apm-setup skill" : null, ...(role === "verifier" ? { head: "a".repeat(40) } : {}) }, delivery: { text: "" } });
  const res = await pub(run(171, "needs-user"));
  assert.equal(res.comment, "posted");
  assert.equal(res.state, undefined);
  assert.equal(res.blockedComment, undefined);
  assert.equal(res.engineBlocked, undefined);
  assert.equal(gh.issueItems(171).some((i) => i.body.includes("apm:blocked") || i.body.includes("apm:engine-blocked")), false);
  await pub(run(172, "failed"));
  await pub(run(171, "needs-user", "planner"));
  await pub(run(173, "failed"));
  await pub({ ...run(171, "needs-user", "verifier"), run: "v171" });
  assert.deepEqual(moved, [], "needs-user and failed never move an issue to Blocked");
});

test("pending review: a verifier starts only on a green head whose implementer handed over; red CI stops a live one (section 3)", async (t) => {
  const { pendingReviewJobs, stopRedVerifiers, startHold } = await import("../workflow/lib/engine/delivery.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ci-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = (conclusion, status = "COMPLETED") => ({ __typename: "CheckRun", name: "test", status, conclusion });
  const prOf = (checks) => ({ number: 9, headRefName: "agent/issue-5", headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: checks });
  const snapOf = (checks) => ({ issues: [{ number: 5, labels: [{ name: "PendingReview" }] }], prs: [prOf(checks)] });
  const archived = [];
  const engine = { dir, state: filesState(dir), config: { branchPrefix: "agent/issue-" }, now: () => Date.parse("2026-12-06T10:00:00Z"), backends: { memory: { archive: async (h) => archived.push(h.agentId) } } };
  // Green (or no checks at all): a verifier job.
  assert.equal(pendingReviewJobs(engine, snapOf([check("SUCCESS")]), []).length, 1);
  assert.equal(pendingReviewJobs(engine, snapOf([]), []).length, 1);
  // Pending: it waits. Red: no verifier on that head; the implementer's ci-fix comes first.
  assert.deepEqual(pendingReviewJobs(engine, snapOf([check(null, "IN_PROGRESS")]), []), []);
  assert.match(startHold(engine, snapOf([check(null, "IN_PROGRESS")]), { role: "verifier", pr: 9 }).why, /CI is still running/);
  assert.deepEqual(pendingReviewJobs(engine, snapOf([check("FAILURE")]), []), []);
  assert.equal(startHold(engine, snapOf([check("FAILURE")]), { role: "verifier", pr: 9 }).red, true);
  // The issue's implementer is mid-turn: its handover is not final, no verifier yet.
  impl.bindAgent(filesState(dir), 5, { agent: { kind: "memory", agentId: "i5" } }, "test", engine.now());
  impl.beginTurn(filesState(dir), 5, { run: "t1", kind: "revise", head: null, events: [] }, engine.now());
  assert.match(startHold(engine, snapOf([check("SUCCESS")]), { role: "verifier", pr: 9 }).why, /in a revise turn/);
  assert.deepEqual(pendingReviewJobs(engine, snapOf([check("SUCCESS")]), []), []);
  // A live verifier on a head that turned red is cancelled and its agent archived; one on a green head is left alone.
  const live = runs.newRun({ repo: "acme/widgets", issue: 5, pr: 9, role: "verifier", startedBy: { kind: "engine" }, backend: { kind: "memory" } }, engine.now());
  runs.createRun(dir, live, engine.now());
  runs.transition(dir, live.run, "starting", {}, engine.now());
  runs.updateRun(dir, live.run, { state: "running", backend: { kind: "memory", agentId: "v9" }, targetHead: "a".repeat(40) }, engine.now());
  assert.deepEqual(await stopRedVerifiers(engine, snapOf([check("SUCCESS")]), runs.listRuns(dir)), []);
  const out = await stopRedVerifiers(engine, snapOf([check("FAILURE")]), runs.listRuns(dir));
  assert.deepEqual(out.map((o) => o.run), [live.run]);
  assert.equal(runs.readRun(dir, live.run).state, "cancelled");
  assert.deepEqual(archived, ["v9"]);
});

test("collect: AGY assistant-turn quota banner with idle status and null backend errors suspends immediately (#189)", async (t) => {
  const s = setup(t);
  s.engine.reportGraceMs = 30_000;
  const r = await verifierRun(s);
  runs.updateRun(s.dir, r.run, { provider: "agy:gemini" });
  s.mem.finish(r.run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h32m.", new Date(s.engine.now()).toISOString());
  const first = await tick(s.engine);
  assert.deepEqual(first.collected, [{ run: r.run, to: "suspended", pool: "agy:gemini" }]);
  const saved = runs.readRun(s.dir, r.run);
  assert.equal(saved.state, "suspended");
  assert.equal(saved.delivery?.asks ?? 0, 0);
  assert.equal(s.mem.sent.length, 0);
  assert.equal(saved.note, "queued: quota on agy:gemini", "a wait in place, no decision");
});

test("collect: quota-induced failed report is intercepted as suspended rather than published as Blocked (#196)", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
  const s = setup(t, { publisher: true, gh, prs: [openPr()] });
  const started = (await tick(s.engine)).started;
  assert.equal(started.length, 1);
  const run = started[0].run;
  s.mem.finish(run, report({ role: "verifier", pr: 30, issue: null, status: "failed", next: "retry", head: HEAD, summary: "You've hit your weekly limit · resets Dec 9 at 12pm" }), new Date(s.engine.now()).toISOString());
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.collected, [{ run, to: "suspended", pool: "claude" }]);
  assert.equal(runs.readRun(s.dir, run).state, "suspended");
  assert.equal(gh.issueItems(30).length, 0);
});

test("collect: a failed report whose summary only mentions quota is published, not suspended (#255, #17)", async (t) => {
  const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
  const s = setup(t, { publisher: true, gh, prs: [openPr()] });
  const run = (await tick(s.engine)).started[0].run;
  s.mem.finish(run, report({ role: "verifier", pr: 30, issue: null, status: "failed", next: "retry", head: HEAD, summary: "Tests failed: quota exceeded handling in parser is wrong" }), new Date(s.engine.now()).toISOString());
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.collected.filter((c) => c.to === "suspended"), []);
  assert.notEqual(runs.readRun(s.dir, run).state, "suspended");
});

test("collect: a provider banner only counts as the end of a turn (#255, #18)", async () => {
  const { assistantQuotaRejection } = await import("../workflow/lib/engine/recovery.mjs");
  const now = Date.parse("2026-12-08T10:00:00Z");
  const at = "2026-12-08T09:55:00Z";
  const banner = "Individual quota reached. Please upgrade your subscription to increase your limits.";
  // A pasted log line in the middle of a short turn is not a banner.
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "m1", at, text: `The log said:\nQuota exceeded for project x\nso I retried and it passed.` }, {}, now), null);
  // A banner on the last line of a long turn is found, even when the last paragraph is over 600 characters.
  const long = `${"Working on the change. ".repeat(40)}\n${banner}`;
  assert.ok(long.length > 600);
  assert.ok(assistantQuotaRejection("agy:gemini", { id: "m2", at, text: long }, {}, now));
  // A long turn whose last line is generic prose that starts like a banner is not one.
  const prose = `${"Working on the change.\n".repeat(40)}Quota exceeded errors are now retried with backoff.`;
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "m4", at, text: prose }, {}, now), null);
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "m5", at, text: `${"More work.\n".repeat(60)}You have reached your decision point: pick A or B.` }, {}, now), null);
  const longPara =`${"Details of the work.\n".repeat(40)}${banner}`;
  assert.ok(assistantQuotaRejection("agy:gemini", { id: "m3", at, text: longPara }, {}, now));
});

test("collect: quota detection still suspends with the quota guard off and no usage report (#189, #196)", async (t) => {
  // Assistant quota banner, guard off, no usage report at all (the backend reports no usage).
  {
    const s = setup(t);
    s.engine.config = { ...config, quota: { ...config.quota, enabled: false } };
    s.engine.reportGraceMs = 30_000;
    s.mem.usage = () => null;
    assert.equal(fs.existsSync(path.join(s.dir, "usage.json")), false, "no cached usage report");
    const r = await verifierRun(s);
    runs.updateRun(s.dir, r.run, { provider: "agy:gemini" });
    s.mem.finish(r.run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h32m.", new Date(s.engine.now()).toISOString());
    const first = await tick(s.engine);
    assert.deepEqual(first.collected, [{ run: r.run, to: "suspended", pool: "agy:gemini" }]);
    assert.equal(runs.readRun(s.dir, r.run).state, "suspended");
    assert.equal(s.mem.sent.length, 0);
  }
  // Quota `failed` report, guard off, no usage report: suspended, never published as Blocked.
  {
    const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
    const s = setup(t, { publisher: true, gh, prs: [openPr()] });
    s.engine.config = { ...config, quota: { ...config.quota, enabled: false } };
    s.mem.usage = () => null;
    assert.equal(fs.existsSync(path.join(s.dir, "usage.json")), false, "no cached usage report");
    const started = (await tick(s.engine)).started;
    assert.equal(started.length, 1);
    const run = started[0].run;
    s.mem.finish(run, report({ role: "verifier", pr: 30, issue: null, status: "failed", next: "retry", head: HEAD, summary: "You've hit your weekly limit · resets Dec 9 at 12pm" }), new Date(s.engine.now()).toISOString());
    s.advance(30_000);
    const t1 = await tick(s.engine);
    assert.deepEqual(t1.collected, [{ run, to: "suspended", pool: "claude" }]);
    assert.equal(runs.readRun(s.dir, run).state, "suspended");
    assert.equal(gh.issueItems(30).length, 0);
  }
});

test("collect: stale turns, blockquotes, fenced code, and prose mentioning quota do not trigger false quota suspension", async () => {
  const { assistantQuotaRejection } = await import("../workflow/lib/engine/recovery.mjs");
  const now = Date.parse("2026-12-08T10:00:00Z");
  const run = { delivery: { dispatchedAt: "2026-12-08T09:50:00Z", previousTurn: "t0" } };
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "t0", at: "2026-12-08T09:55:00Z", text: "Individual quota reached. Please upgrade your subscription to increase your limits." }, run, now), null);
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "t1", at: "2026-12-08T09:45:00Z", text: "Individual quota reached. Please upgrade your subscription to increase your limits." }, run, now), null);
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "t2", at: "2026-12-08T09:55:00Z", text: "> Individual quota reached. Please upgrade your subscription to increase your limits." }, run, now), null);
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "t3", at: "2026-12-08T09:55:00Z", text: "```text\nIndividual quota reached. Please upgrade your subscription to increase your limits.\n```" }, run, now), null);
  assert.equal(assistantQuotaRejection("agy:gemini", { id: "t4", at: "2026-12-08T09:55:00Z", text: "I updated the parser so that the phrase Individual quota reached. Please upgrade your subscription to increase your limits. is handled cleanly in #248." }, run, now), null);
});

test("publisher: a planner's split is filed by the engine in the parent's approved state, with dependencies and a tracker, never twice (#298)", async () => {
  const { PLAN } = await import("./plan-helper.mjs");
  const children = [
    { key: "A", title: "Lint foundation", body: "Config, script and CI.", size: "M", dependsOn: [], type: "Task" },
    { key: "B", title: "Baseline for workflow/", body: "Fix what the rules find.", size: "M", dependsOn: ["A"] },
    { key: "C", title: "Repository constraints", body: "no-restricted-imports.", size: "S", dependsOn: ["A", 218] },
  ];
  const parent = { state: "open", labels: names(["Ready", "Size:L", "Priority:P2", "Area:Kit"]), body: "Adopt ESLint." };
  const gh = fakeGh();
  const filed = [];
  let next = 400;
  gh.json = (...a) => {
    if (a[0] === "api" && a[1] === "-X" && a[2] === "POST" && a[3] === "repos/{owner}/{repo}/issues") {
      const f = Object.fromEntries(a.slice(4).filter((x) => x !== "-f").map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
      const labels = a.slice(4).filter((x) => x.startsWith("labels[]=")).map((x) => x.slice(9));
      filed.push({ number: ++next, title: f.title, body: f.body, labels });
      return { number: next, id: 9000 + next };
    }
    if (a[0] === "api" && /issues\/218$/.test(a[1])) return { number: 218, id: 9218 };
    if (a[1]?.includes("blocked_by")) return [relations.filter((r) => r.startsWith(a[1].split("/").at(-3) + "/dependencies/"))
      .map((r) => ({ number: Number(r.split("=").at(-1)) - 9000 }))];
    if (/issues\/40[1-6]$/.test(a[1])) return { parent: 325, id: 9000 + Number(a[1].slice(-3)) };
    return a[0] === "api" && /issues\/325$/.test(a[1]) ? parent : null;
  };
  const relations = [];
  gh.gh = (...a) => {
    if (a[2] === "POST" && /sub_issues|blocked_by/.test(a[3])) relations.push(`${a[3].replace("repos/{owner}/{repo}/issues/", "")} ${a[5]}`);
    if (a[2] === "PATCH" && /issues\/325$/.test(a[3])) parent.body = a[5].slice("body=".length);
    return "";
  };
  gh.setState = () => {};
  const pub = makePublisher({ config, gh });
  const plan = { ...PLAN, size: "L", children };
  const run = (id) => ({ run: id, role: "planner", ref: { issue: 325, pr: null }, result: { v: 1, role: "planner", issue: 325, pr: null, status: "planned", next: "dispatch", summary: "s", needs: null }, delivery: { text: planText(plan) } });
  const out = await pub(run("p1"));
  assert.equal(out.stateError, undefined);
  assert.deepEqual(out.children, [{ key: "A", issue: 401, state: "Ready" }, { key: "B", issue: 402, state: "Ready" }, { key: "C", issue: 403, state: "Ready" }]);
  assert.deepEqual(filed[0].labels, ["Ready", "Size:M", "Priority:P2", "Area:Kit"]);
  assert.match(filed[1].body, /Part of #325\.\n\nDepends on #401$/);
  assert.match(filed[2].body, /Depends on #401\n\nDepends on #218$/);
  // Native relations: each child a sub-issue of the parent, blocked by its dependencies (ids, not numbers).
  assert.deepEqual(relations, [
    "325/sub_issues sub_issue_id=9401",
    "325/sub_issues sub_issue_id=9402", "402/dependencies/blocked_by issue_id=9401",
    "325/sub_issues sub_issue_id=9403", "403/dependencies/blocked_by issue_id=9401", "403/dependencies/blocked_by issue_id=9218",
  ]);
  assert.match(parent.body, /^Adopt ESLint\.\n\n## Children\n\n- \[ \] #401 Lint foundation <!-- apm:child A -->\n- \[ \] #402 .*\n- \[ \] #403 .*<!-- apm:child C -->$/);
  // Published again (a retry, or the same plan): nothing is filed twice.
  assert.deepEqual((await pub(run("p2"))).children, []);
  assert.equal(relations.length, 6);
  const missing = relations.pop();
  await pub(run("repair"));
  assert.equal(relations.length, 6);
  assert.equal(relations.at(-1), missing);
  assert.equal(filed.length, 3);
  // A parent in Backlog passes Backlog on.
  parent.body = "Adopt ESLint.";
  parent.labels = names(["Backlog", "Size:L"]);
  assert.deepEqual((await pub(run("p3"))).children.map((c) => c.state), ["Backlog", "Backlog", "Backlog"]);
  parent.body = "Adopt ESLint.";
  gh.openIssues = () => { throw new Error("lookup failed"); };
  await assert.rejects(pub(run("p4")), /lookup failed/);
  assert.equal(filed.length, 6);
  const fresh = run("p5");
  fresh.times = { reported: new Date(Date.now() - 1000).toISOString() };
  const snapshot = { at: new Date().toISOString(), issues: filed.slice(0, 3).map((i) => ({ ...i, parent: 325, blockedBy: [401, 218] })) };
  assert.deepEqual((await pub(fresh, { snap: snapshot })).children.map((c) => c.reused), [true, true, true]);
  assert.equal(filed.length, 6);
  parent.body = "Adopt ESLint.";
  let reads = 0;
  gh.openIssues = () => { reads++; return snapshot.issues; };
  await pub(run("p6"), { snap: snapshot });
  assert.equal(reads, 1);
  assert.equal(filed.length, 6);
});

test("publisher: a split parent goes Blocked (task breakdown) once its children are filed, and stays put when filing fails (#837)", async () => {
  const { PLAN } = await import("./plan-helper.mjs");
  const children = [
    { key: "A", title: "First", body: "One.", size: "M", dependsOn: [] },
    { key: "B", title: "Second", body: "Two.", size: "M", dependsOn: ["A"] },
  ];
  const plan = { ...PLAN, size: "L", children };
  const run = (id) => ({ run: id, role: "planner", ref: { issue: 325, pr: null }, result: { v: 1, role: "planner", issue: 325, pr: null, status: "planned", next: "dispatch", summary: "s", needs: null }, delivery: { text: planText(plan) } });
  for (const failAt of [null, 2, "paused"]) {
    let fail = failAt;
    const parent = { state: "open", labels: names([failAt === "paused" ? "Blocked" : "Ready", "Size:L"]), body: "Adopt it." };
    const gh = fakeGh();
    const moved = [];
    const posted = [];
    let next = 400;
    gh.json = (...a) => {
      if (a[0] === "api" && a[1] === "-X" && a[2] === "POST" && a[3] === "repos/{owner}/{repo}/issues") {
        if (++next - 400 === fail) throw new Error("boom");
        return { number: next, id: 9000 + next };
      }
      if (a[1]?.includes("blocked_by")) return [[{ number: 401 }]];
      if (/issues\/40[12]$/.test(a[1])) return { parent: 325, id: 9000 + Number(a[1].slice(-3)) };
      return a[0] === "api" && /issues\/325$/.test(a[1]) ? parent : null;
    };
    gh.gh = (...a) => {
      if (a[2] === "PATCH" && /issues\/325$/.test(a[3])) parent.body = a[5].slice("body=".length);
      return "";
    };
    gh.setState = (n, _group, state) => moved.push([n, state]);
    const items = [];
    gh.issueItems = () => items;
    gh.comment = (n, body) => { posted.push(body); items.push({ body }); return ""; };
    const store = { runtime: () => (failAt === "paused" ? [{ kind: "hold", paused: true, issue: 325 }] : []) };
    const pub = makePublisher({ config, gh, store });
    const blockers = () => posted.filter((b) => b.includes("apm:engine-blocked"));
    if (typeof failAt === "number") {
      await assert.rejects(pub(run("s-fail")), /boom/, "the failure leaves publish, so the step retries it");
      assert.deepEqual(moved, [], "the parent keeps its state");
      assert.equal(blockers().length, 0);
      fail = null;
      const out = await pub(run("s-retry"));
      assert.equal(out.children.length, 1, "the retry files only the child left");
      assert.deepEqual(moved, [[325, "Blocked"]]);
    } else if (failAt === "paused") {
      await pub(run("s-paused"));
      assert.equal(blockers().length, 1, "a paused parent gets the breakdown comment too");
    } else {
      const out = await pub(run("s-ok"));
      assert.deepEqual(moved, [[325, "Blocked"]]);
      assert.equal(out.state, "Blocked");
      assert.equal(blockers().length, 1);
      assert.match(blockers()[0], /task breakdown/);
      assert.match(blockers()[0], /<!-- apm:blocked -->/);
      // Published again: no second comment.
      await pub(run("s-again"));
      assert.equal(posted.filter((b) => b.includes("apm:engine-blocked")).length, 1);
    }
  }
});

test("publisher: a plan published for a Blocked issue moves it to Ready, except while its work is paused", async () => {
  const run = (id) => ({ run: id, role: "planner", ref: { issue: 325, pr: null }, result: { v: 1, role: "planner", issue: 325, pr: null, status: "planned", next: "dispatch", summary: "s", needs: null }, delivery: { text: planText() } });
  for (const [paused, expected] of [[false, [[325, "Ready"]]], [true, []]]) {
    const gh = fakeGh();
    const moved = [];
    gh.json = (...a) => (a[0] === "api" && /issues\/325$/.test(a[1]) ? { state: "open", labels: names(["Blocked", "Size:M"]) } : null);
    gh.setState = (n, _group, state) => moved.push([n, state]);
    const store = { runtime: () => (paused ? [{ kind: "hold", paused: true, issue: 325 }] : []) };
    await makePublisher({ config, gh, store })(run(`p-${paused}`));
    assert.deepEqual(moved, expected, `paused: ${paused}`);
  }
});

test("publisher: a Size label that is still the planner's start label is replaced by the plan's size, before the comment (#906)", async () => {
  const { PLAN } = await import("./plan-helper.mjs");
  const planRun = (id, extra = {}) => ({ run: id, role: "planner", ref: { issue: 325, pr: null }, result: { v: 1, role: "planner", issue: 325, pr: null, status: "planned", next: "dispatch", summary: "s", needs: null }, delivery: { text: planText({ ...PLAN, size: "M" }) }, ...extra });
  const setup = ({ label, labels = [label], failWrite = false, failReads = 0 }) => {
    const issue = { state: "open", labels: names(["Ready", ...labels]) };
    let reads = failReads;
    const gh = fakeGh();
    const events = [];
    const items = [];
    gh.json = (...a) => {
      if (a[0] === "api" && /issues\/325$/.test(a[1]) && reads-- > 0) throw new Error("502");
      return a[0] === "api" && /issues\/325$/.test(a[1]) ? issue : null;
    };
    gh.issueItems = () => items;
    gh.comment = (n, body) => { events.push("comment"); items.push({ body, login: "alice", bot: false }); return ""; };
    gh.setState = (n, group, state) => {
      if (!group.includes(state)) return;
      if (failWrite) throw new Error("boom");
      events.push(`label ${state}`);
      issue.labels = names(["Ready", state]);
    };
    return { issue, gh, events, items };
  };
  // AC-1: replaced first, then the comment; the plan is valid for the issue.
  const a = setup({ label: "Size:L" });
  const out = await makePublisher({ config, gh: a.gh })(planRun("p1", { sizeAtStart: "Size:L" }));
  assert.deepEqual(a.events, ["label Size:M", "comment"]);
  assert.equal(out.size, "Size:M");
  assert.deepEqual(a.issue.labels, names(["Ready", "Size:M"]));
  // AC-2: changed during planning, or no start label recorded: left alone, plan still posted.
  for (const extra of [{ sizeAtStart: "Size:S" }, {}, { sizeAtStart: null }]) {
    const b = setup({ label: "Size:L" });
    await makePublisher({ config, gh: b.gh })(planRun("p2", extra));
    assert.deepEqual(b.events, ["comment"]);
  }
  // AC-3: a failed write leaves publish with nothing posted; the retry sets the label and posts once.
  const c = setup({ label: "Size:L", failWrite: true });
  await assert.rejects(makePublisher({ config, gh: c.gh })(planRun("p3", { sizeAtStart: "Size:L" })), /boom/);
  assert.deepEqual(c.events, []);
  const retry = setup({ label: "Size:L" });
  await makePublisher({ config, gh: retry.gh })(planRun("p3", { sizeAtStart: "Size:L" }));
  assert.deepEqual(retry.events, ["label Size:M", "comment"]);
  // A failed read rejects the same way: nothing posted, and the retry sets the label and posts once.
  const flaky = setup({ label: "Size:L", failReads: 1 });
  const pubFlaky = makePublisher({ config, gh: flaky.gh });
  await assert.rejects(pubFlaky(planRun("p4", { sizeAtStart: "Size:L" })), /502/);
  assert.deepEqual(flaky.events, []);
  await pubFlaky(planRun("p4", { sizeAtStart: "Size:L" }));
  assert.deepEqual(flaky.events, ["label Size:M", "comment"]);
  // A label added during planning (both labels on the issue) stays; a half-done replacement is finished.
  const both = setup({ label: "Size:L", labels: ["Size:L", "Size:S"] });
  await makePublisher({ config, gh: both.gh })(planRun("p5", { sizeAtStart: "Size:L" }));
  assert.deepEqual(both.events, ["comment"]);
  const half = setup({ label: "Size:M", labels: ["Size:M", "Size:L"] });
  await makePublisher({ config, gh: half.gh })(planRun("p6", { sizeAtStart: "Size:L" }));
  assert.deepEqual(half.events, ["label Size:M", "comment"]);
  // Once this run's comment is posted, a relabel back to the start label is not overwritten on a retry.
  const again = setup({ label: "Size:L" });
  const pubAgain = makePublisher({ config, gh: again.gh });
  await pubAgain(planRun("p7", { sizeAtStart: "Size:L" }));
  again.issue.labels = names(["Ready", "Size:L"]);
  await pubAgain(planRun("p7", { sizeAtStart: "Size:L" }));
  assert.deepEqual(again.events, ["label Size:M", "comment"]);
  assert.deepEqual(again.issue.labels, names(["Ready", "Size:L"]));
});

test("dependencies: GitHub's native blocked-by comes first, the body's Depends on lines only without it (#298)", async () => {
  const { issueDependencies, queueOrder } = await import("../workflow/lib/protocol.mjs");
  const { normalizeIssue } = await import("../workflow/lib/engine/snapshot.mjs");
  const P = "Depends on #(\\d+)";
  assert.deepEqual(issueDependencies({ number: 5, body: "Depends on #3", blockedBy: [4, 5] }, P), [4], "native wins, without itself");
  assert.deepEqual(issueDependencies({ number: 5, body: "Depends on #3\nDepends on #3", blockedBy: [] }, P), [3], "no native relation: the body");
  assert.deepEqual(issueDependencies("Depends on #7", P), [7]);
  // The snapshot carries the native relations.
  const n = normalizeIssue({ number: 9, title: "t", body: "", labels: { nodes: [] }, comments: { totalCount: 0, nodes: [] }, blockedBy: { nodes: [{ number: 8 }] }, parent: { number: 1 } });
  assert.deepEqual([n.blockedBy, n.parent], [[8], 1]);
  // Picking: an issue blocked natively by an open issue waits, though its body names none.
  const catalog = [{ name: "Priority:P1", group: "priority" }];
  assert.deepEqual(queueOrder([{ number: 9, body: "", labels: [], blockedBy: [8] }, { number: 10, body: "", labels: [] }], { open: new Set([8]), dependsPattern: P, catalog }).ready.map((r) => r.issue.number), [10]);
});

test("verifier head reconciliation (#710): pre-start live check, mismatch suppression, bounded retry, and persistent stall", async (t) => {
  const { checkVerifierStartHead, heldRun, pendingReviewJobs, reconcileVerifierHead, verifierMismatchStallKey } = await import("../workflow/lib/engine/delivery.mjs");
  const { readStalls } = await import("../workflow/lib/engine/stalls.mjs");
  const { readEvents } = await import("../workflow/lib/engine/store.mjs");
  const { publish, route } = await import("../workflow/lib/engine/tick.mjs");
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  const { openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  const { panelState } = await import("../workflow/lib/engine/panel.mjs");
  const OLD = "1".repeat(40);
  const NEW = "2".repeat(40);

  // AC-1: pre-start check in heldRun and fill/checkVerifierStartHead when live PR head differs from lagging snapshot.
  {
    let refreshed = 0;
    const refreshOptions = [];
    const gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft: false, headRefOid: NEW, labels: names(["PendingReview"]) } } });
    const h = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: OLD })], gh });
    h.engine.gh = gh;
    h.engine.github = {
      refresh: (opts) => {
        refreshed += 1;
        refreshOptions.push(opts);
        return { ...h.snapshot, prs: [openPr(["PendingReview"], { headRefOid: NEW, statusCheckRollup: [{ conclusion: "FAILURE", status: "COMPLETED" }] })] };
      },
    };
    const r = runs.createRun(h.dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run: "v-wait" }, h.engine.now()), h.engine.now());
    runs.transition(h.dir, r.run, "starting", { targetHead: OLD }, h.engine.now());
    const held = heldRun(h.engine, h.snapshot, runs.readRun(h.dir, r.run), h.engine.now());
    assert.equal(held?.stale, true, "heldRun cancels verifier waiting on stale targetHead when live head moved");
    assert.equal(runs.readRun(h.dir, r.run).state, "cancelled");

    const checked = await checkVerifierStartHead(h.engine, { role: "verifier", pr: 30 }, h.snapshot.prs[0], h.snapshot);
    assert.equal(refreshed, 1, "checkVerifierStartHead refreshes lagging snapshot");
    assert.deepEqual(refreshOptions, [{ force: true }], "the read must not return the cache that is known stale");
    assert.equal(checked.pr.headRefOid, NEW);
    assert.equal(checked.defer, null);

    // fill() refreshes the snapshot and re-evaluates startHold on the live head (which is red -> dropped, not started).
    const filled = await fill(h.engine, [{ role: "verifier", issue: 12, pr: 30, cause: "test" }], h.snapshot);
    assert.equal(filled.started.length, 0, "verifier is not started against stale snapshot");
    assert.equal(filled.dropped.length, 1, "startHold re-evaluated on refreshed live head drops red head");
  }

  // AC-2 & AC-3: publisher suppresses actionable pass on lagging-snapshot push and push-during-verification,
  // preserves audit SHAs, schedules at most one re-verification, and stalls on persistent mismatch.
  {
    const gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft: false, headRefOid: NEW, labels: names(["PendingReview", "Verdict:Pass"]) } } });
    const h = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: OLD })], publisher: true, gh });
    h.engine.gh = gh;
    const r1 = await verifierRun(h, "v-lag");
    runs.updateRun(h.dir, r1.run, { targetHead: OLD }, h.engine.now());
    const rep1 = { v: 1, run: "v-lag", role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", needs: null, head: NEW, summary: "looks good" };
    runs.transition(h.dir, r1.run, "ended", {}, h.engine.now());
    runs.transition(h.dir, r1.run, "reported", { result: rep1, delivery: { text: `ok\n\`\`\`apm-report\n${JSON.stringify(rep1)}\n\`\`\`` } }, h.engine.now());
    await publish(h.engine, runs.listRuns(h.dir));
    const after1 = runs.readRun(h.dir, r1.run);
    assert.equal(after1.targetHead, OLD, "targetHead preserved unmodified for audit");
    assert.equal(after1.result.head, NEW, "result.head preserved unmodified for audit");
    assert.equal(after1.reconciliation?.status, "mismatch");
    assert.equal(after1.reconciliation?.reason, "stale-target-head");
    assert.equal(after1.delivery?.published?.comment, "suppressed-mismatch", "no actionable apm:report pass comment posted");
    assert.equal(after1.delivery?.published?.archived, true, "verifier agent still archived");
    assert.ok(!gh.prs[30].labels.some((l) => l.name === "Verdict:Pass"), "stale Verdict:Pass cleared");
    assert.equal(readEvents(h.dir, { kind: "verifier.head_mismatch" }).length, 1);

    // Push during verification: targetHead === reportedHead (OLD), liveHead === NEW.
    const rec2 = reconcileVerifierHead({ targetHead: OLD, result: { head: OLD } }, { liveHead: NEW, now: h.engine.now() });
    assert.equal(rec2.status, "mismatch");
    assert.equal(rec2.reason, "head-moved-during-verification");

    // First mismatch routes to at most one eligible re-verification, emitting no ready-for-approval pass signal.
    const rt1 = route(h.engine, runs.listRuns(h.dir), h.snapshot);
    assert.equal(rt1.signals.some((s) => s.key === "run:v-lag:pass"), false, "no pass signal on mismatch");
    assert.equal(rt1.refreshSnapshot, true);
    assert.deepEqual(rt1.jobs, [{ role: "verifier", issue: 12, pr: 30, cause: `reconcile:v-lag:${NEW}` }]);

    // Mismatched run does not count as completed verification in pendingReviewJobs.
    const prNew = openPr(["PendingReview"], { headRefOid: NEW });
    assert.equal(pendingReviewJobs(h.engine, { ...h.snapshot, prs: [prNew] }, runs.listRuns(h.dir), []).length, 1);

    // Second/persistent mismatch on the same head schedules no further automatic run and records an explicit stall.
    const r2 = await verifierRun(h, "v-lag-2");
    runs.updateRun(h.dir, r2.run, { targetHead: OLD, startedBy: { kind: "engine", cause: `reconcile:v-lag:${NEW}` } }, h.engine.now());
    const rep2 = { v: 1, run: "v-lag-2", role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", needs: null, head: NEW, summary: "still mismatched" };
    runs.transition(h.dir, r2.run, "ended", {}, h.engine.now());
    runs.transition(h.dir, r2.run, "reported", { result: rep2, delivery: { text: `ok\n\`\`\`apm-report\n${JSON.stringify(rep2)}\n\`\`\`` } }, h.engine.now());
    await publish(h.engine, runs.listRuns(h.dir));
    const rt2 = route(h.engine, runs.listRuns(h.dir), { ...h.snapshot, prs: [prNew] });
    assert.equal(rt2.jobs.length, 0, "persistent mismatch schedules no further automatic run");
    assert.equal(readStalls(h.engine.state).some((s) => s.key === verifierMismatchStallKey(30)), true, "explicit mismatch stall recorded");
    assert.equal(pendingReviewJobs(h.engine, { ...h.snapshot, prs: [prNew] }, runs.listRuns(h.dir), []).length, 0, "pendingReviewJobs skips PR with open mismatch stall");
    const decisions = openStallDecisions(h.engine, { ...h.snapshot, prs: [prNew] });
    assert.equal(decisions.length, 1, "mismatch stall surfaces via openStallDecisions");
    const panel = panelState({ config, dir: h.dir, now: h.engine.now() });
    assert.ok(panel.runs.some((x) => x.run === "v-lag-2" && x.reconciliation?.status === "mismatch"), "panel exposes reconciliation status");
  }

  // Rate-limit guard: reconcile() forwards rateLimited to heldRun so livePrHead is not called during backoff.
  {
    const { reconcile } = await import("../workflow/lib/engine/tick.mjs");
    let ghCalls = 0;
    const gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft: false, headRefOid: NEW, labels: names(["PendingReview"]) } } });
    const origJson = gh.json.bind(gh);
    gh.json = (...a) => { ghCalls += 1; return origJson(...a); };
    const h = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: OLD })], gh });
    h.engine.gh = gh;
    const r = runs.createRun(h.dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run: "v-rl", backend: { kind: "memory" } }, h.engine.now()), h.engine.now());
    runs.transition(h.dir, r.run, "starting", { targetHead: OLD, startIntent: { job: { role: "verifier", issue: 12, pr: 30 }, decision: { provider: "memory" } } }, h.engine.now());
    await reconcile(h.engine, runs.listRuns(h.dir), h.snapshot, { rateLimited: true });
    assert.equal(ghCalls, 0, "reconcile skips livePrHead when rateLimited is true");
  }
});

test("pendingReviewJobs and heldRun: unverifiable heads, v3 stall route, and runtime holds (#718)", async (t) => {
  const { heldRun, pendingReviewJobs } = await import("../workflow/lib/engine/delivery.mjs");
  const { readReview } = await import("../workflow/lib/engine/reviews.mjs");
  const OLD = "1".repeat(40);
  const NEW = "2".repeat(40);

  // 1. pendingReviewJobs honors both routed.next=stall and decision on current head, allows obsolete/unverifiable heads, and respects runtime holds.
  {
    const h = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: NEW })] });
    const base = { repo: "acme/widgets", issue: 12, pr: 30, role: "verifier" };
    const mk = (id, patch) => ({
      ...runs.newRun({ ...base, run: id }, h.engine.now()),
      state: "lost",
      ...patch,
    });

    // Current-head failure with v3 routed.next="stall" blocks duplicate recovery.
    assert.deepEqual(pendingReviewJobs(h.engine, h.snapshot, [mk("v-curr-stall", { targetHead: NEW, routed: { next: "stall" } })], []), []);
    // Obsolete-head failure with routed.next="stall" allows recovery for NEW.
    assert.equal(pendingReviewJobs(h.engine, h.snapshot, [mk("v-old-stall", { targetHead: OLD, routed: { next: "stall" } })], []).length, 1);
    // Unverifiable-head quota failure with routed.next="stall" allows recovery for NEW.
    assert.equal(pendingReviewJobs(h.engine, h.snapshot, [mk("v-unverif", { targetHead: null, suspension: { pool: "claude", failures: 1 }, routed: { next: "stall" } })], []).length, 1);

    // Runtime hold on the PR suppresses pendingReviewJobs even when obsolete.
    h.engine.store = { runtime: () => [{ id: "h1", kind: "hold", pr: 30, by: "alice", reason: "manual hold" }] };
    assert.deepEqual(pendingReviewJobs(h.engine, h.snapshot, [mk("v-old-held", { targetHead: OLD, routed: { next: "stall" } })], []), []);
  }

  // 2. heldRun cancels waiting verifier/reviewer runs with unverifiable targetHead and retargets reviewer slot.
  {
    const h = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: NEW })] });
    const v = runs.createRun(h.dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run: "v-nohead", backend: { kind: "memory" } }, h.engine.now()), h.engine.now());
    runs.transition(h.dir, v.run, "starting", { targetHead: null, startIntent: { job: { role: "verifier", issue: 12, pr: 30 }, decision: { provider: "memory" } } }, h.engine.now());
    const vHeld = heldRun(h.engine, h.snapshot, runs.readRun(h.dir, v.run), h.engine.now());
    assert.equal(vHeld?.stale, true);
    assert.equal(runs.readRun(h.dir, v.run).state, "cancelled");
    assert.equal(runs.readRun(h.dir, v.run).routed?.next, "none");

    h.engine.state.reviews.set(30, {
      v: 1, pr: 30, issue: 12, h0: OLD, at: new Date(h.engine.now()).toISOString(), planned: 1, why: "test", sent: false, released: null,
      slots: [{ i: 0, focus: "backend", paths: ["a.mjs"], status: "running", attempts: 0, providers: ["claude"], run: "rv-nohead", findings: [], summary: null, by: null }],
    });
    const rv = runs.createRun(h.dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", run: "rv-nohead", backend: { kind: "memory" }, startedBy: { cause: "review:pr-30:0:0" } }, h.engine.now()), h.engine.now());
    runs.transition(h.dir, rv.run, "starting", { targetHead: null, startIntent: { job: { role: "reviewer", issue: 12, pr: 30 }, decision: { provider: "memory" } } }, h.engine.now());
    const rvHeld = heldRun(h.engine, h.snapshot, runs.readRun(h.dir, rv.run), h.engine.now());
    assert.equal(rvHeld?.stale, true);
    assert.equal(runs.readRun(h.dir, rv.run).state, "cancelled");
    const slot = readReview(h.engine.state, 30).slots[0];
    assert.equal(slot.status, "pending");
    assert.equal(slot.head, NEW);
    assert.equal(slot.attempts, 1);
  }
});

test("reconcile: verifier failed report on a moved PR head refreshes snapshot and reschedules at most once, stalling on persistent mismatch", async (t) => {
  const newHead = "b".repeat(40);
  let refreshed = 0;
  const s = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: newHead })] });
  s.engine.github = {
    refresh: () => {
      refreshed += 1;
      return { ...s.snapshot, at: new Date(s.engine.now()).toISOString() };
    },
  };
  const r1 = await verifierRun(s, "v-moved-1");
  runs.updateRun(s.dir, r1.run, { targetHead: HEAD }, s.engine.now());
  s.mem.finish(r1.run, report({ role: "verifier", issue: 12, pr: 30, status: "failed", next: "retry", summary: "head mismatch", head: HEAD }));
  s.advance(30_000);
  const t1 = await tick(s.engine);
  assert.ok(refreshed >= 2, "snapshot refreshed on moved-head verifier failure");
  assert.equal(runs.readRun(s.dir, r1.run).routed?.next, "reconcile");
  const rescheduled = t1.started.map((x) => runs.readRun(s.dir, x.run)).find((x) => x?.role === "verifier");
  assert.ok(rescheduled, "reschedules one verifier run for the new head");
  // If the rescheduled run also fails with a mismatch on the same live head, stall instead of looping.
  runs.updateRun(s.dir, rescheduled.run, { targetHead: HEAD }, s.engine.now());
  s.mem.finish(rescheduled.run, report({ role: "verifier", issue: 12, pr: 30, status: "failed", next: "retry", summary: "head mismatch again", head: HEAD }));
  s.advance(30_000);
  const t2 = await tick(s.engine);
  assert.equal(runs.readRun(s.dir, rescheduled.run).routed?.next, "stall");
  assert.equal(t2.started.map((x) => runs.readRun(s.dir, x.run)).filter((x) => x?.role === "verifier").length, 0, "no second reschedule on persistent mismatch");
});

test("reconcile: verifier failed report reconciles against live PR head even when cached snapshot still lags", async (t) => {
  const newHead = "c".repeat(40);
  let refreshed = 0;
  // Cached snapshot still shows HEAD (A), while live GitHub has moved to newHead (B).
  const s = setup(t, { prs: [openPr(["PendingReview"], { headRefOid: HEAD })] });
  s.engine.gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft: false, headRefOid: newHead, labels: names(["PendingReview"]) } } });
  s.engine.github = {
    refresh: () => {
      refreshed += 1;
      const prs = [openPr(["PendingReview"], { headRefOid: refreshed > 1 ? newHead : HEAD })];
      return { ...s.snapshot, prs, at: new Date(s.engine.now()).toISOString() };
    },
  };
  const r1 = await verifierRun(s, "v-live-lag-1");
  runs.updateRun(s.dir, r1.run, { targetHead: HEAD }, s.engine.now());
  s.mem.finish(r1.run, report({ role: "verifier", issue: 12, pr: 30, status: "failed", next: "retry", summary: "head mismatch", head: HEAD }));
  s.advance(30_000);
  const t1 = await tick(s.engine);
  assert.ok(refreshed >= 1, "snapshot refreshed when live PR head moved ahead of cached snapshot");
  assert.equal(runs.readRun(s.dir, r1.run).routed?.next, "reconcile");
  const rescheduled = t1.started.map((x) => runs.readRun(s.dir, x.run)).find((x) => x?.role === "verifier");
  assert.ok(rescheduled, "reschedules verifier for the moved live head");
});

test("collect: the skills the run loaded are stored on a reported run; a failed read stores null and changes nothing (#1026)", async (t) => {
  for (const fail of [false, true]) {
    const s = setup(t);
    const r = await verifierRun(s, fail ? "v-fail" : "v-ok");
    const skills = [{ name: "asd-ste100", via: "skill-tool", at: "2026-12-06T10:01:00Z" }];
    if (fail) s.mem.failSkills(r.run);
    else s.mem.setSkills(r.run, skills);
    s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }));
    s.advance(30_000);
    await tick(s.engine);
    const got = runs.readRun(s.dir, r.run);
    assert.equal(got.state, "reported");
    assert.equal(got.result.status, "pass");
    assert.deepEqual(got.skills, fail ? null : { skills });
  }
});

test("collect: a no_report run also records its skills (#1026)", async (t) => {
  const s = setup(t);
  const r = await verifierRun(s);
  s.mem.setSkills(r.run, [{ name: "oil-ui", via: "skill-file", at: "2026-12-06T10:01:00Z" }]);
  for (let i = 1; i <= 3; i++) {
    s.mem.finish(r.run, "no block");
    s.advance(30_000);
    await tick(s.engine);
  }
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "no_report");
  assert.deepEqual(got.skills.skills.map((x) => x.name), ["oil-ui"]);
});

test("collect: only a current structured model key error skips both re-asks", async (t) => {
  const { collect } = await import("../workflow/lib/engine/delivery.mjs");
  const error = "failed to construct executor: unknown model key retired: model not found";
  const { finalTurn } = await import("../workflow/lib/engine/backends/test-support.mjs");
  for (const kind of ["fatal", "prose", "stale", "previous", "other", "mixed", "untimed", "unidentified"]) {
    const s = setup(t);
    const r = await implementerRun(s);
    if (kind === "previous") {
      runs.updateRun(s.dir, r.run, { delivery: { dispatchedAt: new Date(s.engine.now()).toISOString(), previousTurn: "old" } });
    }
    const lastTurn = s.mem.lastTurn;
    s.mem.lastTurn = (handle) => {
      const turn = lastTurn(handle);
      if (!turn || kind === "prose") return turn;
      const failure = { item: { type: "error", message: error } };
      if (kind === "mixed") return finalTurn([
        { ...failure, timestamp: "2020-01-01T00:00:00Z" },
        { item: { type: "assistant_message", text: "progress" }, timestamp: turn.at },
      ]);
      if (kind === "untimed") return finalTurn([{ ...failure, turnId: "new" }]);
      if (kind === "unidentified") return finalTurn([failure]);
      return { ...turn, id: kind === "previous" ? "old" : turn.id, error: kind === "other" ? "model not found" : error,
        at: kind === "stale" ? "2020-01-01T00:00:00Z" : turn.at };
    };
    const immediate = kind === "fatal" || kind === "untimed";
    for (let i = 0; i < (immediate ? 1 : 3); i++) {
      s.mem.finish(r.run, kind === "prose" ? error : "", new Date(s.engine.now()).toISOString());
      s.advance(130_000);
      const ended = runs.transition(s.dir, r.run, "ended", {}, s.engine.now());
      await collect(s.engine, [ended]);
    }
    assert.equal(runs.readRun(s.dir, r.run).state, "no_report", kind);
    assert.equal(s.mem.sent.length, immediate ? 0 : 2, kind);
    if (kind === "fatal") {
      const { bindAgent } = await import("../workflow/lib/engine/implementers.mjs");
      const { route } = await import("../workflow/lib/engine/tick.mjs");
      const { readStalls } = await import("../workflow/lib/engine/stalls.mjs");
      bindAgent(s.engine.state, 12, { agent: r.backend }, "create", s.engine.now());
      s.engine.readLeftovers = () => ({ commits: ["abc123"] });
      const ended = runs.readRun(s.dir, r.run);
      route(s.engine, [ended]);
      route(s.engine, [ended]);
      const stalls = readStalls(s.engine.state);
      assert.equal(stalls.length, 1);
      assert.equal(stalls[0].cause, "executor-unknown-model-key");
      assert.match(stalls[0].reason, /model key is unknown/);
    }
  }
});

// An accepted design (the PR is no longer a draft) never goes back to DesignReview.
const implementerRun = async (s, run = "i1") => {
  const r = runs.createRun(s.dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "implementer", run }, s.engine.now()), s.engine.now());
  runs.transition(s.dir, r.run, "starting", {}, s.engine.now());
  const handle = s.mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "implementer", "apm.run": run }, idempotencyKey: run });
  return runs.transition(s.dir, r.run, "running", { backend: handle, cwd: s.wt }, s.engine.now());
};

test("collect: an implementer design-review report on a PR that is not a draft is re-asked, not recorded (#1089)", async (t) => {
  const s = setup(t);
  s.engine.gh = { json: (...args) => (args[0] === "pr" && args[1] === "view" ? { isDraft: false } : null) };
  const r = await implementerRun(s);
  const rep = { role: "implementer", issue: 12, pr: 30, run: r.run, status: "design-review", next: "maintainer" };
  s.mem.finish(r.run, report(rep));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(runs.readRun(s.dir, r.run).state, "running");
  assert.match(s.mem.sent[0].text, /design is accepted.*implement the planned change.*Then hand back `awaiting-approval`/s);
  // The same agent hands back awaiting-approval: it is recorded.
  s.mem.finish(r.run, report({ ...rep, status: "awaiting-approval", next: "verify" }));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(runs.readRun(s.dir, r.run).result.status, "awaiting-approval");
});

test("collect: an implementer design-review report on a draft PR still stands (#1089)", async (t) => {
  const s = setup(t);
  s.engine.gh = { json: (...args) => (args[0] === "pr" && args[1] === "view" ? { isDraft: true } : null) };
  const r = await implementerRun(s);
  s.mem.finish(r.run, report({ role: "implementer", issue: 12, pr: 30, run: r.run, status: "design-review", next: "maintainer" }));
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(s.mem.sent.length, 0);
  assert.equal(runs.readRun(s.dir, r.run).result.status, "design-review");
});

test("publish: an awaiting-approval handover moves an accepted DesignReview PR to PendingReview, a draft stays (#1089)", async (t) => {
  for (const [isDraft, expected] of [[false, "PendingReview"], [true, "DesignReview"]]) {
    const gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft, headRefOid: HEAD, labels: names(["DesignReview"]) } } });
    const json = gh.json.bind(gh);
    gh.setState = (n, states, to) => {
      const have = gh.json("api", `repos/{owner}/{repo}/issues/${n}`).labels.map((l) => l.name);
      if (!have.includes(to)) gh.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${n}/labels`, "-f", `labels[]=${to}`);
      for (const l of have.filter((x) => states.includes(x) && x !== to)) gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${n}/labels/${encodeURIComponent(l)}`);
    };
    gh.json = (...args) => (args[0] === "api" && /issues\/30$/.test(args[1]) ? { labels: gh.prs[30].labels } : json(...args));
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
    t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
    const mem = memoryBackend();
    const handle = mem.create({ labels: { "apm.run": "h1" }, idempotencyKey: `h1-${isDraft}` });
    const rep = { role: "implementer", issue: null, pr: 30, status: "awaiting-approval", next: "verify" };
    await makePublisher({ config, gh, backends: { memory: mem } })({ run: "h1", role: "implementer", ref: { pr: 30 }, cwd: wt, backend: handle, result: extractReport(block(rep)).report, delivery: { text: block(rep) } });
    assert.deepEqual(gh.prs[30].labels.map((l) => l.name), [expected]);
  }
});

test("publish: an accepted draft that still carries the old PendingDesign label moves on, and setState gets the name on GitHub (#2860)", async (t) => {
  const gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft: false, headRefOid: HEAD, labels: names(["PendingDesign"]) } } });
  const json = gh.json.bind(gh);
  gh.json = (...args) => (args[0] === "api" && /issues\/30$/.test(args[1]) ? { labels: gh.prs[30].labels } : json(...args));
  const moves = [];
  gh.setState = (n, _states, to, opts) => moves.push([n, to, opts?.have]);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const mem = memoryBackend();
  const handle = mem.create({ labels: { "apm.run": "h2" }, idempotencyKey: "h2" });
  const rep = { role: "implementer", issue: null, pr: 30, status: "awaiting-approval", next: "verify" };
  await makePublisher({ config, gh, backends: { memory: mem } })({ run: "h2", role: "implementer", ref: { pr: 30 }, cwd: wt, backend: handle, result: extractReport(block(rep)).report, delivery: { text: block(rep) } });
  assert.deepEqual(moves, [[30, "PendingReview", ["PendingDesign"]]]);
});

test("publish: a failed draft-state read still moves a Working target to PendingReview", async (t) => {
  const gh = fakeGh({ prs: { 30: { state: "OPEN", isDraft: false, headRefOid: HEAD, labels: names(["Working"]) } } });
  const json = gh.json.bind(gh);
  gh.json = (...args) => {
    if (args[0] === "pr" && args[1] === "view") throw new Error("gh: HTTP 502");
    return args[0] === "api" && /issues\/30$/.test(args[1]) ? { labels: gh.prs[30].labels } : json(...args);
  };
  gh.setState = (n, states, to) => {
    gh.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${n}/labels`, "-f", `labels[]=${to}`);
    for (const l of gh.prs[n].labels.map((x) => x.name).filter((x) => states.includes(x) && x !== to)) gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${n}/labels/${encodeURIComponent(l)}`);
  };
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const mem = memoryBackend();
  const handle = mem.create({ labels: { "apm.run": "h2" }, idempotencyKey: "h2" });
  const rep = { role: "implementer", issue: null, pr: 30, status: "awaiting-approval", next: "verify" };
  await makePublisher({ config, gh, backends: { memory: mem } })({ run: "h2", role: "implementer", ref: { pr: 30 }, cwd: wt, backend: handle, result: extractReport(block(rep)).report, delivery: { text: block(rep) } });
  assert.deepEqual(gh.prs[30].labels.map((l) => l.name), ["PendingReview"]);
});

test("collect: a refused design-review handover past the re-ask budget leaves the refusal on the run and names it in the stall", async (t) => {
  const s = setup(t);
  s.engine.reasks = 0;
  s.engine.gh = { json: (...args) => (args[0] === "pr" && args[1] === "view" ? { isDraft: false } : null) };
  const r = await implementerRun(s);
  s.mem.finish(r.run, report({ role: "implementer", issue: 12, pr: 30, run: r.run, status: "design-review", next: "maintainer" }));
  s.advance(30_000);
  await tick(s.engine);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "no_report");
  assert.match(got.delivery.refusal, /Ready for review, so its design is accepted/);
});

test("merged PR (#1120): a pre-merge snapshot admits no verifier or reviewer for a PR the engine merged", async (t) => {
  const { appendEvent } = await import("../workflow/lib/engine/store.mjs");
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  const h = setup(t, { prs: [openPr(["PendingReview"])] });
  assert.equal(pendingReviewJobs(h.engine, h.snapshot, [], []).length, 1, "control: without a merge event the verifier is made");
  appendEvent(h.dir, { kind: "merged", pr: 30, issue: 12, sha: "c".repeat(40) }, h.engine.now());
  h.advance(30_000);
  assert.deepEqual(pendingReviewJobs(h.engine, h.snapshot, [], []), [], "merged: no verifier, though the snapshot lists the PR open");
  assert.equal(pendingReviewJobs({ config, merges: {} }, h.snapshot, [], []).length, 1, "no engine state (the panel): unchanged");
  for (const kind of ["merge.unknown", "merge.failed"]) {
    const other = setup(t, { prs: [openPr(["PendingReview"])] });
    appendEvent(other.dir, { kind, pr: 30, head: HEAD }, other.engine.now());
    assert.equal(pendingReviewJobs(other.engine, other.snapshot, [], []).length, 1, `${kind} is not a merge`);
  }
  for (const role of ["verifier", "reviewer"]) {
    const out = await fill(h.engine, [{ role, issue: 12, pr: 30, cause: "test" }], h.snapshot);
    assert.equal(out.started.length, 0, role);
    assert.match(out.dropped[0].reason, /PR #30 was merged by the engine/, role);
  }
});

test("collect: a non-quota deliverMessage error keeps askIntent, logs collect.error, forwards tick errors, and collects later runs (#1628)", async (t) => {
  const { readEvents } = await import("../workflow/lib/engine/store.mjs");
  const s = setup(t);
  const r1 = await verifierRun(s, "v1");
  const r2 = await verifierRun(s, "v2");
  s.mem.finish(r1.run, "no block");
  s.mem.finish(r2.run, report({ role: "verifier", pr: 30, issue: null, run: r2.run, status: "pass", next: "maintainer", head: HEAD }));
  const origSend = s.mem.send.bind(s.mem);
  s.mem.send = (handle, text, opts) => {
    if (handle.agentId === r1.backend.agentId) throw new Error("socket hang up");
    return origSend(handle, text, opts);
  };
  s.advance(30_000);
  const res = await tick(s.engine);
  assert.equal(runs.readRun(s.dir, r1.run).state, "ended");
  assert.ok(runs.readRun(s.dir, r1.run).delivery?.askIntent?.id, "askIntent kept on non-quota error");
  assert.equal(runs.readRun(s.dir, r2.run).state, "reported", "later ended run is still collected in the same tick");
  assert.ok(res.collected.some((c) => c.run === r1.run && c.error === "socket hang up"));
  assert.ok(res.collected.some((c) => c.run === r2.run && c.to === "reported"));
  assert.ok(res.errors.some((e) => e.step === "collect" && e.error === `run ${r1.run}: socket hang up`));
  assert.ok(readEvents(s.dir).some((e) => e.kind === "collect.error" && e.run === r1.run && e.error === "socket hang up"));
});

test("collect: an ended run whose agent already runs a new turn goes back to running with no re-ask (#1984)", async (t) => {
  const s = await setup(t);
  const r = await verifierRun(s);
  s.mem.finish(r.run, "The wake-up of a background task started a turn.");
  // The agent is listed idle, so reconcile ends the run; it runs again when collect asks for its status.
  const status = s.mem.status;
  s.mem.status = async (handle) => ({ ...(await status(handle)), status: "running", activeTurn: { id: "t2" } });
  await tick(s.engine);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "running");
  assert.equal(got.delivery?.asks ?? 0, 0);
  assert.deepEqual(s.mem.sent, []);
});

// The Blocking count of a verifier report is kept on the run record.
const collectOne = async (s, run, text) => {
  s.mem.finish(run.run, text);
  s.advance(30_000);
  await tick(s.engine);
  return runs.readRun(s.dir, run.run);
};

test("collect: a verifier pass or fail with text keeps the Blocking count; 0 is a sample", async (t) => {
  const s = setup(t);
  const pass = await verifierRun(s);
  const got = await collectOne(s, pass, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: pass.run }, "### Blocking\n\nnone\n\n### Nits\n\n- a nit"));
  assert.equal(got.state, "reported");
  assert.equal(got.blocking, 0);
  const s2 = setup(t);
  const fail = await verifierRun(s2);
  const got2 = await collectOne(s2, fail, report({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD, run: fail.run }, "### Blocking\n\n- first\n- second\n  more of second\n- third\n\n### Nits\n\n- a nit"));
  assert.equal(got2.blocking, 3);
});

test("collect: a needs-user verifier report, and a reviewer report, keep no blocking field", async (t) => {
  const s = setup(t);
  const v = await verifierRun(s);
  const got = await collectOne(s, v, report({ role: "verifier", pr: 30, issue: null, status: "needs-user", next: "maintainer", needs: "Which one?", head: HEAD, run: v.run }, "### Blocking\n\n- first"));
  assert.equal(got.state, "reported");
  assert.equal(Object.hasOwn(got, "blocking"), false);
  const s2 = setup(t);
  const r = runs.createRun(s2.dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", run: "rv1" }, s2.engine.now()), s2.engine.now());
  runs.transition(s2.dir, r.run, "starting", {}, s2.engine.now());
  const handle = s2.mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "reviewer", "apm.run": "rv1" }, idempotencyKey: "rv1" });
  runs.transition(s2.dir, r.run, "running", { backend: handle, cwd: s2.wt }, s2.engine.now());
  const got2 = await collectOne(s2, r, report({ role: "reviewer", pr: 30, issue: null, status: "reviewed", next: "review", head: HEAD, run: r.run, findings: [] }, "### Blocking\n\n- first"));
  assert.equal(got2.state, "reported");
  assert.equal(Object.hasOwn(got2, "blocking"), false);
});

test("initialFindingOutcomes: stable open IDs for reviewer findings and verifier Blocking items, none for other runs (AC-1, AC-2)", async () => {
  const { initialFindingOutcomes } = await import("../workflow/lib/engine/delivery.mjs");
  const open = (id) => ({ id, status: "open", reason: null, resolvedByRun: null, resolvedAt: null });
  const reviewer = { run: "r1", role: "reviewer" };
  const found = [{ file: "a.mjs", scenario: "s", suggestion: "x" }, { file: "b.mjs", scenario: "t", suggestion: "y" }];
  assert.deepEqual(initialFindingOutcomes(reviewer, { status: "reviewed", findings: found }, ""), [open("r1:f1"), open("r1:f2")]);
  assert.deepEqual(initialFindingOutcomes(reviewer, { status: "reviewed", findings: [] }, ""), []);
  assert.equal(initialFindingOutcomes(reviewer, { status: "failed" }, ""), undefined);
  const verifier = { run: "v1", role: "verifier" };
  const text = "### Blocking\n- first\n  - nested detail\n- second\n\n### Nits\n- nit";
  assert.deepEqual(initialFindingOutcomes(verifier, { status: "fail" }, text), [open("v1:b1"), open("v1:b2")]);
  assert.deepEqual(initialFindingOutcomes(verifier, { status: "fail" }, "no section"), []);
  assert.equal(initialFindingOutcomes(verifier, { status: "pass" }, text), undefined);
  assert.equal(initialFindingOutcomes({ run: "i1", role: "implementer" }, { status: "awaiting-approval" }, text), undefined);
});

test("collect: a run reported again with another status drops the findingOutcomes of its first report (#2915)", async (t) => {
  const s = setup(t, { prs: [openPr()] });
  const r = await verifierRun(s);
  const blocking = "### Blocking\n- first\n- second\n";
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "fail", next: "implementer", head: HEAD, run: r.run }, blocking));
  s.advance(30_000);
  await collect(s.engine, [runs.transition(s.dir, r.run, "ended", {}, s.engine.now())]);
  assert.deepEqual(runs.readRun(s.dir, r.run).findingOutcomes.map((o) => o.id), [`${r.run}:b1`, `${r.run}:b2`]);
  // The publisher sent the report back: the run works again and reports a pass.
  runs.transition(s.dir, r.run, "running", {}, s.engine.now());
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }, "All checks pass."));
  s.advance(30_000);
  await collect(s.engine, [runs.transition(s.dir, r.run, "ended", {}, s.engine.now())]);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.result.status, "pass");
  assert.ok(!("findingOutcomes" in got), "a pass has no findingOutcomes");
});

test("collect: a run reported again with a non-sample status drops the blocking count of its first report", async (t) => {
  const s = setup(t, { prs: [openPr()] });
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD, run: r.run }, "### Blocking\n- first\n- second\n"));
  s.advance(30_000);
  await collect(s.engine, [runs.transition(s.dir, r.run, "ended", {}, s.engine.now())]);
  assert.equal(runs.readRun(s.dir, r.run).blocking, 2);
  runs.transition(s.dir, r.run, "running", {}, s.engine.now());
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "needs-user", next: "maintainer", needs: "Which one?", head: HEAD, run: r.run }, "### Blocking\n- first\n"));
  s.advance(30_000);
  await collect(s.engine, [runs.transition(s.dir, r.run, "ended", {}, s.engine.now())]);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.result.status, "needs-user");
  assert.ok(!("blocking" in got), "a needs-user report has no blocking count");
});

test("publisher: a privacy bounce takes the blocking count off the run", async (t) => {
  const s = setup(t, { publisher: true, gh: fakeGh({ prs: { 30: ghPr() } }) });
  s.engine.publisher = async () => {
    throw new Error("GitHub publication refused: possible private information (home path). Remove it locally and retry.");
  };
  const r = await verifierRun(s);
  s.mem.finish(r.run, report({ role: "verifier", pr: 30, issue: null, status: "pass", next: "maintainer", head: HEAD }, "### Blocking\n- first\n- second\n"));
  s.advance(30_000);
  await tick(s.engine);
  const got = runs.readRun(s.dir, r.run);
  assert.equal(got.state, "running", "bounced to the same session");
  assert.ok(got.delivery.sanitizeAttempts >= 1);
  assert.ok(!("blocking" in got), "the refused report leaves no count");
});

test("publisher: a reviewer run with top-level findingOutcomes publishes, and result.findings keeps its four keys (#2915)", async () => {
  const gh = fakeGh({ prs: { 30: ghPr(["PendingReview"]) } });
  const findings = [{ file: "src/a.mjs", line: 3, scenario: "two ticks take the lease", suggestion: "check the pid" }];
  const result = { v: 1, run: "rv1", role: "reviewer", issue: 12, pr: 30, status: "reviewed", next: "review", needs: null, summary: "one finding", head: HEAD, findings };
  const run = {
    run: "rv1", role: "reviewer", ref: { issue: 12, pr: 30 }, result,
    findingOutcomes: [{ id: "rv1:f1", status: "open", reason: null, resolvedByRun: null, resolvedAt: null }],
    delivery: { text: "One finding." },
  };
  const out = await makePublisher({ config, gh })(run);
  assert.equal(out.comment, "posted");
  assert.equal(gh.items.get(30).length, 1);
  assert.deepEqual(Object.keys(run.result.findings[0]).sort(), ["file", "line", "scenario", "suggestion"]);
});
