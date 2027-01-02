// The supervisor as a decision agent and the usage-based quota (03 sections 3.5 and 3.7), against the in-memory backend.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { retireStaleCards } from "../workflow/lib/engine/supervisor-cards.mjs";
import { compile, modeFor, rolePolicy } from "../workflow/lib/policy.mjs";
import { unattendedAllow } from "../workflow/lib/config/commands.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { handoffTargets } from "../workflow/lib/engine/control.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { BRIEF_RETRY_BASE_MS, BRIEF_RETRY_MAX, answerSupervisorPermission, briefSupervisor, brokerSupervisor, findSupervisor, supervisorBrief, supervisorChoice, pinnedChoice } from "../workflow/lib/engine/supervisor-agent.mjs";
import { formatQuota, normalizeUsage, readUsage, syncManualQuotaPauses, syncQuotaPauses, usageFor, usageProviderStatus } from "../workflow/lib/engine/quota.mjs";
import { applyDecision } from "../workflow/lib/engine/stalled.mjs";
import { allSignals, enqueue, pendingSignals, permissionKey } from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readHealth, tick } from "../workflow/lib/engine/tick.mjs";
import { claimSession, editSession, readSession, releaseSession } from "../workflow/lib/supervisor-session.mjs";
import { bindAuthorizedAgent, bindClaimedAgent, isAuthorizedAgent, readMode, setMode, transferAuthorizedAgent } from "../workflow/lib/supervisor-mode.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { HELD_TEXT, heldFilings, readFilings } from "../workflow/lib/engine/filings.mjs";
import { kitDefaults } from "../shared/config-schema.mjs";
import { VERSION } from "../workflow/lib/skills.mjs";
import { validateConfig } from "../workflow/lib/config.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
// The kit's own apm-flow script: the only script the node form of apm-flow trusts.
const KIT = path.resolve(import.meta.dirname, "..", "bin", "apm-flow.mjs");
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [], complete: true });
const ask = (dir, key, now = T0) =>
  decisions.requestDecision(dir, {
    kind: "stalled", key, target: key, ref: { issue: 12 }, question: `What about ${key}?`,
    options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds the issue" }],
  }, now).decision;

function setup(t, { quota = {}, issues = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ov-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const config = { ...base, root: dir, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } }, quota: { ...base.quota, ...quota } };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".config"), XDG_STATE_HOME: path.join(dir, ".state") }, now: () => clock });
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs: [] };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, state: filesState(dir), config, store, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work on ${job.issue}`, cwd: "/tmp/wt", title: "Fix it" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, store, advance: (ms) => (clock += ms), now: () => clock };
}

const supervisors = (mem) => mem.list({ labels: { "apm.role": "supervisor" } });

test("contract: #2694: a bound Autopilot answer line holds no admin-ask card for the supervisor's own command", async (t) => {
  const { dir, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "bound", { now: T0 });
  const subject = "npm run screenshots";
  runs.createRun(dir, {
    ...runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "claude", run: "r1" }, T0),
    cwd: dir, state: "waiting", permissions: { shot: "pending" }, asks: { shot: { subject, rule: "needs:write" } },
    backend: { kind: "paseo", agentId: "worker" },
  }, T0);
  let id = 0;
  async function check(command, expected, agentId = "bound") {
    const q = { id: String(++id), name: "Bash", kind: "tool", input: { command } };
    await brokerSupervisor(engine, { handle: { agentId }, view: { labels: { "apm.role": "supervisor" }, requests: [q] } }, {
      status: async () => ({ requests: [] }),
      respondToPermission: async () => {},
    });
    const event = engine.state.events.read({ kind: "permission" }).find((e) => e.request === q.id);
    assert.equal(event.rule, expected, command);
    return event;
  }
  const answer = (verb, request = "shot", reason = "fixture") => `apm-flow supervisor answer r1 ${request} ${verb} --reason ${reason}`;
  // The target, whatever it is, never changes the broker's decision on the command: the CLI judges the worker action.
  for (const verb of ["allow", "deny", "ask"]) await check(answer(verb), "autopilot-authorized");
  await check(answer("allow", "missing"), "autopilot-authorized");
  for (const ineligible of ["", "npm run SCREENSHOTS", "npm run snapshot", "screencapture", "sh -c 'npm run screenshots'"]) {
    runs.updateRun(dir, "r1", { asks: { shot: { subject: ineligible, rule: "needs:write", held: "admin-ask" } } });
    const event = await check(answer("allow"), "autopilot-authorized");
    assert.equal(event.decision, "approve");
    assert.equal(event.held, undefined);
  }
  assert.equal(readSession(dir)?.asyncCards, undefined, "no card for the supervisor's own command");
  assert.equal(pendingSignals(dir).length, 0);
  // No new authority: an unbound session, a chained or substituted line, the npx and node forms, a user rule.
  await check(answer("allow"), "autopilot-unauthorized", "other");
  await check(answer("allow") + " | cat", "autopilot-shell-meta");
  await check(`cd x && ${answer("allow")}`, "autopilot-shell-meta");
  await check("npx " + answer("allow"), "autopilot-form");
  await check("node bin/apm-flow.mjs supervisor answer r1 shot allow --reason fixture", "autopilot-form");
  // A malformed answer line gets the usage text at once and no card.
  for (const bad of ["apm-flow supervisor answer r1 shot allow", "apm-flow supervisor answer r1 shot allow --reason", "apm-flow supervisor answer r1 shot allow --reason --x",
    "apm-flow supervisor answer r1 shot maybe --reason x", "apm-flow supervisor answer r1 allow --reason x"]) {
    const event = await check(bad, "autopilot-answer-usage");
    assert.equal(event.decision, "deny");
    assert.equal(event.async, undefined);
  }
  // Another administrative command keeps its hold.
  const admin = await check("apm-flow engine handoff r1", "manifest:engine handoff");
  assert.equal(admin.held, "admin-ask");
  engine.config.permissions = { ...engine.config.permissions, rules: { supervisor: [{ match: "command apm-flow supervisor answer *", decision: "ask" }] } };
  const asked = await check(answer("allow"), "manifest:supervisor answer");
  assert.notEqual(asked.decision, "approve");
  engine.config.permissions.rules = {};
  // Copilot has no rights at all.
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const copilot = await check(answer("allow"), "manifest:supervisor answer");
  assert.notEqual(copilot.decision, "approve");
});

const answerCard = (agentId = "bound", command = "apm-flow supervisor answer r1 shot allow --reason fixture", extra = {}) => ({
  agentId, command, expires: T0 + 3_600_000, ask: { subject: command, rule: "manifest:supervisor answer", held: "admin-ask", provider: "claude" },
  response: { behavior: "deny", message: "on hold" }, ...extra,
});

test("#2694: a card for an answer line retires once its target settles, also after a restart, and grants nothing late", async (t) => {
  const { dir, engine, store } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "bound", { now: T0 });
  const seed = (run, request, permissions) => runs.createRun(dir, {
    ...runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "claude", run }, T0),
    cwd: dir, state: "waiting", permissions, asks: { [request]: { subject: "npm run screenshots", rule: "needs:write" } },
    times: { admitted: new Date(T0).toISOString() },
    backend: { kind: "paseo", agentId: `w-${run}` },
  }, T0);
  seed("r1", "shot", { shot: "pending" });
  seed("r2", "other", { other: "pending" });
  const st = filesState(dir);
  const cards = {
    live: answerCard("bound", "apm-flow supervisor answer r2 other allow --reason fixture"),
    stale: answerCard(),
    plain: answerCard("bound", "apm-flow engine handoff r1"),
    done: answerCard("bound", "apm-flow supervisor answer r1 shot deny --reason x", { answer: "deny", expires: null }),
  };
  editSession(dir, () => ({ id: "s", host: "h", seen: new Date(T0).toISOString(), asyncCards: cards }), T0);
  for (const key of Object.keys(cards)) enqueue(st, { key: permissionKey("supervisor", key), kind: "permission", ref: null, text: key }, T0);
  assert.deepEqual(retireStaleCards(engine), [], "every target is still pending");
  assert.equal(readSession(dir).asyncCards.stale.retired, undefined);
  // The worker request is answered by the maintainer; the card for the supervisor's own line is moot.
  runs.updateRun(dir, "r1", { permissions: { shot: "approve" } });
  assert.deepEqual(retireStaleCards(engine), ["stale"]);
  assert.deepEqual(retireStaleCards(engine), [], "retired once");
  const after = readSession(dir).asyncCards;
  assert.equal(after.stale.retired, "target-settled");
  assert.equal(after.stale.expires, null);
  assert.equal(after.stale.command, cards.stale.command, "the record stays");
  for (const key of ["live", "plain", "done"]) assert.equal(after[key].retired, undefined, key);
  assert.equal(st.events.read({ kind: "permission.retired" }).length, 1);
  assert.deepEqual(allSignals(st).map((s) => s.key).sort(), ["live", "plain", "done"].map((k) => permissionKey("supervisor", k)).sort());
  assert.ok(!panelState({ config: engine.config, dir, store, now: T0 }).permissions.some((p) => p.request === "stale"), "the panel stops listing it");
  assert.ok(panelState({ config: engine.config, dir, store, now: T0 }).permissions.some((p) => p.request === "live"));
  // A late answer on the retired card grants nothing and sends nothing.
  await assert.rejects(answerSupervisorPermission(engine, "stale", "always", { by: "alice", backend: {} }), { code: "NOT_PENDING" });
  assert.deepEqual(store.grants(), []);
  assert.equal(readSession(dir).asyncCards.stale.answer, undefined);
  assert.equal(readSession(dir).asyncCards.stale.expires, null);
  // A late answer on a live card whose target vanished retires it first, without a grant, and never touches another card.
  runs.updateRun(dir, "r2", { permissions: { other: "approve" } });
  await assert.rejects(answerSupervisorPermission(engine, "live", "once", { by: "alice", backend: {} }), { code: "NOT_PENDING" });
  assert.equal(readSession(dir).asyncCards.live.retired, "target-settled");
  assert.equal(readSession(dir).asyncCards.live.expires, null);
  assert.equal(readSession(dir).asyncCards.plain.retired, undefined);
  assert.equal(readSession(dir).asyncCards.plain.answer, undefined);
  // The unrelated card still takes its one answer; a second answer is refused.
  assert.equal((await answerSupervisorPermission(engine, "plain", "once", { by: "alice", backend: {} })).answer, "once");
  await assert.rejects(answerSupervisorPermission(engine, "plain", "once", { by: "alice", backend: {} }), { code: "NOT_PENDING" });
});

test("#2693: the capture parser accepts allow-listed options, an empty value and a tail filter only", async () => {
  const { parseCapture } = await import("../workflow/lib/supervisor-gates.mjs");
  const npm = "npm run screenshots --";
  // The declarations of this repository's config, as the gate reads them from the base commit.
  const captures = [{ command: "npm run screenshots", heads: ["npm run screenshots", "node scripts/screenshots/run.mjs"], flags: ["--views", "--scenarios", "--themes", "--sizes", "--states"] }];
  const good = [
    "npm run screenshots", npm, "node scripts/screenshots/run.mjs",
    `${npm} --views stats`, `${npm} --scenarios ""`, `${npm} --scenarios ''`, `${npm} --themes light,dark`, `${npm} --sizes wide`,
    `${npm} --states live,history`, `${npm} --states stats-1 --views a --out .apm/tmp/after`,
    `${npm} --out .apm/tmp/after --views stats --scenarios "" 2>&1 | tail -15`,
    "npm run screenshots 2>&1 | tail -15", "npm run screenshots | tail -n 20", "node scripts/screenshots/run.mjs --views stats | tail -9999",
  ];
  for (const command of good) assert.ok(parseCapture(command, captures), command);
  assert.equal(parseCapture(`${npm} --out .apm/tmp/after --views stats`, captures).out, ".apm/tmp/after");
  assert.equal(parseCapture(`${npm} --views stats`, captures).out, undefined);
  const bad = [
    "npm run screenshots --views stats", `${npm} --views stats | sh`, `${npm} --views stats | tee x`, `${npm} | tail -15 | cat`,
    `${npm} > file`, `${npm} --views stats; id`, `${npm} --views stats && id`, `${npm} --views $(id)`, `${npm} --views \`id\``,
    `${npm} --views stats --views tasks`, `${npm} --views a/b`, `${npm} --views ..`, `${npm} --views ../x`, `${npm} --views`,
    `${npm} --views --out`, `${npm} --views -x`, `${npm} --views "a b"`, `${npm} --views Stats`,
    `${npm} --ref main`, `${npm} --open`, `${npm} --url https://example.org`, `${npm} --profile x`, `${npm} --page tokens`,
    `${npm} --frames press`, `${npm} --unknown x`, `${npm} --out ../outside`, `${npm} --out /tmp/x`, `${npm} --out .apm/tmp/a/b`,
    `${npm} --out .apm/tmp/a --out .apm/tmp/b`, `${npm}  --views stats`, `${npm} --views stats `,
    "npm run screenshots | tail -99999", "npm run screenshots | tail -15 ", "npm run screenshots 2>&1 | tail -n", "npm run screenshots |tail -15",
    "npm run screenshots\n--views stats", "sh -c 'npm run screenshots'", "node scripts/screenshots/run.mjs.sh", "", null,
  ];
  for (const command of bad) assert.equal(parseCapture(command, captures), null, String(command));
  // No declaration, or another declaration: nothing is accepted that the config does not name.
  for (const command of good) assert.equal(parseCapture(command), null, `no declaration: ${command}`);
  const other = [{ command: "./scripts/shots.sh", heads: ["./scripts/shots.sh"], flags: ["--pages"] }];
  assert.ok(parseCapture("./scripts/shots.sh --pages a,b --out .apm/tmp/x | tail -5", other));
  for (const command of ["npm run screenshots", "./scripts/shots.sh --views a", "./scripts/shots.sh --pages a --pages b", "./scripts/shots.sh.sh", "./scripts/shots.sh extra"]) assert.equal(parseCapture(command, other), null, command);
});

test("contract: #2513: the capture gate holds no pinned digest of the capture sources", () => {
  const source = fs.readFileSync(path.join(KIT_ROOT, "lib/supervisor-gates.mjs"), "utf8");
  assert.doesNotMatch(source, /\b[0-9a-f]{64}\b/);
});

test("contract: #2834: the capture gate fixes no capture folder, command head, option list or package script", () => {
  const source = fs.readFileSync(path.join(KIT_ROOT, "lib/supervisor-gates.mjs"), "utf8");
  assert.doesNotMatch(source, /scripts\/screenshots|"client"|"shared"|--views|--scenarios|--themes|--sizes|--states|npm run screenshots|scripts\?\.screenshots/);
});

test("supervisor: created without an approval when a decision is open, then briefs open decisions once while idle", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  assert.equal(await briefSupervisor(engine), null, "nothing to send");
  store.addRuntime({ kind: "rule", text: "Never land on Fridays", by: "alice" });
  const d1 = ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  assert.deepEqual(first.briefed, [d1.id]);
  const [agent] = supervisors(mem);
  assert.deepEqual(agent.labels, { "apm.repo": "acme/widgets", "apm.role": "supervisor" });
  const spec = mem.agents.get(agent.handle.agentId).spec;
  assert.deepEqual(spec.metadata, { "apm.role": "supervisor", "apm.repo": "acme/widgets" });
  assert.equal(spec.provider, supervisorChoice(engine.config).paseo.provider);
  assert.equal(spec.cwd, dir);
  assert.match(spec.prompt, /You are the APM supervisor for acme\/widgets/);
  assert.match(spec.prompt, /Never land on Fridays/);
  assert.match(spec.prompt, /apm-flow decide d-1 <retry\|hold>/);
  assert.match(spec.prompt, /apm-flow decide recommend/);
  assert.deepEqual(readSession(dir).agent, { kind: "memory", agentId: agent.handle.agentId, provider: "claude", at: new Date(T0).toISOString(), briefs: 1, version: VERSION });
  assert.equal(decisions.readDecision(dir, d1.id).briefed.agentId, agent.handle.agentId);
  assert.equal(await briefSupervisor(engine), null, "a decision is briefed once");

  // A busy supervisor gets the next decision on a later pass.
  const d2 = ask(dir, "run:r2:no_report");
  assert.deepEqual(await briefSupervisor(engine), { waiting: agent.handle.agentId });
  mem.agents.get(agent.handle.agentId).status = "idle";
  const second = await briefSupervisor(engine);
  assert.deepEqual([second.created, second.agentId, second.briefed], [false, agent.handle.agentId, [d2.id]]);
  const sent = mem.sent.filter((s) => s.text);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Decision d-2 /);
  assert.doesNotMatch(sent[0].text, /Decision d-1 /);
  assert.equal(supervisors(mem).length, 1, "one supervisor agent per repository");
});

test("supervisor: creating the supervisor confines the repo root before its first turn", async (t) => {
  const { dir, engine } = setup(t);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const file = path.join(dir, ".claude", "settings.local.json");
  assert.ok(fs.existsSync(file), "the supervisor confinement settings were written into the repo root");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const expected = compile(engine.config, "supervisor", "claude", placeholderValues(engine.config, dir));
  // Only the deny rules every role shares: the root's settings reach every worker's worktree, and a deny beats an allow.
  assert.ok(written.permissions.deny.includes("Bash(gh pr merge:*)") && written.permissions.deny.includes("Bash(git push --mirror:*)"));
  for (const rule of ["Bash(git push:*)", "Edit", "Write"]) assert.ok(expected.settings.permissions.deny.includes(rule) && !written.permissions.deny.includes(rule), `${rule} stays out of the root`);
  assert.ok(written.permissions.deny.every((rule) => expected.settings.permissions.deny.includes(rule)));
});

