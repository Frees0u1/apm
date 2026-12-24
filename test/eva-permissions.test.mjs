import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBudget } from "../scripts/eva/budget.mjs";
import { BLIND_SPOT, DETECTOR_ID, DETECTOR_VERSION, DIMENSIONS, measurePermissions, permissionsCollector, TOP_N } from "../scripts/eva/permissions.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";

const SINCE = "2026-12-10T00:00:00.000Z";
const UNTIL = "2026-12-11T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "eva-permissions-"));

function snap({ runs = [], permissionEvents = [], decisions = [] } = {}) {
  return { kind: "eva.snapshot", v: 1, revision: "test", window: { since: SINCE, until: UNTIL }, runs, permissionEvents, decisions };
}

const run = (id, provider, role, issue, admitted, { started = admitted, ended = null } = {}) => ({
  run: id, role, provider, ref: { issue, pr: null }, times: { admitted, started, ended },
});

// A projected snapshot permission event (scripts/eva/snapshot.mjs, projectPermissionEvent) with the defaults filled in.
const ev = (at, kind, fields = {}) => ({
  at: `2026-12-10T${at}Z`, kind, run: null, role: null, provider: null, issue: null, request: null, decision: null, answer: null,
  ruleKey: null, ruleClass: null, tier: null, again: false, waitMs: null, resolutionClass: null, grant: false, shape: null, ...fields,
});
const r1 = { run: "r1", role: "implementer", provider: "claude" };
const r2 = { run: "r2", role: "verifier", provider: "agy" };
const r3 = { run: "r3", role: "verifier", provider: "claude" };
const r4 = { run: "r4", role: "implementer", provider: "agy" };
const r0 = { run: "r0", role: "implementer", provider: "claude" };
const sup = { run: null, role: "supervisor", provider: "claude" };
const deny = (at, who, request, ruleKey, ruleClass, tier, shape) => ev(at, "permission", { ...who, request, decision: "deny", ruleKey, ruleClass, tier, shape });
const pending = (at, who, request, ruleKey) => ev(at, "permission", { ...who, request, decision: "pending", ruleKey, ruleClass: ruleKey.split(":")[0], tier: 3 });

