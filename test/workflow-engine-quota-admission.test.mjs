// Admission running-turn quota estimate, quota-pool isolation, and per-pool burst pacing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import {
  ESTIMATE_HORIZON_MIN,
  QUOTA_PACE_FALLBACK_MS,
  QUOTA_PACE_MAX_MS,
  TURN_ESTIMATE_PCT,
  quotaCheck,
  quotaStartPace,
  recordUsageHistory,
  runningTurnEstimate,
  sameQuotaPool,
  syncQuotaPauses,
  usageProviderStatus,
} from "../workflow/lib/engine/quota.mjs";
import { recoveryProviderStatus } from "../workflow/lib/engine/recovery.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { attachStore, bare, issue, setup } from "./engine-tick-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const baseCfg = parseConfig(template.replace("[octocat]", "[alice]")).config;
const agyCfg = {
  ...baseCfg,
  dispatch: {
    ...baseCfg.dispatch,
    provider: "agy:gemini",
    providers: ["agy:gemini", "agy:claude-gpt", "claude"],
    roles: {
      implementer: ["agy:gemini", "agy:claude-gpt", "claude"],
      verifier: ["agy:gemini", "claude"],
    },
  },
  quota: {
    enabled: true,
    pausePercent: 90,
    startWorkPercent: 70,
    providers: {
      "agy:gemini": { enabled: true, pausePercent: 90 },
      "agy:claude-gpt": { enabled: true, pausePercent: 90 },
      claude: { enabled: true, pausePercent: 90 },
    },
  },
};

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

const makeRun = (id, provider, state = "running", { startedAt = NOW - 2 * MIN, admittedAt = NOW - 2 * MIN, role = "implementer" } = {}) => ({
  ...runs.newRun({ run: id, role, issue: 1, provider }, admittedAt),
  state,
  times: {
    admitted: iso(admittedAt),
    starting: state !== "queued" ? iso(admittedAt) : null,
    started: startedAt != null ? iso(startedAt) : null,
    ended: ["ended", "recorded", "failed", "cancelled"].includes(state) ? iso(NOW - MIN) : null,
    reported: null,
    published: null,
    recorded: null,
    updated: iso(NOW - MIN),
  },
});

const agyUsage = ({ gemini5h = 66, gemini7d = 30, claudeGpt5h = 20, claude5h = 20, fetchedAt = iso(NOW - 5 * MIN), claudeFetchedAt = iso(NOW - 5 * MIN) } = {}) => ({
  v: 1,
  at: iso(NOW),
  providers: {
    antigravity: {
      status: "available",
      fetchedAt,
      windows: [
        { id: "gemini_5h", label: "Gemini 5h", usedPct: gemini5h, resetsAt: iso(NOW + 3 * 3600_000) },
        { id: "gemini_7d", label: "Gemini 7d", usedPct: gemini7d, resetsAt: iso(NOW + 5 * 86400_000) },
        { id: "claude_gpt_5h", label: "Claude/GPT 5h", usedPct: claudeGpt5h, resetsAt: iso(NOW + 3 * 3600_000) },
      ],
      error: null,
    },
    claude: {
      status: "available",
      fetchedAt: claudeFetchedAt,
      windows: [
        { id: "five_hour", label: "5h", usedPct: claude5h, resetsAt: iso(NOW + 3 * 3600_000) },
      ],
      error: null,
    },
  },
});

test("sameQuotaPool isolates agy:gemini vs agy:claude-gpt and maps bare agy to its default gemini pool", () => {
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "agy:gemini"), true);
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "agy:claude-gpt"), false);
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "agy"), true);
  assert.equal(sameQuotaPool(agyCfg, "agy", "agy:gemini"), true);
  assert.equal(sameQuotaPool(agyCfg, "agy:claude-gpt", "agy"), false);
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "claude"), false);
  assert.equal(sameQuotaPool(agyCfg, "claude", "claude"), true);
  assert.equal(sameQuotaPool(agyCfg, null, "claude"), false);
});