test("supervisor: a claiming session's own agent gets the brief; a gone engine agent is replaced", async (t) => {
  const { dir, mem, engine, advance, now } = setup(t);
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "a maintainer's chat" });
  mem.agents.get(session.agentId).status = "idle";
  claimSession(dir, { now: now(), paseoAgentId: session.agentId });
  ask(dir, "run:r1:lost");
  const r = await briefSupervisor(engine);
  assert.deepEqual([r.created, r.agentId], [false, session.agentId]);
  assert.match(mem.sent.at(-1).text, /Decision d-1 /);
  assert.equal(supervisors(mem).length, 0, "no engine supervisor while a session answers");

  // The session goes stale and is archived: the engine starts its own supervisor.
  advance(2 * 3600_000);
  mem.agents.get(session.agentId).archived = true;
  ask(dir, "run:r2:lost", now());
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, session.agentId);
  assert.deepEqual(next.briefed, ["d-1", "d-2"], "the decision the gone session never answered goes to its replacement");
  const prompt = mem.agents.get(next.agentId).spec.prompt;
  assert.match(prompt, /Decision d-1 /);
  assert.match(prompt, /Decision d-2 /);
  assert.equal(await briefSupervisor(engine), null, "both are briefed to the new agent");

  // That agent is archived in turn: a replacement starts.
  mem.agents.get(next.agentId).archived = true;
  const third = await briefSupervisor(engine);
  assert.equal(third.created, true);
  assert.notEqual(third.agentId, next.agentId);
  assert.deepEqual(third.briefed, ["d-1", "d-2"]);
  assert.match(supervisorBrief({ repo: "acme/widgets", decisions: decisions.openDecisions(dir) }), /No standing rules/);
});

test("supervisor: the engine's supervisor agent's requests are brokered under the supervisor policy; a maintainer's session is not", async (t) => {
  const { dir, mem, engine } = setup(t);
  ask(dir, "run:r1:lost");
  const { agentId } = await briefSupervisor(engine);
  const a = mem.agents.get(agentId);
  a.status = "idle";
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  a.requests.push(bash("q1", "apm-flow decide d-1 retry"), bash("q2", "gh pr merge 5 --squash"), bash("q3", "curl https://example.com"));
  ask(dir, "run:r2:lost");
  // q3 stays for the maintainer, so the agent is busy: d-2 waits.
  assert.deepEqual(await briefSupervisor(engine), { waiting: agentId });
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["q1", "allow"], ["q2", "deny"]]);
  assert.deepEqual(a.requests.map((q) => q.id), ["q3"]);
  assert.ok(pendingSignals(dir).some((s) => s.kind === "permission" && /curl/.test(s.text)));
  // Decided once: the next pass answers nothing again.
  await briefSupervisor(engine);
  assert.equal(mem.sent.filter((s) => s.permission).length, 2);
  a.requests = [];
  assert.deepEqual((await briefSupervisor(engine)).briefed, ["d-2"]);

  // A maintainer's claiming session is their chat: its requests are left to them.
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "chat" });
  const s = mem.agents.get(session.agentId);
  s.status = "idle";
  s.requests.push(bash("m1", "apm-flow decide d-2 retry"));
  claimSession(dir, { now: T0, paseoAgentId: session.agentId });
  ask(dir, "run:r3:lost");
  assert.deepEqual(await briefSupervisor(engine), { waiting: session.agentId });
  assert.equal(mem.sent.filter((x) => x.permission === "m1").length, 0);
});

test("supervisor: the tick briefs every open decision, a maintainer-only one too (for a recommendation)", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  await tick(engine);
  const handoff = decisions.requestDecision(dir, {
    kind: "implementer-handoff", key: "handoff:12", ref: { issue: 12 }, maintainerOnly: true, question: "Move #12?",
    options: [{ id: "model-1", label: "Move #12 to codex", effect: "pinned to codex" }, { id: "wait", label: "Keep claude and wait", effect: "nothing changes" }],
  }, engine.now()).decision;
  advance(30_000);
  const dOther = ask(dir, "run:other:needs-user", engine.now());
  const r = await tick(engine);
  assert.equal(r.supervisor.created, true);
  assert.deepEqual(r.supervisor.briefed, [handoff.id, dOther.id]);
});

const usage = (claude, { at = T0, resetsAt = "2026-12-06T15:00:00Z" } = {}) => ({
  fetchedAt: new Date(at).toISOString(),
  providers: [
    { providerId: "claude", status: "available", fetchedAt: new Date(at).toISOString(), windows: [{ id: "five_hour", label: "5h", usedPct: claude, resetsAt }, { id: "seven_day", label: "7d", usedPct: 20, resetsAt: "2026-12-10T00:00:00Z" }], error: null },
    { providerId: "antigravity", status: "available", fetchedAt: new Date(at).toISOString(), windows: [{ id: "gemini-5h", label: "Gemini 5h", usedPct: 95, resetsAt }, { id: "claude-gpt-5h", label: "Claude and GPT 5h", remainingPct: 90, resetsAt }], error: null },
    { providerId: "codebuddy-code", status: "unavailable", windows: [], error: null },
  ],
});

test("quota: usage over the threshold pauses the provider (by engine) until the reset; under it again, the pause goes", async (t) => {
  const { dir, mem, engine, store, advance } = setup(t, { quota: { enabled: true, pausePercent: 90 }, issues: [issue(12, ["Ready"])] });
  mem.setUsage(usage(95));
  const r = await tick(engine);
  assert.deepEqual(r.quota.pauses, [{ provider: "claude", action: "pause", detail: "5h 95% >= 90%, resets 2026-12-06T15:00:00Z" }]);
  assert.equal(readUsage(dir).providers.claude.windows[0].usedPct, 95);
  const [pause] = store.runtime({ kind: "pause" });
  assert.deepEqual([pause.provider, pause.by, pause.until], ["claude", "engine", "2026-12-06T15:00:00.000Z"]);
  assert.match(pause.reason, /^quota: 5h 95%/);
  assert.equal(r.started.length, 0, "the only implementer provider is paused");
  // The same usage again changes nothing; a drop under the threshold clears the engine's pause and work starts.
  advance(30_000);
  mem.setUsage(usage(96, { at: T0 + 30_000 }));
  assert.deepEqual((await tick(engine)).quota.pauses, []);
  advance(30_000);
  mem.setUsage(usage(40, { at: T0 + 60_000 }));
  const cleared = await tick(engine);
  assert.deepEqual(cleared.quota.pauses.map((p) => [p.provider, p.action]), [["claude", "clear"]]);
  assert.deepEqual(store.runtime({ kind: "pause" }), []);
  assert.equal(cleared.started.length, 1);
  // A backend with no report (a Paseo daemon without the usage RPC) leaves the cache and the pauses alone.
  mem.setUsage(null);
  advance(30_000);
  const none = await tick(engine);
  assert.equal(none.quota, null);
  assert.deepEqual(none.errors ?? [], []);
  assert.equal(readUsage(dir).providers.claude.windows[0].usedPct, 40);
});

test("quota: a maintainer's pause is never touched, unknown usage never clears, the guard off writes nothing", (t) => {
  const { store } = setup(t);
  const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {} }, quota: { ...base.quota, enabled: true, pausePercent: 90 } };
  const mine = store.addRuntime({ kind: "pause", provider: "claude", reason: "trying codex", by: "alice" });
  assert.deepEqual(syncQuotaPauses(config, store, normalizeUsage(usage(95), T0), T0), []);
  store.removeRuntime(mine.id, { by: "alice" });
  syncQuotaPauses(config, store, normalizeUsage(usage(95), T0), T0);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A report two hours old is unknown: the pause stays until a fresh report says otherwise.
  assert.deepEqual(syncQuotaPauses(config, store, normalizeUsage(usage(10, { at: T0 }), T0), T0 + 2 * 3600_000), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A failed fetch (status error, no windows) is unknown too: it never lifts the pause before the reset.
  const failed = normalizeUsage({ fetchedAt: new Date(T0).toISOString(), providers: [{ providerId: "claude", status: "error", windows: [], error: "fetch failed" }] }, T0);
  assert.equal(usageFor(config, failed, "claude", T0), null);
  assert.deepEqual(syncQuotaPauses(config, store, failed, T0), []);
  const noMeasure = normalizeUsage({ fetchedAt: new Date(T0).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5h" }] }] }, T0);
  assert.deepEqual(syncQuotaPauses(config, store, noMeasure, T0), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  const off = { ...config, quota: { ...config.quota, enabled: false } };
  assert.deepEqual(syncQuotaPauses(off, store, normalizeUsage(usage(10), T0), T0).map((p) => p.action), ["clear"]);
  assert.deepEqual(syncQuotaPauses(off, store, normalizeUsage(usage(99), T0), T0), []);
});

test("quota: admission's provider status, start-work threshold, pools and unknown usage", () => {
  const config = { ...base, quota: { ...base.quota, enabled: true, pausePercent: 90, startWorkPercent: 70 } };
  const u = normalizeUsage(usage(80), T0);
  const status = usageProviderStatus(config, u, T0);
  assert.equal(status("claude").available, true);
  assert.deepEqual(status("claude", { startWork: true }), { available: false, detail: "5h 80% >= 70%, resets 2026-12-06T15:00:00Z", window: "5h", percent: 80, threshold: 70, resetsAt: "2026-12-06T15:00:00.000Z" });
  // agy pools read only their own windows; remainingPct counts as used = 100 - remaining.
  assert.deepEqual(usageFor(config, u, "agy:gemini", T0).windows.map((w) => w.label), ["Gemini 5h"]);
  assert.deepEqual(usageFor(config, u, "agy:claude-gpt", T0).windows.map((w) => [w.label, w.usedPct]), [["Claude and GPT 5h", 10]]);
  assert.equal(status("agy:gemini").available, false);
  assert.equal(status("agy:claude-gpt").available, true);
  // When one agy pool's windows have reset or are disabled (null), the other pool's windows must not bleed into it.
  const split = normalizeUsage({
    fetchedAt: new Date(T0).toISOString(),
    providers: [{
      providerId: "antigravity", status: "available", fetchedAt: new Date(T0).toISOString(),
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 100, resetsAt: new Date(T0 - 60_000).toISOString() },
        { id: "gemini-5h", label: "Gemini · 5h · Disabled", usedPct: null, resetsAt: null },
        { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 100, resetsAt: new Date(T0 + 3600_000).toISOString() },
      ],
    }],
  }, T0);
  assert.deepEqual(usageFor(config, split, "agy:gemini", T0).windows, []);
  assert.equal(usageProviderStatus(config, split, T0)("agy:gemini").available, true);
  assert.equal(usageProviderStatus(config, split, T0)("agy:claude-gpt").available, false);
  // When a pool's windows exist in the report but none are measured (all null), usage is unknown (null), not empty.
  const unmeasured = normalizeUsage({
    fetchedAt: new Date(T0).toISOString(),
    providers: [{
      providerId: "antigravity", status: "available", fetchedAt: new Date(T0).toISOString(),
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: null, resetsAt: null },
        { id: "gemini-5h", label: "Gemini · 5h · Disabled", usedPct: null, resetsAt: null },
        { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 100, resetsAt: new Date(T0 + 3600_000).toISOString() },
      ],
    }],
  }, T0);
  assert.equal(usageFor(config, unmeasured, "agy:gemini", T0), null);
  assert.equal(usageProviderStatus(config, unmeasured, T0)("agy:claude-gpt").available, false);
  // Paseo has no usage source for CodeBuddy; a stale report and a reset window are unknown or gone.
  assert.equal(usageFor(config, u, "codebuddy", T0), null);
  assert.equal(status("codebuddy").available, true);
  // Paseo reports no usage window for Muse either: unknown is available, never a pause, like CodeBuddy.
  assert.equal(usageFor(config, u, "muse", T0), null);
  assert.equal(status("muse").available, true);
  assert.equal(status("muse", { startWork: true }).available, true);
  assert.equal(usageFor(config, u, "claude", T0 + 2 * 3600_000), null);
  const later = Date.parse("2026-12-06T16:00:00Z");
  assert.deepEqual(usageFor(config, normalizeUsage(usage(80, { at: later - 60_000 }), later), "claude", later).windows.map((w) => w.label), ["7d"]);
  assert.equal(usageProviderStatus({ ...config, quota: { ...config.quota, enabled: false } }, u, T0)("claude", { startWork: true }).available, true);
  const lines = formatQuota({ ...config, dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {} } }, u, { claude: "quota: 5h, by engine" }, T0);
  assert.deepEqual(lines, ["PAUSED claude         5h 80%, 7d 20% (limit 90%) · paused: quota: 5h, by engine"]);
});

test("quota: weekly 99% is advisory, while an exhausted weekly window stops dispatch", (t) => {
  const { dir, engine, store } = setup(t, { quota: { enabled: true, pausePercent: 98, startWorkPercent: 90 } });
  const weekly = (week, session = 60) => normalizeUsage({
    fetchedAt: new Date(T0).toISOString(),
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(T0).toISOString(), error: null, windows: [
      { id: "session", label: "Session", usedPct: session, resetsAt: "2026-12-06T15:00:00Z" },
      { id: "weekly", label: "Weekly", usedPct: week, resetsAt: "2026-12-10T10:00:00Z" },
    ] }],
  }, T0);
  // Weekly 97%, session 60%: under weeklyAskPercent (98), no pause, new work may start, detail names both windows.
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(97), T0), []);
  assert.deepEqual(usageProviderStatus(engine.config, weekly(97), T0)("claude", { startWork: true }), { available: true, detail: "Session 60%, Weekly 97%", window: null, percent: null, threshold: null, resetsAt: null });
  assert.equal(usageProviderStatus(engine.config, weekly(97.9), T0)("claude").available, true, "display rounding must not create an early wall");
  // At weeklyAskPercent (98): admission refuses and syncQuotaPauses writes an engine pause until the weekly reset.
  const atWeekly = usageProviderStatus(engine.config, weekly(98), T0);
  assert.equal(atWeekly("claude").available, false);
  assert.equal(atWeekly("claude", { startWork: true }).available, false);
  assert.match(atWeekly("claude").detail, /Weekly 98% >= 98%/);
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(98), T0).map((p) => p.action), ["pause"]);
  assert.equal(store.runtime().find((e) => e.kind === "pause").until, "2026-12-10T10:00:00.000Z");
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(98), T0), []);
  assert.deepEqual(syncQuotaPauses(engine.config, store, null, T0), [], "unknown usage must not clear the wall");
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(97), T0).map((p) => p.action), ["clear"]);
  // The session window still pauses.
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(50, 99), T0).map((p) => p.action), ["pause"]);
  store.removeRuntime((e) => e.kind === "pause", { by: "test", reason: "reset" });
  // Legacy `kind: "quota"` card answered before upgrade still applies: `pause` writes a maintainer pause, agent answer refused.
  const { decision: d } = decisions.requestDecision(dir, {
    kind: "quota",
    key: "quota:claude@2026-12-10T10:00:00Z",
    target: "provider-claude",
    ref: null,
    maintainerOnly: true,
    question: "claude is at Weekly 98% of its weekly quota, reset 2026-12-10T10:00:00Z. Pause it until the reset?",
    options: [
      { id: "pause", label: "Pause claude", effect: "pauses claude", maintainerOnly: true },
      { id: "continue", label: "Keep using it", effect: "nothing changes", maintainerOnly: true },
    ],
    context: { provider: "claude", until: "2026-12-10T10:00:00Z" },
  }, T0);
  applyDecision(engine, { ...d, answer: { option: "pause", by: "supervisor", fromAgent: true } }, { authorized: false, now: T0 });
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
  applyDecision(engine, { ...d, answer: { option: "pause", by: "maint" } }, { authorized: true, now: T0 });
  const [pause] = store.runtime({ kind: "pause" });
  assert.equal(pause.provider, "claude");
  assert.equal(pause.until, "2026-12-10T10:00:00Z");
  assert.equal(pause.by, "maint");
});

test("supervisor: waits out quota when all candidates are paused and transient status errors, then replaces only a closed agent", async (t) => {
  const { dir, mem, engine, store } = setup(t, { quota: { enabled: true, pausePercent: 90 } });
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  const d1 = ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  const old = mem.agents.get(first.agentId);
  old.status = "idle";
  const d2 = ask(dir, "run:r2:lost");
  const p1 = store.addRuntime({ kind: "pause", provider: "claude", reason: "quota: 5h 95% >= 90%", by: "engine" });
  const p2 = store.addRuntime({ kind: "pause", provider: "codex", reason: "quota: 5h 95% >= 90%", by: "engine" });
  assert.deepEqual(await briefSupervisor(engine), { waiting: first.agentId });
  assert.equal(supervisors(mem).length, 1);
  store.removeRuntime((entry) => entry.id === p1.id || entry.id === p2.id);
  const status = mem.status;
  const list = mem.list;
  mem.status = () => { throw new Error("temporary status timeout"); };
  mem.list = () => [];
  await assert.rejects(briefSupervisor(engine), /temporary status timeout/);
  assert.equal(mem.agents.size, 1);
  mem.status = status;
  mem.list = list;
  const reused = await briefSupervisor(engine);
  assert.equal(reused.agentId, first.agentId);
  assert.deepEqual(reused.briefed, [d2.id]);

  old.archived = true;
  const replacement = await briefSupervisor(engine);
  assert.equal(replacement.created, true);
  assert.notEqual(replacement.agentId, first.agentId);
  assert.deepEqual(replacement.briefed, [d1.id, d2.id]);
  // The replacement carries the closed agent's conversation (the memory backend can fork it).
  assert.equal(replacement.handoff.hasContext, true);
});

test("supervisor: a maintainer's own claiming session is never replaced on provider pause", async (t) => {
  const { dir, mem, engine, store, now } = setup(t);
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "maintainer chat" });
  mem.agents.get(session.agentId).status = "idle";
  claimSession(dir, { now: now(), paseoAgentId: session.agentId });
  store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine" });
  ask(dir, "run:r1:lost");
  const r = await briefSupervisor(engine);
  assert.deepEqual([r.created, r.agentId], [false, session.agentId]);
  assert.equal(supervisors(mem).length, 0);
});