// Two providers (claude, agy) x two roles (implementer, verifier), plus supervisor events with no run.
function fixture() {
  return snap({
    runs: [
      run("r1", "claude", "implementer", 10, "2026-12-10T01:00:00Z", { ended: "2026-12-10T03:00:00Z" }),
      run("r2", "agy", "verifier", 11, "2026-12-10T02:00:00Z", { started: "2026-12-10T02:30:00Z", ended: "2026-12-10T03:30:00Z" }),
      run("r3", "claude", "verifier", 12, "2026-12-10T04:00:00Z"),
      run("r4", "agy", "implementer", 13, "2026-12-10T05:00:00Z", { ended: "2026-12-10T06:00:00Z" }),
      run("r0", "claude", "implementer", 9, "2026-12-09T20:00:00Z"),
    ],
    permissionEvents: [
      ev("01:10:00", "permission", { ...r1, request: "a1", decision: "approve", ruleKey: "policy:implementer/read", ruleClass: "policy", tier: 1 }),
      { ...deny("01:20:00", r1, "a2", "policy:implementer/no-push", "policy", 2, "git push --force"), subject: "SECRET-TEXT in a raw command" },
      deny("01:30:00", r1, "a3", "policy:implementer/no-push", "policy", 2, "git push --force"),
      pending("01:40:00", r1, "p1", "needs:network"),
      ev("01:41:00", "permission.answer", { run: "r1", request: "p1", answer: "always", resolutionClass: "maintainer", waitMs: 60000, grant: true }),
      pending("01:50:00", r1, "p2", "needs:network"),
      ev("01:52:00", "permission", { ...r1, request: "p2", decision: "approve", ruleKey: "other", ruleClass: "other", tier: 1, again: true, waitMs: 120000, resolutionClass: "broker" }),
      pending("02:00:00", r1, "p3", "rule:configured"),
      ev("02:30:00", "permission.timeout", { run: "r1", request: "p3", waitMs: 1800000, resolutionClass: "waiting" }),
      // The same request id in another run is another ask.
      pending("02:40:00", r2, "p1", "needs:network"),
      ev("02:40:30", "permission.resolved", { run: "r2", request: "p1", waitMs: 30000, resolutionClass: "paseo" }),
      pending("02:45:00", r2, "p4", "needs:fs"),
      ev("02:50:00", "permission.resolved", { run: "r2", request: "p4", waitMs: 300000, resolutionClass: "vanished" }),
      deny("02:55:00", r2, "d1", "invariant:no-secrets", "invariant", 0, null),
      deny("03:00:00", r2, "d2", "rule:configured", "rule", 1, "curl"),
      deny("03:05:00", r2, "d3", "needs:network", "needs", 2, "wget"),
      deny("03:10:00", r2, "d4", "manifest:x", "manifest", 2, "npm publish"),
      deny("03:15:00", r2, "d5", "kit:y", "kit", 2, "npm publish"),
      deny("04:10:00", r3, "d6", "policy:verifier/no-push", "policy", 2, "git push --force"),
      ev("05:10:00", "permission", { ...r4, request: "a9", decision: "approve", ruleKey: "policy:implementer/read", ruleClass: "policy", tier: 1 }),
      ev("06:00:00", "permission", { ...sup, request: "s1", decision: "approve", ruleKey: "policy:supervisor/read", ruleClass: "policy", tier: 1 }),
      pending("06:10:00", sup, "s2", "needs:network"),
      // The engine logs a maintainer answer to a supervisor ask with no resolution and no waitMs (timed: false).
      ev("06:20:00", "permission.answer", { run: null, role: "supervisor", request: "s2", answer: "once" }),
      ev("07:00:00", "permission", { ...r0, request: "a0", decision: "approve", ruleKey: "policy:implementer/read", ruleClass: "policy", tier: 1 }),
      ev("07:05:00", "permission.answer", { run: "r9", request: "zz", answer: "once", resolutionClass: "supervisor", waitMs: 5000 }),
      // Outside the window: not counted.
      { ...ev("00:00:00", "permission", { ...r1, request: "late", decision: "deny", ruleClass: "policy", tier: 2, shape: "curl" }), at: "2026-12-11T00:00:00Z" },
    ],
    decisions: [
      { id: "g1", kind: "rule-gap", key: "rule-gap:implementer:git push --force", status: "applied", at: "2026-12-10T03:00:00Z", answer: { option: "allow", at: "2026-12-10T03:10:00Z", actor: "person" } },
      { id: "g2", kind: "rule-gap", key: "rule-gap:verifier:curl", status: "answered", at: "2026-12-10T04:00:00Z", answer: { option: "ignore", at: "2026-12-10T04:10:00Z", actor: "person" } },
      { id: "g3", kind: "rule-gap", key: "rule-gap:verifier:npm publish", status: "open", at: "2026-12-10T05:00:00Z", answer: null },
      { id: "g0", kind: "rule-gap", key: "rule-gap:verifier:wget", status: "open", at: "2026-12-09T10:00:00Z", answer: null },
      { id: "x1", kind: "ask", key: "ask:1", status: "open", at: "2026-12-10T05:00:00Z", answer: null },
    ],
  });
}

