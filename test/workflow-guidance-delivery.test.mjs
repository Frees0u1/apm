// Delivery of the repository guidance to the engine roles and the supervisor: where the framed text goes, the
// session rule for reused sessions, and byte-identical output when there is no guidance. Everything is fake: a temp
// state dir, a snapshot object and the in-memory backend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { GUIDANCE_CHANGED_LINE, GUIDANCE_REMOVED_LINE, guidanceDeltaLines, guidanceHash, guidanceLines } from "../workflow/lib/engine/guidance-rule.mjs";
import { bindAgent, boundHandle, readBinding, recordSessionGuidance } from "../workflow/lib/engine/implementers.mjs";
import { createLauncher, promptHashes, rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { timeZoneRule } from "../workflow/lib/engine/language-rule.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { briefSupervisor, supervisorBrief, supervisorPrompt } from "../workflow/lib/engine/supervisor-agent.mjs";
import { readSession } from "../workflow/lib/supervisor-session.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, root: "/repo", dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } } };
const withGuidance = (guidance, cfg = config) => ({ ...cfg, guidance });
const GUIDE = "Prefer small PRs.\nKeep tests close.";
const BLOCK = `${guidanceLines({ guidance: GUIDE }).join("\n")}\n\n`;
const snap = () => ({
  v: 1, repo: "acme/widgets", at: "2026-12-06T10:00:00Z", defaultBranch: "main",
  issues: [{ number: 12, title: "Export button", body: "", labels: [{ name: "Working" }], items: [], complete: true }],
  prs: [{ number: 30, title: "Add export", headRefName: "agent/issue-12", headRefOid: "a".repeat(40), labels: [], comments: [], complete: true }],
});
const JOBS = [
  { role: "implementer", issue: 12, pr: null, phase: "implement" },
  { role: "implementer", issue: 12, pr: null, phase: "implement", stablePromptPrefix: true },
  { role: "planner", issue: 12 },
  { role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40) } },
  { role: "reviewer", issue: 12, pr: 30, review: { focus: "x", paths: [], head: "a".repeat(40), slot: 0 } },
  { role: "follow-up", followUp: "fu-1", followUpRecord: { id: "fu-1", topic: "t", schedule: "daily", prompt: "p" } },
];

test("guidance delta: same hash nothing, changed or removed one line, no record the text (#2683 AC-3)", () => {
  const cfg = { guidance: GUIDE };
  const h = guidanceHash(cfg);
  assert.deepEqual(guidanceDeltaLines(h, cfg), []);
  assert.deepEqual(guidanceDeltaLines("old", cfg), [GUIDANCE_CHANGED_LINE, ...guidanceLines(cfg)]);
  assert.deepEqual(guidanceDeltaLines(h, { guidance: " " }), [GUIDANCE_REMOVED_LINE]);
  assert.deepEqual(guidanceDeltaLines(undefined, cfg), guidanceLines(cfg), "an older binding: the framed text, no changed line");
  assert.deepEqual(guidanceDeltaLines(undefined, {}), []);
  assert.equal(guidanceHash({ guidance: "  " }), null);
});

test("rolePrompt: missing, empty or blank guidance gives the same bytes and hashes as no key (#2683 AC-1)", () => {
  for (const job of JOBS) {
    const plain = rolePrompt({ ...job, provider: "claude" }, "r1", config);
    for (const value of ["", "  \n\t ", undefined]) {
      assert.equal(rolePrompt({ ...job, provider: "claude" }, "r1", withGuidance(value)), plain, `${job.role} ${JSON.stringify(value)}`);
    }
  }
  const plain = promptHashes(config);
  assert.deepEqual(promptHashes(withGuidance("")), plain);
  assert.deepEqual(promptHashes(withGuidance(" ")), plain);
  assert.notEqual(promptHashes(withGuidance("x"), { stablePromptPrefix: true }).layout, promptHashes(config, { stablePromptPrefix: true }).layout);
});

test("rolePrompt: the framed guidance appears once, after the zone rule, before the contract, for each role and provider (#2683 AC-2)", () => {
  for (const provider of ["claude", "codex"]) {
    for (const job of JOBS) {
      const cfg = withGuidance(`  ${GUIDE}\n`);
      const plain = rolePrompt({ ...job, provider }, "r1", config);
      const prompt = rolePrompt({ ...job, provider }, "r1", cfg);
      assert.equal(prompt.split(BLOCK).length, 2, `${provider} ${job.role}: once`);
      assert.equal(prompt.replace(BLOCK, ""), plain, `${provider} ${job.role}: nothing else changes`);
      const zone = timeZoneRule(cfg);
      // The block follows the zone rule directly, and the text that follows it is what the plain prompt had there (the contract).
      assert.equal(prompt.indexOf(BLOCK), prompt.indexOf(zone) + zone.length + 2, `${provider} ${job.role}: after the zone rule`);
      assert.equal(prompt.slice(prompt.indexOf(BLOCK) + BLOCK.length), plain.slice(plain.indexOf(zone) + zone.length + 2), `${provider} ${job.role}: before the contract`);
    }
  }
});