test("supervisor: brief includes engine draining/off notice and forbids self-resume (#199)", async () => {
  const { supervisorBrief } = await import("../workflow/lib/engine/supervisor-agent.mjs");
  const draining = supervisorBrief({ repo: "acme/widgets", pause: { id: "p1", at: "2026-12-06T12:00:00Z", by: "alice", reason: "release", drain: true }, liveRuns: 2 });
  assert.match(draining, /Engine state: draining \(2 runs left, by alice: release\)\. Never resume the engine yourself/);
  const hard = supervisorBrief({ repo: "acme/widgets", pause: { id: "p2", at: "2026-12-06T12:00:00Z", by: "alice", reason: "freeze", hard: true }, liveRuns: 0 });
  assert.match(hard, /Engine state: off \(hard off since 2026-12-06T12:00:00Z by alice: freeze\)\. Never resume the engine yourself/);
  const noNew = supervisorBrief({ repo: "acme/widgets", pause: { id: "p3", at: "2026-12-06T12:00:00Z", by: "alice", reason: "wind down", noNew: true }, liveRuns: 1 });
  assert.match(noNew, /Engine state: no new work \(finishing in-flight, 1 run active, by alice: wind down\)\. Never resume the engine yourself/);
});

test("quota: a suspended run on the pool vetoes a manual pause auto-lift", async (t) => {
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { dir, mem, engine, store } = setup(t, { quota: { enabled: true, pausePercent: 90 } });
  const healthyUsage = normalizeUsage(usage(20), T0);
  const suspendedRun = (id, suspension) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "claude", run: id }, T0), T0);
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, T0);
    runs.transition(dir, r.run, "running", { backend: h }, T0);
    runs.transition(dir, r.run, "ended", {}, T0);
    runs.transition(dir, r.run, "suspended", { suspension }, T0);
    return r;
  };
  // Without a suspended run on the pool, the pause lifts once usage has recovered.
  const { entry } = pause(store, { by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, T0), [{ pauseId: entry.id, quotaTargets: ["claude"] }]);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
  // A suspended run on the pool (it resumes by itself) vetoes, so the same pause stays up.
  suspendedRun("waiting", { pool: "claude", failures: 1, detail: "claude quota exhausted" });
  const second = pause(store, { by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, T0), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  assert.equal(store.runtime({ kind: "pause" })[0].id, second.entry.id);
});

test("supervisor: a busy supervisor lock defers creating the supervisor instead of creating twice", async (t) => {
  const { dir, mem, engine } = setup(t);
  ask(dir, "run:r1:lost");
  // Another writer holds the supervisor lock: no agent is created.
  fs.writeFileSync(path.join(dir, "supervisor.claiming"), `${T0} ${process.pid} test`);
  assert.deepEqual(await briefSupervisor(engine), { waiting: null });
  assert.equal(supervisors(mem).length, 0, "no supervisor created while the lock was busy");
  // Once the lock is free, exactly one supervisor is created.
  fs.rmSync(path.join(dir, "supervisor.claiming"));
  const created = await briefSupervisor(engine);
  assert.equal(created.created, true);
  assert.equal(supervisors(mem).length, 1);
});

test("a busy supervisor receives the held answer when idle", async (t) => {
  const { dir, engine, mem } = setup(t);
  setMode(dir, "autopilot", { authorize: true, now: T0 });
  const { agentId } = await briefSupervisor(engine);
  const agent = mem.agents.get(agentId);
  agent.status = "running";
  agent.requests.push({ id: "tool", name: "mcp__example__send", input: {} });
  await briefSupervisor(engine);
  const claim = claimSession(dir, { now: T0, force: true, paseoAgentId: agentId });
  assert.ok(readSession(dir).asyncCards.tool);
  await answerSupervisorPermission(engine, "tool", "deny", { by: "alice" });
  releaseSession(dir, claim.lock.id, T0);
  assert.ok(readSession(dir).asyncCards.tool);
  await briefSupervisor(engine);
  assert.equal(readSession(dir).briefQueue.length, 1);
  idle(mem, agentId);
  await briefSupervisor(engine);
  assert.equal(readSession(dir).briefQueue.length, 0);
  assert.ok(mem.sent.some((s) => s.text?.includes("The maintainer denied")));
});

test("quota preserves permission briefs and replacement removes the old agent's brief", async (t) => {
  const { dir, engine, mem } = setup(t);
  setMode(dir, "autopilot", { authorize: true, now: T0 });
  const { agentId } = await briefSupervisor(engine);
  idle(mem, agentId);
  const agent = mem.agents.get(agentId);
  agent.requests.push({ id: "tool", name: "mcp__example__send", input: {} });
  await briefSupervisor(engine);
  await answerSupervisorPermission(engine, "tool", "deny", {});
  mem.send = () => { throw new Error("quota exceeded"); };
  await briefSupervisor(engine);
  assert.equal(readSession(dir).briefQueue.length, 1);
  editSession(dir, (cur) => ({ ...cur, quota: null }), T0);
  setMode(dir, "autopilot", { now: T0 });
  await briefSupervisor(engine);
  assert.equal(readSession(dir).briefQueue.length, 0);
});

test("bound supervisor holds a read substitution before sending the deny and retries the same card", async (t) => {
  const { dir, engine } = setup(t);
  setMode(dir, "autopilot", { authorize: true, now: T0 });
  bindAuthorizedAgent(dir, "sup", { now: T0 });
  const q = { id: "q1", name: "Bash", input: { command: 'gh api "repos/o/r/pulls/$(gh pr view 2275 --json number -q .number)"' }, actions: [{ id: "reject", behavior: "deny" }] };
  const found = { handle: { agentId: "sup" }, view: { labels: { "apm.role": "supervisor" }, requests: [q] } };
  const backend = { async respondToPermission(_handle, id, response) {
    assert.ok(readSession(dir).asyncCards[id]);
    assert.equal(response.selectedActionId, "reject");
    assert.match(response.message, /q1.*later.*Continue.*Assign/);
    throw new Error("offline");
  } };
  assert.equal(await brokerSupervisor(engine, found, backend), 1);
  const sent = [];
  backend.respondToPermission = async (_handle, _id, response) => sent.push(response);
  assert.equal(await brokerSupervisor(engine, found, backend), 0);
  assert.equal(sent[0].behavior, "deny");
  found.view.requests = [];
  await brokerSupervisor(engine, found, backend);
  assert.deepEqual(Object.keys(readSession(dir).asyncCards), ["q1"]);
  assert.equal(pendingSignals(dir).filter((s) => s.kind === "permission").length, 1);
  const event = engine.state.events.read({ kind: "permission" })[0];
  assert.ok(event.held && event.async);
});

test("supervisor: an unattended-allow entry for the role settles its pending requests, within the usual limits (#575)", async (t) => {
  const { dir, engine, store } = setup(t);
  claimSession(dir, { now: T0, paseoAgentId: "ag1" });
  let n = 0;
  const run = async (name, input) => {
    const answers = [];
    const backend = { respondToPermission: async (h, id, response) => answers.push(response.behavior) };
    const left = await brokerSupervisor(engine, { handle: { agentId: "ag1" }, view: { labels: { "apm.role": "supervisor" }, requests: [{ id: `q${n++}`, name, kind: "tool", input }] } }, backend);
    return { left, answers };
  };
  const unknown = ["Bash", { command: "cat $F" }]; // a plain read that waits: its path is a variable
  // An entry for another role does not cover the supervisor.
  unattendedAllow(store, { role: "planner", for: "1h", reason: "test", by: "alice" });
  assert.equal((await run(...unknown)).left, 1);
  // AC-3: the entry for role supervisor is accepted and listed.
  const e = unattendedAllow(store, { role: "supervisor", for: "1h", reason: "test", by: "alice" });
  assert.match(e.out, /supervisor/);
  // AC-1: it settles what would wait.
  assert.deepEqual((await run(...unknown)).answers, ["allow"]);
  // AC-2: an edit outside the state directory is not settled by it.
  assert.notDeepEqual((await run("Edit", { file_path: "/etc/hosts" })).answers, ["allow"]);
  // Neither is a command that is not a plain read, a write, or a read outside every readable directory.
  for (const command of ["make build", "touch x", "cat $F > out.txt", "cat /etc/hosts", "cat ~/.npmrc", "grep -r token ~", "D=/etc/master.passwd; cat $D", "D=/etc/master.passwd cat $D"])assert.notDeepEqual((await run("Bash", { command })).answers, ["allow"], command);
});

test("supervisor: a pending request the agent no longer lists is dropped, and a pending one's expired signal is queued again (#637)", async (t) => {
  const { dir, engine } = setup(t);
  claimSession(dir, { now: T0, paseoAgentId: "ag1" });
  const backend = { respondToPermission: async () => {} };
  const view = (requests) => ({ handle: { agentId: "ag1" }, view: { labels: { "apm.role": "supervisor" }, requests } });
  const q = { id: "q1", name: "Bash", kind: "tool", input: { command: "cat $F" } };
  assert.equal(await brokerSupervisor(engine, view([q]), backend), 1);
  const key = permissionKey("supervisor", "q1");
  assert.ok(allSignals(dir).some((s) => s.key === key));
  fs.rmSync(path.join(dir, "signals"), { recursive: true, force: true });
  assert.equal(await brokerSupervisor(engine, view([q]), backend), 1);
  assert.ok(allSignals(dir).some((s) => s.key === key));
  // Answered in Paseo itself: the agent lists nothing, so the pending entry goes.
  assert.equal(await brokerSupervisor(engine, view([]), backend), 0);
  assert.deepEqual(readSession(dir).permissions.seen, {});
  assert.deepEqual(readSession(dir).permissions.asks, {});
});

test("supervisor: its requests are read by the provider it runs on after a fallback, not the configured one", async (t) => {
  const { dir, engine } = setup(t);
  engine.config.supervisor = { provider: "codex" };
  claimSession(dir, { now: T0, paseoAgentId: "ag1" });
  editSession(dir, (cur) => ({ ...cur, agent: { kind: "memory", agentId: "ag1", provider: "claude" } }), T0);
  const answers = [];
  const backend = { respondToPermission: async (h, id, response) => answers.push([id, response.behavior]) };
  const request = { id: "q1", name: "Read", kind: "tool", input: { file_path: path.join(dir, "README.md") } };
  const left = await brokerSupervisor(engine, { handle: { agentId: "ag1" }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, backend);
  assert.equal(left, 0);
  assert.deepEqual(answers, [["q1", "allow"]]);
});

test("supervisor: a decided id the agent no longer lists is pruned, one it still lists is kept (#1668 AC-5)", async (t) => {
  const { dir, engine } = setup(t);
  claimSession(dir, { now: T0, paseoAgentId: "ag1" });
  const backend = { respondToPermission: async () => {} };
  const view = (requests) => ({ handle: { agentId: "ag1" }, view: { labels: { "apm.role": "supervisor" }, requests } });
  const q = (id) => ({ id, name: "Read", kind: "tool", input: { file_path: path.join(dir, "README.md") } });
  await brokerSupervisor(engine, view([q("q1"), q("q2")]), backend);
  assert.deepEqual(Object.keys(readSession(dir).permissions.seen).sort(), ["q1", "q2"]);
  assert.ok(Object.values(readSession(dir).permissions.seen).every((v) => v !== "pending"));
  await brokerSupervisor(engine, view([q("q2")]), backend);
  assert.deepEqual(Object.keys(readSession(dir).permissions.seen), ["q2"], "q1 is gone from the list: pruned; q2 is listed: kept");
  await brokerSupervisor(engine, view([]), backend);
  assert.deepEqual(readSession(dir).permissions.seen, {});
});

test("supervisor: an id another pass decided after this pass read its list is not pruned (#1668 review)", async (t) => {
  const { dir, engine } = setup(t);
  claimSession(dir, { now: T0, paseoAgentId: "ag1" });
  // While this pass answers q1, a concurrent pass decides q9, which this pass's (older) list does not hold.
  const backend = {
    respondToPermission: async () => {
      editSession(dir, (cur) => ({ ...cur, permissions: { agentId: "ag1", asks: {}, ...cur.permissions, seen: { ...cur.permissions?.seen, q9: "approve" } } }), T0);
    },
  };
  const q1 = { id: "q1", name: "Read", kind: "tool", input: { file_path: path.join(dir, "README.md") } };
  await brokerSupervisor(engine, { handle: { agentId: "ag1" }, view: { labels: { "apm.role": "supervisor" }, requests: [q1] } }, backend);
  assert.deepEqual(Object.keys(readSession(dir).permissions.seen).sort(), ["q1", "q9"]);
});

test("contract: supervisor: an autopilot brief to an agent with no rights carries no approval duties and names the fix (#1514 AC-1)", () => {
  const base = { repo: "acme/widgets", mode: "autopilot" };
  const rightless = supervisorBrief({ ...base, authorized: false });
  assert.doesNotMatch(rightless, /qualified PR approvals/);
  assert.match(rightless, /no autopilot rights/);
  assert.match(rightless, /Create new supervisor/);
  assert.match(rightless, /--authorize/);
  assert.match(supervisorBrief({ ...base }), /qualified PR approvals/, "the authorized agent keeps the duties");
});

test("contract: supervisor: a rule of the maintainer for a gated command comes before the autopilot approval", async (t) => {
  const { dir, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "bound", { now: T0 });
  engine.config.permissions = { rules: { supervisor: [{ match: "command apm-flow supervisor approve *", decision: "deny" }] } };
  const out = [];
  const backend = { respondToPermission: async (h, id, response) => out.push(response) };
  const request = { id: "q-gated", name: "Bash", kind: "tool", input: { command: "apm-flow supervisor approve 12 --head abc123 --reason ok" } };
  await brokerSupervisor(engine, { handle: { agentId: "bound" }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, backend);
  assert.equal(out[0].behavior, "deny");
  assert.equal(engine.state.events.read({ kind: "permission" }).find((e) => e.request === "q-gated").rule, "rule:command apm-flow supervisor approve *");
});

test("contract: supervisor: the bound agent can run plain gated commands (#1514 AC-2, AC-3)", async (t) => {
  const { dir, engine, store } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "bound", { now: T0 });
  let n = 0;
  const run = async (agentId, command) => {
    const out = [];
    const backend = { respondToPermission: async (h, id, response) => out.push(response) };
    const request = { id: `q${n++}`, name: "Bash", kind: "tool", input: { command } };
    await brokerSupervisor(engine, { handle: { agentId }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, backend);
    const ev = engine.state.events.read({ kind: "permission" }).filter((e) => e.request === request.id);
    return { response: out[0], rule: ev[0]?.rule, held: ev[0]?.held };
  };
  const approve = "apm-flow supervisor approve 12 --head abc123 --reason ok";
  const answer = "apm-flow supervisor answer r1 q1 allow --reason x";
  runs.createRun(dir, {
    ...runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "claude", run: "r1" }, T0),
    state: "waiting", permissions: { q1: "pending" }, asks: { q1: { subject: "npm test", rule: "needs:write" } },
  }, T0);
  const mode = await run("bound", "apm-flow supervisor mode copilot");
  assert.equal(mode.held, "admin-ask");
  assert.doesNotMatch(mode.response.message, /Autopilot now needs a maintainer answer/);
  assert.equal((await run("bound", "apm-flow engine retry r1")).response.behavior, "deny");
  const allow = "apm-flow supervisor allow --role implementer --for 6h --reason ok";
  for (const command of [approve, allow, answer]) {
    const ok = await run("bound", command);
    assert.equal(ok.response.behavior, "allow", command);
    assert.equal(ok.rule, "autopilot-authorized");
    const other = await run("other", command);
    assert.equal(other.response.behavior, "deny", command);
    assert.equal(other.rule, "autopilot-unauthorized");
    assert.match(other.response.message, /agent other/);
    assert.match(other.response.message, /authorized agent is bound/);
    assert.match(other.response.message, /--authorize/);
  }
  for (const command of [`cd x && ${approve}`, `${approve} | tail`, `${answer} && echo`]) {
    const chained = await run("bound", command);
    assert.equal(chained.response.behavior, "deny", command);
    assert.equal(chained.rule, "autopilot-shell-meta");
    assert.match(chained.response.message, /own shell call/);
    assert.equal((await run("other", command)).rule, "autopilot-unauthorized");
  }
  // The other forms the manifest reads as the same command get the same refusals (review 1).
  for (const command of ["node bin/apm-flow.mjs supervisor approve 12 --head abc123", "npx apm-flow supervisor answer r1 q1 allow --reason x"]) {
    assert.equal((await run("other", command)).rule, "autopilot-unauthorized", command);
    const form = await run("bound", command);
    assert.equal(form.rule, "autopilot-form", command);
    assert.match(form.response.message, /Start the line with `apm-flow`/);
  }
  // A reason with a metacharacter is refused for the bound agent, and the message says the reason counts (review 2).
  const reason = await run("bound", `${answer} --reason "read-only (gh pr view)"`);
  assert.equal(reason.rule, "autopilot-shell-meta");
  assert.match(reason.response.message, /--reason text too/);
  // A quoted mention is no gated command: it keeps the usual decision, not an autopilot refusal (review 3).
  for (const command of [`git log --grep="apm-flow supervisor approve"`, `apm-flow decide recommend d1 A --why "ready (apm-flow supervisor approve 12 --head abc)"`]) {
    for (const agent of ["bound", "other"]) assert.doesNotMatch((await run(agent, command)).rule ?? "", /^autopilot-/, `${agent}: ${command}`);
  }

  for (const command of [approve, allow, answer]) {
    const sub = command.split(" ")[2];
    const pattern = `apm-flow supervisor ${sub} *`;
    const ask = { match: `command ${pattern}`, decision: "ask" };
    for (const source of ["rule", "entry"]) {
      engine.config.permissions = { rules: { supervisor: source === "rule" ? [ask] : [] } };
      if (source === "entry") store.addPermissionEntry({ match: pattern, decision: "ask", role: "supervisor", by: "alice" });
      const held = await run("bound", command);
      assert.equal(held.held, "admin-ask", `${source}: ${command}`);
      assert.equal(held.rule, `manifest:supervisor ${sub}`);
      assert.equal(held.response.behavior, "deny");
    }
  }
});