test("every measure carries numerator, denominator, coverage and exclusions, split by the one dimension table", () => {
  const m = measurePermissions(fixture());
  assert.deepEqual(m.dimensions, DIMENSIONS.map((d) => d.id));
  assert.deepEqual(m.dimensions, ["provider", "role", "providerRole"]);
  assert.equal(m.blindSpot, BLIND_SPOT);
  assert.match(m.blindSpot, /compiled rules allow never reach/);
  assert.deepEqual(Object.keys(m.measures), ["volume", "outcomes", "asks", "denials", "compliance", "grants", "topShapes"]);
  for (const [name, measure] of Object.entries(m.measures)) {
    const parts = [measure, ...DIMENSIONS.flatMap((d) => Object.values(measure.by[d.id]))];
    for (const part of parts) {
      for (const k of ["numerator", "denominator", "coverage", "exclusions"]) assert.ok(k in part, `${name} lacks ${k}`);
    }
    assert.deepEqual(Object.keys(measure.by), ["provider", "role", "providerRole"]);
  }
  assert.deepEqual(m.counts, { events: 25, windowRuns: 4, admittedIssues: 4 });
});

test("volume: decisions per window run by role and provider; supervisor has an unknown run denominator", () => {
  const { volume } = measurePermissions(fixture()).measures;
  assert.equal(volume.decisions, 18);
  assert.equal(volume.numerator, 15);
  assert.equal(volume.denominator, 4);
  assert.equal(volume.perRun, 15 / 4);
  assert.deepEqual(volume.exclusions, { noRun: 2, runNotInWindow: 1, again: 1 });
  assert.deepEqual(volume.coverage, { records: 18, unknownProvider: 0, unknownRole: 0 });

  const sup = volume.by.role.supervisor;
  assert.equal(sup.decisions, 2);
  assert.equal(sup.denominator, null);
  assert.equal(sup.perRun, null);
  assert.equal(sup.exclusions.noRun, 2);

  assert.equal(volume.by.role.implementer.perRun, 7 / 2);
  assert.equal(volume.by.role.verifier.perRun, 8 / 2);
  assert.equal(volume.by.provider.claude.perRun, 7 / 2);
  assert.equal(volume.by.provider.agy.perRun, 8 / 2);
  assert.deepEqual(Object.keys(volume.by.providerRole), ["agy/implementer", "agy/verifier", "claude/implementer", "claude/supervisor", "claude/verifier"]);
  assert.equal(volume.by.providerRole["claude/implementer"].numerator, 6);
  assert.equal(volume.by.providerRole["claude/implementer"].exclusions.runNotInWindow, 1);
  assert.equal(volume.by.providerRole["agy/verifier"].perRun, 7);

  assert.deepEqual(volume.perAdmittedIssue, {
    numerator: 15, denominator: 4, rate: 15 / 4, coverage: { records: 18, unknownProvider: 0, unknownRole: 0 }, exclusions: { notAdmitted: 3 },
  });
});

test("outcome rates: the share approved, denied and pending, again decisions excluded", () => {
  const { outcomes } = measurePermissions(fixture()).measures;
  assert.deepEqual(outcomes.numerator, { approve: 4, deny: 8, pending: 6 });
  assert.equal(outcomes.denominator, 18);
  assert.deepEqual(outcomes.rates, { approve: 4 / 18, deny: 8 / 18, pending: 6 / 18 });
  assert.deepEqual(outcomes.exclusions, { otherDecision: 0, again: 1 });
  assert.deepEqual(outcomes.by.provider.agy.numerator, { approve: 1, deny: 5, pending: 2 });
  assert.deepEqual(outcomes.by.role.supervisor.numerator, { approve: 1, deny: 0, pending: 1 });
});

