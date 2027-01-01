// `work handback` (engine/handback-check.mjs, engine/work.mjs): the CLI's checks before anything is recorded, and the
// engine's carry-out: bind the agent, re-verify a failed head, PendingReview, a Working issue with no PR, Manual last.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { checkCaller, formatHandback, handbackCheck, handbackCli } from "../workflow/lib/engine/handback-check.mjs";
import { isHandbackCard } from "../workflow/lib/engine/handback.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { listRuns } from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { readWorks, requestWork, workStep } from "../workflow/lib/engine/work.mjs";
import { reportComment } from "../workflow/lib/report.mjs";
import { planItem } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, maintainers: ["alice"], dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
const H1 = "1".repeat(40);
const T0 = Date.parse("2026-12-18T10:00:00Z");
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem()], complete: true });
const pr = (number, issueNo, labels = [], extra = {}) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "alice" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: H1, labels: labels.map((name) => ({ name })), comments: [], reviewItems: [], complete: true, ...extra });
const failReport = { body: reportComment(`Verdict.\n\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: 12, pr: 30, status: "fail", next: "implementer", needs: null, summary: "evidence", head: H1 })}\n\`\`\``), at: "2026-12-18T09:00:00Z", login: "alice", bot: false };

function setup(t, { issues, prs, verdict = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-work-handback-"));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-work-handback-root-")));
  t.after(() => [dir, root].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const wt = path.join(root, "wt12");
  fs.mkdirSync(wt);
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const calls = [];
  const mergeGh = {
    issueItems: () => (verdict ? [failReport] : []),
    comment: (n, body) => calls.push(["comment", n, body]),
    gh: (...args) => calls.push(["gh", ...args]),
    json: () => null,
    setState: (n, _s, state) => calls.push(["state", n, state]),
  };
  const engine = {
    dir, state: filesState(dir), config: { ...config, root }, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    git: () => `worktree ${root}\nHEAD a\nbranch refs/heads/main\n\nworktree ${wt}\nHEAD b\nbranch refs/heads/agent/issue-12\n`,
    launcher: { backend: "memory", build: (job) => ({ prompt: [`work on ${job.issue}`, ...impl.turnText(job.turn)].join("\n"), cwd: wt, title: "Fix it" }) },
    mergeGh,
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, snapshot, calls, wt, state: engine.state, advance: (ms) => (clock += ms) };
}
const agentIn = (s, extra = {}) => s.mem.plantAgent({ provider: "claude", model: "opus", cwd: s.wt, ...extra });
const request = (s, extra = {}) => requestWork(s.dir, { action: "handback", issue: 12, pr: 30, by: "alice", agent: null, ...extra }, T0);
const manualItems = () => ({ issues: [issue(12, ["Working", "Manual"])], prs: [pr(30, 12, ["Manual", "Working"])] });

test("handback: the agent is bound, then the state moves, then Manual goes (AC-1, AC-5)", async (t) => {
  const s = setup(t, manualItems());
  const agent = agentIn(s);
  let boundWhenManualWentOff = null;
  const gh = s.engine.mergeGh.gh;
  s.engine.mergeGh.gh = (...args) => {
    if (args.includes("DELETE")) boundWhenManualWentOff ??= impl.readBinding(s.state, 12)?.agent?.agentId ?? null;
    return gh(...args);
  };
  request(s, { agent: agent.agentId });
  const out = await workStep(s.engine, s.snapshot);
  assert.deepEqual(out, [{ issue: 12, action: "handback", done: true }]);
  const b = impl.readBinding(s.state, 12);
  assert.equal(b.agent.agentId, agent.agentId);
  assert.equal(b.agent.external, true);
  assert.equal(boundWhenManualWentOff, agent.agentId, "bound before Manual is removed");
  assert.deepEqual(s.calls.filter((c) => c[0] === "state"), [["state", 12, "PendingReview"], ["state", 30, "PendingReview"]]);
  const deletes = s.calls.filter((c) => c[0] === "gh").map((c) => c.at(-1));
  assert.deepEqual(deletes, ["repos/{owner}/{repo}/issues/12/labels/Manual", "repos/{owner}/{repo}/issues/30/labels/Manual"]);
  assert.ok(s.calls.findIndex((c) => c[0] === "state") < s.calls.findIndex((c) => c[0] === "gh"), "state moves before Manual");
  assert.equal(s.calls.filter((c) => c[0] === "comment").length, 1);
  assert.match(s.calls.find((c) => c[0] === "comment")[2], /^<!-- apm:handback -->/);
  assert.deepEqual(readWorks(s.dir), []);
});

