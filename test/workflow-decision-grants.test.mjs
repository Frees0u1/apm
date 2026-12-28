// Decision grants: a maintainer's answer that allows one command settles the permission request for the run that
// the answer starts, and only for that run (workflow/spec/permissions.md, "Decision grants").
import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { validateReport } from "../workflow/lib/report.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { applyProposedGrant, activeDecisionGrants, decisionIdsOf, proposeGrant } from "../workflow/lib/engine/decision-grants.mjs";
import { onPermission } from "../workflow/lib/engine/permissions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { askStep, dismissAsks } from "../workflow/lib/engine/asks.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";
import { config, issue, report, setup } from "./engine-tick-helper.mjs";

const WATCH = "npm view puppeteer --registry https://example.dev version";
// The command of the original bug report: a script of the worktree that watches the system temporary folder. The broker holds it as `escapes-worktree`.
const WATCH_TMP = "node .apm/tmp/watch.mjs /var/tmp/apm-watch";
const ctxBase = { worktree: "/r/.worktrees/issue-1", repo: "/r", commands: { test: "npm test" }, checks: {}, verification: [], now: Date.parse("2026-12-06T10:00:00Z") };
const bash = (command, id = "p1") => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
const grant = (over = {}) => ({ decision: "d-9", pattern: WATCH, until: ctxBase.now + 3600_000, ...over });
const ask = (role, request, decisionGrants, extra = {}, grants = []) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants, request, ctx: { ...ctxBase, decisionGrants, ...extra } });

test("broker: a decision grant settles the wait for its command with the decision rule, and nothing else", () => {
  assert.equal(ask("implementer", bash(WATCH), []).decision, "pending");
  const ok = ask("implementer", bash(WATCH), [grant()]);
  assert.deepEqual([ok.decision, ok.rule], ["approve", "decision:d-9"]);
  // Another command, another tool, a joined, redirected or hidden line: no match.
  assert.equal(ask("implementer", bash("npm view react --registry https://example.dev version"), [grant()]).decision, "pending");
  for (const line of [`${WATCH} && echo x`, `${WATCH}; echo x`, `${WATCH} > out.txt`, `${WATCH} $(echo x)`, `${WATCH} \`id\``]) {
    assert.notEqual(ask("implementer", bash(line), [grant({ pattern: `${WATCH}*` })]).rule, "decision:d-9", line);
  }
  assert.equal(ask("implementer", { id: "e", provider: "claude", name: "Edit", kind: "tool", input: { file_path: "/r/.worktrees/issue-1/a.js" } }, [grant({ pattern: "Edit *" })]).rule === "decision:d-9", false);
  // An expired grant, and one whose time is not a number, settle nothing.
  assert.equal(ask("implementer", bash(WATCH), [grant({ until: ctxBase.now })]).decision, "pending");
  assert.equal(ask("implementer", bash(WATCH), [grant({ until: "soon" })]).decision, "pending");
});