test("bare agy runs count toward agy:gemini estimate and burst pacing", () => {
  const usage = agyUsage({ gemini5h: 66, fetchedAt: iso(NOW - 5 * MIN) });
  const bareAgyRuns = [
    makeRun("b1", "agy", "running", { startedAt: NOW - 2 * MIN, admittedAt: NOW - 2 * MIN }),
    makeRun("b2", "agy", "running", { startedAt: NOW - 20 * MIN, admittedAt: NOW - 20 * MIN }),
  ];
  const est = runningTurnEstimate(agyCfg, usage, "agy:gemini", bareAgyRuns, { now: NOW });
  assert.equal(est.running, 2);
  assert.equal(est.pct, 2 * TURN_ESTIMATE_PCT);
  assert.equal(quotaStartPace(agyCfg, usage, "agy:gemini", bareAgyRuns, { now: NOW }).held, true);
  const status = usageProviderStatus(agyCfg, usage, NOW, { runs: bareAgyRuns });
  assert.equal(status("agy:gemini", { startWork: true, admission: true }).available, false);
  assert.equal(status("agy:claude-gpt", { startWork: true, admission: true }).available, true);
});

test("estimate refusal lifts by itself when counted runs end or finish", (t) => {
  const usage = agyUsage({ gemini5h: 66, fetchedAt: iso(NOW - MIN) });
  const singleCfg = { ...agyCfg, dispatch: { ...agyCfg.dispatch, providers: ["agy:gemini"], roles: { implementer: ["agy:gemini"] } } };
  const { dir, engine } = setup(t);
  const store = attachStore(t, engine);

  // First check: 2 running agy:gemini turns push 66% + est 10% = 76% >= 70% -> refused.
  const activeRuns = [
    makeRun("e1", "agy:gemini", "running", { startedAt: NOW - 20 * MIN, admittedAt: NOW - 20 * MIN }),
    makeRun("e2", "agy:gemini", "running", { startedAt: NOW - 20 * MIN, admittedAt: NOW - 20 * MIN }),
  ];
  const ctx1 = gatherAdmitContext(singleCfg, dir, {
    store,
    job: { role: "implementer", issue: 15 },
    now: NOW,
    issue: issue(15, ["Ready"]),
    providerStatus: usageProviderStatus(singleCfg, usage, NOW, { runs: activeRuns }),
  });
  const d1 = admit({ role: "implementer", issue: 15 }, ctx1);
  assert.equal(d1.ok, false);
  assert.equal(d1.selfClearing, true);
  assert.match(d1.reasons.join("; "), /Gemini 5h 66% \+ est 10% \(2 running\) = 76% >= 70%/);

  // Same check after those runs move to ended / recorded (with no other change) -> admitted.
  const finishedRuns = [
    { ...activeRuns[0], state: "ended" },
    { ...activeRuns[1], state: "recorded" },
  ];
  const ctx2 = gatherAdmitContext(singleCfg, dir, {
    store,
    job: { role: "implementer", issue: 15 },
    now: NOW,
    issue: issue(15, ["Ready"]),
    providerStatus: usageProviderStatus(singleCfg, usage, NOW, { runs: finishedRuns }),
  });
  const d2 = admit({ role: "implementer", issue: 15 }, ctx2);
  assert.equal(d2.ok, true, "estimate refusal lifts once counted runs leave the active pool");
});

test("runningTurnEstimate: 0 with no active runs, baseline 5%/run, burn-speed driven, pool-isolated, excludes resumeRun", () => {
  const usage = agyUsage({ gemini5h: 66 });
  // 0 active runs -> 0 even if usageHistory has a fast burn speed.
  const fastHistory = {
    v: 1,
    providers: {
      antigravity: {
        fetchedAt: iso(NOW - MIN),
        windows: {
          gemini_5h: [
            { at: NOW - 11 * MIN, usedPercent: 50 },
            { at: NOW - MIN, usedPercent: 66 }, // 1.6 %/min -> 16% over 10m
          ],
        },
      },
    },
  };
  assert.deepEqual(runningTurnEstimate(agyCfg, usage, "agy:gemini", [], { usageHistory: fastHistory, now: NOW }), { pct: 0, running: 0, perMinute: null, bySpeed: false });

  // 2 active runs on agy:gemini, 1 on agy:claude-gpt (ignored), 1 suspended on agy:gemini (does not hold slot).
  const runList = [
    makeRun("r1", "agy:gemini", "running"),
    makeRun("r2", "agy:gemini", "starting"),
    makeRun("r3", "agy:claude-gpt", "running"),
    makeRun("r4", "agy:gemini", "suspended"),
  ];
  const baseEst = runningTurnEstimate(agyCfg, usage, "agy:gemini", runList, { now: NOW });
  assert.equal(baseEst.running, 2);
  assert.equal(baseEst.pct, 2 * TURN_ESTIMATE_PCT);
  assert.equal(baseEst.bySpeed, false);

  // Exclude resumeRun r1 -> 1 running -> 5%.
  const excl = runningTurnEstimate(agyCfg, usage, "agy:gemini", runList, { now: NOW, excludeRun: "r1" });
  assert.equal(excl.running, 1);
  assert.equal(excl.pct, TURN_ESTIMATE_PCT);

  // Burn speed 1.6%/min * 10m = 16% > 2 * 5% = 10% -> speed drives the estimate.
  const speedEst = runningTurnEstimate(agyCfg, usage, "agy:gemini", runList, { usageHistory: fastHistory, now: NOW });
  assert.equal(speedEst.running, 2);
  assert.equal(speedEst.bySpeed, true);
  assert.equal(Math.round(speedEst.pct), Math.round(1.6 * ESTIMATE_HORIZON_MIN));
  assert.equal(Math.round(speedEst.perMinute * 10) / 10, 1.6);

  // agy:claude-gpt only sees r3 (1 running, baseline 5%).
  const otherPool = runningTurnEstimate(agyCfg, usage, "agy:claude-gpt", runList, { usageHistory: fastHistory, now: NOW });
  assert.equal(otherPool.running, 1);
  assert.equal(otherPool.pct, TURN_ESTIMATE_PCT);
  assert.equal(otherPool.bySpeed, false);
});