test("handback: a later verifier fail goes to the bound agent and opens no card (AC-1)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr(30, 12, ["PendingReview"])] });
  const agent = agentIn(s);
  request(s, { agent: agent.agentId });
  await workStep(s.engine, s.snapshot);
  impl.postEvent(s.state, 12, { key: "revise:v2", kind: "revise", head: H1, source: "verifier", pr: 30, text: "failed again" }, T0);
  const t1 = await tick(s.engine);
  assert.deepEqual(decisions.openDecisions(s.dir).filter(isHandbackCard), []);
  assert.ok(t1.started.some((x) => x.job.role === "implementer"));
  assert.ok(s.mem.sent.some((m) => m.agentId === agent.agentId && /revise/.test(m.text)));
});

test("handback: a refused agent changes nothing and drops the request at the engine's re-check (AC-2)", async (t) => {
  const s = setup(t, manualItems());
  const archived = agentIn(s, { archived: true });
  request(s, { agent: archived.agentId });
  const out = await workStep(s.engine, s.snapshot);
  assert.equal(out[0].done, true);
  assert.match(out[0].refused, /archived/);
  assert.ok(!impl.readBinding(s.state, 12)?.agent, "nothing bound");
  assert.deepEqual(s.calls, [], "no label, no comment");
  assert.deepEqual(readWorks(s.dir), []);
});

test("handback: a draft PR gets no PendingReview; a PR already in PendingReview on both gets no move (AC-5)", async (t) => {
  const draft = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [pr(30, 12, ["Manual"], { isDraft: true })] });
  request(draft, { agent: agentIn(draft).agentId });
  await workStep(draft.engine, draft.snapshot);
  assert.deepEqual(draft.calls.filter((c) => c[0] === "state"), []);
  const done = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr(30, 12, ["PendingReview"])] });
  request(done, { agent: agentIn(done).agentId });
  await workStep(done.engine, done.snapshot);
  assert.deepEqual(done.calls.filter((c) => c[0] === "state"), []);
});

test("handback: a Working issue with no PR gets an implement turn for the named agent (AC-6)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [] });
  const agent = agentIn(s);
  request(s, { pr: null, agent: agent.agentId });
  await workStep(s.engine, s.snapshot);
  assert.deepEqual(impl.readBinding(s.state, 12).inbox.map((e) => [e.kind, e.source]), [["implement", "maintainer"]]);
  s.snapshot.issues[0] = issue(12, ["Working"]);
  const t1 = await tick(s.engine);
  assert.ok(t1.started.some((x) => x.job.role === "implementer" && x.job.issue === 12));
  assert.ok(s.mem.sent.some((m) => m.agentId === agent.agentId));
});

test("handback: with no agent the card asks, no agent starts and no orphan run is made (AC-6)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [] });
  request(s, { pr: null, agent: null });
  await workStep(s.engine, s.snapshot);
  s.snapshot.issues[0] = issue(12, ["Working"]);
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.started, []);
  assert.deepEqual([...s.mem.agents.values()].filter((a) => a.labels["apm.role"] === "implementer"), [], "no implementer agent");
  const cards = decisions.openDecisions(s.dir).filter(isHandbackCard);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].ref, { issue: 12, pr: null });
  assert.deepEqual(listRuns(s.dir).filter((r) => r.startedBy?.kind === "orphan"), [], "no orphan run");
});