test("contract: supervisor: inline intake filing is approved with autopilot-intake for bound autopilot only; copilot, idle, unbound and excluded forms keep the card (#1697 AC-3, AC-5)", async (t) => {
  const { dir, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "bound", { now: T0 });
  let n = 0;
  const run = async (agentId, command) => {
    const out = [];
    const backend = { respondToPermission: async (h, id, response) => out.push(response) };
    const request = { id: `qi${n++}`, name: "Bash", kind: "tool", input: { command } };
    const left = await brokerSupervisor(engine, { handle: { agentId }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, backend);
    const ev = engine.state.events.read({ kind: "permission" }).find((e) => e.request === request.id);
    const ask = readSession(dir)?.permissions?.asks?.[request.id];
    return { left, response: out[0] ?? null, ev, ask };
  };
  const inline = "apm-flow request file --title 'Stalled loop' --body 'Details' --type Bug --state Triage";
  const inlineNode = `node ${KIT} request file --title 'Stalled loop' --body 'Details' --type Bug --state Triage`;

  // Bound autopilot approves inline forms and appends a permission event.
  for (const command of [inline, inlineNode]) {
    const ok = await run("bound", command);
    assert.equal(ok.left, 0, command);
    assert.equal(ok.response?.behavior, "allow", command);
    assert.ok(ok.ev, command);
    assert.equal(ok.ev.run, null, command);
    assert.equal(ok.ev.role, "supervisor", command);
    assert.equal(ok.ev.agentId, "bound", command);
    assert.equal(ok.ev.decision, "approve", command);
    assert.equal(ok.ev.rule, "autopilot-intake", command);
    assert.equal(ok.ev.subject, command, command);
  }

  // Excluded forms still need the card for the bound autopilot agent: the engine holds the filing and answers at once, so no ask stays open.
  for (const command of [
    "apm-flow request file --upstream --title T --body B --type Bug --state Triage",
    "apm-flow request file --title T --body B --type Task --state Triage --label Epic",
    `HTTPS_PROXY=http://proxy.example:8080 ${inline}`,
  ]) {
    const held = await run("bound", command);
    assert.equal(held.left, 0, command);
    assert.equal(held.response?.behavior, "deny", command);
    assert.equal(held.response?.message, HELD_TEXT, command);
    assert.equal(held.ev?.rule, "filing-held", command);
    assert.equal(held.ask, undefined, command);
  }
  // A draft the engine cannot read is denied at once with the reason.
  const unreadable = await run("bound", 'apm-flow request file --title "$(cat notes.md)" --body B --type Bug --state Triage');
  assert.equal(unreadable.left, 0);
  assert.equal(unreadable.ev?.rule, "filing-unreadable");
  assert.match(unreadable.response?.message, /^The engine cannot read this filing: /);

  // A draft that the privacy check refuses is denied at once with the category, and nothing is held.
  const privateDraft = await run("bound", `HTTPS_PROXY=http://proxy.example:8080 apm-flow request file --title T --body 'see /var/folders/ab/T/x.log' --type Bug --state Triage`);
  assert.equal(privateDraft.ev?.rule, "filing-private");
  assert.match(privateDraft.response?.message, /\(local configuration\)/);
  assert.ok(!privateDraft.response?.message.includes("folders"));
  assert.ok(!JSON.stringify(privateDraft.ev).includes("folders"), "the permission event holds no refused text");
  assert.equal(privateDraft.ask, undefined);
  // A generic example path in the root temp folder is held as before.
  const tempExample = await run("bound", `HTTPS_PROXY=http://proxy.example:8080 apm-flow request file --title T --body 'echo -o ${["", "tmp", "x"].join("/")} | xargs sort' --type Bug --state Triage`);
  assert.equal(tempExample.ev?.rule, "filing-held");

  // A chained forbidden command is never approved as autopilot-intake.
  const chained = await run("bound", `${inline} && gh pr merge 5`);
  assert.equal(chained.response?.behavior, "deny");

  // A rule of the maintainer for the supervisor (tier 1) comes before the kit's intake wait: autopilot-intake never overrides it.
  // An `ask` rule keeps the card: the filing is held and answered at once.
  for (const [decision, rule] of [["deny", "rule:intake-file"], ["ask", "filing-held"]]) {
    engine.config.permissions = { rules: { supervisor: [{ match: "intake-file", decision }] } };
    const configured = await run("bound", inline);
    assert.equal(configured.ev?.decision, "deny", decision);
    assert.equal(configured.ev?.rule, rule, decision);
    assert.notEqual(configured.response?.behavior, "allow", decision);
  }
  delete engine.config.permissions;

  // Unbound session in autopilot keeps the card: the engine holds the filing and answers at once.
  const unbound = await run("other", inline);
  assert.equal(unbound.left, 0);
  assert.equal(unbound.response?.message, HELD_TEXT);
  assert.equal(unbound.ev?.rule, "filing-held");
  assert.equal(unbound.ask, undefined);

  // Live switch to copilot brings the card back immediately for the same agent.
  setMode(dir, "copilot", { by: "alice", now: T0 + 1000 });
  const copilot = await run("bound", inline);
  assert.equal(copilot.left, 0);
  assert.equal(copilot.response?.message, HELD_TEXT);
  assert.equal(copilot.ev?.rule, "filing-held");
  assert.equal(copilot.ask, undefined);

  // Idle mode does not approve the filing.
  setMode(dir, "idle", { by: "alice", now: T0 + 2000 });
  const idleRes = await run("bound", inline);
  assert.equal(idleRes.response, null);
});

for (const provider of ["claude", "agy"]) {
  test(`supervisor (${provider}): --file in the checkout files with autopilot-intake; a filing that needs the card is held and answered at once, and nothing blocks the session (#1939)`, async (t) => {
    const { dir, engine } = setup(t);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ov-outside-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, ".apm", "tmp"), { recursive: true });
    const draft = (name, body) => fs.writeFileSync(path.join(dir, ".apm", "tmp", name), JSON.stringify(body));
    const plain = { title: "Stalled loop", body: "Details", type: "Bug", state: "Triage" };
    draft("ok.json", plain);
    draft("epic-label.json", { ...plain, labels: ["epic"] });
    draft("epic-items.json", { ...plain, items: [{ key: "a", title: "A", body: "B" }] });
    fs.writeFileSync(path.join(outside, "x.json"), JSON.stringify(plain));
    fs.symlinkSync(path.join(outside, "x.json"), path.join(dir, ".apm", "tmp", "link.json"));
    fs.writeFileSync(path.join(dir, ".apm", "tmp", "bad.json"), "{nope");
    setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
    bindAuthorizedAgent(dir, "bound", { now: T0 });
    editSession(dir, (cur) => ({ ...(cur || {}), agent: { agentId: "bound", provider } }), T0);
    let n = 0;
    const run = async (agentId, command) => {
      const out = [];
      const backend = { respondToPermission: async (h, id, response) => out.push(response) };
      const acp = provider === "agy" ? { actions: [{ id: "allow-once", behavior: "allow" }, { id: "allow-always", behavior: "allow" }, { id: "deny-once", behavior: "deny" }] } : {};
      const request = { id: `qf${n++}`, name: provider === "agy" ? "run_command" : "Bash", kind: "tool", input: { command }, ...acp };
      const left = await brokerSupervisor(engine, { handle: { agentId }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, backend);
      const ev = engine.state.events.read({ kind: "permission" }).find((e) => e.request === request.id);
      return { left, request, response: out[0] ?? null, ev, ask: readSession(dir)?.permissions?.asks?.[request.id] };
    };
    const file = (name, extra = "") => `apm-flow request file --file .apm/tmp/${name}${extra}`;

    // AC-1: approved with no card and no filing record, also in the node form.
    for (const command of [file("ok.json"), `node ${KIT} request file --file .apm/tmp/ok.json --label Area:Kit`]) {
      const ok = await run("bound", command);
      assert.equal(ok.left, 0, command);
      assert.equal(ok.response?.behavior, "allow", command);
      assert.equal(ok.response?.selectedActionId, provider === "agy" ? "allow-once" : undefined, command);
      assert.deepEqual([ok.ev.run, ok.ev.role, ok.ev.agentId, ok.ev.decision, ok.ev.rule, ok.ev.subject], [null, "supervisor", "bound", "approve", "autopilot-intake", command], command);
      assert.equal(ok.ask, undefined, command);
    }
    assert.equal(readFilings(engine.state).length, 0);

    // AC-2: every form that needs the card is held, answered at once, and leaves no pending ask.
    const needCard = [
      file("epic-label.json"),
      file("epic-items.json"),
      `${file("ok.json")} --upstream`,
      `${file("ok.json")} --label Epic`,
      `HTTPS_PROXY=http://proxy.example:8080 ${file("ok.json")}`,
      `${file("ok.json")} --body-file .apm/tmp/ok.json`,
    ];
    for (const command of needCard) {
      const held = await run("bound", command);
      assert.equal(held.left, 0, command);
      assert.equal(held.response?.behavior, "deny", command);
      assert.equal(held.response?.message, HELD_TEXT, command);
      assert.equal(held.response?.selectedActionId, provider === "agy" ? "deny-once" : undefined, command);
      assert.equal(held.ev?.rule, "filing-held", command);
      assert.equal(held.ev?.subject, command, command);
      assert.equal(held.ask, undefined, command);
    }
    assert.equal(heldFilings(engine.state).length, needCard.length, "each form that needs the card is held");
    assert.deepEqual(readSession(dir)?.permissions?.asks ?? {}, {}, "no pending ask blocks the session");
    assert.ok(heldFilings(engine.state).every((f) => f.run === "supervisor" && f.role === "supervisor"));
    assert.equal(engine.state.events.read({ kind: "filing.held" }).length, heldFilings(engine.state).length);

    // An unreadable draft is denied at once with the reason; nothing is held.
    const before = readFilings(engine.state).length;
    for (const command of [file("link.json"), `apm-flow request file --file ../x.json`, "apm-flow request file --file -", file("missing.json"), file("bad.json"), "apm-flow request file --file '.apm/tmp/$(id).json'", `cd .apm && ${file("ok.json")}`]) {
      const unreadable = await run("bound", command);
      assert.equal(unreadable.left, 0, command);
      assert.equal(unreadable.response?.behavior, "deny", command);
      assert.match(unreadable.response?.message, /^The engine cannot read this filing: /, command);
      assert.equal(unreadable.response?.selectedActionId, provider === "agy" ? "deny-once" : undefined, command);
      assert.equal(unreadable.ev?.rule, "filing-unreadable", command);
    }
    assert.equal(readFilings(engine.state).length, before);

    // Copilot and an unbound session keep the card for the same ordinary --file.
    for (const [agentId, mode] of [["other", "autopilot"], ["bound", "copilot"]]) {
      setMode(dir, mode, { by: "alice", now: T0 + 1000 });
      const held = await run(agentId, file("ok.json"));
      assert.equal(held.left, 0, `${agentId} ${mode}`);
      assert.equal(held.response?.message, HELD_TEXT, `${agentId} ${mode}`);
      assert.equal(held.ev?.rule, "filing-held", `${agentId} ${mode}`);
    }
  });
}

test("supervisor: a rule of the maintainer that asks for `intake-file local` or `intake-file inline` holds the filing instead of leaving an ask", async (t) => {
  const { dir, engine } = setup(t);
  fs.mkdirSync(path.join(dir, ".apm", "tmp"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".apm", "tmp", "d.json"), JSON.stringify({ title: "T", body: "B", type: "Bug", state: "Triage" }));
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "bound", { now: T0 });
  const file = "apm-flow request file --file .apm/tmp/d.json";
  const inline = "apm-flow request file --title T --body B --type Bug --state Triage";
  let n = 0;
  const run = async (command) => {
    const out = [];
    const request = { id: `qr${n++}`, name: "Bash", kind: "tool", input: { command } };
    await brokerSupervisor(engine, { handle: { agentId: "bound" }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, { respondToPermission: async (h, id, response) => out.push(response) });
    return { response: out[0], rule: engine.state.events.read({ kind: "permission" }).find((e) => e.request === request.id)?.rule, ask: readSession(dir)?.permissions?.asks?.[request.id] };
  };
  engine.config.permissions = { rules: { supervisor: [{ match: "intake-file local", decision: "ask" }] } };
  const local = await run(file);
  assert.deepEqual([local.rule, local.response?.message, local.ask], ["filing-held", HELD_TEXT, undefined]);
  assert.equal((await run(inline)).rule, "autopilot-intake", "the inline form stays automatic");
  engine.config.permissions = { rules: { supervisor: [{ match: "intake-file inline", decision: "ask" }] } };
  const asked = await run(inline);
  assert.deepEqual([asked.rule, asked.response?.message, asked.ask], ["filing-held", HELD_TEXT, undefined]);
  assert.equal((await run(file)).rule, "autopilot-intake", "the --file form stays automatic");
});

test("supervisor: a pending intake ask from an older broker is held and cleared on the next pass; a decline needs no backend (#1939 AC-2, AC-3)", async (t) => {
  const { dir, engine } = setup(t);
  fs.mkdirSync(path.join(dir, ".apm", "tmp"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".apm", "tmp", "d.json"), JSON.stringify({ title: "T", body: "B", type: "Bug", state: "Triage" }));
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const request = { id: "qold", name: "Bash", kind: "tool", input: { command: "apm-flow request file --file .apm/tmp/d.json" } };
  editSession(dir, (cur) => ({ ...(cur || {}), agent: { agentId: "sup", provider: "claude" }, permissions: { agentId: "sup", seen: { qold: "pending" }, asks: { qold: { subject: request.input.command, rule: "rule:intake-file", held: "intake-file", at: new Date(T0).toISOString() } } } }), T0);
  const out = [];
  const backend = { respondToPermission: async (h, id, response) => out.push(response) };
  const left = await brokerSupervisor(engine, { handle: { agentId: "sup" }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, backend);
  assert.equal(left, 0);
  assert.equal(out[0]?.message, HELD_TEXT);
  assert.deepEqual(readSession(dir).permissions.asks, {});
  assert.equal(heldFilings(engine.state).length, 1);
  // The session is gone: no backend is needed to decline it.
  const res = await answerSupervisorPermission(engine, "qold", "deny", { by: "alice", note: "No." });
  assert.equal(res.filing, true);
  assert.equal(heldFilings(engine.state).length, 0);
  assert.equal(readFilings(engine.state)[0].status, "declined");
  assert.equal(out.length, 1, "nothing more is sent to the agent");
});

test("quotaRejection: parses resetsAtMs and ISO resets-at timestamp from 429 errors", async () => {
  const { quotaRejection } = await import("../workflow/lib/engine/recovery.mjs");
  const now = Date.parse("2026-12-14T10:50:00Z");
  const resetIso = "2026-12-14T11:47:12Z";
  const resetMs = Date.parse(resetIso);
  const byStruct = quotaRejection("muse", {
    message: `API error 429: Subscription quota exhausted. Your usage window resets at ${resetIso}.`,
    data: { error: { kind: "modelError" }, quota: { limitKind: "tierLimit", resetsAtMs: resetMs } },
  }, now, now, 0);
  assert.equal(byStruct.retryAt, resetMs);
  assert.equal(byStruct.resetsAt, new Date(resetMs).toISOString());

  const byText = quotaRejection("muse", `Subscription quota exhausted. Your usage window resets at ${resetIso}.`, now, now, 0);
  assert.equal(byText.retryAt, resetMs);
  assert.equal(byText.resetsAt, new Date(resetMs).toISOString());
});

test("supervisor: preserves quota failure count across retries until a non-quota turn succeeds", async (t) => {
  const { dir, mem, engine } = setup(t);
  ask(dir, "run:r1:lost");
  let now = T0;
  engine.now = () => now;
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const agent = mem.agents.get(first.agentId);
  agent.status = "idle";
  agent.activeTurn = false;
  // First 429 without a reset timestamp: failures=1, backoff=1m.
  agent.lastFailure = { turnId: "t1", message: "Subscription quota exhausted." };
  agent.updatedAt = new Date(now).toISOString();
  assert.deepEqual(await briefSupervisor(engine), { waiting: first.agentId });
  assert.equal(readSession(dir).quota.failures, 1);

  // After 2 minutes, retry goes out; quota is kept until a healthy turn finishes.
  now += 2 * 60_000;
  const retried = await briefSupervisor(engine);
  assert.equal(retried.agentId, first.agentId);
  assert.equal(readSession(dir).quota.failures, 1);

  // Second 429 on the next turn increments failures to 2 (backoff=2m), not reset to 1.
  agent.status = "idle";
  agent.activeTurn = false;
  agent.lastFailure = { turnId: "t2", message: "Subscription quota exhausted." };
  agent.updatedAt = new Date(now).toISOString();
  assert.deepEqual(await briefSupervisor(engine), { waiting: first.agentId });
  assert.equal(readSession(dir).quota.failures, 2);

  // Once a later turn completes without a quota error, quota is cleared.
  now += 5 * 60_000;
  agent.status = "idle";
  agent.activeTurn = false;
  agent.lastFailure = null;
  agent.turns.push({ id: "t3", at: new Date(now).toISOString(), text: "All set." });
  await briefSupervisor(engine);
  assert.equal(readSession(dir).quota, null);
});

test("supervisor: hard off does not wake the supervisor or poll GitHub", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  ask(dir, "run:r1:lost");
  store.addRuntime({ kind: "pause", hard: true, drain: false, by: "alice", reason: "stop now" });
  let refreshed = 0;
  engine.github = { refresh: async () => { refreshed++; return null; } };
  const r = await tick(engine);
  assert.equal(r.hardOff, true);
  assert.equal(refreshed, 0, "hard off must not poll GitHub");
  assert.equal(supervisors(mem).length, 0, "hard off must not create or wake the supervisor");
  assert.deepEqual(await briefSupervisor(engine), { off: true, hardOff: true });
});

