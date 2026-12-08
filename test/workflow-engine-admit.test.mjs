import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { admit, capacityFor, dependenciesOf, formatAdmit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { toPaseo } from "../workflow/lib/engine/models.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {}, maxImplementers: 2 } };
const ok = () => ({ available: true, detail: "ok" });
const ctxOf = (extra = {}) => ({ config, active: {}, activeRuns: [], providerStatus: ok, deferred: new Map(), held: [], issue: { labels: ["Size:M"], body: "" }, openIssues: new Set(), ...extra });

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
  for (const re of [/paused: maintainer paused/, /already running: #12 implementer \(run x\)/, /capacity: 2 of 2 implementer/, /depends on open #3/, /deferred: #12 \(no size\)/, /held: #12 \(waiting\)/, /unsized: #12 has no Size label/]) assert.match(all, re);
  assert.doesNotMatch(all, /fleet|merge lock|handled/);
  assert.match(formatAdmit(d), /refused[\s\S]*- capacity/);
});

test("admit: landers never wait for another landing; dependencies and deferrals do not apply to them; a hold on the PR does", () => {
  const land = admit({ role: "lander", issue: 9, pr: 41 }, ctxOf({ active: { lander: 0 }, deferred: new Map([[9, "x"]]), issue: { labels: ["Size:L"], body: "" } }));
  assert.equal(land.ok, true);
  // Lander resolves its model by role (roles.lander = light -> haiku), independent of the issue's Size:L label.
  assert.equal(land.model, "haiku");
  assert.equal(land.thinking, "low");
  // Custom providers.<name>.roles.lander overrides the built-in default.
  const stdLand = admit({ role: "lander", pr: 41 }, ctxOf({ config: { ...config, providers: { claude: { roles: { lander: "standard" } } } } }));
  assert.equal(stdLand.ok, true);
  assert.equal(stdLand.model, "sonnet");
  assert.equal(stdLand.thinking, "medium");
  assert.match(admit({ role: "lander", issue: 9, pr: 41 }, ctxOf({ held: [{ issue: 41, pr: null, reason: "provider decision" }] })).reasons.join(), /held: #41/);
  assert.match(admit({ role: "verifier", issue: 9 }, ctxOf()).reasons.join(), /pr is required/);

  // Escalated lander: allows implementer providers and resolves via implementer modelChoice (or preserves explicit model/effort).
  const splitCfg = { ...config, dispatch: { ...config.dispatch, roles: { implementer: ["claude"], lander: ["codex"] } } };
  const escExplicit = admit({ role: "lander", issue: 9, pr: 41, escalated: true, provider: "claude", model: "opus", effort: "high" }, ctxOf({ config: splitCfg, issue: { labels: ["Size:L"], body: "" } }));
  assert.equal(escExplicit.ok, true, escExplicit.reasons.join("; "));
  assert.equal(escExplicit.provider, "claude");
  assert.equal(escExplicit.model, "opus");
  assert.equal(escExplicit.thinking, "high");
  // Explicit effort: null preserves null thinking (does not inherit light-tier lander effort).
  const escNullEffort = admit({ role: "lander", issue: 9, pr: 41, escalated: true, provider: "claude", model: "sonnet", effort: null }, ctxOf({ config: splitCfg }));
  assert.equal(escNullEffort.ok, true);
  assert.equal(escNullEffort.model, "sonnet");
  assert.equal(escNullEffort.thinking, null);
  // Without explicit model/effort, escalated lander uses implementer modelChoice for the issue.
  const escFallback = admit({ role: "lander", issue: 9, pr: 41, escalated: true }, ctxOf({ config: splitCfg, issue: { labels: ["Size:L"], body: "" } }));
  assert.equal(escFallback.ok, true, escFallback.reasons.join("; "));
  assert.equal(escFallback.provider, "claude");
  assert.equal(escFallback.model, "opus");
  assert.equal(escFallback.thinking, "high");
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

test("admit: an unsized implementer waits for the sizing decision; revise, sized, mode-labeled and default-m pass", () => {
  const unsized = { labels: [], body: "" };
  assert.match(admit({ role: "implementer", issue: 12 }, ctxOf({ issue: unsized })).reasons.join(), /unsized: #12 has no Size label \(waiting for sizing decision\)/);
  // Follow-up work is never stranded behind sizing: a revise, continuation or retry passes unsized.
  assert.equal(admit({ role: "implementer", issue: 12, pr: 30, phase: "revise" }, ctxOf({ issue: unsized })).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12, continuation: true }, ctxOf({ issue: unsized })).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12, attempt: 2 }, ctxOf({ issue: unsized })).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12 }, ctxOf({ issue: { labels: ["Size:S"], body: "" } })).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12 }, ctxOf({ issue: { labels: ["Explore"], body: "" } })).ok, true);
  // Manual alone neither sizes nor dispatches.
  const manual = admit({ role: "implementer", issue: 12 }, ctxOf({ issue: { labels: ["Manual"], body: "" } })).reasons.join();
  assert.match(manual, /manual: #12 is managed manually/);
  assert.match(manual, /unsized: #12 has no Size label/);
  // dispatch.unsized "default-m" keeps today's behavior: unsized work runs on models.default.
  const legacy = { ...config, dispatch: { ...config.dispatch, unsized: "default-m" } };
  assert.equal(admit({ role: "implementer", issue: 12 }, ctxOf({ config: legacy, issue: unsized })).ok, true);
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
  assert.equal(toPaseo("codebuddy", "hy4std", "medium").thinking, "enabled");
  assert.equal(toPaseo("codebuddy", "hy4std", "high").thinking, "high");
  assert.equal(toPaseo("codebuddy", "hy4std", "").provider, "codebuddy-code");
  assert.deepEqual(toPaseo("muse", "muse-spark-1.3", ""), { provider: "muse", model: "muse-spark-1.3", thinking: null, notes: [] });
  const museDefault = toPaseo("muse", "muse-spark-1.3", "medium");
  assert.equal(museDefault.thinking, null, "Muse models take no thinking option through Paseo");
  assert.match(museDefault.notes[0], /default thinking/);
});