test("handback: a fail on the current head drops the verifier's event and queues one verifier job for it (AC-7)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [pr(30, 12, ["Manual", "Working"])], verdict: true });
  const agent = agentIn(s);
  impl.postEvent(s.state, 12, { key: "revise:r1", kind: "revise", head: H1, source: "verifier", pr: 30, text: "evidence" }, T0);
  impl.postEvent(s.state, 12, { key: "m1", kind: "revise", head: null, source: "maintainer", pr: 30, text: "also this" }, T0);
  request(s, { agent: agent.agentId });
  await workStep(s.engine, s.snapshot);
  assert.deepEqual(impl.readBinding(s.state, 12).inbox.map((e) => e.key), ["m1"], "only the verifier's event is dropped");
  assert.deepEqual(readQueue(s.dir).map((q) => [q.job.role, q.job.pr, q.job.cause]), [["verifier", 30, `handback:12@${H1}`]]);
  // The same request again (a retry after a crash) queues no second job.
  request(s, { agent: agent.agentId });
  await workStep(s.engine, s.snapshot);
  assert.equal(readQueue(s.dir).length, 1);
});

test("handback: a requeued verifier revise event on the current head is still dropped (#2575)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [pr(30, 12, ["Manual", "Working"])], verdict: true });
  const agent = agentIn(s);
  impl.postEvent(s.state, 12, { key: "revise:requeued-r1", kind: "revise", head: H1, source: "verifier", pr: 30, text: "evidence" }, T0);
  impl.beginTurn(s.state, 12, { run: "r1", kind: "revise", head: H1, events: impl.readBinding(s.state, 12).inbox, pr: 30 }, T0);
  impl.requeueTurn(s.state, { run: "r1", role: "implementer", phase: "revise", ref: { issue: 12, pr: 30 } }, "lost", T0 + 1000);
  assert.equal(impl.readBinding(s.state, 12).inbox[0].head, null);
  assert.equal(impl.readBinding(s.state, 12).inbox[0].fromHead, H1);
  request(s, { agent: agent.agentId });
  await workStep(s.engine, s.snapshot);
  assert.deepEqual(impl.readBinding(s.state, 12).inbox, [], "requeued verifier revise event is dropped on handback");
  assert.deepEqual(readQueue(s.dir).map((q) => [q.job.role, q.job.pr, q.job.cause]), [["verifier", 30, `handback:12@${H1}`]]);
});

test("handback: a head with a pass or no verdict queues no verifier job", async (t) => {
  const s = setup(t, manualItems());
  request(s, { agent: agentIn(s).agentId });
  await workStep(s.engine, s.snapshot);
  assert.deepEqual(readQueue(s.dir), []);
});

test("checkCaller: a non-maintainer, an APM role and another agent are refused; an agent names itself (AC-3)", () => {
  assert.match(checkCaller(config, { login: "mallory" }, { agent: "a1" }).reason, /not a maintainer/);
  assert.match(checkCaller(config, { login: null }, { agent: "a1" }).reason, /not a maintainer/);
  assert.match(checkCaller(config, { login: "alice", role: "implementer" }, { agent: "a1" }).reason, /role implementer/);
  assert.match(checkCaller(config, { agentId: "self" }, { agent: "other" }).reason, /only itself/);
  assert.match(checkCaller(config, { agentId: "self" }, { noAgent: true }).reason, /itself/);
  assert.deepEqual(checkCaller(config, { agentId: "self" }, {}), { agent: "self", maintainer: false });
  assert.deepEqual(checkCaller(config, { agentId: "self", login: "alice" }, { agent: "self" }), { agent: "self", maintainer: true });
  assert.deepEqual(checkCaller(config, { login: "alice" }, { agent: "a1" }), { agent: "a1", maintainer: true });
  assert.deepEqual(checkCaller(config, { login: "alice" }, { noAgent: true }), { agent: null, maintainer: true });
  assert.match(checkCaller(config, { login: "alice" }, {}).reason, /--agent <id>, or --no-agent/);
  assert.match(checkCaller(config, { login: "alice" }, { agent: "a1", noAgent: true }).reason, /not both/);
});

