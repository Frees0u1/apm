import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import * as holds from "../workflow/lib/holds.mjs";
import * as mergelock from "../workflow/lib/mergelock.mjs";
import { admit, dependenciesOf, formatAdmit, gatherAdmitContext, legacyActive } from "../workflow/lib/engine/admit.mjs";
import { toPaseo } from "../workflow/lib/engine/models.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {}, maxImplementers: 2 } };
const ok = () => ({ available: true, detail: "ok" });
const ctxOf = (extra = {}) => ({ config, active: {}, activeRuns: [], providerStatus: ok, deferred: new Set(), handled: new Set(), held: [], issue: { labels: [], body: "" }, openIssues: new Set(), ...extra });

test("admit: a free slot on the primary provider is ok, with model, thinking, permission and Paseo ids", () => {
  const d = admit({ role: "implementer", issue: 12 }, ctxOf());
  assert.equal(d.ok, true, d.reasons.join("; "));
  assert.equal(d.provider, "claude");
  assert.deepEqual(d.permission, { policy: "implement", mode: config.dispatch.permissionMode });
  assert.equal(d.paseo.provider, "claude");
  assert.equal(d.job.phase, "implement");
  assert.match(formatAdmit(d), /^admit #12 implementer: ok on claude/);
});

test("admit: every gate that refuses is listed, not just the first", () => {
  const d = admit({ role: "implementer", issue: 12 }, ctxOf({
    fleetHold: { pr: 50, fleet: true }, paused: { all: "PAUSED_DISPATCH is set", providers: {} },
    active: { implementer: 2 }, activeRuns: [{ role: "implementer", ref: "#12", run: "x" }],
    issue: { labels: [], body: "Depends on #3" }, openIssues: new Set([3]), deferred: new Set([12]), handled: new Set([12]),
    held: [{ key: "12:comment@2026-12-06T00:00:00Z", reason: "waiting" }],
  }));
  assert.equal(d.ok, false);
  const all = d.reasons.join("\n");
  for (const re of [/fleet hold: PR #50/, /paused: PAUSED_DISPATCH/, /already running: #12 implementer \(run x\)/, /capacity: 2 of 2 implementer/, /depends on open #3/, /deferred: #12/, /handled: #12/, /held: 12:comment/]) assert.match(all, re);
  assert.match(formatAdmit(d), /refused[\s\S]*- capacity/);
});

test("admit: the merge lock queues another PR's lander only; dependencies and deferrals do not apply to landers", () => {
  const lock = { pr: 40, fleet: false };
  assert.match(admit({ role: "lander", issue: 9, pr: 41 }, ctxOf({ mergeLock: lock })).reasons.join(), /merge lock: PR #40 is landing/);
  assert.equal(admit({ role: "lander", issue: 9, pr: 40 }, ctxOf({ mergeLock: lock, deferred: new Set([9]) })).ok, true);
  assert.equal(admit({ role: "verifier", issue: 9, pr: 41 }, ctxOf({ mergeLock: lock })).ok, true);
  assert.match(admit({ role: "verifier", issue: 9 }, ctxOf()).reasons.join(), /pr is required/);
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
  const paused = admit({ role: "implementer", issue: 1 }, ctxOf({ paused: { all: null, providers: { claude: "until reset" } } }));
  assert.match(paused.reasons.join(), /paused: claude \(until reset\)/);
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
});

test("gatherAdmitContext: counts registry runs and legacy agents.md lines, reads holds, locks and pauses", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  runs.createRun(dir, runs.newRun({ issue: 1, role: "implementer", run: "r1" }, now), now);
  runs.createRun(dir, runs.newRun({ issue: 2, role: "implementer", run: "r2" }, now), now);
  runs.transition(dir, "r2", "cancelled", {}, now);
  fs.writeFileSync(path.join(dir, "agents.md"), [
    `#1 implementer running -> report · since ${new Date(now).toISOString()} · run:r1`,
    `#3 implementer running -> report · since ${new Date(now).toISOString()} · run:old`,
    `#4 verifier awaiting -> verify · since ${new Date(now).toISOString()}`,
  ].join("\n"));
  assert.deepEqual(legacyActive(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), runs.listRuns(dir)), [{ role: "implementer", ref: "#3", run: "old" }]);
  mergelock.takeLock(dir, { pr: 77, fleet: true, now });
  holds.addHolds(dir, ["5:land"], { reason: "wait", now });
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "maintainer paused\n");
  fs.writeFileSync(path.join(dir, "deferred.txt"), "5 # no size\n");
  const ctx = gatherAdmitContext(config, dir, { now, issue: null, openIssues: new Set() });
  assert.equal(ctx.active.implementer, 2);
  assert.equal(ctx.fleetHold.pr, 77);
  assert.equal(ctx.paused.all, "maintainer paused");
  assert.ok(ctx.deferred.has(5));
  assert.equal(ctx.held[0].key, "5:land");
  assert.equal(gatherAdmitContext(config, dir, { now, working: 4, issue: null, openIssues: new Set() }).active.implementer, 4);
  const d = admit({ role: "implementer", issue: 9 }, ctx);
  assert.match(d.reasons.join("\n"), /fleet hold[\s\S]*paused[\s\S]*capacity: 2 of 2/);
});