test("quotaCheck and usageProviderStatus: estimate refusal is selfClearing with resetsAt: null, names estimate and rate, and never pauses", (t) => {
  const usage = agyUsage({ gemini5h: 66 });
  const runList = [
    makeRun("r1", "agy:gemini", "running", { startedAt: NOW - 20 * MIN, admittedAt: NOW - 20 * MIN }),
    makeRun("r2", "agy:gemini", "running", { startedAt: NOW - 20 * MIN, admittedAt: NOW - 20 * MIN }),
  ];
  const est = runningTurnEstimate(agyCfg, usage, "agy:gemini", runList, { now: NOW });
  const chk = quotaCheck(agyCfg, usage, "agy:gemini", 70, { now: NOW, estimate: est });
  assert.equal(chk.over, true);
  assert.equal(chk.estimated, true);
  assert.equal(chk.resetsAt, null);
  assert.equal(chk.detail, "Gemini 5h 66% + est 10% (2 running) = 76% >= 70%");

  // With burn speed driving the estimate, detail includes %/min.
  const fastHistory = {
    v: 1,
    providers: {
      antigravity: {
        fetchedAt: iso(NOW - MIN),
        windows: {
          gemini_5h: [
            { at: NOW - 11 * MIN, usedPercent: 50 },
            { at: NOW - MIN, usedPercent: 66 },
          ],
        },
      },
    },
  };
  const speedEst = runningTurnEstimate(agyCfg, usage, "agy:gemini", [runList[0]], { usageHistory: fastHistory, now: NOW });
  const speedChk = quotaCheck(agyCfg, usage, "agy:gemini", 70, { now: NOW, estimate: speedEst });
  assert.equal(speedChk.over, true);
  assert.equal(speedChk.resetsAt, null);
  assert.match(speedChk.detail, /Gemini 5h 66% \+ est 16% \(1 running, 1\.6%\/min\) = 82% >= 70%/);

  // usageProviderStatus only applies estimate under admission: true; non-admission callers (panel, formatQuota) see available.
  const status = usageProviderStatus(agyCfg, usage, NOW, { runs: runList, usageHistory: null });
  assert.equal(status("agy:gemini", { startWork: true }).available, true, "non-admission check ignores estimate");
  const adm = status("agy:gemini", { startWork: true, admission: true });
  assert.equal(adm.available, false);
  assert.equal(adm.detail, "Gemini 5h 66% + est 10% (2 running) = 76% >= 70%");

  // Single-provider admit refuses with selfClearing: true, and syncQuotaPauses writes no provider pause.
  const singleCfg = { ...agyCfg, dispatch: { ...agyCfg.dispatch, providers: ["agy:gemini"], roles: { implementer: ["agy:gemini"] } } };
  const { dir, engine } = setup(t);
  const store = attachStore(t, engine);
  assert.deepEqual(syncQuotaPauses(singleCfg, store, usage, NOW), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);

  const ctx = gatherAdmitContext(singleCfg, dir, {
    store,
    job: { role: "implementer", issue: 10 },
    now: NOW,
    issue: issue(10, ["Ready"]),
    providerStatus: usageProviderStatus(singleCfg, usage, NOW, { runs: runList }),
  });
  const d = admit({ role: "implementer", issue: 10 }, ctx);
  assert.equal(d.ok, false);
  assert.equal(d.selfClearing, true);
  assert.match(d.reasons.join("; "), /Gemini 5h 66% \+ est 10% \(2 running\) = 76% >= 70%/);
});