// A read gh for the CLI check: the issue, the PR and its comments.
const readGh = ({ issueLabels = ["Working", "Manual"], prObj = pr(30, 12, ["Manual"]), verdict = false } = {}) => ({
  json: (...args) => {
    if (args[0] === "api" && args[1].includes("/contents/")) return { content: Buffer.from("verification: []\n").toString("base64") };
    if (args[0] === "pr" && args[1] === "view" && args.includes("body,baseRefName")) return { body: "", baseRefName: "main" };
    if (args[0] === "api") return args[1].endsWith("/issues/30") ? { number: 30, state: "open", labels: prObj.labels, pull_request: {} } : { number: 12, state: "open", labels: issueLabels.map((name) => ({ name })) };
    if (args[0] === "pr" && args[1] === "view") return { ...prObj, state: "OPEN", closingIssuesReferences: [] };
    if (args[0] === "pr" && args[1] === "list") return prObj ? [{ ...prObj, state: "OPEN" }] : [];
    throw new Error(`unexpected ${args.join(" ")}`);
  },
  list: () => [],
  issueItems: () => (verdict ? [failReport] : []),
});

test("handbackCheck: a Prototype: line that is not a design reference does not stop an ordinary PR (#2779)", async (t) => {
  const s = setup(t, manualItems());
  const agent = agentIn(s);
  const r = await handbackCheck(s.engine, readGh(), { target: 30, agent: agent.agentId, caller: { login: "alice" }, readInputs: () => ({ body: "Prototype: https://example.com/x", files: [], verification: [] }) });
  assert.deepEqual(r.missing, []);
  assert.equal(r.ok, true);
});

test("handbackCheck: a refused agent, missing evidence and a closed issue are reported and the check writes nothing (AC-2, AC-4, AC-8)", async (t) => {
  const s = setup(t, manualItems());
  const agent = agentIn(s);
  const before = fs.readdirSync(s.dir).sort();
  const caller = { login: "alice" };
  const ok = await handbackCheck(s.engine, readGh(), { target: 30, agent: agent.agentId, caller, readInputs: () => ({ body: "", files: [], verification: [] }) });
  assert.equal(ok.ok, true);
  assert.equal(ok.agent, agent.agentId);
  assert.deepEqual(ok.state.labels, { issue: ["Working", "Manual"], pr: ["Manual"] });
  assert.deepEqual(ok.actions, [`bind agent ${agent.agentId} as the implementer of #12 (a session APM did not create)`, "set PendingReview on #12 and PR #30", "remove Manual from the issue and its PR"]);
  assert.match(formatHandback(ok), /handing #12 back to agent/);
  const gone = await handbackCheck(s.engine, readGh(), { target: 30, agent: "mem-nope", caller, readInputs: () => ({ body: "", files: [], verification: [] }) });
  assert.equal(gone.ok, false);
  assert.match(gone.refused[0], /not found/);
  const verification = [{ name: "screenshots", paths: ["client/**"], artifact: "shots" }];
  const noEvidence = await handbackCheck(s.engine, readGh(), { target: 30, agent: agent.agentId, caller, readInputs: () => ({ body: "no sections", files: ["client/a.tsx"], verification }) });
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.missing.length, 1);
  assert.match(formatHandback(noEvidence), /missing: .*screenshots/);
  const checks = { "web-test": { command: "npm --prefix client test", paths: ["client/**"] } };
  const noCheck = await handbackCheck(s.engine, readGh(), { target: 30, agent: agent.agentId, caller, readInputs: () => ({ body: "## Verification: screenshots\nshots", files: ["client/a.tsx"], verification, checks }) });
  assert.equal(noCheck.ok, false, "a matched path-scoped check the body does not name stops the handback");
  assert.match(noCheck.missing.join(), /Check: web-test is missing/);
  const forced = await handbackCheck(s.engine, readGh(), { target: 30, agent: agent.agentId, caller, anyway: true, readInputs: () => ({ body: "no sections", files: ["client/a.tsx"], verification }) });
  assert.equal(forced.ok, true, "--anyway goes on");
  assert.equal(forced.missing.length, 1);
  const closed = readGh();
  const inner = closed.json;
  closed.json = (...a) => (a[0] === "api" && a[1].endsWith("/issues/12") ? { number: 12, state: "closed", labels: [] } : inner(...a));
  const stale = await handbackCheck(s.engine, closed, { target: 12, agent: agent.agentId, caller, readInputs: () => ({ body: "", files: [], verification: [] }) });
  assert.equal(stale.ok, false);
  assert.match(stale.state.problems[0], /closed/);
  assert.deepEqual(fs.readdirSync(s.dir).sort(), before, "no file written");
  assert.deepEqual(readWorks(s.dir), []);
});