test("broker: a decision grant never overrides a deny at any tier, nor a held wait other than the user's own ask and a command that leaves the worktree", () => {
  const g = [grant({ pattern: "git push --force origin main" })];
  // Tier 0 and a kit rule deny; the grant is not consulted.
  assert.equal(ask("implementer", bash("git push --force origin main"), g).decision, "deny");
  assert.equal(ask("verifier", bash("npm test"), [grant({ pattern: "npm test" })]).decision, "deny");
  // A deny entry of the user (tier 1) wins; an allow entry is the user's, not the grant's.
  const denyEntry = { id: "e1", role: "*", pattern: WATCH, decision: "deny", source: "entries", by: "alice", at: "T" };
  assert.deepEqual([ask("implementer", bash(WATCH), [grant()], {}, [denyEntry]).decision, ask("implementer", bash(WATCH), [grant()], {}, [denyEntry]).rule], ["deny", "entry:e1"]);
  // The watch command leaves the worktree and is held as `escapes-worktree`; its own grant settles it, another grant does not.
  const held = ask("implementer", bash(WATCH_TMP), []);
  assert.deepEqual([held.decision, held.held], ["pending", "escapes-worktree"]);
  const settled = ask("implementer", bash(WATCH_TMP), [grant({ pattern: WATCH_TMP })]);
  assert.deepEqual([settled.decision, settled.rule], ["approve", "decision:d-9"]);
  assert.equal(ask("implementer", bash("node .apm/tmp/watch.mjs /var/tmp/other"), [grant({ pattern: WATCH_TMP })]).decision, "pending");
  // Another held wait stays held: spawning an agent; a read outside the worktree is a deny.
  assert.equal(ask("implementer", bash("cat /etc/hosts"), [grant({ pattern: "cat /etc/hosts" })]).rule === "decision:d-9", false);
  assert.equal(ask("implementer", bash("codex exec hi"), [grant({ pattern: "codex exec hi" })]).rule === "decision:d-9", false);
  // The user's own `ask` entry is the one wait the maintainer's newer answer for this run settles.
  const askEntry = { id: "e2", role: "*", pattern: WATCH, decision: "ask", source: "entries", by: "alice", at: "T" };
  assert.equal(ask("implementer", bash(WATCH), [], {}, [askEntry]).held, "user-ask");
  assert.equal(ask("implementer", bash(WATCH), [grant()], {}, [askEntry]).rule, "decision:d-9");
});