test("quotaStartPace: holds after a start until fetchedAt advances or cap elapses, ignores unstarted failed/cancelled and other pools", () => {
  const fetchedAt = iso(NOW - 5 * MIN);
  const usage = agyUsage({ gemini5h: 30, fetchedAt });

  // Unstarted failed/cancelled runs do NOT trigger pacing.
  const unstarted = [
    makeRun("f1", "agy:gemini", "failed", { startedAt: null, admittedAt: NOW - MIN }),
    makeRun("c1", "agy:gemini", "cancelled", { startedAt: null, admittedAt: NOW - MIN }),
  ];
  assert.equal(quotaStartPace(agyCfg, usage, "agy:gemini", unstarted, { now: NOW }).held, false);

  // A run on agy:claude-gpt does NOT pace agy:gemini.
  const otherPool = [makeRun("o1", "agy:claude-gpt", "running", { startedAt: NOW - MIN, admittedAt: NOW - MIN })];
  assert.equal(quotaStartPace(agyCfg, usage, "agy:gemini", otherPool, { now: NOW }).held, false);

  // An active run started after fetchedAt holds agy:gemini.
  const recent = [makeRun("g1", "agy:gemini", "running", { startedAt: NOW - 2 * MIN, admittedAt: NOW - 2 * MIN })];
  const held = quotaStartPace(agyCfg, usage, "agy:gemini", recent, { now: NOW });
  assert.equal(held.held, true);
  assert.match(held.detail, /pacing:/);

  // A finished run that actually started after fetchedAt still holds until fetchedAt advances.
  const endedStarted = [makeRun("g2", "agy:gemini", "recorded", { startedAt: NOW - 2 * MIN, admittedAt: NOW - 2 * MIN })];
  assert.equal(quotaStartPace(agyCfg, usage, "agy:gemini", endedStarted, { now: NOW }).held, true);

  // When provider fetchedAt advances past lastStartAt, pacing releases.
  const refreshedUsage = agyUsage({ gemini5h: 35, fetchedAt: iso(NOW - MIN) });
  assert.equal(quotaStartPace(agyCfg, refreshedUsage, "agy:gemini", recent, { now: NOW }).held, false);

  // Updating usage.at alone (without advancing provider fetchedAt) does NOT release pacing.
  const sameFetchedNewTick = { ...usage, at: iso(NOW + 2 * MIN) };
  assert.equal(quotaStartPace(agyCfg, sameFetchedNewTick, "agy:gemini", recent, { now: NOW + 2 * MIN }).held, true);

  // When fetchedAt does not advance for QUOTA_PACE_MAX_MS (15m), cap releases.
  const afterCap = NOW - 2 * MIN + QUOTA_PACE_MAX_MS;
  assert.equal(quotaStartPace(agyCfg, usage, "agy:gemini", recent, { now: afterCap }).held, false);

  // When per-provider fetchedAt is absent, fallback cap is QUOTA_PACE_FALLBACK_MS (5m).
  const noFetchedUsage = agyUsage({ gemini5h: 30, fetchedAt: null });
  assert.equal(quotaStartPace(agyCfg, noFetchedUsage, "agy:gemini", recent, { now: NOW }).held, true);
  assert.equal(quotaStartPace(agyCfg, noFetchedUsage, "agy:gemini", recent, { now: NOW - 2 * MIN + QUOTA_PACE_FALLBACK_MS }).held, false);
});