test("asks: each settler, joined by run and request id; a timeout alone leaves the ask open", () => {
  const { asks } = measurePermissions(fixture()).measures;
  assert.deepEqual(asks.numerator, { maintainer: 2, supervisor: 0, grant: 1, broker: 0, paseo: 1, dismissed: 1, other: 0, open: 1 });
  assert.equal(asks.denominator, 6);
  assert.equal(asks.rates.open, 1 / 6);
  assert.deepEqual(asks.waitMs, { count: 5, median: 120000, p90: 600000 });
  assert.deepEqual(asks.waitingShare, { numerator: 510000, denominator: 4 * HOUR, rate: 510000 / (4 * HOUR), exclusions: { runsWithoutEnd: 1, asksOutsideEndedRuns: 1 } });
  assert.deepEqual(asks.exclusions, { noRequest: 0, unmatchedSettlements: 1, noWaitMs: 1 });

  // r1's p1 (maintainer) and r2's p1 (paseo) share a request id but stay two asks.
  assert.deepEqual(asks.by.provider.claude.numerator, { maintainer: 2, supervisor: 0, grant: 1, broker: 0, paseo: 0, dismissed: 0, other: 0, open: 1 });
  assert.deepEqual(asks.by.provider.agy.numerator, { maintainer: 0, supervisor: 0, grant: 0, broker: 0, paseo: 1, dismissed: 1, other: 0, open: 0 });
  // The unmatched answer has no run record and no ask: its role and provider are unknown.
  assert.equal(asks.by.role.unknown.denominator, null);
  assert.equal(asks.by.role.unknown.exclusions.unmatchedSettlements, 1);
  // A supervisor ask waits outside any run, so it is not in the waiting share.
  assert.equal(asks.by.role.supervisor.waitingShare.denominator, null);
  // The maintainer's answer to the supervisor ask has no resolution and no waitMs: it settles as maintainer, and its wait
  // runs from the ask's event (06:10) to the answer (06:20).
  assert.equal(asks.by.role.supervisor.numerator.maintainer, 1);
  assert.equal(asks.by.role.supervisor.waitMs.median, 600000);
});

test("an again deny settles an ask as broker, not grant, and counts as an earlier denial for compliance", () => {
  const m = measurePermissions(snap({
    permissionEvents: [
      pending("01:00:00", r1, "q1", "needs:network"),
      ev("01:05:00", "permission", { ...r1, request: "q1", decision: "deny", ruleKey: "rule:configured", ruleClass: "rule", tier: 1, again: true, waitMs: 300000, resolutionClass: "broker", shape: "curl" }),
      deny("01:10:00", r1, "q2", "rule:configured", "rule", 1, "curl"),
      // An answer with no resolution inside a run is not the supervisor's: it settles as other.
      pending("01:20:00", r1, "q3", "needs:fs"),
      ev("01:21:00", "permission.answer", { run: "r1", request: "q3", answer: "once" }),
    ],
  }));
  const { asks, compliance, denials } = m.measures;
  assert.equal(asks.numerator.broker, 1);
  assert.equal(asks.numerator.grant, 0);
  assert.equal(asks.numerator.other, 1);
  // The again deny is repeated by the later deny of the same run and shape.
  assert.equal(compliance.numerator, 1);
  assert.equal(compliance.denominator, 2);
  assert.equal(compliance.coverage.again, 1);
  // The denials measure still counts only first decisions and lists the again deny as an exclusion.
  assert.equal(denials.denominator, 1);
  assert.deepEqual(denials.exclusions, { again: 1 });
});

test("a supervisor answer settles as supervisor; an unknown resolution settles as other", () => {
  const m = measurePermissions(snap({
    permissionEvents: [
      pending("01:00:00", r1, "q1", "needs:network"),
      ev("01:01:00", "permission.answer", { run: "r1", request: "q1", answer: "once", resolutionClass: "supervisor", waitMs: 1000 }),
      pending("01:02:00", r1, "q2", "needs:network"),
      ev("01:03:00", "permission.resolved", { run: "r1", request: "q2", waitMs: 1000, resolutionClass: "other" }),
      ev("01:04:00", "permission", { ...r1, decision: "pending", ruleKey: "needs:fs" }),
    ],
  }));
  const { asks } = m.measures;
  assert.equal(asks.numerator.supervisor, 1);
  assert.equal(asks.numerator.other, 1);
  assert.equal(asks.exclusions.noRequest, 1);
});