test("capacity per role comes from dispatch.capacity, then maxImplementers and the kit defaults", () => {
  assert.equal(capacityFor({ dispatch: { capacity: { verifier: 7 }, maxImplementers: 2 } }, "verifier"), 7);
  assert.equal(capacityFor({ dispatch: { maxImplementers: 2 } }, "implementer"), 2);
  assert.equal(capacityFor({ dispatch: { capacity: { implementer: 1 }, maxImplementers: 2 } }, "implementer"), 1);
  assert.equal(capacityFor({ dispatch: {} }, "lander"), 1);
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
  assert.equal(admit({ role: "implementer", issue: 9 }, { ...bare, active: {} }).ok, true);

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
  const d = admit({ role: "implementer", issue: 9 }, ctx);
  assert.match(d.reasons.join("\n"), /paused: release day[\s\S]*deferred: #9 \(no size/);
  // A provider pause skips that provider; the next allowed one takes the work. A named paused provider is refused.
  const fb = admit({ role: "implementer", issue: 11 }, { ...ctx, issue: { number: 11, labels: ["Size:M"] }, active: {}, paused: { all: null, providers: ctx.paused.providers } });
  assert.equal(fb.ok, true, fb.reasons.join());
  assert.equal(fb.provider, "codex");
  assert.match(fb.notes.join(), /fallback to codex: claude paused \(rate limited/);
  assert.match(admit({ role: "implementer", issue: 11, provider: "claude", force: true }, { ...ctx, active: {}, paused: { all: null, providers: ctx.paused.providers } }).reasons.join(), /paused: claude/);
  assert.match(admit({ role: "lander", issue: 4, pr: 5 }, ctx).reasons.join(), /held: PR #5/);
  // A deferral whose label condition is met no longer counts.
  const labelled = gatherAdmitContext(config, dir, { store, now, issue: { number: 9, labels: [{ name: "Size:S" }] }, openIssues: new Set(), job: { role: "implementer", issue: 9 } });
  assert.ok(!labelled.deferred.has(9));
  // An unreadable runtime.json refuses everything.
  fs.writeFileSync(store.runtimeFile, "{");
  assert.match(gatherAdmitContext(config, dir, { store, now, issue: null, openIssues: new Set() }).paused.all, /runtime entries unreadable/);
});