test("handbackCheck: a PR number resolves to its issue; a fail on the head and a no-PR Working issue are planned (AC-6, AC-7, AC-8)", async (t) => {
  const s = setup(t, manualItems());
  const caller = { login: "alice" };
  const r = await handbackCheck(s.engine, readGh({ verdict: true }), { target: 30, noAgent: true, caller, readInputs: () => ({ body: "", files: [], verification: [] }) });
  assert.equal(r.state.issue, 12);
  assert.equal(r.state.verdict, "fail");
  assert.equal(r.agent, null);
  assert.ok(r.actions.some((a) => /queue one verifier job/.test(a)));
  const none = await handbackCheck(s.engine, readGh({ prObj: null }), { target: 12, noAgent: true, caller });
  assert.equal(none.state.pr, null);
  assert.ok(none.actions.some((a) => /decision card asks/.test(a)));
  const keys = Object.keys(none);
  assert.deepEqual(keys.sort(), ["actions", "agent", "missing", "ok", "refused", "state", "suggestions"]);
});

test("handback: the queued verifier job is admitted although the head already has a verdict (AC-7)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr(30, 12, ["PendingReview"])], verdict: true });
  const agent = agentIn(s);
  request(s, { agent: agent.agentId });
  await workStep(s.engine, s.snapshot);
  const t1 = await tick(s.engine);
  assert.ok(t1.started.some((x) => x.job.role === "verifier" && x.job.pr === 30), JSON.stringify({ started: t1.started, refused: t1.refused }));
});

// The command line with fakes: a refusal exits 1 and records nothing; --check records nothing; a pass records one request.
test("handbackCli: refusal exits 1 and records nothing, --check writes nothing, a pass records one request (AC-2, AC-8)", async (t) => {
  const s = setup(t, manualItems());
  const agent = agentIn(s);
  const run = async (flags, { login = "alice", agentId = null, target = 30 } = {}) => {
    const out = [];
    const err = [];
    const code = await handbackCli({
      target, flag: (n) => n in flags && flags[n] !== false, option: (n, d) => flags[n] ?? d, fail: (m) => { throw new Error(m); },
      ctx: () => ({ config: s.engine.config, gh: readGh() }), dirOf: () => s.dir, env: agentId ? { PASEO_AGENT_ID: agentId } : {}, login: () => login,
      withBackend: (_opts, fn) => fn(s.mem), makeEngine: () => s.engine, print: (m) => out.push(m), errPrint: (m) => err.push(m),
    });
    return { code, out, err };
  };
  const refused = await run({ "--agent": "mem-nope" });
  assert.equal(refused.code, 1);
  assert.match(refused.err.join("\n"), /refused: .*not found/);
  const stranger = await run({ "--agent": agent.agentId }, { login: "mallory" });
  assert.equal(stranger.code, 1);
  assert.match(stranger.err.join("\n"), /not a maintainer/);
  const checked = await run({ "--agent": agent.agentId, "--check": true, "--json": true });
  assert.equal(checked.code, 0);
  assert.equal(JSON.parse(checked.out[0]).agent, agent.agentId);
  assert.deepEqual(readWorks(s.dir), [], "nothing recorded so far");
  const ok = await run({ "--agent": agent.agentId });
  assert.equal(ok.code, 0);
  assert.deepEqual(readWorks(s.dir).map((w) => [w.action, w.issue, w.pr, w.by, w.agent]), [["handback", 12, 30, "alice", agent.agentId]]);
  assert.match(ok.out[0], /recorded/);
});