test("agy pools: supervisor picks pool model, handoff allows cross-pool target, and panel stays open when one pool is healthy", (t) => {
  const { dir, engine, store } = setup(t);
  const agyConfig = {
    ...engine.config,
    dispatch: {
      provider: "agy:gemini",
      providers: ["agy:gemini", "agy:claude-gpt"],
      roles: { planner: ["agy:claude-gpt", "agy:gemini"], implementer: ["agy:gemini", "agy:claude-gpt"] },
    },
    quota: { enabled: true, pausePercent: 90, startWorkPercent: 75 },
  };
  // Supervisor on agy:claude-gpt must pick a claude-gpt pool model, never empty (which Paseo defaults to gemini-4-neon).
  const choice = supervisorChoice(agyConfig);
  assert.equal(choice.provider, "agy:claude-gpt");
  assert.match(choice.paseo.model, /^claude-/);
  assert.match(pinnedChoice({ ...agyConfig, dispatch: { ...agyConfig.dispatch, roles: { planner: ["agy:gemini", "agy:claude-gpt"] } } }, "agy:claude-gpt").paseo.model, /^claude-/);
  // Cross-pool handoff from agy:gemini offers agy:claude-gpt.
  const targets = handoffTargets({ ...engine, config: agyConfig }, { role: "implementer", provider: "agy:gemini" }, T0);
  assert.deepEqual(targets.map((x) => x.target), ["agy:claude-gpt"]);
  // Pausing agy:gemini alone does not mark the aggregated agy provider paused while agy:claude-gpt is available.
  store.addRuntime({ kind: "pause", provider: "agy:gemini", by: "engine", reason: "quota: Gemini 5h 100%" });
  const panel = panelState({ config: agyConfig, dir, store, now: T0 });
  const agyPanel = panel.providers.find((p) => p.name === "agy");
  assert.equal(agyPanel.status.available, true);
  assert.equal(agyPanel.pause, null);
});

const rep = (used) => ({ status: "ok", fetchedAt: new Date(T0).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: used, resetsAt: null }] });
const usageOf = (o) => ({ at: new Date(T0).toISOString(), providers: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, rep(v)])) });
const balanced = (engine, extra = {}) => ({
  ...engine.config,
  balancer: { enabled: true, loadWeight: 10, unknownHeadroom: 50 },
  dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex", "opencode"], roles: { planner: ["claude", "codex"] } },
  ...extra,
});

test("supervisorChoice: the balancer picks by usage and by load among the available planner providers (#838 AC-1, AC-2)", () => {
  const { engine } = { engine: { config: base } };
  const config = balanced(engine);
  const all = () => true;
  const byUsage = supervisorChoice(config, { available: all, balance: { usage: usageOf({ claude: 70, codex: 20 }), load: {}, now: T0 } });
  assert.equal(byUsage.provider, "codex");
  assert.match(byUsage.why, /^balancer: codex: 80% headroom, load 0/);
  assert.equal(byUsage.switched, true, "a pick other than the primary drops supervisor.model and effort");
  const byLoad = supervisorChoice(config, { available: all, balance: { usage: usageOf({ claude: 20, codex: 20 }), load: { claude: 2 }, now: T0 } });
  assert.equal(byLoad.provider, "codex");
  // A paused provider is never picked; a non-planner provider only when no planner provider is available.
  assert.equal(supervisorChoice(config, { available: (t) => t !== "codex", balance: { usage: usageOf({ claude: 90 }), load: {}, now: T0 } }).provider, "claude");
  const other = supervisorChoice(config, { available: (t) => t === "opencode", balance: { usage: usageOf({}), load: {}, now: T0 } });
  assert.equal(other.provider, "opencode");
  assert.equal(supervisorChoice(config, { available: () => false, balance: { usage: usageOf({}), load: {}, now: T0 } }).provider, "claude", "nothing available: the primary, which the caller then waits for");
});

test("supervisorChoice: balancer off or supervisor.provider set gives the unbalanced choice (#838 AC-4)", () => {
  const config = balanced({ config: base });
  const balance = { usage: usageOf({ claude: 70, codex: 20 }), load: {}, now: T0 };
  const off = { ...config, balancer: { enabled: false } };
  const unbalanced = supervisorChoice(off, { available: () => true });
  assert.deepEqual(supervisorChoice(off, { available: () => true, balance }), unbalanced);
  assert.equal(unbalanced.provider, "claude");
  assert.equal(unbalanced.why, null);
  const named = { ...config, supervisor: { provider: "claude", model: "m1", effort: "high" } };
  const choice = supervisorChoice(named, { available: () => true, balance });
  assert.deepEqual([choice.provider, choice.model, choice.effort, choice.why], ["claude", "m1", "high", null]);
});

test("supervisor: a new supervisor on a balanced profile starts on the best provider and records why (#838 AC-1, AC-6)", async (t) => {
  const { dir, mem, engine } = setup(t);
  engine.config = balanced(engine);
  engine.state.doc("usage").set(usageOf({ claude: 80, codex: 10 }));
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const session = readSession(dir);
  assert.equal(session.agent.provider, "codex");
  assert.match(session.agent.providerReason, /^balancer: codex: 90% headroom, load 0/);
  const created = engine.state.events.read({ kind: "supervisor.created" });
  assert.equal(created.length, 1);
  assert.deepEqual([created[0].agentId, created[0].provider, created[0].why], [first.agentId, "codex", session.agent.providerReason]);
  assert.equal(mem.agents.get(first.agentId).spec.provider, "codex");
  assert.equal(panelState({ config: engine.config, dir, store: engine.store, now: T0 }).supervisor.providerReason, session.agent.providerReason);
});

test("supervisor: a replacement keeps its predecessor's provider while available; the balancer picks when it is not (#838 AC-3)", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  engine.config = balanced(engine);
  engine.state.doc("usage").set(usageOf({ claude: 80, codex: 10 }));
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.provider, "codex");
  // codex stays better than claude, but make claude better: the replacement still keeps codex.
  engine.state.doc("usage").set(usageOf({ claude: 5, codex: 60 }));
  mem.agents.get(first.agentId).archived = true;
  ask(dir, "run:r2:lost");
  const second = await briefSupervisor(engine);
  assert.equal(second.created, true);
  assert.equal(readSession(dir).agent.provider, "codex", "kept while available");
  assert.equal(readSession(dir).agent.providerReason, undefined);
  assert.equal(engine.state.events.read({ kind: "supervisor.created" }).at(-1).why, undefined);
  // codex paused: the one other planner provider is the only candidate, so there is nothing to balance.
  store.addRuntime({ kind: "pause", provider: "codex", reason: "weekly quota", by: "alice" });
  mem.agents.get(second.agentId).archived = true;
  ask(dir, "run:r3:lost");
  const third = await briefSupervisor(engine);
  assert.equal(third.created, true);
  assert.equal(readSession(dir).agent.provider, "claude");
  assert.equal(readSession(dir).agent.providerReason, undefined);
});

test("supervisor: with the previous provider unavailable the balancer picks the best of the rest, not the first (#838 AC-3)", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  engine.config = balanced(engine, { dispatch: { ...balanced(engine).dispatch, providers: ["claude", "codex", "opencode"], roles: { planner: ["claude", "codex", "opencode"] } } });
  engine.state.doc("usage").set(usageOf({ claude: 80, codex: 10, opencode: 60 }));
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.provider, "codex");
  store.addRuntime({ kind: "pause", provider: "codex", reason: "weekly quota", by: "alice" });
  mem.agents.get(first.agentId).archived = true;
  ask(dir, "run:r2:lost");
  await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.provider, "opencode", "opencode has more headroom than claude, which comes first in the list");
  assert.match(readSession(dir).agent.providerReason, /^balancer: opencode/);
});

test("supervisor: Create new supervisor with a second labelled agent still keeps the available previous provider (#838 AC-3)", async (t) => {
  const { dir, mem, engine } = setup(t);
  engine.config = balanced(engine);
  engine.state.doc("usage").set(usageOf({ claude: 80, codex: 10 }));
  ask(dir, "run:r1:lost");
  await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.provider, "codex");
  const stray = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "an older supervisor" });
  mem.agents.get(stray.agentId).status = "closed";
  engine.state.doc("usage").set(usageOf({ claude: 5, codex: 60 }));
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r2:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(readSession(dir).agent.provider, "codex", "the balancer does not move it to claude");
});

test("supervisor session: a claim and its release carry previousAgent along with agent (#838 AC-3)", (t) => {
  const { dir } = setup(t);
  const previousAgent = { kind: "memory", agentId: "old", provider: "codex" };
  editSession(dir, () => ({ previousAgent }), T0);
  const claim = claimSession(dir, { now: T0, id: "c1" });
  assert.deepEqual(readSession(dir).previousAgent, previousAgent);
  assert.equal(releaseSession(dir, claim.lock.id, T0), null);
  assert.deepEqual(readSession(dir).previousAgent, previousAgent);
});

test("supervisor: with the balancer off a new supervisor keeps the first-provider choice and records no reason (#838 AC-4)", async (t) => {
  const { dir, engine } = setup(t);
  engine.config = { ...balanced(engine), balancer: { enabled: false } };
  engine.state.doc("usage").set(usageOf({ claude: 80, codex: 10 }));
  ask(dir, "run:r1:lost");
  await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.provider, "claude");
  assert.equal("providerReason" in readSession(dir).agent, false);
  assert.equal(engine.state.events.read({ kind: "supervisor.created" }).length, 1);
});

test("supervisor: when pinned provider is paused and no live agent exists, briefSupervisor falls back to an available candidate", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { planner: ["claude", "codex"] } };
  // Previous supervisor ran on claude, which is now paused; codex is available.
  const first = await briefSupervisor((ask(dir, "run:r1:lost"), engine));
  const old = mem.agents.get(first.agentId);
  old.archived = true;
  store.addRuntime({ kind: "pause", provider: "claude", reason: "weekly quota", by: "alice" });
  const fallback = await briefSupervisor(engine);
  assert.equal(fallback.created, true);
  assert.equal(fallback.handoff.fromProvider, "claude");
  assert.equal(fallback.handoff.toProvider, "codex");
});

const withSupervisor = (engine, supervisor) => { engine.config = { ...engine.config, supervisor: { ...engine.config.supervisor, ...supervisor } }; };
const idle = (mem, id) => { const a = mem.agents.get(id); a.status = "idle"; a.activeTurn = false; };

test("supervisorChoice: without supervisor.model the supervisor runs on the provider's middle tier, pooled or not; explicit settings win (#1064 AC-1)", () => {
  const plain = supervisorChoice(base);
  assert.deepEqual([plain.provider, plain.model, plain.effort], ["claude", "sonnet", "medium"]);
  const agy = { ...base, dispatch: { provider: "agy:gemini", providers: ["agy:gemini", "agy:claude-gpt"], roles: { planner: ["agy:gemini", "agy:claude-gpt"] } } };
  const pooled = supervisorChoice(agy);
  assert.deepEqual([pooled.provider, pooled.model, pooled.effort], ["agy:gemini", "gemini-4-neon-medium", "medium"]);
  const pinned = pinnedChoice(agy, "agy:claude-gpt");
  assert.deepEqual([pinned.model, pinned.effort], ["claude-sonnet-5-5-high", "medium"]);
  const explicit = supervisorChoice({ ...agy, supervisor: { model: "m1", effort: "high" } });
  assert.deepEqual([explicit.model, explicit.effort], ["m1", "high"]);
});

test("supervisorChoice: Claude and CodeBuddy supervisors start in the prompting default mode, other providers keep accept-edits (#2569 AC-1, AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t);
  const choice = supervisorChoice(engine.config);
  assert.equal(choice.mode, "default");
  assert.notEqual(choice.mode, "plan");
  assert.notEqual(choice.mode, "accept-edits");
  const two = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["claude", "codex"], roles: { planner: ["claude", "codex"] } } };
  assert.equal(pinnedChoice(two, "codex").mode, "accept-edits");
  assert.equal(pinnedChoice(two, "claude").mode, "default");
  const codexOnly = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "codex", providers: ["codex"], roles: { planner: ["codex"] } } };
  assert.equal(supervisorChoice(codexOnly, { available: () => true }).mode, "accept-edits");
  assert.deepEqual(rolePolicy(engine.config, "supervisor").caps, ["read", "gh-read", "gh-write", "state"]);
  assert.equal(modeFor(["read", "gh-read"]), "plan");
  assert.equal(modeFor(rolePolicy(engine.config, "reviewer").caps), "plan");
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const spec = mem.agents.get(first.agentId).spec;
  assert.equal(spec.mode, "default");
});

test("supervisor: after rotateAfterBriefs briefs the next due brief starts a fresh agent with no forked context (#1064 AC-3, AC-4)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 2, rotateAfterHours: 0 });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.briefs, 1);
  idle(mem, first.agentId);
  ask(dir, "run:r2:lost");
  const second = await briefSupervisor(engine);
  assert.equal(second.agentId, first.agentId);
  assert.equal(readSession(dir).agent.briefs, 2);
  idle(mem, first.agentId);
  const d3 = ask(dir, "run:r3:lost");
  const third = await briefSupervisor(engine);
  assert.equal(third.created, true);
  assert.notEqual(third.agentId, first.agentId);
  assert.equal(mem.agents.get(first.agentId).archived, true);
  const spec = mem.agents.get(third.agentId).spec;
  assert.equal(spec.attachments, undefined, "no forked conversation");
  for (const id of ["d-1", "d-2", d3.id]) assert.match(spec.prompt, new RegExp(`Decision ${id} `));
  assert.equal(readSession(dir).agent.briefs, 1);
  assert.equal(readSession(dir).previousAgent, null);
  const handoff = engine.state.events.read({ kind: "supervisor.handoff" }).at(-1);
  assert.deepEqual([handoff.reason, handoff.hasContext, handoff.fromAgentId, handoff.toAgentId], ["rotated", false, first.agentId, third.agentId]);
});

test("supervisor: an agent older than rotateAfterHours is replaced by the next due brief (#1064 AC-3)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 0, rotateAfterHours: 1 });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  idle(mem, first.agentId);
  advance(30 * 60_000);
  ask(dir, "run:r2:lost");
  assert.equal((await briefSupervisor(engine)).agentId, first.agentId, "under the age limit");
  idle(mem, first.agentId);
  advance(31 * 60_000);
  ask(dir, "run:r3:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, first.agentId);
});

test("supervisor: no rotation without a due brief, with both triggers off, for a busy agent or a claiming session (#1064 AC-5)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  idle(mem, first.agentId);
  assert.equal(await briefSupervisor(engine), null, "over the limit but nothing to brief: no rotation");
  assert.equal(mem.agents.get(first.agentId).archived, false);
  ask(dir, "run:r2:lost");
  mem.agents.get(first.agentId).status = "running";
  assert.deepEqual(await briefSupervisor(engine), { waiting: first.agentId });
  assert.equal(mem.agents.get(first.agentId).archived, false, "a busy agent waits");
  idle(mem, first.agentId);
  withSupervisor(engine, { rotateAfterBriefs: 0, rotateAfterHours: 0 });
  assert.equal((await briefSupervisor(engine)).agentId, first.agentId, "both triggers off");

  const claimed = setup(t);
  withSupervisor(claimed.engine, { rotateAfterBriefs: 1, rotateAfterHours: 1 });
  const session = claimed.mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "a maintainer's chat" });
  idle(claimed.mem, session.agentId);
  claimSession(claimed.dir, { now: claimed.now(), paseoAgentId: session.agentId });
  editSession(claimed.dir, (cur) => ({ ...cur, agent: { kind: "memory", agentId: "engine-old", provider: "claude", at: new Date(T0 - 24 * 3600_000).toISOString(), briefs: 50 } }), T0);
  ask(claimed.dir, "run:r1:lost");
  const r = await briefSupervisor(claimed.engine);
  assert.deepEqual([r.created, r.agentId], [false, session.agentId], "the claiming session is briefed, never rotated");
  assert.equal(readSession(claimed.dir).agent.agentId, "engine-old");
});

test("supervisor: rotating the autopilot-bound agent moves the binding to its replacement (#1064 AC-6)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(readMode(dir).authorizedAgentId, first.agentId);
  idle(mem, first.agentId);
  ask(dir, "run:r2:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  const rec = readMode(dir);
  assert.equal(rec.authorizedAgentId, next.agentId);
  assert.equal(rec.reauthNotified, false);
  const authorized = engine.state.events.read({ kind: "supervisor.authorized" }).at(-1);
  assert.deepEqual([authorized.agentId, authorized.reason], [next.agentId, "rotation"]);
  assert.equal(engine.state.events.read({ kind: "supervisor.reauth-needed" }).length, 0);
});

