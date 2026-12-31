import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { nodeAt, validateValue } from "../shared/config-schema.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { admit, capacityFor, dependenciesOf, formatAdmit, gatherAdmitContext, maxOpenIssuesFor, runtimeGates } from "../workflow/lib/engine/admit.mjs";
import { findCompletedDuplicate, recordDuplicateWaiver } from "../workflow/lib/engine/duplicate-work.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { balancing } from "../workflow/lib/engine/balancer.mjs";
import { toPaseo } from "../workflow/lib/engine/models.mjs";
import { needsBrowser } from "../workflow/lib/plan.mjs";
import { canRunBrowser } from "../workflow/lib/providers/index.mjs";
import { withoutBrowser } from "./no-browser-helper.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {}, capacity: { implementer: 2 } } };
const ok = () => ({ available: true, detail: "ok" });
const ctxOf = (extra = {}) => ({ config, active: {}, activeRuns: [], providerStatus: ok, deferred: new Map(), held: [], issue: { labels: [], body: "" }, openIssues: new Set(), plan: { ok: true }, ...extra });

test("admit: a free slot on the primary provider is ok, with model, thinking, permission and Paseo ids", () => {
  const d = admit({ role: "implementer", issue: 12 }, ctxOf());
  assert.equal(d.ok, true, d.reasons.join("; "));
  assert.equal(d.provider, "claude");
  assert.deepEqual(d.permission, { policy: "implement", caps: ["read", "test", "write", "git", "push", "gh-read", "gh-write"], mode: "accept-edits" });
  assert.equal(d.paseo.provider, "claude");
  assert.equal(d.job.phase, "implement");
  assert.match(formatAdmit(d), /^admit #12 implementer: ok on claude/);
});

test("admit: every gate that refuses is listed, not just the first", () => {
  const d = admit({ role: "implementer", issue: 12 }, ctxOf({
    paused: { all: "maintainer paused", providers: {} },
    active: { implementer: 2 }, activeRuns: [{ role: "implementer", ref: "#12", run: "x" }],
    issue: { labels: [], body: "Depends on #3" }, openIssues: new Set([3]), deferred: new Map([[12, "no size"]]),
    held: [{ issue: 12, pr: null, reason: "waiting" }],
  }));
  assert.equal(d.ok, false);
  const all = d.reasons.join("\n");
  for (const re of [/paused: maintainer paused/, /already running: #12 implementer \(run x\)/, /capacity: 2 of 2 implementer/, /depends on open #3/, /deferred: #12 \(no size\)/, /held: #12 \(waiting\)/]) assert.match(all, re);
  assert.doesNotMatch(all, /fleet|merge lock|handled/);
  assert.match(formatAdmit(d), /refused[\s\S]*- capacity/);
});

test("admit: a verifier needs its PR and takes its model by role; dependencies and deferrals do not apply to it; a hold does; there is no lander", () => {
  const v = admit({ role: "verifier", issue: 9, pr: 41 }, ctxOf({ deferred: new Map([[9, "x"]]), issue: { labels: ["Size:L"], body: "" } }));
  assert.equal(v.ok, true, v.reasons.join("; "));
  // By role (roles.verifier = standard -> sonnet), independent of the issue's Size:L label.
  assert.equal(v.model, "sonnet");
  assert.match(admit({ role: "verifier", issue: 9, pr: 41 }, ctxOf({ held: [{ issue: 41, pr: null, reason: "provider decision" }] })).reasons.join(), /held: #41/);
  assert.match(admit({ role: "verifier", issue: 9 }, ctxOf()).reasons.join(), /pr is required/);
  // The engine merges: no lander role, no land phase.
  assert.match(admit({ role: "lander", issue: 9, pr: 41 }, ctxOf()).reasons.join(), /role is one of/);
});

test("admit: provider policy, quota fallback, a named provider is never swapped, --force ignores quota", () => {
  const status = (t) => (t === "claude" ? { available: false, detail: "92% >= 90%" } : { available: true, detail: "ok" });
  const fb = admit({ role: "implementer", issue: 1 }, ctxOf({ providerStatus: status }));
  assert.equal(fb.ok, true);
  assert.equal(fb.provider, "codex");
  assert.match(fb.notes.join(), /fallback to codex: claude 92% >= 90%/);
  const named = admit({ role: "implementer", issue: 1, provider: "claude" }, ctxOf({ providerStatus: status }));
  assert.equal(named.ok, false);
  assert.equal(named.provider, "claude");
  assert.match(named.reasons.join(), /quota: claude unavailable/);
  assert.match(admit({ role: "implementer", issue: 1, provider: "agy" }, ctxOf()).reasons.join(), /provider policy: agy is not among implementer's providers \(claude, codex\)/);
  assert.equal(admit({ role: "implementer", issue: 1, provider: "claude", force: true }, ctxOf({ providerStatus: status })).ok, true);
  const none = admit({ role: "implementer", issue: 1 }, ctxOf({ providerStatus: () => ({ available: false, detail: "cooldown" }) }));
  assert.match(none.reasons.join(), /no implementer provider available/);
  const paused = admit({ role: "implementer", issue: 1 }, ctxOf({ paused: { all: null, providers: { claude: "until reset", codex: "x" } } }));
  assert.match(paused.reasons.join(), /no implementer provider available \(claude paused \(until reset\)/);
});

test("admit: an engine-queued reviewer names a preferred provider; a paused one gives way to the next provider (#2233)", () => {
  const rev = { role: "reviewer", issue: 9, pr: 41, cause: "review:pr-41:0:0", review: { slot: 0, head: "a".repeat(40) } };
  const pausedCodex = { paused: { all: null, providers: { codex: "maintainer pause, by a" } } };
  // AC-10: the job names a paused provider while another reviewer provider can take work: it starts there.
  const d = admit({ ...rev, prefer: "codex" }, ctxOf(pausedCodex));
  assert.equal(d.ok, true, d.reasons.join("; "));
  assert.equal(d.provider, "claude");
  assert.match(d.providerReason, /fallback to claude: codex paused \(maintainer pause, by a\)/);
  // The preferred provider takes the job when it can.
  const kept = admit({ ...rev, prefer: "codex" }, ctxOf());
  assert.equal(kept.provider, "codex");
  assert.equal(kept.providerReason, null);
  // AC-7: out of quota counts the same.
  const status = (t) => (t === "codex" ? { available: false, detail: "92% >= 90%" } : ok());
  assert.equal(admit({ ...rev, prefer: "codex" }, ctxOf({ providerStatus: status })).provider, "claude");
  // AC-2: a job queued before `prefer` existed (provider, no pinned, no force, engine source) is a preference too.
  const legacy = admit({ ...rev, provider: "codex" }, ctxOf(pausedCodex));
  assert.equal(legacy.ok, true, legacy.reasons.join("; "));
  assert.equal(legacy.provider, "claude");
  // A pinned job, a forced one and a maintainer's `start --provider` keep their provider and wait.
  for (const [name, job] of [["pinned", { ...rev, provider: "codex", pinned: true }], ["maintainer", { ...rev, provider: "codex", cause: "start" }], ["agent", { ...rev, provider: "codex", cause: "start:agent:x" }]]) {
    const fixed = admit(job, ctxOf(pausedCodex));
    assert.equal(fixed.ok, false, name);
    assert.equal(fixed.provider, "codex", name);
    assert.match(fixed.reasons.join(), /paused: codex/, name);
  }
  // AC-3: a provider that left the effective reviewer list is no longer asked for.
  const narrowed = { ...config, dispatch: { ...config.dispatch, roles: { reviewer: ["claude"] } } };
  const out = admit({ ...rev, prefer: "codex" }, ctxOf({ config: narrowed }));
  assert.equal(out.provider, "claude");
  assert.match(out.providerReason, /fallback to claude: codex is not among the reviewer providers \(claude\)/);
  // The reviewer still keeps apart from the implementer's provider when the preferred one gives way.
  const apart = admit({ ...rev, prefer: "claude", avoid: "claude" }, ctxOf({ paused: { all: null, providers: { claude: "x" } } }));
  assert.equal(apart.provider, "codex");
  // A job with no `avoid` (queued before it was written with `prefer`) takes it from the issue's binding.
  const three = { ...config, dispatch: { ...config.dispatch, roles: { reviewer: ["codex", "claude", "agy:gemini"] } } };
  const viaBinding = admit({ ...rev, prefer: "codex" }, ctxOf({ config: three, ...pausedCodex, implementerProvider: "claude" }));
  assert.equal(viaBinding.provider, "agy:gemini", viaBinding.reasons.join("; "));
  assert.match(viaBinding.providerReason, /reviewer apart from claude; fallback to agy:gemini: codex paused/);
  assert.equal(admit({ ...rev, prefer: "codex" }, ctxOf({ config: three, ...pausedCodex })).provider, "claude", "without a binding the next provider of the list takes it");
});

test("admit: the start intent of a reviewer run keeps the run's provider: it is never swapped (#2233)", () => {
  const intent = { role: "reviewer", issue: 9, pr: 41, cause: "review:pr-41:0:0", provider: "codex", continuation: true, resumeRun: "r1", review: { slot: 0, head: "a".repeat(40) } };
  const d = admit(intent, ctxOf({ paused: { all: null, providers: { codex: "maintainer pause, by a" } } }));
  assert.equal(d.ok, false);
  assert.equal(d.provider, "codex");
  assert.match(d.reasons.join(), /paused: codex/);
});

test("admit: a fallback that puts two reviewers of one PR on one provider says so (#2233)", () => {
  const rev = { role: "reviewer", issue: 9, pr: 41, cause: "review:pr-41:1:0", prefer: "codex", review: { slot: 1, head: "a".repeat(40) } };
  const pausedCodex = { paused: { all: null, providers: { codex: "x" } } };
  const shared = admit(rev, ctxOf({ ...pausedCodex, reviewerProviders: [{ pr: 41, slot: 0, provider: "claude" }] }));
  assert.equal(shared.provider, "claude");
  assert.match(shared.providerReason, /reviewers of PR #41 share claude/);
  assert.match(shared.notes.join(), /reviewers of PR #41 share claude/);
  // Its own slot, another PR and another provider are not sharing.
  for (const used of [[{ pr: 41, slot: 1, provider: "claude" }], [{ pr: 42, slot: 0, provider: "claude" }], [{ pr: 41, slot: 0, provider: "codex" }]]) {
    assert.doesNotMatch(admit(rev, ctxOf({ ...pausedCodex, reviewerProviders: used })).providerReason, /share/);
  }
});

test("gatherAdmitContext: the providers of the PR's other reviewers are live runs and queued jobs with a fixed provider (#2233)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-share-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const live = runs.newRun({ repo: "a/b", issue: 9, pr: 41, role: "reviewer", provider: "claude", startedBy: { kind: "engine", cause: "review:pr-41:0:0" }, review: { slot: 0, head: "a".repeat(40) } }, now);
  runs.createRun(dir, live, now);
  runs.transition(dir, live.run, "starting", {}, now);
  const job = { role: "reviewer", issue: 9, pr: 41, cause: "review:pr-41:2:0", prefer: "codex", review: { slot: 2, head: "a".repeat(40) } };
  const fixed = { role: "reviewer", issue: 9, pr: 41, cause: "review:pr-41:1:0", provider: "codex", pinned: true, review: { slot: 1, head: "a".repeat(40) } };
  const preferred = { role: "reviewer", issue: 9, pr: 41, cause: "review:pr-41:3:0", prefer: "claude", review: { slot: 3, head: "a".repeat(40) } };
  enqueueJobs(dir, [fixed, preferred]);
  const ctx = gatherAdmitContext(config, dir, { job, now, providerStatus: ok });
  assert.deepEqual(ctx.reviewerProviders.map((x) => [x.slot, x.provider]), [[0, "claude"], [1, "codex"]], "a preference in the queue is not a fixed use");
});

test("admit: dependencies come from the body by dependsPattern, without the issue itself", () => {
  assert.deepEqual(dependenciesOf("Depends on #3\nDepends on #4 and Depends on #3. Depends on #9", "Depends on #(\\d+)", 9), [3, 4]);
  assert.deepEqual(dependenciesOf("", "Depends on #(\\d+)"), []);
  assert.deepEqual(dependenciesOf("x", "("), []);
});

test("models: APM words map to Paseo ids (spike S4)", () => {
  assert.deepEqual(toPaseo("claude", "sonnet", "medium"), { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium", notes: [] });
  assert.deepEqual(toPaseo("agy:gemini", "gemini-4-neon-high", ""), { provider: "antigravity", model: "gemini-4-neon", thinking: "high", notes: [] });
  const capped = toPaseo("agy:claude-gpt", "claude-opus-5-5-xhigh");
  assert.equal(capped.thinking, "high");
  assert.match(capped.notes[0], /stops at thinking high/);
  const carbonCapped = toPaseo("agy:gemini", "gemini-4-carbon-xhigh");
  assert.equal(carbonCapped.model, "gemini-4-carbon");
  assert.equal(carbonCapped.thinking, "high");
  assert.match(carbonCapped.notes[0], /stops at thinking high/);
  const neonMax = toPaseo("agy:gemini", "gemini-4-neon", "max");
  assert.equal(neonMax.model, "gemini-4-neon");
  assert.equal(neonMax.thinking, "xhigh");
  assert.match(neonMax.notes[0], /stops at thinking xhigh/);
  const orch = toPaseo("agy:gemini", "gemini-pro-orchestrator-neon", "high");
  assert.equal(orch.model, "gemini-pro-orchestrator-neon");
  assert.equal(orch.thinking, null);
  assert.match(orch.notes[0], /takes no thinking option/);
  // Explicit --effort overrides the effort suffix on an agy model name; default effort keeps the model suffix.
  assert.equal(toPaseo("agy:gemini", "gemini-4-neon-xhigh", "low", { explicitEffort: true }).thinking, "low");
  assert.equal(toPaseo("agy:gemini", "gemini-4-neon-xhigh", "medium").thinking, "xhigh");
  assert.equal(toPaseo("codebuddy", "hy4std", "medium").thinking, "enabled");
  assert.equal(toPaseo("codebuddy", "hy4std", "high").thinking, "high");
  assert.equal(toPaseo("codebuddy", "hy4std", "").provider, "codebuddy-code");
  assert.deepEqual(toPaseo("muse", "muse-spark-1.3", ""), { provider: "muse", model: "muse-spark-1.3", thinking: null, notes: [] });
  const museDefault = toPaseo("muse", "muse-spark-1.3", "medium");
  assert.equal(museDefault.thinking, null, "Muse models take no thinking option through Paseo");
  assert.match(museDefault.notes[0], /default thinking/);
});

test("capacity per role comes from dispatch.capacity, then the kit defaults", () => {
  assert.equal(capacityFor({ dispatch: { capacity: { verifier: 7 } } }, "verifier"), 7);
  assert.equal(capacityFor({ dispatch: {} }, "implementer"), 5);
  assert.equal(capacityFor({ dispatch: { maxImplementers: 2 } }, "implementer"), 5, "the removed key is not read");
  assert.equal(capacityFor({ dispatch: { capacity: { implementer: 1 } } }, "implementer"), 1);
  assert.equal(maxOpenIssuesFor({ dispatch: { capacity: { implementer: 3 } } }), 6);
  assert.equal(capacityFor({ dispatch: {} }, "setup"), 1);
  const d = admit({ role: "verifier", issue: 1, pr: 2 }, ctxOf({ config: { ...config, dispatch: { ...config.dispatch, capacity: { verifier: 1 } } }, active: { verifier: 1 } }));
  assert.match(d.reasons.join(), /capacity: 1 of 1 verifier/);
});

test("gatherAdmitContext: counts registry runs only and reads pauses, holds and deferrals from the runtime layer", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const now = Date.now();
  runs.createRun(dir, runs.newRun({ issue: 1, role: "implementer", run: "r1" }, now), now);
  runs.createRun(dir, runs.newRun({ issue: 2, role: "implementer", run: "r2" }, now), now);
  runs.transition(dir, "r2", "cancelled", {}, now);
  // v1 files are not read: agents.md running lines, PAUSED_DISPATCH, deferred.txt, handled.txt.
  fs.writeFileSync(path.join(dir, "agents.md"), `#3 implementer running -> report · since ${new Date(now).toISOString()} · run:old\n`);
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "maintainer paused\n");
  fs.writeFileSync(path.join(dir, "deferred.txt"), "9\n");
  fs.writeFileSync(path.join(dir, "handled.txt"), "9\n");
  const store = new ConfigStore({ root: dir, slug: "o/r", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: () => now });
  const bare = gatherAdmitContext(config, dir, { store, now, issue: null, openIssues: new Set() });
  assert.equal(bare.active.implementer, 1);
  assert.equal(bare.paused.all, null);
  assert.equal(admit({ role: "implementer", issue: 9 }, { ...bare, active: {}, plan: { ok: true } }).ok, true);

  store.addRuntime({ kind: "pause", reason: "release day", by: "alice" });
  store.addRuntime({ kind: "pause", provider: "claude", until: new Date(now + 3600_000).toISOString(), reason: "rate limited", by: "engine" });
  store.addRuntime({ kind: "hold", pr: 5, reason: "provider decision", by: "alice" });
  store.addRuntime({ kind: "defer", issue: 9, reason: "no size", until: { labelled: "Size:*" }, by: "alice" });
  store.addRuntime({ kind: "defer", issue: 10, reason: "expired", until: new Date(now - 1000).toISOString(), by: "alice" });
  const ctx = gatherAdmitContext(config, dir, { store, now, issue: { number: 9, labels: [] }, openIssues: new Set(), job: { role: "implementer", issue: 9 } });
  assert.match(ctx.paused.all, /release day/);
  assert.match(ctx.paused.providers.claude, /rate limited until/);
  assert.deepEqual(ctx.held.map((h) => h.pr), [5]);
  assert.ok(ctx.deferred.has(9));
  assert.ok(!ctx.deferred.has(10));
  // A Working label on GitHub takes no slot: only registry runs do (an orphan becomes a lost run, adoptOrphans).
  assert.equal(gatherAdmitContext(config, dir, { store, now, working: 4, issue: null, openIssues: new Set() }).active.implementer, 1);
  assert.equal(ctx.plan.state, "missing", "the plan gate's input: #9 has no plan comment");
  const d = admit({ role: "implementer", issue: 9 }, ctx);
  assert.match(d.reasons.join("\n"), /paused: release day[\s\S]*deferred: #9 \(no size[\s\S]*plan: #9 has no plan/);
  // A provider pause skips that provider; the next allowed one takes the work. A named paused provider is refused.
  const fb = admit({ role: "implementer", issue: 11 }, { ...ctx, active: {}, plan: { ok: true }, paused: { all: null, providers: ctx.paused.providers } });
  assert.equal(fb.ok, true, fb.reasons.join());
  assert.equal(fb.provider, "codex");
  assert.match(fb.notes.join(), /fallback to codex: claude paused \(rate limited/);
  assert.match(admit({ role: "implementer", issue: 11, provider: "claude", force: true }, { ...ctx, active: {}, plan: { ok: true }, paused: { all: null, providers: ctx.paused.providers } }).reasons.join(), /paused: claude/);
  assert.match(admit({ role: "verifier", issue: 4, pr: 5 }, ctx).reasons.join(), /held: PR #5/);
  // A deferral whose label condition is met no longer counts.
  const labelled = gatherAdmitContext(config, dir, { store, now, issue: { number: 9, labels: [{ name: "Size:S" }] }, openIssues: new Set(), job: { role: "implementer", issue: 9 } });
  assert.ok(!labelled.deferred.has(9));
  // An unreadable runtime.json refuses everything.
  fs.writeFileSync(store.runtimeFile, "{");
  assert.match(gatherAdmitContext(config, dir, { store, now, issue: null, openIssues: new Set() }).paused.all, /runtime entries unreadable/);
});

test("gatherAdmitContext: a live read takes GitHub's native blocked-by before the body's Depends on lines (#298)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-deps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const states = { 7: "open", 8: "closed" };
  const gh = {
    json: (...a) => {
      if (/issues\/12\/dependencies\/blocked_by$/.test(a[1])) return [{ number: 7 }];
      const m = /issues\/(\d+)$/.exec(a[1]);
      if (Number(m?.[1]) === 12) return { number: 12, state: "open", body: "Depends on #8", labels: [] };
      return m ? { number: Number(m[1]), state: states[m[1]] ?? "open" } : null;
    },
    issueItems: () => [],
  };
  const ctx = gatherAdmitContext(config, dir, { gh, job: { role: "implementer", issue: 12, phase: "implement", turn: true }, now: Date.now() });
  assert.deepEqual([...ctx.openIssues], [7], "#7 blocks it natively; the body's #8 is not read");
  assert.ok(admit({ role: "implementer", issue: 12, phase: "implement", turn: true }, ctx).reasons.some((r) => /depends on open #7/.test(r)));
});

test("admit: a recovery probe refusal carries an admission fact of kind probe on both provider paths; other quota refusals stay quota (#2690)", () => {
  const probe = { provider: "claude", run: "r1", issue: 9, role: "implementer", awaiting: null, usage: "unknown" };
  const held = () => ({ available: false, hard: true, detail: "waiting for the quota recovery probe", kind: "probe", probe });
  const job = { role: "reviewer", issue: 9, pr: 41 };
  const noProvider = admit(job, ctxOf({ providerStatus: held }));
  assert.equal(noProvider.reasonFacts[0].kind, "probe");
  assert.deepEqual(noProvider.reasonFacts[0].probe, probe);
  assert.match(noProvider.reasons[0], /^no reviewer provider available/, "the reason text is unchanged");
  const fixed = admit({ ...job, provider: "claude", pinned: true }, ctxOf({ providerStatus: held }));
  assert.equal(fixed.reasonFacts[0].kind, "probe");
  assert.match(fixed.reasons[0], /^quota: claude unavailable \(waiting for the quota recovery probe\)$/);
  const plain = admit({ ...job, provider: "claude", pinned: true }, ctxOf({ providerStatus: () => ({ available: false, detail: "claude 95% >= 90%", window: "5h", percent: 95, threshold: 90 }) }));
  assert.equal(plain.reasonFacts[0].kind, "quota");
  assert.equal("probe" in plain.reasonFacts[0], false, "only the probe kind carries the probe field");
});

test("admit: selfClearing is true only when every refusal clears by itself (quota, the engine's quota pause, a pause with an end time)", () => {
  const job = { role: "reviewer", issue: 9, pr: 41 };
  const none = { all: false, noNew: false, providers: {} };
  const quota = (t) => ({ available: false, detail: `${t} 95% >= 90%` });
  // A quota refusal of every provider, soft or hard.
  assert.equal(admit(job, ctxOf({ providerStatus: quota })).selfClearing, true);
  assert.equal(admit(job, ctxOf({ providerStatus: () => ({ available: false, hard: true, detail: "waiting for the quota recovery probe" }) })).selfClearing, true);
  assert.equal(admit({ ...job, provider: "claude" }, ctxOf({ providerStatus: quota })).selfClearing, true);
  // A provider pause: the engine's quota pause or one with an end time clears; one without does not.
  const paused = (c) => ctxOf({ paused: { all: null, providers: { claude: "quota: 95% until 2026-12-12T01:30:00Z, by engine", codex: "x until y, by a" }, clears: { ...none, providers: c } } });
  assert.equal(admit(job, paused({ claude: true, codex: true })).selfClearing, true);
  assert.equal(admit(job, paused({ claude: true, codex: false })).selfClearing, false);
  assert.equal(admit(job, paused({})).selfClearing, false);
  // A dispatch-wide pause with an end time clears; without, it does not.
  assert.equal(admit(job, ctxOf({ paused: { all: "until 10:00, by a", providers: {}, clears: { ...none, all: true } } })).selfClearing, true);
  assert.equal(admit(job, ctxOf({ paused: { all: "release day, by a", providers: {}, clears: none } })).selfClearing, false);
  // Any other refusal, next to a quota refusal or alone: hold, deferral, dependency, manual, plan, policy, capacity, a duplicate.
  const impl = { role: "implementer", issue: 1 };
  for (const [name, j, extra] of [
    ["hold", job, { held: [{ issue: 9, pr: null, reason: "x" }] }],
    ["capacity", job, { active: { reviewer: 4 } }],
    ["manual", job, { issue: { labels: ["Manual"], body: "" } }],
    ["deferral", impl, { deferred: new Map([[1, "x"]]) }],
    ["dependency", impl, { issue: { labels: [], body: "Depends on #3" }, openIssues: new Set([3]) }],
    ["plan", impl, { plan: { ok: false, reason: "none" } }],
    ["policy", { ...job, provider: "gemini", cause: "start" }, {}], // a maintainer's start names its provider: fixed
    ["already running", job, { activeRuns: [{ role: "reviewer", ref: "#9", run: "x", slot: null }] }],
  ]) {
    const alone = admit(j, ctxOf(extra));
    const mixed = admit(j, ctxOf({ ...extra, providerStatus: quota }));
    assert.equal(mixed.ok, false, name);
    assert.equal(mixed.selfClearing, false, `${name} next to a quota refusal`);
    assert.equal(alone.selfClearing, false, `${name} alone`);
  }
  // An admitted job refuses nothing.
  assert.equal(admit(job, ctxOf()).selfClearing, false);
});

test("admit: a quota pause on a target beside a maintainer's untimed pause on its provider does not clear by itself (#543)", () => {
  const job = { role: "reviewer", issue: 9, pr: 41 };
  const entries = [
    { kind: "pause", provider: "claude:opus", reason: "quota: 95%", by: "engine", until: "2026-12-12T09:30:00Z" },
    { kind: "pause", provider: "claude", reason: "broken", by: "bob" },
  ];
  const gates = runtimeGates({ runtime: () => entries });
  assert.equal(gates.paused.clears.providers.claude, false);
  const d = admit({ ...job, provider: "claude:opus", pinned: true }, ctxOf({ paused: gates.paused }));
  assert.equal(d.selfClearing, false);
  assert.match(d.reasons.join(), /claude:opus: quota: 95%.*until 2026-12-12T09:30:00Z, by engine; claude: broken, by bob/);
  // Two stacked pauses on one provider that both clear.
  const both = runtimeGates({ runtime: () => [{ kind: "pause", provider: "claude", reason: "quota: 95%", by: "engine" }, { kind: "pause", provider: "claude", reason: "x", by: "bob", until: "2026-12-12T09:30:00Z" }] });
  assert.equal(both.paused.clears.providers.claude, true);
  assert.equal(admit(job, ctxOf({ paused: { ...both.paused, providers: { ...both.paused.providers, codex: "x until y, by a" }, clears: { ...both.paused.clears, providers: { ...both.paused.clears.providers, codex: true } } } })).selfClearing, true);
});

test("admit: runtimeGates records for each pause whether it clears by itself", () => {
  const entries = [
    { kind: "pause", provider: "claude", reason: "quota: 95%", by: "engine" },
    { kind: "pause", provider: "codex", reason: "rate limited", by: "bob", until: "2026-12-12T09:30:00Z" },
    { kind: "pause", provider: "agy", reason: "broken", by: "bob" },
    { kind: "pause", reason: "release day", by: "bob" },
  ];
  assert.deepEqual(runtimeGates({ runtime: () => entries }).paused.clears, { all: false, noNew: false, providers: { claude: true, codex: true, agy: false } });
  assert.equal(runtimeGates({ runtime: () => [{ kind: "pause", noNew: true, reason: "drain", by: "bob", until: "2026-12-12T09:30:00Z" }] }).paused.clears.noNew, true);
});

test("admit + gatherAdmitContext: a starting reviewer run without a review field blocks a duplicate for the same PR, head and slot (#733)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-rev-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const r = runs.newRun({ repo: "a/b", issue: 296, pr: 729, role: "reviewer", startedBy: { kind: "engine", cause: "review:pr-729:0:0" } }, now);
  runs.createRun(dir, r, now);
  runs.transition(dir, r.run, "starting", {}, now);
  const head = "a".repeat(40);
  const dupJob = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", review: { slot: 0, head } };
  const ctx = gatherAdmitContext(config, dir, { job: dupJob, now, providerStatus: ok });
  const refused = admit(dupJob, ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.reasons.join("; "), new RegExp(`already running: #296 reviewer \\(run ${r.run}\\)`));
  // A distinct slot on the same PR is still admitted.
  const slot1Job = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:1:0", review: { slot: 1, head } };
  const allowed = admit(slot1Job, ctx);
  assert.equal(allowed.ok, true, allowed.reasons.join("; "));
  // A live starting reviewer run with a non-standard cause string or different head still blocks the same cause.
  const custom = admit(
    { role: "reviewer", issue: 296, pr: 729, cause: "manual:review-729", review: { slot: 0, head: "b".repeat(40) } },
    ctxOf({ activeRuns: [{ role: "reviewer", ref: "#296", pr: 729, run: "rv-custom", slot: 0, head, cause: "manual:review-729" }] }),
  );
  assert.equal(custom.ok, false);
  assert.match(custom.reasons.join("; "), /already running: #296 reviewer \(run rv-custom\)/);
});

test("admit: the plan reason comes before capacity and open issues, and no reason is lost (#906)", () => {
  const d = admit(
    { role: "implementer", issue: 838 },
    ctxOf({ active: { implementer: 2 }, bound: new Set([1, 2, 3, 4]), issue: { number: 838, labels: [{ name: "Size:L" }] }, plan: { ok: true, state: "valid", size: "Size:M", split: false } }),
  );
  const planAt = d.reasons.findIndex((r) => r.startsWith("plan:"));
  const capAt = d.reasons.findIndex((r) => r.startsWith("capacity:"));
  const openAt = d.reasons.findIndex((r) => r.startsWith("open issues:"));
  assert.ok(planAt === 0 && capAt > planAt && openAt > capAt, d.reasons.join("; "));
});

test("admit: skillsDrift refuses non-setup jobs with selfClearing: true and exempts setup (#369)", () => {
  const drift = [{ provider: "claude", scope: "user", count: 2, installed: "0.1.0", cli: "0.2.0", detail: "claude (2 unit(s) built for 0.1.0, CLI is 0.2.0)" }];
  const verifier = admit({ role: "verifier", pr: 12 }, ctxOf({ skillsDrift: drift }));
  assert.equal(verifier.ok, false);
  assert.equal(verifier.selfClearing, true);
  assert.match(verifier.reasons.join("; "), /skills drift: claude/);

  const impl = admit({ role: "implementer", issue: 12, provider: "claude", pinned: true }, ctxOf({ skillsDrift: drift }));
  assert.equal(impl.ok, false);
  assert.equal(impl.selfClearing, true);

  const setupJob = admit({ role: "setup" }, ctxOf({ skillsDrift: drift }));
  assert.equal(setupJob.ok, true, setupJob.reasons.join("; "));
});

test("admit: skills of an older build (blocking: false) add a note and do not refuse; a string or blocking entry still refuses (#2093)", () => {
  const older = { provider: "claude", scope: "user", count: 2, installed: "0.1.0", cli: "0.2.0", blocking: false, detail: "claude (2 unit(s) built for 0.1.0, CLI is 0.2.0)" };
  const ok = admit({ role: "verifier", pr: 12 }, ctxOf({ skillsDrift: [older] }));
  assert.equal(ok.ok, true, ok.reasons.join("; "));
  assert.match(ok.notes.join("; "), /older skills still work: claude/);
  const mixed = admit({ role: "verifier", pr: 12 }, ctxOf({ skillsDrift: [older, { ...older, provider: "agy", blocking: true, detail: "agy (newer)" }] }));
  assert.equal(mixed.ok, false);
  assert.match(mixed.reasons.join("; "), /skills drift: agy \(newer\)/);
  assert.doesNotMatch(mixed.reasons.join("; "), /claude \(2/);
  // An entry of an older engine.json (a string) cannot be judged: it blocks.
  const legacy = admit({ role: "verifier", pr: 12 }, ctxOf({ skillsDrift: ["claude: drift"] }));
  assert.equal(legacy.ok, false);
  assert.equal(legacy.selfClearing, true);
});

test("admit + gatherAdmitContext: plan gate refuses size-label mismatch and live GraphQL body edits, while bound turns pass (#481)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-plan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const appConfig = { ...config, identity: "app", appSlug: "apm-bot" };
  const planAt = "2026-01-02T00:00:00Z";
  const planBody = `<!-- apm:report -->\n<!-- apm:plan -->\nPlan.\n\`\`\`apm-plan\n${JSON.stringify({ v: 1, size: "M", ac: ["AC-1"], nonGoals: [], paths: ["a.js"], review: { reviewers: [], why: "small" } })}\n\`\`\``;

  // Defensive check in admit() when ctx.plan.size differs from ctx.issue's Size label.
  const mismatch = admit(
    { role: "implementer", issue: 448, phase: "implement" },
    ctxOf({ issue: { number: 448, labels: [{ name: "Size:L" }] }, plan: { ok: true, state: "valid", size: "Size:M", split: false } }),
  );
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reasons.join("; "), /size label is Size:L, but its plan is Size:M/);

  // Bound implementer turn is ungated even with a mismatched Size label.
  const boundTurn = admit(
    { role: "implementer", issue: 448, phase: "revise", turn: true },
    ctxOf({ issue: { number: 448, labels: [{ name: "Size:L" }] }, plan: null }),
  );
  assert.equal(boundTurn.ok, true, boundTurn.reasons.join("; "));

  // Live REST issue in gatherAdmitContext fetches lastEditedAt/editor via GraphQL.
  const makeGh = (node) => ({
    issueItems: () => [{ body: planBody, at: planAt, login: "alice", bot: false }],
    json: (...args) => {
      if (args[1] === "graphql") return { data: { node } };
      return null;
    },
  });
  const baseIss = { number: 448, node_id: "I_448", labels: [{ name: "Size:M" }] };
  const job = { role: "implementer", issue: 448, phase: "implement" };

  // Trusted-bot edit after plan -> refused.
  const ctxEdited = gatherAdmitContext(appConfig, dir, {
    job, now, issue: baseIss, openIssues: new Set(), providerStatus: ok,
    gh: makeGh({ lastEditedAt: "2026-01-03T00:00:00Z", editor: { __typename: "Bot", login: "apm-bot" } }),
  });
  const resEdited = admit(job, ctxEdited);
  assert.equal(resEdited.ok, false);
  assert.match(resEdited.reasons.join("; "), /changed after its plan \(the body at 2026-01-03T00:00:00Z\)/);

  // Plan newer than body's last edit with matching Size label -> passes.
  const ctxFresh = gatherAdmitContext(appConfig, dir, {
    job, now, issue: baseIss, openIssues: new Set(), providerStatus: ok,
    gh: makeGh({ lastEditedAt: "2026-01-01T00:00:00Z", editor: { __typename: "User", login: "alice" } }),
  });
  const resFresh = admit(job, ctxFresh);
  assert.equal(resFresh.ok, true, resFresh.reasons.join("; "));
});

test("admit: balancer.enabled picks the provider with more headroom and less load; off keeps the list order", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const rep = (used) => ({ status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: used, resetsAt: null }] });
  const usage = { at: new Date(now).toISOString(), providers: { claude: rep(20), codex: rep(10) } };
  const on = { ...config, balancer: { enabled: true, loadWeight: 10, unknownHeadroom: 50 } };
  const d = admit({ role: "implementer", issue: 1 }, ctxOf({ config: on, usage, now }));
  assert.equal(d.provider, "codex");
  assert.match(d.notes.join(), /balancer: codex: 90% headroom, load 0/);
  assert.doesNotMatch(d.notes.join(), /fallback/);
  assert.equal(d.providerReason, "balancer: codex: 90% headroom, load 0");
  assert.equal(admit({ role: "implementer", issue: 1, provider: "claude" }, ctxOf({ config: on, usage, now })).providerReason, null, "a named provider has no reason");
  assert.equal(admit({ role: "implementer", issue: 1 }, ctxOf({ config, usage, now })).providerReason, null, "a plain first choice has no reason");
  const fell = admit({ role: "implementer", issue: 1 }, ctxOf({ config, usage, now, providerStatus: (t) => (t === "claude" ? { available: false, detail: "quota" } : ok()) }));
  assert.match(fell.providerReason, /^fallback to codex: claude quota/);
  const busy = [{ role: "implementer", provider: "codex", state: "running" }, { role: "reviewer", provider: "codex", state: "running" }, { role: "planner", provider: "codex", state: "running" }];
  assert.equal(admit({ role: "implementer", issue: 1 }, ctxOf({ config: on, usage, now, runs: busy })).provider, "claude");
  assert.equal(admit({ role: "implementer", issue: 1 }, ctxOf({ config, usage, now })).provider, "claude");
  assert.equal(admit({ role: "implementer", issue: 1, provider: "claude" }, ctxOf({ config: on, usage, now })).provider, "claude");
  const st = (t) => (t === "codex" ? { available: false, detail: "92% >= 90%" } : ok());
  assert.equal(admit({ role: "implementer", issue: 1 }, ctxOf({ config: on, usage, now, providerStatus: st })).provider, "claude");
});

test("config: balancer defaults to off and the schema rejects bad values", () => {
  assert.equal(base.balancer.enabled, false);
  for (const [key, value] of [["balancer.enabled", "yes"], ["balancer.loadWeight", -1], ["balancer.unknownHeadroom", 200]]) {
    assert.ok(validateValue(value, nodeAt(key)).errors.length, `${key}=${value} is refused`);
  }
  assert.equal(validateValue(true, nodeAt("balancer.enabled")).errors.length, 0);
});

test("admit: balancer.enabled does nothing in a single-provider profile", () => {
  const solo = { ...config, balancer: { enabled: true, loadWeight: 10, unknownHeadroom: 50 }, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude"], roles: {} }, review: { ...config.review, providers: ["claude"] } };
  assert.equal(balancing(solo, "implementer"), false);
  assert.equal(balancing(solo, "reviewer"), false);
  assert.equal(balancing({ ...solo, dispatch: { ...solo.dispatch, providers: ["claude", "codex"] } }, "implementer"), true);
  assert.equal(gatherAdmitContext(solo, os.tmpdir(), { job: { role: "implementer" } }).usage, null);
  assert.equal(admit({ role: "implementer", issue: 1 }, ctxOf({ config: solo })).notes.some((n) => /balancer/.test(n)), false);
});

test("admit: new implementer work that needs a browser is never given to a provider that cannot run one (#2459)", (t) => {
  withoutBrowser(t);
  const codexFirst = { ...config, dispatch: { ...config.dispatch, provider: "codex", providers: ["codex", "claude"], roles: {} } };
  const plain = admit({ role: "implementer", issue: 1 }, ctxOf({ config: codexFirst }));
  assert.equal(plain.provider, "codex", "work with no browser picks as before");
  assert.equal(plain.browser, undefined);
  const wb = admit({ role: "implementer", issue: 1 }, ctxOf({ config: codexFirst, plan: { ok: true, browser: true } }));
  assert.equal(wb.ok, true);
  assert.equal(wb.provider, "claude");
  assert.equal(wb.browser, true);
  assert.match(wb.notes.join(), /codex skipped: cannot run a browser/);
  // A turn of a bound implementer is not new work, and a maintainer's named provider is not swapped.
  assert.equal(admit({ role: "implementer", issue: 1, turn: true }, ctxOf({ config: codexFirst, plan: { ok: true, browser: true } })).provider, "codex");
  assert.equal(admit({ role: "implementer", issue: 1, provider: "codex" }, ctxOf({ config: codexFirst, plan: { ok: true, browser: true } })).provider, "codex");
  // A forced start keeps the list order, and the decision still records the need.
  const forced = admit({ role: "implementer", issue: 1, force: true }, ctxOf({ config: codexFirst, plan: { ok: true, browser: true } }));
  assert.deepEqual([forced.ok, forced.provider, forced.browser], [true, "codex", true]);
  // Every implementer provider lacks a browser: a clear refusal.
  const solo = { ...config, dispatch: { ...config.dispatch, provider: "codex", providers: ["codex"], roles: {} } };
  const none = admit({ role: "implementer", issue: 1 }, ctxOf({ config: solo, plan: { ok: true, browser: true } }));
  assert.equal(none.ok, false);
  assert.match(none.reasons.join(), /#1 needs a browser .* no implementer provider can run one \(codex\)/);
  // A provider with no adapter is unknown and stays allowed.
  assert.equal(canRunBrowser("custom-llm"), true);
  assert.equal(canRunBrowser("agy:pool"), true);
  assert.equal(canRunBrowser("codex"), false);
});

test("needsBrowser: a plan whose paths overlap a browser:true verification entry needs one (#2459)", () => {
  const cfg = { verification: [{ name: "shots", paths: ["client/**"], artifact: "a", command: "c", browser: true }, { name: "trace", paths: ["workflow/lib/engine/**"], artifact: "a", command: "c" }] };
  assert.equal(needsBrowser({ paths: ["client/src/app.ts"] }, cfg), true);
  assert.equal(needsBrowser({ paths: ["workflow/lib/engine/admit.mjs"] }, cfg), false, "an entry without browser does not count");
  assert.equal(needsBrowser({ paths: ["docs/a.md"] }, cfg), false);
  assert.equal(needsBrowser({}, cfg), false);
  assert.equal(needsBrowser({ paths: ["client/x.ts"] }, {}), false);
});

test("needsBrowser: the planner's browser mark counts with no overlapping path, like the #2441 audit (#2466)", () => {
  const cfg = { verification: [{ name: "shots", paths: ["client/**"], artifact: "a", command: "c", browser: true }] };
  const audit = { paths: ["docs/reports/board-ui-audit-2026-12-29.md"] };
  assert.equal(needsBrowser(audit, cfg), false, "paths alone miss it");
  assert.equal(needsBrowser({ ...audit, ac: ["AC-1 the report is written"] }, cfg), false, "an AC that names no command does not count");
  assert.equal(needsBrowser({ ...audit, browser: true }, cfg), true);
  assert.equal(needsBrowser({ ...audit, browser: true }, {}), true, "the mark needs no verification entry");
  assert.equal(needsBrowser({ paths: ["client/x.ts"], browser: false }, cfg), true, "false does not undo a path overlap");
});

test("needsBrowser: an AC that names the command of a browser:true entry needs a browser, like the unmarked #2441 plan (#2478)", () => {
  const cfg = { verification: [{ name: "shots", paths: ["client/**"], artifact: "a", command: "npm run screenshots", browser: true }, { name: "trace", paths: ["workflow/**"], artifact: "a", command: "npm run trace" }] };
  const audit = { paths: ["docs/reports/board-ui-audit-2026-12-29.md"] };
  assert.equal(needsBrowser({ ...audit, ac: ["AC-1 the report exists", "AC-2 `npm run screenshots` ran and the images are in the PR body"] }, cfg), true);
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 run npm run screenshots."] }, cfg), true, "whole tokens next to punctuation");
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 npm run trace passes"] }, cfg), false, "an entry without browser does not count");
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 the report exists"], nonGoals: ["Do not run npm run screenshots"] }, cfg), false, "nonGoals do not count");
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 npm run screenshots-x passes"] }, cfg), false, "a longer command is another command");
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 xnpm run screenshots"] }, cfg), false, "a longer word before it");
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 npm run screenshots"] }, { verification: [] }), false);
  assert.equal(needsBrowser({ ...audit, ac: ["AC-2 npm run screenshots"] }, {}), false);
});

test("admit: browser work goes to codex, which runs the browser outside its sandbox after the broker approves (#2466)", () => {
  const codexFirst = { ...config, dispatch: { ...config.dispatch, provider: "codex", providers: ["codex", "claude"], roles: {} } };
  const wb = admit({ role: "implementer", issue: 1 }, ctxOf({ config: codexFirst, plan: { ok: true, browser: true } }));
  assert.deepEqual([wb.ok, wb.provider, wb.browser], [true, "codex", true]);
  assert.equal(wb.notes.some((n) => /cannot run a browser/.test(n)), false);
});

test("admit: refuses new planner/implementer work on completed or merged duplicate, non-selfClearing, skipped only by --force or waiver (#2564 AC-1, AC-2)", () => {
  const issueMatch = { kind: "issue", number: 42, id: "issue-42", title: "Fix cache bug", source: "github" };
  const prMatch = { kind: "pr", number: 99, id: "pr-99", title: "[agy] Fix cache bug", source: "local" };

  for (const [role, match, re] of [
    ["implementer", issueMatch, /duplicate: #12 matches completed issue #42 "Fix cache bug"/],
    ["planner", prMatch, /duplicate: #12 matches merged PR #99 "\[agy\] Fix cache bug"/],
  ]) {
    const d = admit({ role, issue: 12 }, ctxOf({ completedDuplicate: match }));
    assert.equal(d.ok, false, role);
    assert.equal(d.selfClearing, false, role);
    assert.match(d.reasons.join("; "), re, role);
  }

  // --force skips the duplicate gate.
  assert.equal(admit({ role: "implementer", issue: 12, force: true }, ctxOf({ completedDuplicate: issueMatch })).ok, true);
  // A waived duplicate does not refuse.
  assert.equal(admit({ role: "implementer", issue: 12 }, ctxOf({ completedDuplicate: { ...issueMatch, waived: true } })).ok, true);
  // Non-new-work (bound turn, PR-attached) is not refused by the duplicate gate.
  assert.equal(admit({ role: "implementer", issue: 12, pr: 50, phase: "revise" }, ctxOf({ completedDuplicate: issueMatch })).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12, turn: { kind: "implement", events: [] } }, ctxOf({ completedDuplicate: issueMatch })).ok, true);
});

test("gatherAdmitContext & findCompletedDuplicate: matches local merged events, remote COMPLETED issues, and default-branch merged PRs; ignores NOT_PLANNED and empty titles (#2564 AC-1, AC-2)", () => {
  const st = memoryState();
  st.events.append({ kind: "merged", pr: 70, issue: 7, title: "[codex] Add widget support", base: "main", sha: "a".repeat(40) }, Date.parse("2026-12-20T00:00:00Z"));
  st.events.append({ kind: "merged", pr: 71, issue: 8, title: "Other branch PR", base: "release/v1", sha: "b".repeat(40) }, Date.parse("2026-12-20T01:00:00Z"));

  let ghCalls = 0;
  const gh = {
    graphql: () => {
      ghCalls++;
      return {
        repository: {
          defaultBranchRef: { name: "main" },
          issues: {
            nodes: [
              { number: 10, title: "Fix login timeout", stateReason: "COMPLETED", closedAt: "2026-12-19T00:00:00Z" },
              { number: 11, title: "Dropped idea", stateReason: "NOT_PLANNED", closedAt: "2026-12-19T00:00:00Z" },
            ],
          },
          pullRequests: {
            nodes: [
              { number: 80, title: "[agy] Refactor worker pool", baseRefName: "main", mergedAt: "2026-12-19T00:00:00Z" },
              { number: 81, title: "Backport only", baseRefName: "release/v1", mergedAt: "2026-12-19T00:00:00Z" },
            ],
          },
        },
      };
    },
  };

  // Local merged event matches without touching GitHub.
  const localHit = findCompletedDuplicate({ issue: { number: 100, title: "Add widget support" }, state: st, gh, defaultBranch: "main" });
  assert.equal(localHit?.id, "pr-70");
  assert.equal(localHit?.source, "local");
  assert.equal(ghCalls, 0);

  // Remote COMPLETED issue matches.
  const remoteIssue = findCompletedDuplicate({ issue: { number: 101, title: "[claude] fix   login timeout" }, state: st, gh, defaultBranch: "main" });
  assert.equal(remoteIssue?.id, "issue-10");
  assert.equal(remoteIssue?.kind, "issue");

  // Remote merged PR on default branch matches.
  const remotePr = findCompletedDuplicate({ issue: { number: 102, title: "Refactor worker pool" }, state: st, gh, defaultBranch: "main" });
  assert.equal(remotePr?.id, "pr-80");
  assert.equal(remotePr?.kind, "pr");

  // NOT_PLANNED closed issue without merged PR does NOT match.
  assert.equal(findCompletedDuplicate({ issue: { number: 103, title: "Dropped idea" }, state: st, gh, defaultBranch: "main" }), null);

  // PR merged into non-default branch does NOT match.
  assert.equal(findCompletedDuplicate({ issue: { number: 104, title: "Other branch PR" }, state: st, gh, defaultBranch: "main" }), null);
  assert.equal(findCompletedDuplicate({ issue: { number: 105, title: "Backport only" }, state: st, gh, defaultBranch: "main" }), null);

  // Empty normalized title does NOT match (and makes no GitHub call).
  const beforeEmpty = ghCalls;
  assert.equal(findCompletedDuplicate({ issue: { number: 106, title: "[agy]   " }, state: st, gh, defaultBranch: "main" }), null);
  assert.equal(ghCalls, beforeEmpty);

  // gatherAdmitContext populates completedDuplicate and respects waivers.
  const ctx1 = gatherAdmitContext(config, null, { state: st, job: { role: "planner", issue: 100 }, issue: { number: 100, title: "Add widget support", labels: [] } });
  assert.equal(ctx1.completedDuplicate?.id, "pr-70");
  recordDuplicateWaiver(st, 100, "pr-70", { by: "alice" });
  const ctx2 = gatherAdmitContext(config, null, { state: st, job: { role: "planner", issue: 100 }, issue: { number: 100, title: "Add widget support", labels: [] } });
  assert.equal(ctx2.completedDuplicate, null);

  // gatherAdmitContext uses gh when duplicateChecker is omitted (both with issue provided and via live fallback).
  const ctxRemote = gatherAdmitContext(config, null, { state: st, gh, job: { role: "planner", issue: 101 }, issue: { number: 101, title: "Fix login timeout", labels: [] } });
  assert.equal(ctxRemote.completedDuplicate?.id, "issue-10");
  const decisionRemote = admit({ role: "planner", issue: 101 }, { ...ctxRemote, providerStatus: ok, openIssues: new Set() });
  assert.equal(decisionRemote.ok, false);
  assert.match(decisionRemote.reasons.join("; "), /duplicate: #101 matches completed issue #10 "Fix login timeout"/);

  let liveCalls = 0;
  const liveGh = {
    graphql: () => {
      liveCalls++;
      return {
        repository: {
          defaultBranchRef: { name: "main" },
          closedIssues: { nodes: [{ number: 10, title: "Fix login timeout", stateReason: "COMPLETED", closedAt: "2026-12-19T00:00:00Z" }] },
          mergedPrs: { nodes: [] },
          issue: {
            number: 107, state: "OPEN", title: "[agy] Fix login timeout", body: "",
            createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z",
            lastEditedAt: null, editor: null, author: { __typename: "User", login: "alice" },
            labels: { nodes: [{ name: "Ready" }] }, blockedBy: { totalCount: 0, nodes: [] },
          },
        },
      };
    },
    openIssues: () => [],
  };
  const ctxLive = gatherAdmitContext(config, null, { state: st, gh: liveGh, job: { role: "planner", issue: 107 } });
  assert.equal(liveCalls, 1, "live fallback fetches issue and completed duplicates in one GraphQL query");
  assert.equal(ctxLive.completedDuplicate?.id, "issue-10");
});