test("report: allows is { pattern, run: resume } on an option of the implementer or the planner, never with subscribe", () => {
  const block = (role, option) => ({ v: 1, role, issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Run it?", summary: "ok", options: [option, { id: "B", label: "No", does: "nothing" }] });
  const allows = { pattern: WATCH, run: "resume" };
  const opt = (extra) => ({ id: "A", label: "Yes", does: "run it", ...extra });
  for (const role of ["implementer", "planner"]) assert.deepEqual(validateReport(block(role, opt({ allows }))), [], role);
  assert.notDeepEqual(validateReport(block("verifier", opt({ allows }))), [], "the verifier has no allows");
  assert.notDeepEqual(validateReport(block("implementer", opt({ allows, subscribe: { signal: "main-green" } }))), []);
  for (const bad of [{ pattern: WATCH, run: "r1" }, { pattern: "", run: "resume" }, { pattern: "a\nb", run: "resume" }, { pattern: ` ${WATCH}`, run: "resume" }, { pattern: "x".repeat(161), run: "resume" }, { pattern: "*", run: "resume" }, { pattern: "n* x", run: "resume" }, { pattern: "?? *", run: "resume" }, { pattern: "{rm,ls} *", run: "resume" }, { pattern: "+([a-z]) *", run: "resume" }, { pattern: "[a-z]m x", run: "resume" },
    { pattern: "npm view \u202Eevil", run: "resume" }, { pattern: "npm\u200B view x", run: "resume" }, { pattern: "n\u200Bpm view x", run: "resume" }, { pattern: "npm\tview x", run: "resume" }, { pattern: "npm vièw", run: "resume" }, { pattern: `${WATCH} `, run: "resume" }, { pattern: WATCH }, { pattern: WATCH, run: "resume", extra: 1 }, "npm view"]) {
    assert.notDeepEqual(validateReport(block("implementer", opt({ allows: bad }))), [], JSON.stringify(bad));
  }
  // Old options keep their behavior.
  assert.deepEqual(validateReport(block("implementer", opt({}))), []);
});

// A needs-user report whose option A allows WATCH; the maintainer answers A; the answer starts the next turn.
const OPTS = (allows) => [{ id: "A", label: "Run it", does: "the watch command runs", ...(allows ? { allows } : {}) }, { id: "B", label: "Skip it", does: "the command is skipped" }];
const askGh = () => ({ issueItems: () => [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n" }], json: () => ({ state: "open", labels: [{ name: "Blocked" }] }), comment: () => {}, setState: () => {} });
async function answered(t, { allows = { pattern: WATCH, run: "resume" }, by = "alice", option = "A" } = {}) {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.mergeGh = askGh();
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Run the watch?", options: OPTS(allows) }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, option, { by });
  advance(1000);
  return { dir, mem, engine, advance, first, d };
}
const resumed = async (engine, first) => {
  for (let i = 0; i < 4; i++) {
    const started = (await tick(engine)).started.map((s) => s.run).filter((r) => r !== first);
    if (started.length) return started[0];
  }
  return null;
};

test("the answer binds its grant to the run it starts: the resumed run gets approve with the decision rule and no card opens (AC-3, AC-4)", async (t) => {
  const { dir, engine, first, d } = await answered(t, { allows: { pattern: WATCH_TMP, run: "resume" } });
  assert.equal(decisions.readDecision(dir, d.id).options.find((o) => o.id === "A").allows.pattern, WATCH_TMP);
  const second = await resumed(engine, first);
  assert.ok(second, "the answer started a run");
  const rec = runs.readRun(dir, second);
  assert.deepEqual(rec.decisionGrants.map((g) => [g.decision, g.pattern]), [[d.id, WATCH_TMP]]);
  assert.equal(decisions.readDecision(dir, d.id).grant.run, second);
  // The same command, sent again by the resumed run: held as `escapes-worktree` before, approved by the decision now.
  const res = onPermission(engine, { run: second }, bash(WATCH_TMP, "permission-1"), ctxBase);
  assert.deepEqual([res.decision, res.rule], ["approve", `decision:${d.id}`]);
  const ev = readEvents(dir).filter((e) => e.kind === "permission" && e.run === second);
  assert.deepEqual(ev.map((e) => [e.decision, e.rule]), [["approve", `decision:${d.id}`]]);
  assert.equal(decisions.openDecisions(dir).filter((x) => x.kind !== "ask").length, 0);
  // The asking run, which ended, has no grant; another command waits as before.
  assert.equal(onPermission(engine, { run: first }, bash(WATCH_TMP, "permission-2"), ctxBase).decision, "pending");
  assert.equal(onPermission(engine, { run: second }, bash("npm view react --registry https://example.dev version", "permission-3"), ctxBase).decision, "pending");
});

test("a replayed answer, a later retry or the other option binds nothing (AC-3)", async (t) => {
  const { dir, engine, first, d } = await answered(t);
  const second = await resumed(engine, first);
  const rec = runs.readRun(dir, second);
  // Replay: the decision is bound already.
  assert.equal(decisions.bindGrant(dir, d.id, rec, { authorized: () => true, now: engine.now() }), null);
  // Another run of the same issue (a retry) gets nothing, even when the same event reaches it.
  const retry = { ...rec, run: "retry-run" };
  assert.equal(decisions.bindGrant(dir, d.id, retry, { authorized: () => true, now: engine.now() }), null);
  assert.deepEqual(decisionIdsOf({ turn: { events: [{ key: `decision:${d.id}` }, { key: "start:x" }] }, cause: "decision:d-77" }).sort(), [d.id, "d-77"].sort());
});

test("a card without allows, the other option, an agent's answer or another issue's run binds nothing", async (t) => {
  const plain = await answered(t, { allows: null });
  assert.equal(runs.readRun(plain.dir, await resumed(plain.engine, plain.first)).decisionGrants, undefined);
  const other = await answered(t, { option: "B" });
  assert.equal(runs.readRun(other.dir, await resumed(other.engine, other.first)).decisionGrants, undefined);
  const { dir, engine, d } = await answered(t);
  const stranger = { run: "x", role: "implementer", ref: { issue: 99 } };
  assert.equal(decisions.bindGrant(dir, d.id, stranger, { authorized: () => true, now: engine.now() }), null, "another issue");
  assert.equal(decisions.bindGrant(dir, d.id, { ...stranger, ref: { issue: 12 }, role: "reviewer" }, { authorized: () => true, now: engine.now() }), null, "another role");
  assert.equal(decisions.bindGrant(dir, d.id, { ...stranger, ref: { issue: 12 } }, { authorized: () => false, now: engine.now() }), null, "not a maintainer's answer");
});

test("the grant ends with the run and 24 hours after the answer, whichever is first (AC-3, AC-5)", async (t) => {
  const { dir, engine, first, d } = await answered(t);
  const second = await resumed(engine, first);
  const rec = runs.readRun(dir, second);
  const answerAt = Date.parse(decisions.readDecision(dir, d.id).answer.at);
  const [g] = rec.decisionGrants;
  assert.equal(g.until, answerAt + decisions.GRANT_TTL_MS);
  assert.equal(activeDecisionGrants(rec, answerAt + decisions.GRANT_TTL_MS - 1).length, 1);
  assert.equal(activeDecisionGrants(rec, answerAt + decisions.GRANT_TTL_MS).length, 0, "24 hours");
  assert.equal(activeDecisionGrants({ ...rec, state: "recorded" }, answerAt + 1000).length, 0, "the run is over");
  // The broker reads the clock of the engine: past the limit the same request waits again.
  engine.now = () => answerAt + decisions.GRANT_TTL_MS + 1;
  assert.equal(onPermission(engine, { run: second }, bash(WATCH, "permission-9"), { ...ctxBase, now: undefined }).decision, "pending");
  // A bind after the limit gives nothing.
  assert.equal(decisions.bindGrant(dir, d.id, { ...rec, run: "late" }, { authorized: () => true, now: answerAt + decisions.GRANT_TTL_MS + 1 }), null);
});

// A supervisor's proposal for one active run: its own card, the maintainer's answer binds.
async function proposed(t) {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.mergeGh = askGh();
  const run = (await tick(engine)).started[0].run;
  return { dir, mem, engine, advance, run };
}

test("a supervisor's proposal opens a maintainer-only card on its own target; only the maintainer's allow binds the named run (AC-2)", async (t) => {
  const { dir, engine, run } = await proposed(t);
  const issueCard = (await import("../workflow/lib/engine/asks.mjs")).openAsk(engine, { run: "r-ask", ref: { issue: 12 }, delivery: {} }, { role: "implementer", status: "needs-user", needs: "Which?", options: OPTS(null), issue: 12 }, engine.now());
  const { decision, created } = proposeGrant(dir, { run, pattern: WATCH, reason: "the retry of the watch", by: "supervisor:s1" }, engine.now());
  assert.equal(created, true);
  assert.equal(decision.target, `run-${run}`);
  assert.equal(decisions.readDecision(dir, issueCard.id).status, "open", "the issue's question is not replaced");
  assert.equal(decision.maintainerOnly, true);
  assert.equal(decision.recommendation.option, "allow");
  // An agent cannot answer it.
  assert.throws(() => decisions.decide(dir, decision.id, "allow", { by: "supervisor:s1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  // The same proposal is not opened twice.
  assert.equal(proposeGrant(dir, { run, pattern: WATCH, reason: "again" }, engine.now()).created, false);
  decisions.decide(dir, decision.id, "allow", { by: "alice", maintainers: ["alice"], now: engine.now() });
  await askStep(engine, null);
  assert.deepEqual(runs.readRun(dir, run).decisionGrants.map((g) => [g.decision, g.pattern]), [[decision.id, WATCH]]);
  assert.equal(decisions.readDecision(dir, decision.id).status, "applied");
  assert.equal(onPermission(engine, { run }, bash(WATCH, "permission-5"), ctxBase).rule, `decision:${decision.id}`);
  // A repeat of the apply (a retry after a crash) adds nothing.
  applyProposedGrant(engine, decisions.readDecision(dir, decision.id));
  assert.equal(runs.readRun(dir, run).decisionGrants.length, 1);
});

test("a proposal for a run that is gone or over, a refusal and a decline give no grant (AC-2)", async (t) => {
  const { dir, engine, run } = await proposed(t);
  assert.throws(() => proposeGrant(dir, { run: "no-such", pattern: WATCH, reason: "x" }), /no run/);
  assert.throws(() => proposeGrant(dir, { run, pattern: "a\nb", reason: "x" }), /one command line of printable ASCII/);
  assert.throws(() => proposeGrant(dir, { run, pattern: "?? x", reason: "x" }), /glob syntax/);
  assert.throws(() => proposeGrant(dir, { run, pattern: WATCH, reason: " " }), /--reason/);
  const { decision } = proposeGrant(dir, { run, pattern: WATCH, reason: "x" }, engine.now());
  decisions.decide(dir, decision.id, "decline", { by: "alice", maintainers: ["alice"], now: engine.now() });
  await askStep(engine, null);
  assert.equal(runs.readRun(dir, run).decisionGrants, undefined);
  // The run ends before the answer: the card is dismissed and nothing binds.
  const second = proposeGrant(dir, { run, pattern: `${WATCH} x`, reason: "y" }, engine.now()).decision;
  runs.transition(dir, run, "cancelled", {}, engine.now());
  dismissAsks(engine, { issues: [issue(12, ["Working"])], prs: [] });
  assert.equal(decisions.readDecision(dir, second.id).status, "dismissed");
  assert.throws(() => proposeGrant(dir, { run, pattern: WATCH, reason: "z" }), /still active/);
});

test("describeDecision names the full pattern and the scope of an option that allows a command", async (t) => {
  const { dir, engine, run } = await proposed(t);
  const worker = decisions.describeDecision({ id: "d-5", kind: "ask", target: "issue-12", question: "Run it?", ref: { issue: 12 }, options: [{ id: "A", label: "Run it", effect: "runs the watch", allows: { pattern: WATCH, run: "resume" } }, { id: "B", label: "Skip", effect: "skips" }] });
  assert.match(worker, new RegExp(`A \\(Run it\\): runs the watch; allows \`${WATCH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\` for the run this answer starts, until it ends or 24 hours pass \\| B \\(Skip\\): skips\\.`));
  const { decision } = proposeGrant(dir, { run, pattern: WATCH, reason: "x" }, engine.now());
  assert.match(decisions.describeDecision(decision), new RegExp(`allows \`.+\` for run ${run}, until it ends`));
});

test("a supervisor's answer cannot bind a proposal: the card refuses an agent and the engine refuses a non-maintainer", async (t) => {
  const { dir, engine, run } = await proposed(t);
  const { decision } = proposeGrant(dir, { run, pattern: WATCH, reason: "x" }, engine.now());
  // Even an answer written straight into the store (no CLI check) binds nothing for a login that is no maintainer.
  decisions.decide(dir, decision.id, "allow", { by: "mallory", now: engine.now() });
  await askStep(engine, null);
  assert.equal(runs.readRun(dir, run).decisionGrants, undefined);
  assert.equal(decisions.readDecision(dir, decision.id).status, "open", "reopened for the maintainer");
  assert.equal(config.maintainers.includes("alice"), true);
});

test("apm-flow supervisor grant proposes through the CLI and refuses a missing run, a missing pattern or an unknown run", async (t) => {
  const { dir, engine, run } = await proposed(t);
  const out = [];
  const errs = [];
  const call = (rest, options = {}) => {
    const fail = (m) => (errs.push(m), 1);
    return runSupervisorCli({ sub: "grant", rest, dir, root: dir, flag: () => false, option: (name, d) => options[name] ?? d, fail, ctx: () => ({ config }), configStore: () => null, print: (x) => (out.push(x), 0), errPrint: () => {}, env: {} });
  };
  assert.equal(call([run], { "--pattern": WATCH, "--reason": "the retry" }), 0);
  assert.match(out.at(-1), /proposed decision d-\d+ for run /);
  assert.equal(call([run], { "--pattern": WATCH, "--reason": "the retry" }), 0);
  assert.match(out.at(-1), /already proposed/);
  assert.equal(call([], {}), 1);
  assert.equal(call([run], { "--pattern": "", "--reason": "x" }), 1);
  assert.equal(call(["no-such"], { "--pattern": WATCH, "--reason": "x" }), 1);
  assert.ok(engine);
});