test("burst pacing in engine tick: same-tick burst, multi-tick hold, release on fetchedAt, mixed-profile fallback, --force and resumeRun exemptions", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(10, ["Ready"]), issue(11, ["Ready"]), issue(12, ["Ready"])],
  });
  const T0 = engine.now();
  // Single-provider guarded config: 3 Ready issues should start only 1 on tick 1.
  engine.config = {
    ...agyCfg,
    dispatch: { ...agyCfg.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: { implementer: ["agy:gemini"] }, capacity: { implementer: 5 } },
  };
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 30, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });

  const t1 = await tick(engine);
  assert.equal(t1.started.length, 1, "at most one start on a guarded pool per fetchedAt observation");
  assert.equal(t1.refused.length, 2);
  assert.ok(t1.refused.every((r) => r.reasons.some((s) => /pacing:/.test(s))));

  // Multi-tick hold: 30s later, same fetchedAt (even though usage.at advances) -> still held.
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(t2.started.length, 0, "second tick before fetchedAt update holds remaining burst");

  // --force and resumeRun are exempt from burst pacing.
  const pStatus = recoveryProviderStatus(engine, engine.now());
  assert.equal(pStatus("agy:gemini", { startWork: false, admission: true }).available, false);
  assert.equal(pStatus("agy:gemini", { startWork: false, admission: true, resumeRun: "resumed-1" }).available, true, "resumeRun exempt from burst pacing");

  const forcedCtx = gatherAdmitContext(engine.config, dir, {
    state: engine.state,
    job: { role: "implementer", issue: 11, force: true },
    now: engine.now(),
    issue: issue(11, ["Ready"]),
    providerStatus: pStatus,
  });
  assert.equal(admit({ role: "implementer", issue: 11, force: true }, forcedCtx).ok, true, "--force exempt from burst pacing");

  // Release on fetchedAt update: next tick starts one more issue, still pacing the third.
  advance(60_000);
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(engine.now() - 5_000),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 35, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 1, "fetchedAt update releases one more start");
});

test("burst pacing in mixed profile: second job in a burst falls back to another available provider", async (t) => {
  const { mem, engine } = setup(t, {
    issues: [issue(20, ["Ready"]), issue(21, ["Ready"])],
  });
  const T0 = engine.now();
  engine.config = {
    ...agyCfg,
    dispatch: { ...agyCfg.dispatch, capacity: { implementer: 5 } },
  };
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [
          { id: "gemini_5h", label: "Gemini 5h", usedPct: 30, resetsAt: iso(T0 + 3 * 3600_000) },
          { id: "claude_gpt_5h", label: "Claude/GPT 5h", usedPct: 20, resetsAt: iso(T0 + 3 * 3600_000) },
        ],
        error: null,
      },
      {
        providerId: "claude",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [{ id: "five_hour", label: "5h", usedPct: 25, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });

  const t1 = await tick(engine);
  assert.equal(t1.started.length, 2, "second job falls back to agy:claude-gpt instead of stalling");
  const startedProviders = t1.started.map((s) => runs.readRun(engine.state, s.run).provider);
  assert.deepEqual(startedProviders, ["agy:gemini", "agy:claude-gpt"]);
});

test("launcher-less dry-run / extraRuns: in-tick admissions trigger burst pacing without creating registry runs", async (t) => {
  const { dir, mem, engine } = setup(t, {
    launcher: false,
    prs: [bare(30, 12), bare(31, 13)],
  });
  const T0 = engine.now();
  engine.config = {
    ...agyCfg,
    dispatch: { ...agyCfg.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: { verifier: ["agy:gemini"] }, capacity: { verifier: 4 } },
  };
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 30, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });
  enqueueJobs(dir, [
    { role: "verifier", issue: 12, pr: 30 },
    { role: "verifier", issue: 13, pr: 31 },
  ], T0);
  const t1 = await tick(engine);
  assert.equal(t1.admitted.length, 1, "first verifier admitted, second paced via extraRuns");
  assert.equal(t1.refused.length, 1);
  assert.match(t1.refused[0].reasons.join("; "), /pacing:/);
});

test("usage-history integration: recordUsageHistory feeds runningTurnEstimate burn speed", (t) => {
  const { engine } = setup(t);
  const T0 = engine.now();
  const u1 = {
    v: 1,
    at: iso(T0 - 10 * MIN),
    providers: {
      antigravity: {
        status: "available",
        fetchedAt: iso(T0 - 10 * MIN),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 45, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    },
  };
  const u2 = {
    v: 1,
    at: iso(T0),
    providers: {
      antigravity: {
        status: "available",
        fetchedAt: iso(T0),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 65, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    },
  };
  recordUsageHistory(engine.state, u1, T0 - 10 * MIN);
  const hist = recordUsageHistory(engine.state, u2, T0);
  const r1 = makeRun("r1", "agy:gemini", "running", { startedAt: T0 - 20 * MIN, admittedAt: T0 - 20 * MIN });
  const est = runningTurnEstimate(agyCfg, u2, "agy:gemini", [r1], { usageHistory: hist, now: T0 });
  assert.equal(est.bySpeed, true);
  assert.equal(Math.round(est.pct), 20); // 2.0%/min * 10m = 20%
});