// The implementer build of issue 12 on a temp state dir. binding: the guidance hash the session holds (undefined: no binding).
function build(t, cfg, { binding, continued = false, dir = null } = {}) {
  const d = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "apm-guidance-2683-"));
  if (!dir) t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const st = filesState(d);
  if (binding !== undefined) bindAgent(st, 12, { agent: { agentId: "ag", ...(binding ? { guidance: binding } : {}) }, provider: "claude", model: "m" }, "new", 1);
  const launcher = createLauncher(cfg, d, { state: st, backend: "paseo", branchExists: () => false, snapshot: () => snap(), checkout: () => "/tmp/c", kitVersion: "kit-1" });
  const run = { run: "r1", ...(continued ? { session: { previousRun: "p", originRun: "p" } } : {}) };
  return launcher.build({ role: "implementer", issue: 12, ...(continued ? { continued: true } : {}) }, { provider: "claude", job: { phase: "implement" } }, run);
}

test("implementer build: fresh gets the full text, a continued turn only the delta (#2683 AC-3)", (t) => {
  const cfg = withGuidance(GUIDE);
  const h = guidanceHash(cfg);
  const fresh = build(t, cfg);
  assert.ok(fresh.prompt.includes(BLOCK));
  assert.equal(fresh.guidanceHash, h);
  assert.equal(build(t, config).guidanceHash, null);
  assert.ok(!build(t, cfg, { binding: h, continued: true }).prompt.includes("Repository guidance follows"), "same hash: nothing");
  const changed = build(t, cfg, { binding: "old", continued: true });
  assert.ok(changed.prompt.includes(`${GUIDANCE_CHANGED_LINE}\n${BLOCK}`));
  const removed = build(t, config, { binding: h, continued: true });
  assert.ok(removed.prompt.includes(GUIDANCE_REMOVED_LINE));
  assert.ok(!removed.prompt.includes("Repository guidance follows"));
  const legacy = build(t, cfg, { binding: null, continued: true });
  assert.ok(legacy.prompt.includes(BLOCK) && !legacy.prompt.includes(GUIDANCE_CHANGED_LINE), "an older binding with no record");
  assert.ok(!build(t, config, { binding: null, continued: true }).prompt.includes("guidance"), "empty guidance, no record: nothing");
});

test("recordSessionGuidance: writes a hash, drops it on removal, and leaves an empty binding as it was (#2683 AC-1, AC-3)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-guidance-rec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = filesState(dir);
  bindAgent(st, 12, { agent: { agentId: "ag" }, provider: "claude", model: "m" }, "new", 1);
  const before = JSON.stringify(readBinding(st, 12));
  recordSessionGuidance(st, 12, null, 2);
  assert.equal(JSON.stringify(readBinding(st, 12)), before, "no guidance, no record: no write");
  recordSessionGuidance(st, 12, "h1", 3);
  assert.equal(readBinding(st, 12).agent.guidance, "h1");
  recordSessionGuidance(st, 12, "h2", 4);
  assert.equal(readBinding(st, 12).agent.guidance, "h2");
  recordSessionGuidance(st, 12, null, 5);
  assert.ok(!("guidance" in readBinding(st, 12).agent));
  recordSessionGuidance(st, 12, "h3", 6);
  assert.ok(!("guidance" in boundHandle({ agent: { agentId: "ag", kind: "memory", guidance: "h3" } }, { kind: "memory" })), "the handle never carries the record");
});

test("two launchers on one host carry only their own repository's guidance (#2683 AC-5)", (t) => {
  const a = build(t, withGuidance("Alpha rules."));
  const b = build(t, withGuidance("Beta rules."));
  assert.match(a.prompt, /Alpha rules\./);
  assert.doesNotMatch(a.prompt, /Beta/);
  assert.match(b.prompt, /Beta rules\./);
  assert.doesNotMatch(b.prompt, /Alpha/);
});

const REPO_ARGS = { repo: "acme/widgets", root: "/repo", rules: [], decisions: [] };