test("supervisor: a rotation whose create failed is finished on the next tick, keeping the autopilot binding (#1064 AC-6)", async (t) => {
  const { dir, mem, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  // The state a rotation leaves when the replacement could not be created: old agent archived, none recorded.
  mem.agents.get(first.agentId).archived = true;
  editSession(dir, (cur) => ({ ...cur, agent: null, previousAgent: { ...cur.agent, rotated: true } }), T0);
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(mem.agents.get(next.agentId).spec.attachments, undefined, "no forked conversation");
  assert.equal(readMode(dir).authorizedAgentId, next.agentId);
  assert.equal(engine.state.events.read({ kind: "supervisor.reauth-needed" }).length, 0);
  assert.equal(engine.state.events.read({ kind: "supervisor.handoff" }).at(-1).reason, "rotated");
});

test("supervisor: a rotation whose archive failed is recorded first and finished on the next tick, keeping the autopilot binding (#1064 review 1)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  idle(mem, first.agentId);
  ask(dir, "run:r2:lost");
  const archive = mem.archive;
  mem.archive = () => { throw new Error("paseo is down"); };
  await assert.rejects(briefSupervisor(engine), /paseo is down/);
  const lock = readSession(dir);
  assert.equal(lock.agent, null, "the record is written before the archive");
  assert.equal(lock.previousAgent.agentId, first.agentId);
  assert.equal(lock.previousAgent.rotated, true);
  assert.equal(readMode(dir).authorizedAgentId, first.agentId);
  mem.archive = archive;
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(mem.agents.get(first.agentId).archived, true, "the old agent is archived on the retry");
  assert.equal(mem.agents.get(next.agentId).spec.attachments, undefined, "no forked conversation");
  assert.equal(readMode(dir).authorizedAgentId, next.agentId);
  assert.equal(engine.state.events.read({ kind: "supervisor.reauth-needed" }).length, 0);
});

test("supervisor: a refused session write after a rotation's create keeps the binding on the replacement (#1064 review 2)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  idle(mem, first.agentId);
  ask(dir, "run:r2:lost");
  // The session lock becomes busy once the replacement exists, so the write that records it is refused.
  const create = mem.create;
  const mutex = path.join(dir, "supervisor.claiming");
  mem.create = (...args) => { const h = create(...args); fs.writeFileSync(mutex, `${T0} 1 busy`); return h; };
  assert.deepEqual(await briefSupervisor(engine), { waiting: null });
  mem.create = create;
  fs.rmSync(mutex);
  const second = supervisors(mem).find((a) => a.handle.agentId !== first.agentId);
  assert.equal(readMode(dir).authorizedAgentId, second.handle.agentId, "the binding already follows the replacement");
  idle(mem, second.handle.agentId);
  await briefSupervisor(engine);
  assert.equal(readMode(dir).authorizedAgentId, second.handle.agentId, "the next tick does not clear it");
  assert.equal(engine.state.events.read({ kind: "supervisor.reauth-needed" }).length, 0);
});

test("supervisor: in autopilot an agent with no authorization is never rotated, briefed or bound (#1064 review 3, #1536 AC-2, AC-3)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  idle(mem, first.agentId);
  const sentBefore = mem.sent.length;
  setMode(dir, "autopilot", { by: "alice", now: T0 });
  ask(dir, "run:r2:lost");
  for (let i = 0; i < 3; i++) assert.deepEqual(await briefSupervisor(engine), { waiting: null, needsReauth: true });
  assert.equal(mem.agents.get(first.agentId).archived, false);
  assert.equal(supervisors(mem).length, 1, "no new agent without the maintainer's click");
  assert.equal(mem.sent.length, sentBefore, "the labelled agent gets no brief");
  assert.equal(readMode(dir).authorizedAgentId, null);
  assert.equal(panelState({ config: engine.config, dir, store: engine.store, now: T0 }).supervisor.needsAuthorization, true);
});

test("supervisor: the archived bound agent is continued by one forked successor that takes the rights (#1536 AC-1, AC-2, AC-5, AC-9)", async (t) => {
  const { dir, mem, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  const stranger = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "stranger" });
  idle(mem, stranger.agentId);
  mem.agents.get(first.agentId).archived = true;
  ask(dir, "run:r2:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, stranger.agentId);
  assert.equal(next.handoff.hasContext, true);
  assert.equal(readMode(dir).authorizedAgentId, next.agentId);
  const authorized = engine.state.events.read({ kind: "supervisor.authorized" }).at(-1);
  assert.deepEqual([authorized.agentId, authorized.reason, authorized.from], [next.agentId, "continuation", first.agentId]);
  assert.equal(engine.state.events.read({ kind: "supervisor.handoff" }).at(-1).reason, "original gone");
  assert.equal(engine.state.events.read({ kind: "supervisor.reauth-needed" }).length, 0);
  assert.equal(mem.sent.filter((m) => m.agentId === stranger.agentId).length, 0, "the stranger is never briefed");
  assert.equal(isAuthorizedAgent(dir, stranger.agentId), false);
  const found = await findSupervisor(engine, mem, T0);
  assert.equal(found.handle.agentId, next.agentId);
  // The bound agent is gone while the stranger lives: the stranger is still not found.
  mem.agents.get(next.agentId).archived = true;
  assert.equal(await findSupervisor(engine, mem, T0), null);
});

test("supervisor: a continuation whose session write was refused reuses the same successor on retry (#1536 AC-5)", async (t) => {
  const { dir, mem, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  mem.agents.get(first.agentId).archived = true;
  ask(dir, "run:r2:lost");
  // A crash after the create and before the transfer: the successor exists under the continuation key, the binding
  // still names the archived agent.
  const orphan = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "successor", idempotencyKey: `apm-supervisor:acme/widgets:after:${first.agentId}` });
  assert.equal(readMode(dir).authorizedAgentId, first.agentId);
  const retried = await briefSupervisor(engine);
  assert.equal(retried.agentId, orphan.agentId, "the same key gives the same successor");
  assert.deepEqual(supervisors(mem).filter((a) => !a.archived).map((a) => a.handle.agentId), [orphan.agentId]);
  assert.equal(readMode(dir).authorizedAgentId, orphan.agentId);
});

test("supervisor: a bound successor whose session write was refused is recorded on the next tick (#1536 review 1)", async (t) => {
  const { dir, mem, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  mem.agents.get(first.agentId).archived = true;
  ask(dir, "run:r2:lost");
  // The session lock becomes busy once the successor exists: the rights move, the record is refused.
  const create = mem.create;
  const mutex = path.join(dir, "supervisor.claiming");
  mem.create = (...args) => { const h = create(...args); fs.writeFileSync(mutex, `${T0} 1 busy`); return h; };
  assert.deepEqual(await briefSupervisor(engine), { waiting: null });
  mem.create = create;
  fs.rmSync(mutex);
  const successor = readMode(dir).authorizedAgentId;
  assert.notEqual(successor, first.agentId);
  assert.equal(readSession(dir).agent.agentId, first.agentId, "the record still names the archived agent");
  await briefSupervisor(engine);
  assert.equal(readSession(dir).agent.agentId, successor, "the successor is recorded as the engine's agent");
});

test("supervisor: kit-default rotation limits rotate the autopilot-bound agent at 20 briefs (#1536 AC-4)", async (t) => {
  const { dir, mem, engine } = setup(t);
  engine.config = { ...engine.config, supervisor: kitDefaults().supervisor };
  assert.deepEqual([engine.config.supervisor.rotateAfterBriefs, engine.config.supervisor.rotateAfterHours], [20, 12]);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r0:lost");
  const first = await briefSupervisor(engine);
  editSession(dir, (cur) => ({ ...cur, agent: { ...cur.agent, briefs: 20 } }), T0);
  idle(mem, first.agentId);
  ask(dir, "run:r1:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, first.agentId);
  const authorized = engine.state.events.read({ kind: "supervisor.authorized" }).at(-1);
  assert.deepEqual([authorized.agentId, authorized.reason], [next.agentId, "rotation"]);
});

test("supervisor: kit-default rotation limits rotate the autopilot-bound agent at 12 hours (#1536 AC-4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  engine.config = { ...engine.config, supervisor: kitDefaults().supervisor };
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r0:lost");
  const first = await briefSupervisor(engine);
  idle(mem, first.agentId);
  advance(13 * 3600_000);
  ask(dir, "run:r1:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(engine.state.events.read({ kind: "supervisor.authorized" }).at(-1).reason, "rotation");
});

test("supervisor: with no supervisor key the loaded config rotates a bound agent over 20 briefs, only once idle (#2124 AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t);
  const loaded = validateConfig({}).config.supervisor;
  engine.config = { ...engine.config, supervisor: loaded };
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r0:lost");
  const first = await briefSupervisor(engine);
  editSession(dir, (cur) => ({ ...cur, agent: { ...cur.agent, briefs: 25 } }), T0);
  mem.agents.get(first.agentId).status = "running";
  for (const n of [1, 2]) {
    ask(dir, `run:r${n}:lost`);
    const res = await briefSupervisor(engine);
    assert.notEqual(res?.created, true, "no rotation while busy");
    assert.equal(readMode(dir).authorizedAgentId, first.agentId);
  }
  idle(mem, first.agentId);
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, first.agentId);
  assert.equal(mem.agents.get(next.agentId).spec.attachments, undefined, "no forked conversation");
  const authorized = engine.state.events.read({ kind: "supervisor.authorized" }).at(-1);
  assert.deepEqual([authorized.agentId, authorized.reason], [next.agentId, "rotation"]);
  const handoff = engine.state.events.read({ kind: "supervisor.handoff" }).at(-1);
  assert.deepEqual([handoff.reason, handoff.hasContext], ["rotated", false]);
});

test("supervisor: an agent record of another kit version, or with none, rotates once (#2124 AC-3)", async (t) => {
  for (const version of ["0.0.1", undefined]) {
    const { dir, mem, engine } = setup(t);
    engine.config = { ...engine.config, supervisor: validateConfig({}).config.supervisor };
    setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
    ask(dir, "run:r0:lost");
    const first = await briefSupervisor(engine);
    editSession(dir, (cur) => ({ ...cur, agent: { ...cur.agent, version } }), T0);
    idle(mem, first.agentId);
    ask(dir, "run:r1:lost");
    const next = await briefSupervisor(engine);
    assert.equal(next.created, true);
    assert.notEqual(next.agentId, first.agentId);
    assert.equal(readSession(dir).agent.version, VERSION);
    idle(mem, next.agentId);
    ask(dir, "run:r2:lost");
    const again = await briefSupervisor(engine);
    assert.notEqual(again?.created, true, "the replacement does not rotate again");
    assert.equal(readMode(dir).authorizedAgentId, next.agentId);
  }
});

test("transferAuthorizedAgent: moves the binding only from the named agent, in autopilot, with no click pending (#1064 AC-6)", (t) => {
  const { dir } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  assert.equal(transferAuthorizedAgent(dir, "a1", "a2", { now: T0 }), null, "a click is pending");
  bindAuthorizedAgent(dir, "a1", { now: T0 });
  assert.equal(transferAuthorizedAgent(dir, "other", "a2", { now: T0 }), null, "the binding names another agent");
  assert.equal(readMode(dir).authorizedAgentId, "a1");
  assert.equal(transferAuthorizedAgent(dir, "a1", "a2", { now: T0 }).authorizedAgentId, "a2");
  assert.equal(transferAuthorizedAgent(dir, "a2", "a3", { now: T0, reason: "continuation" }).authorizedAgentId, "a3");
  const reasons = engine_events(dir).filter((e) => e.kind === "supervisor.authorized").map((e) => e.reason);
  assert.deepEqual(reasons.slice(-2), ["rotation", "continuation"], "rotation is the default reason");
  setMode(dir, "copilot", { by: "alice", now: T0 });
  assert.equal(transferAuthorizedAgent(dir, "a3", "a4", { now: T0 }), null, "not autopilot");
});

const engine_events = (dir) => filesState(dir).events.read({});

// A backend that refuses a request key it holds with another body, as Paseo does, and never lists the held request.
function strictKeys(mem) {
  const send = mem.send.bind(mem);
  mem.hasMessage = () => false;
  mem.send = (h, text, options = {}) => {
    const held = mem.sent.find((m) => m.agentId === h.agentId && options.messageId && m.messageId === options.messageId);
    if (held && held.text !== text) throw new Error("agent_request_key_conflict");
    return send(h, text, options);
  };
}

test("supervisor: a retried brief sends the text of its first attempt, so one key names one request (#1294 AC-2)", async (t) => {
  const { dir, mem, engine, store, advance } = setup(t);
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  const agentId = first.agentId;
  mem.agents.get(agentId).status = "idle";
  strictKeys(mem);
  const d2 = ask(dir, "run:r2:no_report");
  const send = mem.send;
  let fail = true;
  mem.send = (h, text, options) => {
    send(h, text, options);
    if (fail) { fail = false; throw new Error("lost reply"); }
  };
  const failed = await briefSupervisor(engine);
  assert.equal(failed.deliveryErrors?.length, 1, "the send error stays on its own brief instead of throwing");
  assert.equal(failed.deliveryErrors[0].attempts, 1);
  const queued = readSession(dir).briefQueue;
  assert.equal(queued.length, 1, "the failed brief waits in the queue");
  const key = queued[0].id;
  mem.agents.get(agentId).status = "idle";
  store.addRuntime({ kind: "rule", text: "Never land on Fridays", by: "alice" });
  advance(61_000);
  const retried = await briefSupervisor(engine);
  assert.deepEqual(retried.briefed, [d2.id], "the retry is accepted: no key conflict, nothing is lost");
  const texts = mem.sent.filter((s) => s.messageId).map((s) => s.text);
  assert.equal(texts.length, 1, "one request under the key");
  assert.doesNotMatch(texts[0], /Never land on Fridays/, "the retry carries the first attempt's text");
  assert.equal(mem.sent.filter((s) => s.messageId)[0].messageId, key, "the retry reuses the first attempt's key");
  assert.equal(readSession(dir).briefIntent ?? null, null);
  assert.deepEqual(readSession(dir).briefQueue ?? [], []);
});

test("supervisor: a legacy intent (no text) is not retried: its brief goes out under a new key, with no conflict (#1294 AC-2, AC-3)", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  const agentId = first.agentId;
  mem.agents.get(agentId).status = "idle";
  strictKeys(mem);
  const d2 = ask(dir, "run:r2:no_report");
  // The backend holds the earlier request of this key; the stored intent has no text (written before the fix).
  mem.sent.push({ agentId, text: "an earlier brief", messageId: "legacy-key" });
  assert.equal(editSession(dir, (cur) => ({ ...cur, briefIntent: { agentId, ids: [d2.id], events: [], id: "legacy-key", sessionKey: null } }), T0)?.ok !== false, true);
  store.addRuntime({ kind: "rule", text: "Never land on Fridays", by: "alice" });
  const result = await briefSupervisor(engine);
  assert.deepEqual(result.briefed, [d2.id]);
  assert.equal(result.deliveryErrors?.length ?? 0, 0);
  assert.equal(readSession(dir).briefIntent ?? null, null);
  const fresh = mem.sent.filter((s) => s.messageId && s.messageId !== "legacy-key");
  assert.equal(fresh.length, 1, "the brief was sent under a new key");
  assert.match(fresh[0].text, /Decision d-2 /);
});

test("supervisor: the same decisions briefed again later get a new key (#1294 AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t);
  const d1 = ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  const agentId = first.agentId;
  mem.agents.get(agentId).status = "idle";
  // The brief is due again for the same decision (for example after a quota wait cleared its mark).
  decisions.markBriefed(dir, [d1.id], "someone-else", T0);
  const second = await briefSupervisor(engine);
  assert.deepEqual(second.briefed, [d1.id]);
  const ids = mem.sent.filter((s) => s.messageId).map((s) => s.messageId);
  assert.equal(new Set(ids).size, ids.length);
});

// A tick whose supervisor is created and idle, with one more decision open: the next tick sends a brief.
async function briefTick(t) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  await tick(ctx.engine);
  ask(ctx.dir, "run:r1:lost", ctx.engine.now());
  ctx.advance(30_000);
  const first = await tick(ctx.engine);
  ctx.mem.agents.get(first.supervisor.agentId).status = "idle";
  ask(ctx.dir, "run:r2:no_report", ctx.engine.now());
  ctx.advance(30_000);
  return { ...ctx, agentId: first.supervisor.agentId };
}

test("tick: a request-key conflict from the supervisor send leaves the tick healthy; another send error stays visible (#1294 AC-3)", async (t) => {
  const { dir, mem, engine, advance, agentId } = await briefTick(t);
  const send = mem.send;
  mem.send = () => { throw new Error("agent_request_key_conflict"); };
  const healthy = await tick(engine);
  assert.deepEqual(healthy.errors, []);
  assert.ok(!readHealth(dir).error, "the board header has no error");
  assert.equal(healthy.supervisor.briefed.length, 1, "the held brief counts as delivered");

  mem.send = send;
  mem.agents.get(agentId).status = "idle";
  ask(dir, "run:r3:other", engine.now());
  advance(30_000);
  mem.send = () => { throw new Error("backend down"); };
  const failed = await tick(engine);
  assert.deepEqual(failed.errors, [], "one failed brief never fails the supervisor step");
  assert.equal(failed.supervisor.deliveryErrors?.length, 1);
  assert.equal(failed.supervisor.deliveryErrors[0].attempts, 1);
  assert.match(readHealth(dir).error, /supervisor brief .*backend down \(try 1 of 5\)/);
});

test("tick: an upgrade with a legacy brief intent and a retired dead letter heals; a live dead letter still counts (#1294 AC-4)", async (t) => {
  const { dir, mem, engine, advance, agentId } = await briefTick(t);
  const at = new Date(engine.now()).toISOString();
  // The older engine's state: a stored intent with no text, and a dead letter whose event the ledger no longer holds.
  mem.sent.push({ agentId, text: "an earlier brief", messageId: "legacy-key" });
  editSession(dir, (cur) => ({ ...cur, briefIntent: { agentId, ids: ["d-2"], events: [], id: "legacy-key", sessionKey: null } }), engine.now());
  engine.state.deadLetters.append({ id: "retired-review", kind: "review", subject: null, deliveries: [], deadAt: at, lastError: "e" });
  const result = await tick(engine);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.supervisor.briefed, ["d-2"]);
  assert.equal(readSession(dir).briefIntent ?? null, null);
  const count = () => panelState({ config: engine.config, dir, store: engine.store, now: engine.now() }).supervisorDeadLetters;
  assert.equal(count(), 0, "no manual cleanup");
  assert.equal(engine.state.deadLetters.list().length, 1, "the log keeps the record");

  engine.state.deadLetters.append({ id: "live", kind: "blocked", subject: null, deliveries: [], deadAt: at, lastError: "e" });
  engine.state.doc("supervisor").update((cur) => ({ ...cur, ledger: { ...(cur?.ledger ?? {}), live: { id: "live", dead: { at }, acked: null, deliveries: [] } } }));
  advance(1000);
  assert.equal(count(), 1);
});