test("handback: the verifier job queued by the request is admitted in the same tick, though the snapshot showed Manual (finding 1)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["PendingReview", "Manual"])], prs: [pr(30, 12, ["PendingReview", "Manual"])], verdict: true });
  request(s, { agent: agentIn(s).agentId });
  const t1 = await tick(s.engine);
  assert.ok(t1.started.some((x) => x.job.role === "verifier" && x.job.pr === 30), JSON.stringify({ started: t1.started, refused: t1.refused }));
  assert.ok(!readQueue(s.dir).some((q) => q.job.role === "verifier"), "the job left the queue because it started, not because it was refused");
});

test("handback: --no-agent on a Working issue APM worked on before still opens the card and sends no turn (finding 2)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [] });
  const old = agentIn(s, { labels: { "apm.run": "old" } });
  impl.bindAgent(s.state, 12, { agent: { kind: "memory", agentId: old.agentId }, provider: "claude", model: "opus", thinking: null, worktree: s.wt }, "create", T0);
  request(s, { pr: null, agent: null });
  await workStep(s.engine, s.snapshot);
  const t1 = await tick(s.engine);
  assert.deepEqual(t1.started.filter((x) => x.job.role === "implementer"), []);
  assert.equal(decisions.openDecisions(s.dir).filter(isHandbackCard).length, 1);
  assert.deepEqual(s.mem.sent.filter((m) => m.agentId === old.agentId), [], "the old session got no turn");
});

test("handback: --no-agent on a Working issue with a draft PR posts the event, so no orphan run is made (finding 3)", async (t) => {
  const s = setup(t, { issues: [issue(12, ["Working", "Manual"])], prs: [pr(30, 12, ["Manual"], { isDraft: true })] });
  request(s, { agent: null });
  await workStep(s.engine, s.snapshot);
  assert.deepEqual(impl.readBinding(s.state, 12).inbox.map((e) => e.kind), ["revise"]);
  assert.equal(impl.readBinding(s.state, 12).pr, 30);
  const t1 = await tick(s.engine);
  assert.deepEqual(listRuns(s.dir).filter((r) => r.startedBy?.kind === "orphan"), []);
  assert.equal(decisions.openDecisions(s.dir).filter(isHandbackCard).length, 1);
  assert.deepEqual(t1.started.filter((x) => x.job.role === "implementer"), []);
});

test("handbackCheck: an agent session whose gh login is not a maintainer's can hand back only from the issue's own worktree (finding 4)", async (t) => {
  const s = setup(t, manualItems());
  const inside = agentIn(s);
  const elsewhere = agentIn(s, { cwd: path.dirname(s.wt) });
  const args = (a) => ({ target: 30, agent: a.agentId, caller: { login: null, agentId: a.agentId }, readInputs: () => ({ body: "", files: [], verification: [] }) });
  assert.equal((await handbackCheck(s.engine, readGh(), args(inside))).ok, true);
  const spoof = await handbackCheck(s.engine, readGh(), args(elsewhere));
  assert.equal(spoof.ok, false);
  assert.match(spoof.refused[0], /does not work in #12's worktree/);
  // A maintainer's own gh login in an agent session needs no worktree match.
  const own = await handbackCheck(s.engine, readGh(), { ...args(elsewhere), caller: { login: "alice", agentId: elsewhere.agentId } });
  assert.equal(own.ok, true);
});