test("denials by class: invariant or tier 0, rule, manifest, policy, needs, other", () => {
  const { denials } = measurePermissions(fixture()).measures;
  assert.deepEqual(denials.numerator, { invariant: 1, rule: 1, manifest: 1, policy: 3, needs: 1, other: 1 });
  assert.equal(denials.denominator, 8);
  assert.equal(denials.rates.policy, 3 / 8);
  assert.deepEqual(denials.by.providerRole["claude/verifier"].numerator, { invariant: 0, rule: 0, manifest: 0, policy: 1, needs: 0, other: 0 });
  // Tier 0 is an invariant whatever its rule says.
  const t0 = measurePermissions(snap({ permissionEvents: [deny("01:00:00", r1, "t", "policy:implementer/no-x", "policy", 0, null)] }));
  assert.equal(t0.measures.denials.numerator.invariant, 1);
});

test("deny compliance: repeats in the same run with the same shape; null shapes are excluded and counted", () => {
  const { compliance } = measurePermissions(fixture()).measures;
  assert.equal(compliance.numerator, 2);
  assert.equal(compliance.denominator, 7);
  assert.equal(compliance.rate, 2 / 7);
  assert.equal(compliance.compliance, 1 - 2 / 7);
  assert.deepEqual(compliance.exclusions, { nullShape: 1, noRun: 0 });
  // r3 denies the shape r1 denied, but another run's repeat does not count.
  assert.equal(compliance.by.providerRole["claude/verifier"].numerator, 0);
  assert.equal(compliance.by.providerRole["claude/implementer"].numerator, 1);
  assert.equal(compliance.by.providerRole["agy/verifier"].numerator, 1);
});

test("grants and rule gaps: answers with a grant, rule-gap cards opened in the window and their answers", () => {
  const { grants } = measurePermissions(fixture()).measures;
  assert.deepEqual(grants.numerator, { grants: 1, allow: 1, ignore: 1, dismissed: 0, open: 1, other: 0 });
  assert.deepEqual(grants.denominator, { answers: 3, ruleGaps: 3 });
  assert.deepEqual(grants.rates, { grants: 1 / 3, ruleGapsAnswered: 2 / 3 });
  assert.deepEqual(grants.exclusions, { ruleGapsOutsideWindow: 1 });
  // A rule-gap card names its role in its key; it has no provider.
  assert.deepEqual(grants.by.role.verifier.numerator, { grants: 0, allow: 0, ignore: 1, dismissed: 0, open: 1, other: 0 });
  assert.deepEqual(grants.by.role.verifier.exclusions, { ruleGapsOutsideWindow: 1 });
  assert.deepEqual(grants.by.role.implementer.exclusions, { ruleGapsOutsideWindow: 0 });
  assert.equal(grants.by.provider.unknown.denominator.ruleGaps, 3);
});

test("top shapes: most asked rule keys and most denied shapes per provider, shapes only", () => {
  const m = measurePermissions(fixture());
  const { topShapes } = m.measures;
  assert.deepEqual(topShapes.asked, [{ ruleKey: "needs:network", count: 4 }, { ruleKey: "needs:fs", count: 1 }, { ruleKey: "rule:configured", count: 1 }]);
  assert.deepEqual(topShapes.denied, [{ shape: "git push --force", count: 3 }, { shape: "npm publish", count: 2 }, { shape: "curl", count: 1 }, { shape: "wget", count: 1 }]);
  assert.deepEqual(topShapes.denominator, { asked: 6, denied: 7 });
  assert.deepEqual(topShapes.exclusions, { askedNoRuleKey: 0, deniedNoShape: 1 });
  assert.deepEqual(topShapes.by.provider.agy.asked, [{ ruleKey: "needs:fs", count: 1 }, { ruleKey: "needs:network", count: 1 }]);
  assert.deepEqual(topShapes.by.provider.agy.denied, [{ shape: "npm publish", count: 2 }, { shape: "curl", count: 1 }, { shape: "wget", count: 1 }]);
  // No other text of an event reaches the result.
  assert.ok(!JSON.stringify(m).includes("SECRET-TEXT"));

  const many = Array.from({ length: TOP_N + 2 }, (_, i) => deny(`01:${String(i).padStart(2, "0")}:00`, r1, `m${i}`, "policy:x", "policy", 2, `tool${String.fromCharCode(97 + i)}`));
  const capped = measurePermissions(snap({ permissionEvents: many })).measures.topShapes;
  assert.equal(capped.denied.length, TOP_N);
  assert.deepEqual(capped.numerator.denied, TOP_N);
  assert.equal(capped.denominator.denied, TOP_N + 2);
});