test("supervisor brief queue: one failing brief never blocks the briefs after it (#1310 AC-1)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r0:seed");
  const first = await briefSupervisor(engine);
  const agentId = first.agentId;
  mem.agents.get(agentId).status = "idle";
  // From here every send carrying decision A fails; anything else goes out.
  const send = mem.send;
  const dA = ask(dir, "run:rA:lost");
  mem.send = (h, text, options) => {
    if (text.includes(dA.id)) { send(h, text, options); throw new Error("brief A down"); }
    return send(h, text, options);
  };
  mem.hasMessage = () => false;
  const failedA = await briefSupervisor(engine);
  assert.equal(failedA.deliveryErrors?.length, 1, "A fails on its own brief");
  const aKey = failedA.deliveryErrors[0].id;
  // B arrives later: A's retry fails again in the same tick, and B is still delivered.
  const dB = ask(dir, "run:rB:no_report");
  advance(BRIEF_RETRY_BASE_MS + 1000);
  mem.agents.get(agentId).status = "idle";
  const both = await briefSupervisor(engine);
  assert.deepEqual(both.briefed, [dB.id], "B is delivered in the same tick that A's retry fails");
  assert.equal(both.deliveryErrors?.length, 1, "the error stays on A's own brief");
  assert.equal(both.deliveryErrors[0].id, aKey, "the retry reuses A's key");
  // B is never briefed again, and a retry is never due twice in one tick.
  mem.agents.get(agentId).status = "idle";
  advance(BRIEF_RETRY_BASE_MS * 2 + 1000);
  const later = await briefSupervisor(engine);
  assert.ok(!(later.briefed ?? []).includes(dB.id), "B is not briefed again");
  assert.equal((later.deliveryErrors ?? []).length, 1, "A is retried on its own");
  mem.agents.get(agentId).status = "idle";
  assert.deepEqual((await briefSupervisor(engine)).deliveryErrors ?? [], [], "a retry is not due twice in one tick");
});

test("supervisor brief queue: a failing brief is retried with doubling backoff, then dead-lettered (#1310 AC-2)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r0:seed");
  await briefSupervisor(engine);
  const agentId = readSession(dir).agent.agentId;
  mem.agents.get(agentId).status = "idle";
  const d = ask(dir, "run:r1:lost");
  mem.send = () => { throw new Error("brief down"); };
  let now = T0;
  const gaps = [BRIEF_RETRY_BASE_MS, 2 * BRIEF_RETRY_BASE_MS, 4 * BRIEF_RETRY_BASE_MS, 8 * BRIEF_RETRY_BASE_MS];
  let id = null;
  for (let i = 0; i < BRIEF_RETRY_MAX; i++) {
    const r = await briefSupervisor(engine);
    id ??= (r.deliveryErrors?.[0]?.id ?? readSession(dir).briefQueue[0]?.id);
    if (i < BRIEF_RETRY_MAX - 1) {
      assert.equal(r.deliveryErrors?.length, 1, `try ${i + 1} stays queued`);
      assert.equal(r.deliveryErrors[0].attempts, i + 1);
      const nextAt = Date.parse(readSession(dir).briefQueue[0].nextAt);
      assert.equal(nextAt - now, gaps[i], `backoff doubles before try ${i + 2}`);
      now += gaps[i] + 1000;
      advance(gaps[i] + 1000);
      mem.agents.get(agentId).status = "idle";
    }
  }
  assert.deepEqual(readSession(dir).briefQueue ?? [], [], "the brief leaves the queue after the last try");
  const dead = engine.state.deadLetters.list().filter((x) => x.kind === "brief");
  assert.equal(dead.length, 1, "one brief dead letter");
  assert.equal(dead[0].id, id);
  assert.equal(dead[0].lastError, "brief down");
  assert.deepEqual(dead[0].subject.decisions, [d.id]);
  assert.ok(engine.state.events.read({ kind: "supervisor.brief-dead-letter" }).some((x) => x.id === id));
  // Never sent again, and never briefed again to the same agent.
  const sent = mem.sent.filter((s) => s.messageId === id).length;
  mem.agents.get(agentId).status = "idle";
  advance(BRIEF_RETRY_BASE_MS * 16);
  const after = await briefSupervisor(engine);
  assert.equal((after?.briefed ?? []).includes(d.id), false);
  assert.equal(mem.sent.filter((s) => s.messageId === id).length, sent, "no further send under the dead key");
  assert.deepEqual(decisions.openDecisions(dir).filter((x) => x.id === d.id).map((x) => x.briefed?.agentId), [agentId]);
});

test("supervisor brief queue: health.error names the failing brief and clears after delivery or dead letter (#1310 AC-3)", async (t) => {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  await tick(ctx.engine);
  ask(ctx.dir, "run:r1:lost", ctx.engine.now());
  ctx.advance(30_000);
  const created = await tick(ctx.engine);
  const agentId = created.supervisor.agentId;
  ctx.mem.agents.get(agentId).status = "idle";
  const send = ctx.mem.send;
  ctx.mem.send = () => { throw new Error("brief down"); };
  ask(ctx.dir, "run:r2:no_report", ctx.engine.now());
  ctx.advance(30_000);
  const failed = await tick(ctx.engine);
  assert.deepEqual(failed.errors, []);
  assert.equal(failed.supervisor.deliveryErrors?.length, 1);
  const id = failed.supervisor.deliveryErrors[0].id;
  assert.match(readHealth(ctx.dir).error, new RegExp(`supervisor brief ${id}: brief down \\(try 1 of ${BRIEF_RETRY_MAX}\\)`));
  // Delivered: the error clears.
  ctx.mem.send = send;
  ctx.mem.agents.get(agentId).status = "idle";
  ctx.advance(BRIEF_RETRY_BASE_MS + 1000);
  assert.equal((await tick(ctx.engine)).supervisor.deliveryErrors?.length ?? 0, 0);
  assert.equal(readHealth(ctx.dir).error, null);
  // Failing to the end: the error clears at the dead letter too.
  ctx.mem.agents.get(agentId).status = "idle";
  ctx.mem.send = () => { throw new Error("gone again"); };
  const d3 = ask(ctx.dir, "run:r3:other", ctx.engine.now());
  ctx.advance(30_000);
  for (let i = 0; i < BRIEF_RETRY_MAX; i++) {
    await tick(ctx.engine);
    ctx.mem.agents.get(agentId).status = "idle";
    const q = readSession(ctx.dir).briefQueue ?? [];
    if (q.length) ctx.advance(Date.parse(q[0].nextAt) - ctx.engine.now() + 1000);
  }
  assert.ok(ctx.engine.state.deadLetters.list().some((x) => x.kind === "brief" && x.subject.decisions.includes(d3.id)));
  assert.equal(readHealth(ctx.dir).error, null, "no per-brief error remains once the brief is dead");
});

test("supervisor brief queue: quota, key conflict, busy agent and a legacy briefIntent keep their behavior (#1310 AC-4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  const send = mem.send;
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  const agentId = first.agentId;
  // Busy: nothing goes out, nothing is queued.
  const d2 = ask(dir, "run:r2:no_report");
  assert.deepEqual(await briefSupervisor(engine), { waiting: agentId });
  assert.deepEqual(readSession(dir).briefQueue ?? [], []);
  // Key conflict counts as delivered.
  mem.agents.get(agentId).status = "idle";
  mem.send = () => { throw new Error("agent_request_key_conflict"); };
  const conflicted = await briefSupervisor(engine);
  assert.deepEqual(conflicted.briefed, [d2.id], "d1 is already briefed; the held d2 brief counts as delivered");
  // Legacy intent without text is read once: its events stay due under a new key.
  const d3 = ask(dir, "run:r3:other");
  mem.sent.push({ agentId, text: "an earlier brief", messageId: "legacy-key" });
  editSession(dir, (cur) => ({ ...cur, briefIntent: { agentId, ids: [d3.id], events: [], id: "legacy-key", sessionKey: null } }), engine.now());
  mem.send = send;
  const healed = await briefSupervisor(engine);
  assert.deepEqual(healed.briefed, [d3.id]);
  assert.equal(readSession(dir).briefIntent ?? null, null);
  assert.deepEqual(readSession(dir).briefQueue ?? [], []);
  // Quota rejection is a wait in place and never counts as a try.
  mem.agents.get(agentId).status = "idle";
  mem.send = () => { throw new Error("quota exceeded"); };
  ask(dir, "run:r4:more");
  assert.deepEqual(await briefSupervisor(engine), { waiting: agentId });
  assert.deepEqual(readSession(dir).briefQueue ?? [], []);
  advance(1000);
});

test("supervisor brief queue: a fifth failure dead-letters without engine.state (review 1)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r0:seed");
  await briefSupervisor(engine);
  const agentId = readSession(dir).agent.agentId;
  idle(mem, agentId);
  const d = ask(dir, "run:r1:lost");
  mem.send = () => { throw new Error("brief down"); };
  mem.hasMessage = () => false;
  delete engine.state;
  assert.equal(engine.state, undefined, "the tick docs do not list state: the dir backend fills in");
  for (let i = 0; i < BRIEF_RETRY_MAX; i++) {
    await briefSupervisor(engine);
    idle(mem, agentId);
    if (i < BRIEF_RETRY_MAX - 1) advance(Date.parse(readSession(dir).briefQueue[0].nextAt) - engine.now() + 1000);
  }
  assert.deepEqual(readSession(dir).briefQueue ?? [], [], "the brief leaves the queue");
  const dead = filesState(dir).deadLetters.list().filter((x) => x.kind === "brief");
  assert.equal(dead.length, 1, "one dead letter is recorded through the dir backend");
  assert.equal(dead[0].lastError, "brief down");
  assert.deepEqual(dead[0].subject.decisions, [d.id]);
});

test("supervisor brief queue: a busy session lock on the last try writes one dead letter (review 2)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r0:seed");
  await briefSupervisor(engine);
  const agentId = readSession(dir).agent.agentId;
  idle(mem, agentId);
  ask(dir, "run:r1:lost");
  mem.send = () => { throw new Error("brief down"); };
  mem.hasMessage = () => false;
  for (let i = 0; i < BRIEF_RETRY_MAX - 1; i++) {
    const r = await briefSupervisor(engine);
    assert.equal(r.deliveryErrors?.length, 1);
    idle(mem, agentId);
    advance(Date.parse(readSession(dir).briefQueue[0].nextAt) - engine.now() + 1000);
  }
  // Four tries are recorded. The fifth try runs while another process holds the session lock.
  const mutex = path.join(dir, "supervisor.claiming");
  fs.writeFileSync(mutex, `${engine.now()} 1 busy`);
  const busy = await briefSupervisor(engine);
  fs.rmSync(mutex);
  assert.deepEqual(busy, { waiting: agentId }, "nothing is recorded while the lock is busy");
  assert.equal(readSession(dir).briefQueue.length, 1, "the entry stays queued with its old attempts");
  assert.equal(engine.state.deadLetters.list().filter((x) => x.kind === "brief").length, 0, "no dead letter yet");
  // The next tick retries the removal and writes the one dead letter.
  idle(mem, agentId);
  await briefSupervisor(engine);
  assert.deepEqual(readSession(dir).briefQueue ?? [], []);
  assert.equal(engine.state.deadLetters.list().filter((x) => x.kind === "brief").length, 1, "exactly one dead letter");
});

test("supervisor brief queue: a busy session lock records no try and keeps the backoff (review 3)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r0:seed");
  await briefSupervisor(engine);
  const agentId = readSession(dir).agent.agentId;
  idle(mem, agentId);
  ask(dir, "run:r1:lost");
  mem.send = () => { throw new Error("brief down"); };
  mem.hasMessage = () => false;
  const first = await briefSupervisor(engine);
  assert.equal(first.deliveryErrors?.length, 1);
  const nextAt = readSession(dir).briefQueue[0].nextAt;
  advance(Date.parse(nextAt) - engine.now() + 1000);
  // The retry runs while another process holds the session lock.
  const mutex = path.join(dir, "supervisor.claiming");
  fs.writeFileSync(mutex, `${engine.now()} 1 busy`);
  const busy = await briefSupervisor(engine);
  fs.rmSync(mutex);
  assert.deepEqual(busy, { waiting: agentId }, "health names no try that was never persisted");
  assert.equal(readSession(dir).briefQueue[0].attempts, 1, "the busy try is not counted");
  assert.equal(readSession(dir).briefQueue[0].nextAt, nextAt, "the backoff is unchanged");
  // The next tick retries the same second try.
  idle(mem, agentId);
  const retried = await briefSupervisor(engine);
  assert.equal(retried.deliveryErrors?.length, 1);
  assert.equal(retried.deliveryErrors[0].attempts, 2);
});

test("supervisor brief queue: a stale sessionKey is dropped and its open decisions go in a fresh brief (#1628)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r0:seed");
  await briefSupervisor(engine);
  const agentId = readSession(dir).agent.agentId;
  idle(mem, agentId);
  mem.agents.get(agentId).sessionKey = "first-session";
  const dA = ask(dir, "run:rA:lost");
  mem.send = () => { throw new Error("brief down"); };
  mem.hasMessage = () => false;
  const failedA = await briefSupervisor(engine);
  assert.equal(failedA.deliveryErrors?.length, 1);
  const oldId = readSession(dir).briefQueue[0].id;
  // The backend session rotates: the queued entry keyed to the old session is dropped.
  mem.agents.get(agentId).sessionKey = "rotated-session";
  advance(BRIEF_RETRY_BASE_MS + 1000);
  idle(mem, agentId);
  const dB = ask(dir, "run:rB:no_report");
  const both = await briefSupervisor(engine);
  const queue = readSession(dir).briefQueue ?? [];
  assert.equal(queue.some((q) => q.id === oldId), false, "the superseded sessionKey entry is removed");
  assert.equal(queue.length, 1, "one fresh brief holds both open decisions");
  assert.equal(queue[0].sessionKey, "rotated-session");
  assert.deepEqual(queue[0].ids, [dA.id, dB.id]);
  assert.equal(both.deliveryErrors?.length, 1);
  assert.equal(both.deliveryErrors[0].id, queue[0].id);
});

test("supervisor brief queue: dropping a superseded sessionKey unblocks rotation and waits on a busy lock (#1628)", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 2, rotateAfterHours: 0 });
  ask(dir, "run:r0:seed");
  await briefSupervisor(engine);
  const agentId = readSession(dir).agent.agentId;
  idle(mem, agentId);
  mem.agents.get(agentId).sessionKey = "first-session";
  const dA = ask(dir, "run:rA:lost");
  const origSend = mem.send.bind(mem);
  mem.send = () => { throw new Error("brief down"); };
  mem.hasMessage = () => false;
  await briefSupervisor(engine);
  editSession(dir, (cur) => ({ ...cur, agent: { ...cur.agent, briefs: 2 } }), engine.now());
  mem.agents.get(agentId).sessionKey = "rotated-session";
  mem.send = origSend;
  advance(BRIEF_RETRY_BASE_MS + 1000);
  idle(mem, agentId);
  // Busy lock while pruning waits without rotating.
  const mutex = path.join(dir, "supervisor.claiming");
  fs.writeFileSync(mutex, `${engine.now()} 1 busy`);
  const busy = await briefSupervisor(engine);
  fs.rmSync(mutex);
  assert.deepEqual(busy, { waiting: agentId });
  assert.equal(readSession(dir).agent.agentId, agentId, "no rotation while lock is busy");
  assert.equal(readSession(dir).briefQueue.length, 1);
  // Once free, the superseded entry is dropped and rotation replaces the agent.
  const rotated = await briefSupervisor(engine);
  assert.equal(rotated.created, true, "rotation unblocked after superseded entry is dropped");
  assert.notEqual(rotated.agentId, agentId);
  assert.ok(rotated.briefed.includes(dA.id), "open decision is briefed to the replacement agent");
});

test("supervisor brief queue: busy lock on delivery success or key conflict waits without counting delivery twice (#1628)", async (t) => {
  for (const mode of ["success", "conflict"]) {
    const { dir, mem, engine } = setup(t);
    ask(dir, "run:r0:seed");
    await briefSupervisor(engine);
    const agentId = readSession(dir).agent.agentId;
    idle(mem, agentId);
    const d1 = ask(dir, `run:r1:${mode}`);
    const mutex = path.join(dir, "supervisor.claiming");
    const origSend = mem.send.bind(mem);
    let holdLock = true;
    mem.send = (handle, text, opts) => {
      if (holdLock) fs.writeFileSync(mutex, `${engine.now()} 1 busy`);
      if (mode === "conflict") throw new Error("agent_request_key_conflict");
      return origSend(handle, text, opts);
    };
    const busy = await briefSupervisor(engine);
    fs.rmSync(mutex);
    assert.deepEqual(busy, { waiting: agentId }, `${mode}: returns waiting on busy lock`);
    assert.equal(readSession(dir).agent.briefs, 1, `${mode}: briefs not incremented on busy lock`);
    assert.equal(readSession(dir).briefQueue.length, 1, `${mode}: queue entry remains for retry`);
    assert.equal(decisions.readDecision(dir, d1.id).briefed ?? null, null, `${mode}: decision not marked briefed before commit`);
    if (mode === "conflict") {
      assert.equal(engine.state.events.read().filter((e) => e.kind === "supervisor.brief-key-conflict").length, 0, "conflict event not appended on busy lock");
    }
    holdLock = false;
    idle(mem, agentId);
    const done = await briefSupervisor(engine);
    assert.deepEqual(done.briefed, [d1.id], `${mode}: retry delivers once`);
    assert.deepEqual(readSession(dir).briefQueue ?? [], [], `${mode}: queue cleared`);
    assert.equal(readSession(dir).agent.briefs, 2, `${mode}: briefs counted once`);
    assert.ok(readSession(dir).lastDeliveredAt, `${mode}: lastDeliveredAt persisted`);
    if (mode === "conflict") {
      assert.equal(engine.state.events.read().filter((e) => e.kind === "supervisor.brief-key-conflict").length, 1, "conflict event appended once");
    }
  }
});