test("supervisor prompt and brief: no guidance gives the same bytes, guidance goes after the role lines (#2683 AC-1, AC-2, AC-5)", () => {
  const plainPrompt = supervisorPrompt(REPO_ARGS);
  for (const value of ["", " ", undefined]) assert.equal(supervisorPrompt({ ...REPO_ARGS, guidance: value }), plainPrompt);
  const prompt = supervisorPrompt({ ...REPO_ARGS, guidance: GUIDE });
  const block = guidanceLines({ guidance: GUIDE }).join("\n");
  assert.equal(prompt.split(block).length, 2);
  assert.ok(prompt.indexOf("You start no worker") < prompt.indexOf(block) && prompt.indexOf(block) < prompt.indexOf("APM decisions for"));
  const plainBrief = supervisorBrief({ repo: "acme/widgets", timeZone: "UTC" });
  assert.equal(supervisorBrief({ repo: "acme/widgets", timeZone: "UTC", guidanceDelta: [] }), plainBrief);
  const brief = supervisorBrief({ repo: "acme/widgets", timeZone: "UTC", guidanceDelta: [GUIDANCE_REMOVED_LINE] });
  assert.ok(brief.indexOf(timeZoneRule({ report: { timeZone: "UTC" } })) < brief.indexOf(GUIDANCE_REMOVED_LINE));
  assert.notEqual(supervisorPrompt({ ...REPO_ARGS, guidance: "Beta." }), supervisorPrompt({ ...REPO_ARGS, guidance: "Alpha." }));
});

const T0 = Date.parse("2026-12-06T10:00:00Z");
function supervisorSetup(t, guidance) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-guidance-sup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { ...base, root: dir, ...(guidance === undefined ? {} : { guidance }), dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".config"), XDG_STATE_HOME: path.join(dir, ".state") }, now: () => T0 });
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(T0).toISOString(), defaultBranch: "main", issues: [], prs: [] };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, state: filesState(dir), config: cfg, store, repo: "acme/widgets", now: () => T0, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work on ${job.issue}`, cwd: "/tmp/wt", title: "Fix it" }) },
    github: { refresh: () => ({ ...snapshot }) },
  };
  return { dir, mem, engine };
}
const ask = (dir, key) => decisions.requestDecision(dir, { kind: "stalled", key, target: key, ref: { issue: 12 }, question: `What about ${key}?`, options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds the issue" }] }, T0).decision;

test("supervisor session: the first prompt carries the text and the hash, later briefs only deltas, removal drops the record (#2683 AC-4)", async (t) => {
  const { dir, mem, engine } = supervisorSetup(t, GUIDE);
  const h = guidanceHash(engine.config);
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  assert.equal(first.created, true);
  const [agent] = mem.list({ labels: { "apm.role": "supervisor" } });
  const id = agent.handle.agentId;
  assert.ok(mem.agents.get(id).spec.prompt.includes(guidanceLines({ guidance: GUIDE }).join("\n")));
  assert.equal(readSession(dir).agent.guidance, h);
  const sentTexts = () => mem.sent.filter((s) => s.text).map((s) => s.text);
  // Same text: the next brief has no guidance line.
  mem.agents.get(id).status = "idle";
  ask(dir, "run:r2:lost");
  await briefSupervisor(engine);
  assert.ok(!sentTexts().at(-1).includes("guidance"));
  // Changed text: the brief carries the lines, and the record follows the confirmed delivery.
  engine.config = { ...engine.config, guidance: "Use tabs." };
  mem.agents.get(id).status = "idle";
  ask(dir, "run:r3:lost");
  await briefSupervisor(engine);
  assert.ok(sentTexts().at(-1).includes(`${GUIDANCE_CHANGED_LINE}\n${guidanceLines({ guidance: "Use tabs." }).join("\n")}`));
  assert.equal(readSession(dir).agent.guidance, guidanceHash(engine.config));
  // Removed: one line, then no record, then nothing.
  engine.config = { ...engine.config, guidance: "" };
  mem.agents.get(id).status = "idle";
  ask(dir, "run:r4:lost");
  await briefSupervisor(engine);
  assert.ok(sentTexts().at(-1).includes(GUIDANCE_REMOVED_LINE));
  assert.ok(!("guidance" in readSession(dir).agent));
  mem.agents.get(id).status = "idle";
  ask(dir, "run:r5:lost");
  await briefSupervisor(engine);
  assert.ok(!sentTexts().at(-1).includes("guidance"));
});

test("supervisor session: without guidance the session record has no guidance field (#2683 AC-1)", async (t) => {
  const { dir, mem, engine } = supervisorSetup(t, undefined);
  ask(dir, "run:r1:lost");
  await briefSupervisor(engine);
  assert.ok(!("guidance" in readSession(dir).agent));
  const [agent] = mem.list({ labels: { "apm.role": "supervisor" } });
  assert.ok(!mem.agents.get(agent.handle.agentId).spec.prompt.includes("Repository guidance follows"));
});