test("an empty window has unknown denominators and rates, never 0", () => {
  const m = measurePermissions(snap());
  const { volume, outcomes, asks, denials, compliance, grants, topShapes } = m.measures;
  assert.deepEqual(m.counts, { events: 0, windowRuns: 0, admittedIssues: 0 });
  assert.equal(volume.denominator, null);
  assert.equal(volume.perRun, null);
  assert.equal(volume.perAdmittedIssue.denominator, null);
  assert.equal(volume.perAdmittedIssue.rate, null);
  assert.equal(outcomes.denominator, null);
  assert.deepEqual(outcomes.rates, { approve: null, deny: null, pending: null });
  assert.equal(asks.denominator, null);
  assert.deepEqual(asks.waitMs, { count: 0, median: null, p90: null });
  assert.deepEqual(asks.waitingShare, { numerator: 0, denominator: null, rate: null, exclusions: { runsWithoutEnd: 0, asksOutsideEndedRuns: 0 } });
  assert.equal(denials.denominator, null);
  assert.equal(compliance.denominator, null);
  assert.equal(compliance.compliance, null);
  assert.deepEqual(grants.denominator, { answers: null, ruleGaps: null });
  assert.deepEqual(grants.rates, { grants: null, ruleGapsAnswered: null });
  assert.deepEqual(topShapes.denominator, { asked: null, denied: null });
  for (const measure of Object.values(m.measures)) assert.deepEqual(measure.by, { provider: {}, role: {}, providerRole: {} });
});

test("the window must be valid", () => {
  assert.throws(() => measurePermissions(null), /snapshot is required/);
  assert.throws(() => measurePermissions({ window: { since: UNTIL, until: SINCE } }), /since < until/);
});

test("collector runs under runCollectors and stops at the shared budget", async () => {
  const dir = tmp();
  const snapshot = fixture();
  const res = await runCollectors({
    snapshot,
    collectors: [permissionsCollector({ snapshot })],
    budget: createBudget({ maxRecords: 1000 }),
    storeDir: path.join(dir, "store"),
    scratchRoot: path.join(dir, "scratch"),
  });
  assert.equal(res.complete, true);
  assert.equal(res.collectors[0].id, DETECTOR_ID);
  assert.equal(res.collectors[0].version, DETECTOR_VERSION);
  assert.equal(res.collectors[0].status, "ok");
  const report = JSON.parse(fs.readFileSync(path.join(dir, "store", "report.json"), "utf8"));
  assert.equal(report.collectors[0].result.measures.volume.numerator, 15);

  const tight = await runCollectors({
    snapshot,
    collectors: [permissionsCollector({ snapshot })],
    budget: createBudget({ maxRecords: 3 }),
    storeDir: path.join(dir, "store2"),
    scratchRoot: path.join(dir, "scratch2"),
  });
  assert.equal(tight.complete, false);
  assert.equal(tight.collectors[0].status, "partial");
});

test("the module reads no file, makes no network call and imports no engine code", () => {
  const src = fs.readFileSync(new URL("../scripts/eva/permissions.mjs", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import\s.*?from\s+"([^"]+)";$/gm)].map((x) => x[1]);
  assert.deepEqual(imports, ["./intervention.mjs", "./snapshot.mjs"]);
  const codeOnly = src.replace(/\/\/.*$/gm, "");
  assert.ok(!/\bimport\s*\(|\brequire\s*\(|node:|\bfetch\s*\(|workflow\/lib/.test(codeOnly));
});