test("supervisor: a chat bound with --bind-claim is briefed and never recorded, rotated or archived by the engine (#1537 AC-6)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  const chat = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "a maintainer's chat" });
  idle(mem, chat.agentId);
  claimSession(dir, { now: T0, paseoAgentId: chat.agentId });
  setMode(dir, "autopilot", { by: "alice", now: T0 });
  assert.equal(bindClaimedAgent(dir, { by: "alice", now: T0 }).ok, true);
  for (const key of ["run:r1:lost", "run:r2:lost", "run:r3:lost"]) {
    ask(dir, key);
    const r = await briefSupervisor(engine);
    assert.deepEqual([r.created, r.agentId], [false, chat.agentId], "the bound chat is briefed");
    idle(mem, chat.agentId);
  }
  assert.equal(readSession(dir).agent, undefined, "the engine never records the maintainer's chat as its own agent");
  assert.equal(readSession(dir).previousAgent, undefined, "no rotation");
  assert.equal(mem.agents.get(chat.agentId).archived, false);
  assert.equal(readMode(dir).authorizedAgentId, chat.agentId);
  assert.equal(supervisors(mem).length, 0, "no engine supervisor agent was created");
});

test("supervisor: a bound claim chat is briefed while the old engine agent's provider is paused and the claim is stale", async (t) => {
  const { dir, mem, engine, store, advance, now } = setup(t);
  const chat = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "a maintainer's chat" });
  idle(mem, chat.agentId);
  claimSession(dir, { now: now(), paseoAgentId: chat.agentId });
  editSession(dir, (cur) => ({ ...cur, agent: { kind: "memory", agentId: "engine-old", provider: "claude", at: new Date(T0).toISOString(), briefs: 1 } }), T0);
  setMode(dir, "autopilot", { by: "alice", now: T0 });
  assert.equal(bindClaimedAgent(dir, { by: "alice", now: now() }).ok, true);
  advance(2 * 3600_000);
  store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine" });
  ask(dir, "run:r1:lost", now());
  const r = await briefSupervisor(engine);
  assert.deepEqual([r.created, r.agentId], [false, chat.agentId], "the quota of the old engine agent does not silence the bound chat");
});

test("supervisor: a rotation drops the claim of the rotated-away agent, so its successor claims with no force (#2594 AC-1)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, id: "old" }).ok, true);
  idle(mem, first.agentId);
  ask(dir, "run:r2:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(readSession(dir).id, undefined, "the old claim is gone");
  assert.equal(readSession(dir).agent.agentId, next.agentId, "the agent record stays");
  const ev = engine.state.events.read({ kind: "supervisor.claim-released" }).at(-1);
  assert.deepEqual([ev.id, ev.agentId, ev.reason], ["old", first.agentId, "rotation"]);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: next.agentId }).ok, true);
});

test("supervisor: replacing a missing bound agent drops its claim too (#2594 AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, id: "old" }).ok, true);
  mem.agents.get(first.agentId).archived = true;
  ask(dir, "run:r2:lost");
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(readSession(dir).id, undefined);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: next.agentId }).ok, true);
});

test("supervisor: when the session write is refused after the rights moved, the successor still claims with no force (#2594 AC-4)", async (t) => {
  const { dir, mem, engine } = setup(t);
  withSupervisor(engine, { rotateAfterBriefs: 1, rotateAfterHours: 0 });
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, id: "old" }).ok, true);
  idle(mem, first.agentId);
  ask(dir, "run:r2:lost");
  const create = mem.create;
  const mutex = path.join(dir, "supervisor.claiming");
  mem.create = (...args) => { const h = create(...args); fs.writeFileSync(mutex, `${T0} 1 busy`); return h; };
  assert.deepEqual(await briefSupervisor(engine), { waiting: null });
  mem.create = create;
  fs.rmSync(mutex);
  const second = supervisors(mem).find((a) => a.handle.agentId !== first.agentId).handle.agentId;
  assert.equal(readSession(dir).id, "old", "the old claim is still in the file");
  const authorizedAgentId = readMode(dir).authorizedAgentId;
  assert.equal(authorizedAgentId, second);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: second }).ok, false, "without the authorized id: refused");
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: "stranger", authorizedAgentId }).ok, false, "a stranger is refused");
  const r = claimSession(dir, { now: T0, paseoAgentId: second, authorizedAgentId });
  assert.equal(r.ok, true);
  assert.equal(r.other.id, "old");
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: second, authorizedAgentId }).resumed, true, "a retry resumes");
  // A later claim meets the winner's fresh claim and loses. One winner among concurrent claims rests on the existing editSession mutex.
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, authorizedAgentId }).ok, false, "the rotated-away agent cannot take it back");
  assert.equal(readSession(dir).paseoAgentId, second);
});

test("supervisor: findSupervisor marks engine agent holding a fresh claim as isClaim false in copilot (#2628 AC-1)", async (t) => {
  const { dir, mem, engine } = setup(t);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, id: "eng-claim" }).ok, true);
  const found = await findSupervisor(engine, mem, T0);
  assert.equal(found?.handle.agentId, first.agentId);
  assert.equal(found?.isClaim, false, "engine agent's own fresh claim is not a maintainer chat");

  const maint = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "maintainer" });
  assert.equal(claimSession(dir, { now: T0, force: true, paseoAgentId: maint.agentId, id: "maint-claim" }).ok, true);
  const maintFound = await findSupervisor(engine, mem, T0);
  assert.equal(maintFound?.handle.agentId, maint.agentId);
  assert.equal(maintFound?.isClaim, true, "maintainer's own fresh claim stays isClaim true");
});

test("supervisor: rotates idle engine-owned autopilot supervisor on provider pause, transfers rights, drops claim, and delivers review event (#2628 AC-2)", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  assert.equal(readSession(dir).agent.provider, "claude");
  assert.equal(readMode(dir).authorizedAgentId, first.agentId);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, id: "eng-claim" }).ok, true);
  idle(mem, first.agentId);

  // Pause claude while codex remains available; a verified PR awaits review.
  store.addRuntime({ kind: "pause", provider: "claude", reason: "quota: 5h 98% >= 90%", by: "engine" });
  const head = "a".repeat(40);
  const snap = {
    issues: [],
    prs: [{ number: 42, title: "Verified PR", isDraft: false, headRefOid: head, labels: [{ name: "PendingReview" }, { name: "Verdict:Pass" }], reviews: [], reviewsComplete: true, comments: [] }],
  };
  const panel = { toApprove: [{ pr: 42, head: head.slice(0, 7) }], runs: [], queued: [], decisions: [], permissions: [], stalls: [] };

  const rotated = await briefSupervisor(engine, { snap, panel });
  assert.equal(rotated.created, true, "failover creates replacement supervisor");
  assert.notEqual(rotated.agentId, first.agentId);
  assert.equal(readSession(dir).agent.provider, "codex");
  assert.equal(readSession(dir).id, undefined, "old engine agent's claim was dropped");
  assert.equal(readMode(dir).authorizedAgentId, rotated.agentId, "autopilot rights transferred to replacement");
  assert.equal(engine.state.events.read({ kind: "supervisor.reauth-needed" }).length, 0, "no reauth-needed event");
  assert.deepEqual(rotated.handoff, { from: first.agentId, fromProvider: "claude", toProvider: "codex", hasContext: false });
  const reviewEntry = Object.values(engine.state.doc("supervisor").get()?.ledger ?? {}).find((e) => e.kind === "review" && e.subject?.pr === 42);
  assert.ok(reviewEntry, "review event recorded in ledger");
  assert.ok(Array.isArray(rotated.events) && rotated.events.includes(reviewEntry.id), "due review event delivered to replacement");
  assert.equal(reviewEntry.deliveries.length, 1, "review event has 1 delivery");
  assert.equal(mem.agents.get(first.agentId).archived, true, "old agent archived");
  const handoffEv = engine.state.events.read({ kind: "supervisor.handoff" }).at(-1);
  assert.deepEqual([handoffEv.fromProvider, handoffEv.toProvider, handoffEv.reason, handoffEv.hasContext], ["claude", "codex", "rotated", false]);
  const releasedEv = engine.state.events.read({ kind: "supervisor.claim-released" }).at(-1);
  assert.deepEqual([releasedEv.id, releasedEv.agentId, releasedEv.reason], ["eng-claim", first.agentId, "rotation"]);

  // Non-permission queued brief on own must not block failover rotation.
  idle(mem, rotated.agentId);
  editSession(dir, (cur) => ({
    ...cur,
    briefQueue: [{ agentId: rotated.agentId, id: "q-1", text: "old brief", ids: [], events: ["ev-1"], createdAt: T0, attempts: 1, deliveries: [], nextAt: new Date(T0 + 60_000).toISOString() }],
  }), T0);
  store.removeRuntime((e) => e.provider === "claude");
  store.addRuntime({ kind: "pause", provider: "codex", reason: "quota", by: "engine" });
  const rotatedBack = await briefSupervisor(engine);
  assert.equal(rotatedBack.created, true, "queued non-permission brief triggers failover rotation");
  assert.equal(readSession(dir).agent.provider, "claude");
});

test("supervisor: never rotates busy agent, unbound autopilot agent, maintainer claim, or --bind-claim chat on provider pause (#2628 AC-2)", async (t) => {
  // 1. Busy agent stays in place.
  const busyCase = setup(t);
  busyCase.engine.config.dispatch = { ...busyCase.engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  setMode(busyCase.dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const busyAgent = await briefSupervisor(busyCase.engine);
  busyCase.mem.agents.get(busyAgent.agentId).status = "running";
  busyCase.store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine" });
  ask(busyCase.dir, "run:r2:lost");
  assert.deepEqual(await briefSupervisor(busyCase.engine), { waiting: busyAgent.agentId });
  assert.equal(readSession(busyCase.dir).agent.agentId, busyAgent.agentId);

  // 2. Unbound autopilot agent is never rotated.
  const unboundCase = setup(t);
  unboundCase.engine.config.dispatch = { ...unboundCase.engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  ask(unboundCase.dir, "run:r1:lost");
  const copilotAgent = await briefSupervisor(unboundCase.engine);
  idle(unboundCase.mem, copilotAgent.agentId);
  setMode(unboundCase.dir, "autopilot", { by: "alice", now: T0 }); // no --authorize
  unboundCase.store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine" });
  ask(unboundCase.dir, "run:r2:lost");
  const unboundRes = await briefSupervisor(unboundCase.engine);
  assert.equal(unboundRes.needsReauth, true);
  assert.equal(readSession(unboundCase.dir).agent.agentId, copilotAgent.agentId);

  // 3. --bind-claim chat is never rotated.
  const boundCase = setup(t);
  boundCase.engine.config.dispatch = { ...boundCase.engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  const chat = boundCase.mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "maintainer chat" });
  idle(boundCase.mem, chat.agentId);
  assert.equal(claimSession(boundCase.dir, { now: T0, paseoAgentId: chat.agentId }).ok, true);
  assert.equal(bindClaimedAgent(boundCase.dir, { by: "alice", now: T0 }).ok, true);
  boundCase.store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine" });
  ask(boundCase.dir, "run:r3:lost");
  const boundRes = await briefSupervisor(boundCase.engine);
  assert.equal(boundRes.created, false);
  assert.equal(boundRes.agentId, chat.agentId);
});

test("supervisor: enters quiet period and pauses ledger clock without busy alert when all candidates are unavailable (#2628 AC-3)", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const first = await briefSupervisor(engine);
  assert.equal(claimSession(dir, { now: T0, paseoAgentId: first.agentId, id: "eng-claim" }).ok, true);
  idle(mem, first.agentId);

  const until = new Date(T0 + 2 * 3600_000).toISOString();
  store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine", until });
  store.addRuntime({ kind: "pause", provider: "codex", reason: "quota", by: "engine", until });
  const head = "b".repeat(40);
  const snap = {
    issues: [],
    prs: [{ number: 55, title: "Waiting PR", isDraft: false, headRefOid: head, labels: [{ name: "PendingReview" }, { name: "Verdict:Pass" }], reviews: [], reviewsComplete: true, comments: [] }],
  };
  const panel = { toApprove: [{ pr: 55, head: head.slice(0, 7) }], runs: [], queued: [], decisions: [], permissions: [], stalls: [] };

  assert.equal(await briefSupervisor(engine, { snap, panel }), null);
  assert.equal(supervisors(mem).length, 1, "no replacement created");
  const doc1 = engine.state.doc("supervisor").get();
  assert.deepEqual(doc1.quiet, { since: T0, until, reason: "paused", provider: null });
  const entry = Object.values(doc1.ledger ?? {}).find((e) => e.kind === "review" && e.subject?.pr === 55);
  assert.ok(entry, "review event recorded in ledger");
  assert.deepEqual(entry.deliveries, []);

  // Advance past UNDELIVERED_ALERT_MS (10 min): still quiet, no busy escalation alert.
  engine.now = () => T0 + 15 * 60_000;
  assert.equal(await briefSupervisor(engine, { snap, panel }), null);
  assert.equal(engine.state.events.read({ kind: "supervisor.escalate" }).length, 0, "no busy alert during quiet period");
  assert.equal(engine.state.doc("supervisor").get().ledger[entry.id].undeliveredAlerted, undefined);
});

test("supervisor initial prompt and later briefs warn when coreContracts.paths is empty and suppress when nonempty (#2835 AC-5)", async (t) => {
  const { dir, mem, engine } = setup(t);
  engine.config.report = { ...engine.config.report, language: "zh-CN" };
  engine.config.coreContracts = { paths: [], tests: ["specs/**/*.ts"] };
  const opts = [{ id: "retry", label: "Retry", effect: "retries" }, { id: "hold", label: "Hold", effect: "holds" }];
  decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:cc1", target: "issue-1", ref: { issue: 1 }, question: "Stuck?",
    options: opts,
  }, T0);
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const firstPrompt = mem.agents.get(first.agentId).spec.prompt;
  assert.match(firstPrompt, /coreContracts\.paths is empty/);
  assert.match(firstPrompt, /no files have path protection/);
  assert.match(firstPrompt, /zh-CN \(report\.language\)/);

  // Later brief to the same agent also includes the notice while coreContracts.paths stays empty.
  idle(mem, first.agentId);
  decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:cc2", target: "issue-2", ref: { issue: 2 }, question: "Stuck 2?",
    options: opts,
  }, T0 + 1000);
  const second = await briefSupervisor(engine);
  assert.equal(second.created, false);
  const laterText = mem.sent.at(-1).text;
  assert.match(laterText, /coreContracts\.paths is empty/);
  assert.match(laterText, /zh-CN \(report\.language\)/);

  // Nonempty coreContracts.paths with nonempty coreContracts.tests suppresses the notice.
  engine.config.coreContracts = { paths: ["src/core/**"], tests: ["specs/**/*.ts"] };
  idle(mem, first.agentId);
  decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:cc3", target: "issue-3", ref: { issue: 3 }, question: "Stuck 3?",
    options: opts,
  }, T0 + 2000);
  await briefSupervisor(engine);
  assert.doesNotMatch(mem.sent.at(-1).text, /coreContracts\.paths is empty/);
  assert.doesNotMatch(mem.sent.at(-1).text, /coreContracts\.tests is empty/);
});

test("reviewer finding #3: supervisor prompt and brief warn when coreContracts.tests is empty and name the restoring glob", async (t) => {
  const { dir, mem, engine } = setup(t);
  engine.config.report = { ...engine.config.report, language: "zh-CN" };
  engine.config.coreContracts = { paths: [], tests: [] };
  const opts = [{ id: "retry", label: "Retry", effect: "retries" }, { id: "hold", label: "Hold", effect: "holds" }];
  decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:cct1", target: "issue-1", ref: { issue: 1 }, question: "Stuck?",
    options: opts,
  }, T0);
  const first = await briefSupervisor(engine);
  const firstPrompt = mem.agents.get(first.agentId).spec.prompt;
  assert.match(firstPrompt, /coreContracts\.paths/);
  assert.match(firstPrompt, /coreContracts\.tests/);
  assert.match(firstPrompt, /test\/\*\*\/\*\.\{js,mjs,cjs,ts,mts,cts,jsx,tsx\}/);
  assert.match(firstPrompt, /zh-CN \(report\.language\)/);

  // With paths set but tests empty, later brief still warns about coreContracts.tests.
  engine.config.coreContracts = { paths: ["src/core/**"], tests: [] };
  idle(mem, first.agentId);
  decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:cct2", target: "issue-2", ref: { issue: 2 }, question: "Stuck 2?",
    options: opts,
  }, T0 + 1000);
  await briefSupervisor(engine);
  const laterText = mem.sent.at(-1).text;
  assert.match(laterText, /coreContracts\.tests is empty/);
  assert.match(laterText, /test\/\*\*\/\*\.\{js,mjs,cjs,ts,mts,cts,jsx,tsx\}/);
});
